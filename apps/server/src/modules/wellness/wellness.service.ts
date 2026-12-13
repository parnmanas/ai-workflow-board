import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Between, DataSource, In, IsNull, LessThan, LessThanOrEqual, Not, type EntityTarget, type ObjectLiteral } from 'typeorm';
import { WellnessConnection } from '../../entities/WellnessConnection';
import { WellnessWorkout } from '../../entities/WellnessWorkout';
import { WellnessSleep } from '../../entities/WellnessSleep';
import { WellnessMetric } from '../../entities/WellnessMetric';
import { sourceAppOf } from './wellness.catalog';
import {
  ACTIVITY_TYPES, BATCH_LIMITS, WELLNESS_METRICS, activityTypeOf, addDays, cleanText, isDate, isMetricKey, localDateOf, numberIn, parseInstant, routeOutline,
  type ActivityType, type WellnessBatch, type WellnessMetricKey,
} from './wellness.types';

export interface IngestResult { workouts: number; sleep: number; metrics: number; skipped: number }
export interface SourceRef { connection_id: string; provider: string; source_app: string }
export interface ResolvedValue { value: number; at: string | null; date: string; sources: Array<SourceRef & { value: number }> }
/** 에이전트 읽기는 소유자가 허용한 연결의 기록만 본다. */
export interface ReadScope { agent?: boolean }
export interface WellnessDay {
  date: string; steps: number | null; distance_m: number | null; active_kcal: number | null; total_kcal: number | null; active_minutes: number | null;
  resting_hr: number | null; hrv: number | null; weight: number | null; body_fat: number | null; sleep_seconds: number | null; sleep_score: number | null;
  workout_count: number; workout_seconds: number; workout_distance_m: number;
}

type ConnectionRef = Pick<WellnessConnection, 'id' | 'account_id' | 'provider'>;
const CHUNK = 200;
/** 수면 단계 이름 → 합계 칸. Health Connect 상수 이름(STAGE_TYPE_SLEEPING_DEEP)과 Apple 이름(Core · In Bed)을 함께 받는다. */
const SLEEP_STAGE: Record<string, 'awake' | 'light' | 'deep' | 'rem' | 'asleep' | ''> = {
  awake: 'awake', awake_in_bed: 'awake', out_of_bed: 'awake', awake_out_of_bed: 'awake', wake: 'awake', inbed: '', in_bed: '',
  light: 'light', sleeping_light: 'light', core: 'light', deep: 'deep', sleeping_deep: 'deep', rem: 'rem', sleeping_rem: 'rem',
  sleeping: 'asleep', asleep: 'asleep', unknown: 'asleep', unspecified: 'asleep',
};
/** 같은 운동을 여러 앱이 보고할 때 대표로 삼는 순서: 직접 API > 기기 저장소 > 파일. */
const PROVIDER_RANK: Record<string, number> = { garmin: 1, apple_health: 2, health_connect: 2, file: 3 };
const SUMMARY_METRICS: WellnessMetricKey[] = ['steps', 'distance', 'active_kcal', 'total_kcal', 'floors', 'active_minutes', 'resting_hr', 'hrv', 'spo2', 'respiratory_rate', 'readiness', 'stress', 'sleep_score'];
const BODY_METRICS: WellnessMetricKey[] = ['weight', 'body_fat', 'muscle_mass', 'lean_mass', 'bone_mass', 'bmi', 'bp_systolic', 'bp_diastolic', 'vo2max'];

const round = (value: number, digits = 1) => { const f = 10 ** digits; return Math.round(value * f) / f; };

@Injectable()
export class WellnessService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  // ── 저장 ──────────────────────────────────────────────────────────────────

  /**
   * 한 연결에서 온 묶음을 검증 · 정규화해 저장한다. 같은 연결의 같은 원본 id 는 한 행만 남는다.
   * `trusted` 는 서버 어댑터가 만든 묶음이다 — 기기 브리지가 보낸 원본 앱 주소는 받지 않는다.
   */
  async ingest(connection: ConnectionRef, batch: WellnessBatch, options: { trusted?: boolean } = {}): Promise<IngestResult> {
    if (!batch || typeof batch !== 'object' || Array.isArray(batch)) throw new BadRequestException('수집 형식을 확인하세요.');
    const list = (value: unknown, limit: number): any[] => {
      if (value === undefined || value === null) return [];
      if (!Array.isArray(value)) throw new BadRequestException('수집 형식을 확인하세요.');
      if (value.length > limit) throw new BadRequestException(`한 번에 보낼 수 있는 기록은 ${limit}건까지입니다. 나누어 보내세요.`);
      return value;
    };
    const fallbackOffset = numberIn(batch.utc_offset_minutes, -840, 840);
    const base = { account_id: connection.account_id, connection_id: connection.id, provider: connection.provider };
    const app = (value: unknown) => sourceAppOf(connection.provider, value);
    let skipped = 0;

    const workouts = new Map<string, Partial<WellnessWorkout>>();
    for (const item of list(batch.workouts, BATCH_LIMITS.workouts)) {
      const id = cleanText(item?.id, 200);
      const start = parseInstant(item?.start, numberIn(item?.utc_offset_minutes, -840, 840), fallbackOffset);
      if (!id || !start) { skipped++; continue; }
      let duration = numberIn(item.duration_s, 1, 14 * 86_400);
      const end = parseInstant(item.end, start.offset, fallbackOffset);
      if (duration === null && end && end.ms > start.ms) duration = Math.round((end.ms - start.ms) / 1000);
      if (duration === null || duration > 14 * 86_400) { skipped++; continue; }
      const endMs = end && end.ms > start.ms ? end.ms : start.ms + duration * 1000;
      const raw = cleanText(item.type, 80);
      const type = (ACTIVITY_TYPES as readonly string[]).includes(item.activity_type) ? item.activity_type as ActivityType : activityTypeOf(raw);
      const distance = numberIn(item.distance_m, 0, 2_000_000);
      workouts.set(id, {
        ...base, external_id: id, source_app: app(item.app), activity_type: type, raw_type: raw, title: cleanText(item.title, 200),
        start_at: start.iso, end_at: new Date(endMs).toISOString(), local_date: localDateOf(start.ms, start.offset), utc_offset_minutes: start.offset,
        duration_seconds: Math.round(duration), moving_seconds: this.int(item.moving_s, 1, 14 * 86_400), distance_m: distance && distance > 0 ? round(distance, 1) : null,
        calories_kcal: numberIn(item.calories_kcal, 1, 50_000), avg_hr: numberIn(item.avg_hr, 20, 250), max_hr: numberIn(item.max_hr, 20, 260),
        elevation_gain_m: numberIn(item.elevation_gain_m, 0, 20_000), avg_speed_mps: numberIn(item.avg_speed_mps, 0.01, 100),
        avg_cadence: numberIn(item.avg_cadence, 1, 400), avg_power_w: numberIn(item.avg_power_w, 1, 3_000), steps: this.int(item.steps, 1, 500_000),
        device: cleanText(item.device, 120), source_url: options.trusted ? this.safeUrl(item.source_url) : '', route: routeOutline(item.route),
      });
    }

    const sleep = new Map<string, Partial<WellnessSleep>>();
    for (const item of list(batch.sleep, BATCH_LIMITS.sleep)) {
      const id = cleanText(item?.id, 200);
      const offset = numberIn(item?.utc_offset_minutes, -840, 840);
      const start = parseInstant(item?.start, offset, fallbackOffset);
      const end = parseInstant(item?.end, offset ?? start?.offset, fallbackOffset);
      if (!id || !start || !end || end.ms <= start.ms || end.ms - start.ms > 36 * 3_600_000) { skipped++; continue; }
      const duration = Math.round((end.ms - start.ms) / 1000);
      const totals = this.stageTotals(item.stages, start.offset, fallbackOffset);
      const pick = (given: unknown, computed: number | undefined) => this.int(given, 0, duration) ?? (computed === undefined ? null : Math.min(duration, computed));
      const awake = pick(item.awake_s, totals?.awake); const light = pick(item.light_s, totals?.light);
      const deep = pick(item.deep_s, totals?.deep); const rem = pick(item.rem_s, totals?.rem);
      let asleep = this.int(item.asleep_s, 1, duration);
      if (asleep === null && totals && totals.light + totals.deep + totals.rem + totals.asleep > 0) asleep = Math.min(duration, totals.light + totals.deep + totals.rem + totals.asleep);
      if (asleep === null && (light ?? 0) + (deep ?? 0) + (rem ?? 0) > 0) asleep = Math.min(duration, (light ?? 0) + (deep ?? 0) + (rem ?? 0));
      if (asleep === null && awake !== null) asleep = Math.max(0, duration - awake);
      sleep.set(id, {
        ...base, external_id: id, source_app: app(item.app), start_at: start.iso, end_at: end.iso,
        local_date: localDateOf(end.ms, end.offset ?? start.offset), utc_offset_minutes: end.offset ?? start.offset,
        duration_seconds: duration, asleep_seconds: asleep, awake_seconds: awake, light_seconds: light, deep_seconds: deep, rem_seconds: rem,
        score: numberIn(item.score, 0, 100), avg_hr: numberIn(item.avg_hr, 20, 200), avg_hrv: numberIn(item.avg_hrv, 1, 400),
        is_nap: item.nap === true || (item.nap === undefined && duration < 3 * 3600 && this.daytime(start.ms, start.offset)),
      });
    }

    const metrics = new Map<string, Partial<WellnessMetric>>();
    for (const item of list(batch.metrics, BATCH_LIMITS.metrics)) {
      if (!isMetricKey(item?.metric)) { skipped++; continue; }
      const spec = WELLNESS_METRICS[item.metric as WellnessMetricKey];
      const value = numberIn(item.value, spec.min, spec.max);
      if (value === null) { skipped++; continue; }
      const sourceApp = app(item.app);
      if (item.at !== undefined && item.at !== null) {
        const at = parseInstant(item.at, numberIn(item.utc_offset_minutes, -840, 840), fallbackOffset);
        if (!at) { skipped++; continue; }
        const id = cleanText(item.id, 200) || `${item.metric}:${at.iso}:${sourceApp}`;
        metrics.set(id, { ...base, external_id: id, source_app: sourceApp, metric: item.metric, grain: 'point', local_date: localDateOf(at.ms, at.offset), at: at.iso, value });
      } else if (isDate(item.date) && item.date <= addDays(new Date().toISOString().slice(0, 10), 1)) {
        const id = `${item.metric}:${item.date}:${sourceApp}`;
        metrics.set(id, { ...base, external_id: id, source_app: sourceApp, metric: item.metric, grain: 'day', local_date: item.date, at: null, value });
      } else skipped++;
    }

    await this.upsert(WellnessWorkout, connection.id, [...workouts.values()]);
    await this.upsert(WellnessSleep, connection.id, [...sleep.values()]);
    await this.upsert(WellnessMetric, connection.id, [...metrics.values()]);
    return { workouts: workouts.size, sleep: sleep.size, metrics: metrics.size, skipped };
  }

  private int(value: unknown, min: number, max: number): number | null {
    const n = numberIn(value, min, max);
    return n === null ? null : Math.round(n);
  }
  private daytime(ms: number, offset: number | null): boolean {
    const hour = new Date(ms + (offset || 0) * 60_000).getUTCHours();
    return hour >= 9 && hour < 19;
  }
  /** 원본 앱 주소는 어댑터가 만든 https 주소만 저장한다. */
  private safeUrl(value: unknown): string {
    if (typeof value !== 'string' || value.length > 300) return '';
    try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : ''; } catch { return ''; }
  }
  private stageTotals(stages: unknown, offset: number | null, fallback: number | null) {
    if (!Array.isArray(stages) || !stages.length) return null;
    const totals = { awake: 0, light: 0, deep: 0, rem: 0, asleep: 0 };
    for (const stage of stages.slice(0, 2_000)) {
      const kind = SLEEP_STAGE[String(stage?.stage || '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/^stage_type_|^sleep_stage_/, '')];
      const start = parseInstant(stage?.start, offset, fallback); const end = parseInstant(stage?.end, offset, fallback);
      if (!kind || !start || !end || end.ms <= start.ms) continue;
      totals[kind] += Math.round((end.ms - start.ms) / 1000);
    }
    return totals;
  }

  /** 연결 + 원본 id 로 넣거나 고친다. 값이 같으면 건드리지 않는다. */
  private async upsert<T extends ObjectLiteral>(entity: EntityTarget<T>, connectionId: string, rows: Array<Partial<T>>): Promise<void> {
    const repo = this.ds.getRepository(entity);
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const existing = await repo.find({ where: { connection_id: connectionId, external_id: In(chunk.map(r => (r as any).external_id)) } as any });
      const byId = new Map(existing.map(row => [(row as any).external_id as string, row]));
      const fresh: Array<Partial<T>> = [];
      for (const row of chunk) {
        const old = byId.get((row as any).external_id);
        if (!old) { fresh.push(row); continue; }
        const patch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) if ((old as any)[key] !== value) patch[key] = value;
        if (Object.keys(patch).length) await repo.update({ id: (old as any).id } as any, patch as any);
      }
      if (!fresh.length) continue;
      try { await repo.insert(fresh as any); }
      catch {
        // 같은 기록이 동시에 들어온 경우: 한 건씩 넣고, 이미 있으면 고친다.
        for (const row of fresh) {
          try { await repo.insert(row as any); }
          catch { await repo.update({ connection_id: connectionId, external_id: (row as any).external_id } as any, row as any).catch(() => {}); }
        }
      }
    }
  }

  /** 한 연결이 가져온 기록을 모두 지운다(연결과 데이터 삭제). */
  async purge(connectionId: string, accountId: string): Promise<void> {
    await this.ds.transaction(async manager => {
      for (const entity of [WellnessWorkout, WellnessSleep, WellnessMetric]) await manager.getRepository(entity).delete({ connection_id: connectionId, account_id: accountId });
    });
  }

  // ── 읽기 ──────────────────────────────────────────────────────────────────

  /** 읽을 수 있는 연결 id. null 이면 계정의 모든 기록. */
  private async visibleConnections(accountId: string, scope: ReadScope): Promise<string[] | null> {
    if (!scope.agent) return null;
    const rows = await this.ds.getRepository(WellnessConnection).find({ where: { account_id: accountId, agent_access: true }, select: ['id'] });
    return rows.map(row => row.id);
  }
  private where(accountId: string, visible: string[] | null, extra: Record<string, unknown>) {
    return { account_id: accountId, ...(visible ? { connection_id: In(visible) } : {}), ...extra } as any;
  }
  private range(from: unknown, to: unknown, maxDays: number, fallbackDays: number): { from: string; to: string } {
    const end = isDate(to) ? to : new Date().toISOString().slice(0, 10);
    const start = isDate(from) ? from : addDays(end, -(fallbackDays - 1));
    if (start > end) throw new BadRequestException('기간의 시작이 끝보다 늦습니다.');
    if (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`) > (maxDays - 1) * 86_400_000) throw new BadRequestException(`기간은 ${maxDays}일까지 조회할 수 있습니다.`);
    return { from: start, to: end };
  }

  /** 하루 · 지표마다 여러 앱의 값을 하나로 정한다: 쌓이는 값은 가장 큰 값, 측정값은 가장 최근 값. */
  private resolve(rows: WellnessMetric[]): Map<string, Map<string, ResolvedValue>> {
    const groups = new Map<string, WellnessMetric[]>();
    for (const row of rows) {
      const key = `${row.local_date}|${row.metric}`;
      const list = groups.get(key); if (list) list.push(row); else groups.set(key, [row]);
    }
    const out = new Map<string, Map<string, ResolvedValue>>();
    for (const [key, list] of groups) {
      const [date, metric] = key.split('|');
      const spec = WELLNESS_METRICS[metric as WellnessMetricKey]; if (!spec) continue;
      let resolved: ResolvedValue;
      if (spec.mode === 'sum') {
        // 측정 건(물 한 잔 등)은 같은 출처끼리 먼저 더한다.
        const perSource = new Map<string, SourceRef & { value: number; day: boolean }>();
        for (const row of list) {
          const id = `${row.connection_id}|${row.source_app}`; const entry = perSource.get(id);
          if (!entry) perSource.set(id, { connection_id: row.connection_id, provider: row.provider, source_app: row.source_app, value: row.value, day: row.grain === 'day' });
          else if (row.grain === 'day') { entry.value = entry.day ? Math.max(entry.value, row.value) : row.value; entry.day = true; }
          else if (!entry.day) entry.value += row.value;
        }
        const sources = [...perSource.values()].map(({ day: _day, ...rest }) => rest).sort((a, b) => b.value - a.value);
        resolved = { value: sources[0].value, at: null, date, sources };
      } else {
        const stamp = (row: WellnessMetric) => row.at || `${row.local_date}T00:00:00.000Z`;
        const sorted = [...list].sort((a, b) => stamp(b).localeCompare(stamp(a)) || +new Date(b.updated_at) - +new Date(a.updated_at) || a.id.localeCompare(b.id));
        const seen = new Set<string>(); const sources: ResolvedValue['sources'] = [];
        for (const row of sorted) {
          const id = `${row.connection_id}|${row.source_app}`; if (seen.has(id)) continue; seen.add(id);
          sources.push({ connection_id: row.connection_id, provider: row.provider, source_app: row.source_app, value: row.value });
        }
        resolved = { value: sorted[0].value, at: sorted[0].at, date, sources };
      }
      const day = out.get(date) || new Map<string, ResolvedValue>(); day.set(metric, resolved); out.set(date, day);
    }
    return out;
  }

  /** 같은 시간대의 운동을 한 건으로 묶는다(가민 → 스트라바 → Health Connect 로 같은 달리기가 세 번 들어온다). */
  private cluster(rows: WellnessWorkout[]) {
    const sorted = [...rows].sort((a, b) => a.start_at.localeCompare(b.start_at));
    const clusters: WellnessWorkout[][] = [];
    for (const row of sorted) {
      const start = Date.parse(row.start_at); const end = Math.max(Date.parse(row.end_at), start + 1000);
      const home = clusters.find(members => members.some(other => {
        if (other.connection_id === row.connection_id && other.source_app === row.source_app) return false;
        const oStart = Date.parse(other.start_at); const oEnd = Math.max(Date.parse(other.end_at), oStart + 1000);
        const overlap = Math.min(end, oEnd) - Math.max(start, oStart);
        if (overlap < 0.6 * Math.min(end - start, oEnd - oStart)) return false;
        return other.activity_type === row.activity_type || other.activity_type === 'other' || row.activity_type === 'other';
      }));
      if (home) home.push(row); else clusters.push([row]);
    }
    return clusters.map(members => {
      const richness = (row: WellnessWorkout) => (row.route ? 4 : 0) + (row.avg_hr ? 2 : 0) + (row.distance_m ? 2 : 0) + (row.calories_kcal ? 1 : 0) + (row.title ? 1 : 0) + (row.activity_type !== 'other' ? 1 : 0);
      const ranked = [...members].sort((a, b) => richness(b) - richness(a) || (PROVIDER_RANK[a.provider] || 2) - (PROVIDER_RANK[b.provider] || 2) || +new Date(a.created_at) - +new Date(b.created_at) || a.id.localeCompare(b.id));
      return { primary: ranked[0], members: ranked };
    });
  }
  private workoutView(cluster: { primary: WellnessWorkout; members: WellnessWorkout[] }, detail = false, scope: ReadScope = {}) {
    const { primary, members } = cluster;
    // 대표 기록에 없는 값은 같은 운동의 다른 출처에서 채운다.
    const fill = <K extends keyof WellnessWorkout>(key: K): WellnessWorkout[K] => {
      for (const row of members) if (row[key] !== null && row[key] !== '' && row[key] !== undefined) return row[key];
      return primary[key];
    };
    const view = {
      id: primary.id, activity_type: primary.activity_type !== 'other' ? primary.activity_type : (members.find(m => m.activity_type !== 'other')?.activity_type || 'other'),
      raw_type: primary.raw_type, title: fill('title'), start_at: primary.start_at, end_at: primary.end_at, local_date: primary.local_date,
      utc_offset_minutes: fill('utc_offset_minutes'), duration_seconds: primary.duration_seconds, moving_seconds: fill('moving_seconds'),
      distance_m: fill('distance_m'), calories_kcal: fill('calories_kcal'), avg_hr: fill('avg_hr'), max_hr: fill('max_hr'),
      elevation_gain_m: fill('elevation_gain_m'), avg_speed_mps: fill('avg_speed_mps'), avg_cadence: fill('avg_cadence'), avg_power_w: fill('avg_power_w'),
      steps: fill('steps'), device: fill('device'), has_route: members.some(m => !!m.route),
      sources: members.map(m => ({ id: m.id, connection_id: m.connection_id, provider: m.provider, source_app: m.source_app, ...(scope.agent ? {} : { source_url: m.source_url }) })),
    };
    // 경로(위치)는 화면 상세에만 싣는다 — 에이전트 읽기에는 넣지 않는다.
    return detail && !scope.agent ? { ...view, route: fill('route') } : view;
  }
  /** 겹치는 수면 구간(여러 앱이 같은 밤을 보고)을 묶고, 잠든 시간이 가장 긴 기록을 대표로 삼는다. */
  private nights(rows: WellnessSleep[]) {
    const sorted = [...rows].sort((a, b) => a.start_at.localeCompare(b.start_at));
    const clusters: WellnessSleep[][] = [];
    for (const row of sorted) {
      const home = clusters.find(members => members.some(other => other.start_at < row.end_at && row.start_at < other.end_at));
      if (home) home.push(row); else clusters.push([row]);
    }
    return clusters.map(members => {
      const asleep = (row: WellnessSleep) => row.asleep_seconds ?? row.duration_seconds;
      const staged = (row: WellnessSleep) => (row.deep_seconds !== null || row.rem_seconds !== null ? 1 : 0);
      const ranked = [...members].sort((a, b) => staged(b) - staged(a) || asleep(b) - asleep(a));
      const primary = ranked[0];
      return {
        id: primary.id, local_date: primary.local_date, start_at: primary.start_at, end_at: primary.end_at, utc_offset_minutes: primary.utc_offset_minutes,
        duration_seconds: primary.duration_seconds, asleep_seconds: asleep(primary), awake_seconds: primary.awake_seconds, light_seconds: primary.light_seconds,
        deep_seconds: primary.deep_seconds, rem_seconds: primary.rem_seconds, score: primary.score ?? ranked.find(r => r.score !== null)?.score ?? null,
        avg_hr: primary.avg_hr ?? ranked.find(r => r.avg_hr !== null)?.avg_hr ?? null, avg_hrv: primary.avg_hrv ?? ranked.find(r => r.avg_hrv !== null)?.avg_hrv ?? null,
        is_nap: primary.is_nap,
        sources: ranked.map(m => ({ id: m.id, connection_id: m.connection_id, provider: m.provider, source_app: m.source_app })),
      };
    });
  }

  private async load(accountId: string, from: string, to: string, scope: ReadScope) {
    const visible = await this.visibleConnections(accountId, scope);
    if (visible && !visible.length) return { metrics: [] as WellnessMetric[], workouts: [] as WellnessWorkout[], sleep: [] as WellnessSleep[], visible };
    const [metrics, workouts, sleep] = await Promise.all([
      this.ds.getRepository(WellnessMetric).find({ where: this.where(accountId, visible, { local_date: Between(from, to) }) }),
      this.ds.getRepository(WellnessWorkout).find({ where: this.where(accountId, visible, { local_date: Between(from, to) }) }),
      this.ds.getRepository(WellnessSleep).find({ where: this.where(accountId, visible, { local_date: Between(from, to) }) }),
    ]);
    return { metrics, workouts, sleep, visible };
  }

  /** 날짜별 한 줄: 추세 그래프와 주간 요약이 같은 계산을 쓴다. */
  private days(from: string, to: string, data: { metrics: WellnessMetric[]; workouts: WellnessWorkout[]; sleep: WellnessSleep[] }): WellnessDay[] {
    const resolved = this.resolve(data.metrics);
    const workouts = new Map<string, ReturnType<WellnessService['cluster']>>();
    for (const cluster of this.cluster(data.workouts)) {
      const list = workouts.get(cluster.primary.local_date); if (list) list.push(cluster); else workouts.set(cluster.primary.local_date, [cluster]);
    }
    const nights = new Map<string, ReturnType<WellnessService['nights']>>();
    for (const night of this.nights(data.sleep)) {
      const list = nights.get(night.local_date); if (list) list.push(night); else nights.set(night.local_date, [night]);
    }
    const out: WellnessDay[] = [];
    for (let date = from; date <= to; date = addDays(date, 1)) {
      const day = resolved.get(date); const value = (metric: WellnessMetricKey) => day?.get(metric)?.value ?? null;
      const dayWorkouts = workouts.get(date) || []; const main = (nights.get(date) || []).filter(n => !n.is_nap);
      const distance = dayWorkouts.reduce((sum, c) => sum + (this.workoutView(c).distance_m || 0), 0);
      out.push({
        date, steps: value('steps'), distance_m: value('distance'), active_kcal: value('active_kcal'), total_kcal: value('total_kcal'),
        active_minutes: value('active_minutes'), resting_hr: value('resting_hr'), hrv: value('hrv'), weight: value('weight'), body_fat: value('body_fat'),
        sleep_seconds: main.length ? main.reduce((sum, n) => sum + n.asleep_seconds, 0) : null,
        sleep_score: main.find(n => n.score !== null)?.score ?? value('sleep_score'),
        workout_count: dayWorkouts.length, workout_seconds: dayWorkouts.reduce((sum, c) => sum + (c.primary.moving_seconds || c.primary.duration_seconds), 0),
        workout_distance_m: distance ? round(distance, 1) : 0,
      });
    }
    return out;
  }

  /**
   * 소유자의 현지 오늘. 화면은 브라우저의 날짜를 보내지만 에이전트는 모른다 — 가장 최근 기록이 알려 주는
   * 현지 오프셋을 쓰고, 기록이 없으면 서버 시간대를 쓴다.
   */
  async today(accountId: string, scope: ReadScope = {}): Promise<string> {
    const visible = await this.visibleConnections(accountId, scope);
    if (!visible || visible.length) {
      const [workout, sleep] = await Promise.all([
        this.ds.getRepository(WellnessWorkout).findOne({ where: this.where(accountId, visible, { utc_offset_minutes: Not(IsNull()) }), order: { start_at: 'DESC' } }),
        this.ds.getRepository(WellnessSleep).findOne({ where: this.where(accountId, visible, { utc_offset_minutes: Not(IsNull()) }), order: { end_at: 'DESC' } }),
      ]);
      const latest = [workout && { at: workout.start_at, offset: workout.utc_offset_minutes }, sleep && { at: sleep.end_at, offset: sleep.utc_offset_minutes }]
        .filter((x): x is { at: string; offset: number | null } => !!x).sort((a, b) => b.at.localeCompare(a.at))[0];
      if (latest) return localDateOf(Date.now(), latest.offset);
    }
    const now = new Date(); const pad = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  }

  /** 오늘 값 · 지난 7일 · 최근 운동 · 최근 수면. `date` 는 보는 사람의 현지 오늘이다. */
  async overview(accountId: string, dateInput: unknown, scope: ReadScope = {}) {
    const date = isDate(dateInput) ? dateInput : new Date().toISOString().slice(0, 10);
    const from = addDays(date, -6);
    const data = await this.load(accountId, from, date, scope);
    const today = this.resolve(data.metrics.filter(row => row.local_date === date)).get(date) || new Map<string, ResolvedValue>();
    const metrics: Record<string, ResolvedValue> = {};
    for (const key of SUMMARY_METRICS) { const value = today.get(key); if (value) metrics[key] = value; }
    const nights = this.nights(data.sleep.filter(row => row.local_date === date || row.local_date === addDays(date, -1)));
    const lastNight = nights.filter(n => !n.is_nap && n.local_date === date).sort((a, b) => b.asleep_seconds - a.asleep_seconds)[0]
      || nights.filter(n => !n.is_nap).sort((a, b) => b.end_at.localeCompare(a.end_at))[0] || null;
    const recent = await this.ds.getRepository(WellnessWorkout).find({ where: this.where(accountId, data.visible, { local_date: LessThanOrEqual(date) }), order: { start_at: 'DESC' }, take: 40 });
    const body: Record<string, ResolvedValue> = {};
    if (!data.visible || data.visible.length) {
      const rows = await this.ds.getRepository(WellnessMetric).find({
        where: this.where(accountId, data.visible, { metric: In(BODY_METRICS), local_date: Between(addDays(date, -180), date) }), order: { local_date: 'DESC' }, take: 400,
      });
      for (const [, day] of [...this.resolve(rows)].sort((a, b) => b[0].localeCompare(a[0]))) {
        for (const [metric, value] of day) if (!body[metric]) body[metric] = value;
      }
    }
    const days = this.days(from, date, data);
    const active = days.filter(day => day.steps !== null); const slept = days.filter(day => day.sleep_seconds !== null);
    return {
      date, metrics, body, sleep: lastNight,
      workouts_today: this.cluster(data.workouts.filter(row => row.local_date === date)).map(c => this.workoutView(c, false, scope)).sort((a, b) => b.start_at.localeCompare(a.start_at)),
      recent_workouts: this.cluster(recent).map(c => this.workoutView(c, false, scope)).sort((a, b) => b.start_at.localeCompare(a.start_at)).slice(0, 6),
      week: {
        days,
        steps_total: active.reduce((sum, day) => sum + (day.steps || 0), 0), steps_average: active.length ? Math.round(active.reduce((sum, day) => sum + (day.steps || 0), 0) / active.length) : null,
        sleep_average_seconds: slept.length ? Math.round(slept.reduce((sum, day) => sum + (day.sleep_seconds || 0), 0) / slept.length) : null,
        workout_count: days.reduce((sum, day) => sum + day.workout_count, 0), workout_seconds: days.reduce((sum, day) => sum + day.workout_seconds, 0),
        workout_distance_m: round(days.reduce((sum, day) => sum + day.workout_distance_m, 0), 1),
      },
      has_data: data.metrics.length + data.workouts.length + data.sleep.length + recent.length + Object.keys(body).length > 0,
    };
  }

  /** 날짜별 추세(최대 400일). */
  async trends(accountId: string, query: { from?: unknown; to?: unknown }, scope: ReadScope = {}) {
    const { from, to } = this.range(query.from, query.to, 400, 30);
    return { from, to, days: this.days(from, to, await this.load(accountId, from, to, scope)) };
  }

  /** 지표 하나의 날짜별 값과 출처별 값. */
  async metricSeries(accountId: string, query: { metric?: unknown; from?: unknown; to?: unknown }, scope: ReadScope = {}) {
    if (!isMetricKey(query.metric)) throw new BadRequestException(`지표 이름을 확인하세요: ${Object.keys(WELLNESS_METRICS).join(', ')}`);
    const { from, to } = this.range(query.from, query.to, 400, 30);
    const visible = await this.visibleConnections(accountId, scope);
    const rows = visible && !visible.length ? [] : await this.ds.getRepository(WellnessMetric).find({ where: this.where(accountId, visible, { metric: query.metric, local_date: Between(from, to) }) });
    const spec = WELLNESS_METRICS[query.metric];
    return { metric: query.metric, unit: spec.unit, mode: spec.mode, from, to,
      days: [...this.resolve(rows)].sort((a, b) => a[0].localeCompare(b[0])).map(([date, day]) => ({ ...day.get(query.metric as string)!, date })) };
  }

  /** 운동 목록(같은 운동은 한 건). 최신순, `before` 는 이전 페이지 마지막 운동의 시작 시각. */
  async workouts(accountId: string, query: { from?: unknown; to?: unknown; type?: unknown; before?: unknown; limit?: unknown }, scope: ReadScope = {}) {
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 30));
    const visible = await this.visibleConnections(accountId, scope);
    if (visible && !visible.length) return { workouts: [], next_before: null };
    const extra: Record<string, unknown> = {};
    if (isDate(query.from) || isDate(query.to)) extra.local_date = Between(isDate(query.from) ? query.from : '2000-01-01', isDate(query.to) ? query.to : '9999-12-31');
    if (typeof query.before === 'string' && !Number.isNaN(Date.parse(query.before))) extra.start_at = LessThan(new Date(query.before).toISOString());
    // 묶음이 페이지 경계에서 갈라지지 않도록 넉넉히 읽는다.
    const rows = await this.ds.getRepository(WellnessWorkout).find({ where: this.where(accountId, visible, extra), order: { start_at: 'DESC' }, take: limit * 4 + 20 });
    let views = this.cluster(rows).map(c => this.workoutView(c, false, scope)).sort((a, b) => b.start_at.localeCompare(a.start_at));
    if (typeof query.type === 'string' && (ACTIVITY_TYPES as readonly string[]).includes(query.type)) views = views.filter(view => view.activity_type === query.type);
    const page = views.slice(0, limit);
    const more = views.length > limit || rows.length === limit * 4 + 20;
    return { workouts: page, next_before: more && page.length ? page[page.length - 1].start_at : null };
  }

  /** 운동 한 건: 같은 운동으로 묶인 모든 출처와 경로 윤곽. */
  async workout(accountId: string, id: string, scope: ReadScope = {}) {
    const visible = await this.visibleConnections(accountId, scope);
    const row = visible && !visible.length ? null : await this.ds.getRepository(WellnessWorkout).findOne({ where: this.where(accountId, visible, { id }) });
    if (!row) throw new NotFoundException('운동 기록을 찾을 수 없습니다.');
    const near = await this.ds.getRepository(WellnessWorkout).find({ where: this.where(accountId, visible, { local_date: Between(addDays(row.local_date, -1), addDays(row.local_date, 1)) }) });
    const cluster = this.cluster(near).find(c => c.members.some(m => m.id === id))!;
    return this.workoutView(cluster, true, scope);
  }

  /** 수면 목록(같은 밤은 한 건), 최신순. */
  async sleep(accountId: string, query: { from?: unknown; to?: unknown }, scope: ReadScope = {}) {
    const { from, to } = this.range(query.from, query.to, 400, 14);
    const visible = await this.visibleConnections(accountId, scope);
    const rows = visible && !visible.length ? [] : await this.ds.getRepository(WellnessSleep).find({ where: this.where(accountId, visible, { local_date: Between(from, to) }) });
    return { from, to, sleep: this.nights(rows).sort((a, b) => b.end_at.localeCompare(a.end_at)) };
  }

  /** 연결마다 가진 기록 수와 가장 최근 기록 날짜, 그리고 그 경로로 들어온 원본 앱. */
  async coverage(accountId: string): Promise<Map<string, { workouts: number; sleep: number; metrics: number; latest: string | null; apps: string[] }>> {
    const out = new Map<string, { workouts: number; sleep: number; metrics: number; latest: string | null; apps: string[] }>();
    const entry = (id: string) => { let e = out.get(id); if (!e) { e = { workouts: 0, sleep: 0, metrics: 0, latest: null, apps: [] }; out.set(id, e); } return e; };
    const sets: Array<['workouts' | 'sleep' | 'metrics', EntityTarget<ObjectLiteral>]> = [['workouts', WellnessWorkout], ['sleep', WellnessSleep], ['metrics', WellnessMetric]];
    for (const [key, entity] of sets) {
      const rows: Array<{ connection_id: string; source_app: string; n: string | number; latest: string | null }> = await this.ds.getRepository(entity).createQueryBuilder('r')
        .select('r.connection_id', 'connection_id').addSelect('r.source_app', 'source_app').addSelect('COUNT(*)', 'n').addSelect('MAX(r.local_date)', 'latest')
        .where('r.account_id = :accountId', { accountId }).groupBy('r.connection_id').addGroupBy('r.source_app').getRawMany();
      for (const row of rows) {
        const e = entry(row.connection_id); e[key] += Number(row.n) || 0;
        if (row.latest && (!e.latest || row.latest > e.latest)) e.latest = row.latest;
        if (row.source_app && !e.apps.includes(row.source_app)) e.apps.push(row.source_app);
      }
    }
    return out;
  }
}
