import type { WellnessBatchMetric, WellnessBatchSleep, WellnessBatchWorkout } from '../wellness.types';
import { addDays, isDate } from '../wellness.types';
import { bearer, WellnessProviderError } from './http';
import type { ProviderToken, WellnessCursor, WellnessKeyConnector } from './connector';

/**
 * Garmin Connect Personal API(https://developer.garmin.com/gc-developer-program/personal/personal-faq/).
 *
 * 개인이 자기 Garmin 데이터를 읽는 공식 경로다. 소유자가 Garmin Connect 웹(설정 → Personal API)에서 만든
 * 키를 24시간짜리 토큰으로 바꿔 쓴다(갱신 토큰 없음, 키 수명 최대 1년). 끌어오기만 있고 웹훅은 없다.
 * 경로 · 응답 형식은 Garmin 의 OpenAPI 문서와 공식 클라이언트(github.com/garmin/connect-personal-api-python)를
 * 따랐다. 호출 한도는 공개되어 있지 않아 한 번에 적게, 간격을 두고 받는다.
 */
const API = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const PAGE = 99;
const APP = 'garmin_connect';

/** 숫자(epoch ms) · 숫자 문자열 · 오프셋 없는 'yyyy-MM-dd HH:mm:ss'(UTC 로 읽는다) · ISO 를 ms 로. */
function ms(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  if (/^\d{10,14}$/.test(text)) return Number(text);
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text.replace(' ', 'T') : `${text.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}
/** 현지 시각과 UTC 시각의 차(분). Garmin 은 둘 다 오프셋 없이 준다. */
function offsetMinutes(local: unknown, gmt: unknown): number | null {
  const a = ms(local); const b = ms(gmt);
  if (a === null || b === null) return null;
  const minutes = Math.round((a - b) / 60_000);
  return Math.abs(minutes) <= 14 * 60 ? minutes : null;
}
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
/** Garmin 은 '값 없음'을 음수(-1 · -2)로 주는 칸이 있다. */
const positive = (value: unknown): number | undefined => { const n = num(value); return n !== undefined && n >= 0 ? n : undefined; };
/** 질량 칸이 g 로 오는 경우가 있다(OpenAPI 는 kg 라고 하지만 근육 · 뼈는 정수 칸이다) — 사람 몸에 불가능한 kg 값이면 g 로 읽는다. */
const kg = (value: unknown, gramsAbove: number): number | undefined => { const n = num(value); return n === undefined || n <= 0 ? undefined : n > gramsAbove ? n / 1000 : n; };

export function mapGarminActivity(a: any): WellnessBatchWorkout | null {
  if (!a || (typeof a.activityId !== 'number' && typeof a.activityId !== 'string')) return null;
  const id = String(a.activityId);
  if (!/^\d{1,20}$/.test(id)) return null;
  const start = ms(a.beginTimestamp) ?? ms(a.startTimeGMT);
  if (start === null) return null;
  const elapsed = num(a.elapsedDuration) ?? num(a.duration);
  return {
    id, app: APP, type: typeof a.activityType?.typeKey === 'string' ? a.activityType.typeKey : '', title: a.activityName,
    start, utc_offset_minutes: offsetMinutes(a.startTimeLocal, a.startTimeGMT), duration_s: elapsed, moving_s: num(a.movingDuration) ?? num(a.duration),
    distance_m: num(a.distance), calories_kcal: num(a.calories), avg_hr: num(a.averageHR), max_hr: num(a.maxHR),
    elevation_gain_m: num(a.elevationGain), avg_speed_mps: num(a.averageSpeed),
    // 달리기 케이던스는 이미 분당 걸음 수다.
    avg_cadence: num(a.averageRunningCadenceInStepsPerMinute) ?? num(a.averageBikingCadenceInRevPerMinute) ?? num(a.averageSwimCadenceInStrokesPerMinute),
    avg_power_w: num(a.avgPower), steps: num(a.steps),
  };
}

/** 하루 요약(UserDailySummaryV2DTO) 한 건 → 그날의 지표들. */
export function mapGarminDay(d: any): WellnessBatchMetric[] {
  const date = d?.calendarDate;
  if (!isDate(date) || (d.includesWellnessData === false && d.includesActivityData === false)) return [];
  const out: WellnessBatchMetric[] = [];
  const add = (metric: string, value: number | undefined) => { if (value !== undefined) out.push({ metric, date, value, app: APP }); };
  add('steps', positive(d.movement?.steps?.value));
  add('distance', positive(d.movement?.steps?.distanceInMeters));
  add('floors', positive(d.movement?.floorsAscended?.value));
  add('active_kcal', positive(d.calories?.burnedActive));
  add('total_kcal', positive(d.calories?.burnedTotal));
  const moderate = positive(d.intensityMinutes?.moderate); const vigorous = positive(d.intensityMinutes?.vigorous);
  add('active_minutes', moderate === undefined && vigorous === undefined ? undefined : (moderate || 0) + (vigorous || 0));
  add('resting_hr', positive(d.heartRate?.restingValue));
  add('min_hr', positive(d.heartRate?.minValue));
  add('max_hr', positive(d.heartRate?.maxValue));
  add('stress', positive(d.stress?.avgLevel));
  add('spo2', positive(d.pulseOx?.avgValue));
  add('respiratory_rate', positive(d.respiration?.avgValue));
  const water = positive(d.hydration?.consumedInFractionalMl); if (water) add('water', water);
  const eaten = positive(d.calories?.consumedValue); if (eaten) add('energy_intake', eaten);
  return out;
}

/** 수면 요약(DailySleepDTO) 한 건 → 밤잠 한 건 + 낮잠들. */
export function mapGarminSleep(s: any): WellnessBatchSleep[] {
  if (!s || typeof s !== 'object') return [];
  const out: WellnessBatchSleep[] = [];
  const start = ms(s.sleepStartTimestampGMT); const end = ms(s.sleepEndTimestampGMT);
  if (start !== null && end !== null && end > start && (num(s.sleepTimeSeconds) || 0) > 0) {
    const offset = offsetMinutes(s.sleepStartTimestampLocal, s.sleepStartTimestampGMT);
    out.push({
      id: s.id !== undefined && s.id !== null ? `sleep:${s.id}` : `sleep:${s.calendarDate}:${start}`, app: APP, start, end, utc_offset_minutes: offset,
      asleep_s: num(s.sleepTimeSeconds), deep_s: num(s.deepSleepSeconds), light_s: num(s.lightSleepSeconds), rem_s: num(s.remSleepSeconds), awake_s: num(s.awakeSleepSeconds),
      score: num(s.sleepScores?.overall?.value), avg_hr: num(s.avgHeartRate), nap: false,
    });
  }
  for (const nap of Array.isArray(s.dailyNapDTOS) ? s.dailyNapDTOS.slice(0, 20) : []) {
    const a = ms(nap?.napStartTimestampGMT); const b = ms(nap?.napEndTimestampGMT);
    if (a === null || b === null || b <= a) continue;
    const offset = num(nap.napStartTimeOffset);
    out.push({ id: `nap:${a}`, app: APP, start: a, end: b, utc_offset_minutes: offset !== undefined && Math.abs(offset) <= 840 ? offset : null, asleep_s: num(nap.napTimeSec), nap: true });
  }
  return out;
}

export function mapGarminHrv(json: any): WellnessBatchMetric[] {
  const rows = Array.isArray(json?.hrvSummaries) ? json.hrvSummaries : [];
  return rows.filter((r: any) => isDate(r?.calendarDate) && num(r.lastNightAvg) !== undefined)
    .map((r: any) => ({ metric: 'hrv', date: r.calendarDate, value: r.lastNightAvg, app: APP }));
}

/** 그 시각의 시간대 오프셋(분). 시간대를 모르면 null. */
export function zoneOffset(at: number, timeZone?: string): number | null {
  if (!timeZone) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at));
    const part = (type: string) => Number(parts.find(p => p.type === type)?.value);
    const wall = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
    const minutes = Math.round((wall - Math.floor(at / 1000) * 1000) / 60_000);
    return Number.isFinite(minutes) && Math.abs(minutes) <= 14 * 60 ? minutes : null;
  } catch { return null; }
}

/**
 * 체중 측정(DateWeightDTO) — 범위 응답(dailyWeightSummaries)과 배열 응답을 모두 받는다. 측정 시각은 UTC 로 오고,
 * 현지 날짜를 맞추려면 오프셋이 필요하다: `date`(현지 시각 ms)와의 차이, 없으면 그 계정의 시간대에서 구한다.
 */
export function mapGarminWeight(json: any, timeZone?: string): WellnessBatchMetric[] {
  const entries: any[] = Array.isArray(json) ? json
    : Array.isArray(json?.dailyWeightSummaries) ? json.dailyWeightSummaries.flatMap((day: any) => (Array.isArray(day?.allWeightMetrics) ? day.allWeightMetrics : day?.latestWeight ? [day.latestWeight] : []))
      : [];
  const out: WellnessBatchMetric[] = [];
  for (const entry of entries.slice(0, 5_000)) {
    const at = ms(entry?.timestampGMT);
    if (at === null) continue;
    const local = ms(entry.date); const diff = local === null ? null : Math.round((local - at) / 60_000);
    const offset = diff !== null && Math.abs(diff) <= 14 * 60 && diff % 15 === 0 ? diff : zoneOffset(at, timeZone);
    const add = (metric: string, value: number | undefined) => { if (value !== undefined) out.push({ id: `${metric}:${at}`, metric, at, utc_offset_minutes: offset, value, app: APP }); };
    add('weight', kg(entry.weight, 1_000));
    add('bmi', positive(entry.bmi));
    add('body_fat', positive(entry.bodyFat));
    add('muscle_mass', kg(entry.muscleMass, 500));
    add('bone_mass', kg(entry.boneMass, 100));
  }
  return out;
}

export function mapGarminVo2(json: any): WellnessBatchMetric[] {
  const out: WellnessBatchMetric[] = [];
  for (const row of Array.isArray(json) ? json : []) {
    const best = row?.generic && (num(row.generic.vo2MaxPreciseValue) ?? num(row.generic.vo2MaxValue)) !== undefined ? row.generic : row?.cycling;
    const value = best ? num(best.vo2MaxPreciseValue) ?? num(best.vo2MaxValue) : undefined;
    if (value !== undefined && isDate(best.calendarDate)) out.push({ metric: 'vo2max', date: best.calendarDate, value, app: APP });
  }
  return out;
}

/** JWT 의 exp(초) — 서명은 확인하지 않는다(토큰은 Garmin 에게 돌려줄 뿐이다). */
function jwtExpiry(token: string): number | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const exp = Number(JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch { return null; }
}
/** 그 계정 시간대의 오늘. 시간대를 모르면 서버 시간대를 쓴다. */
export function localToday(now: number, timeZone?: string): string {
  const format = (zone?: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
  if (timeZone) { try { return format(timeZone); } catch { /* 모르는 시간대 */ } }
  return format();
}

type Dataset = { key: string; chunk: number; recent: number; path: (from: string, to: string, start: number) => string; paged?: boolean };
/** 받는 묶음: 한 번 호출에 받을 수 있는 날 수(공식 상한 안), 매번 다시 읽는 최근 날 수. */
const DATASETS: Dataset[] = [
  { key: 'act', chunk: 60, recent: 7, paged: true, path: (from, to, start) => `/activitylist-service/activities/search/activities?start=${start}&limit=${PAGE}&startDate=${from}&endDate=${to}` },
  { key: 'day', chunk: 120, recent: 7, path: (from, to) => `/usersummary-service/v2/dailysummaries?startDate=${from}&endDate=${to}` },
  { key: 'sleep', chunk: 31, recent: 7, path: (from, to) => `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${from}&endDate=${to}` },
  { key: 'hrv', chunk: 28, recent: 7, path: (from, to) => `/hrv-service/hrv/daily/${from}/${to}` },
  { key: 'weight', chunk: 120, recent: 30, path: (from, to) => `/weight-service/weight/range/${from}/${to}?includeAll=true` },
  { key: 'vo2', chunk: 28, recent: 14, path: (from, to) => `/metrics-service/metrics/maxmet/daily/${from}/${to}` },
];

export const garminConnector: WellnessKeyConnector = {
  id: 'garmin',
  hosts: ['personal.connectapi.garmin.com'],
  validKey: key => key.length >= 16 && key.length <= 4096 && !/[\s\u0000-\u001f\u007f]/.test(key),
  async token(key, request, now) {
    const text = await request(`${API}${TOKEN_PATH}`, { method: 'POST', headers: { Authorization: `ApiKey ${key}` }, text: true });
    const token = typeof text === 'string' ? text.trim() : '';
    const expires = token && !/\s/.test(token) && token.split('.').length === 3 ? jwtExpiry(token) : null;
    if (!expires || expires <= now) throw new WellnessProviderError(502);
    return { access_token: token, expires_at: expires };
  },
  async identify(token: ProviderToken, request) {
    const settings = await request(`${API}/userprofile-service/userprofile/settings`, { headers: bearer(token.access_token) }).catch((error: unknown) => {
      if (error instanceof WellnessProviderError && (error.status === 401 || error.status === 403)) throw error;
      return null;
    });
    const name = typeof settings?.displayName === 'string' ? settings.displayName.slice(0, 80) : '';
    return { id: name, name, time_zone: typeof settings?.timeZone === 'string' ? settings.timeZone.slice(0, 64) : undefined };
  },
  async sync({ token, cursor, backfill_days, now, request, budget, deadline }) {
    const timeZone = typeof cursor.tz === 'string' ? cursor.tz : undefined;
    const today = localToday(now, timeZone);
    const oldest = addDays(today, -(backfill_days - 1));
    const workouts = new Map<string, WellnessBatchWorkout>(); const sleep = new Map<string, WellnessBatchSleep>(); const metrics: WellnessBatchMetric[] = [];
    let calls = 0; let halted = null as 'budget' | 'throttled' | null; let retryAfter = null as number | null;
    /** undefined = 멈췄다(이 구간은 끝나지 않았다), null = 이 구간에 데이터가 없다(400 · 404 · 204 포함). */
    const call = async (path: string): Promise<any> => {
      if (halted) return undefined;
      if (calls >= budget || Date.now() > deadline - 25_000) { halted = 'budget'; return undefined; }
      calls++;
      try { return await request(`${API}${path}`, { headers: bearer(token.access_token) }); }
      catch (error) {
        if (!(error instanceof WellnessProviderError) || error.status === 0 || error.status === 401 || error.status === 403 || error.status >= 500) throw error;
        if (error.status === 429) { halted = 'throttled'; retryAfter = error.retryAfterSeconds; return undefined; }
        return null;
      }
    };
    const collect = (key: string, json: any) => {
      if (key === 'act') for (const row of Array.isArray(json) ? json : []) { const w = mapGarminActivity(row); if (w) workouts.set(w.id, w); }
      if (key === 'day') for (const row of Array.isArray(json?.data) ? json.data : []) metrics.push(...mapGarminDay(row));
      if (key === 'sleep') for (const row of Array.isArray(json) ? json : []) for (const s of mapGarminSleep(row)) sleep.set(s.id, s);
      if (key === 'hrv') metrics.push(...mapGarminHrv(json));
      if (key === 'weight') metrics.push(...mapGarminWeight(json, timeZone));
      if (key === 'vo2') metrics.push(...mapGarminVo2(json));
    };
    /** 한 구간을 받는다. 끝까지 받았으면 true. */
    const fetchRange = async (dataset: Dataset, from: string, to: string): Promise<boolean> => {
      for (let start = 0; start <= PAGE * 20; start += PAGE) {
        const json = await call(dataset.path(from, to, start));
        if (json === undefined) return false;
        collect(dataset.key, json);
        if (!dataset.paged || !Array.isArray(json) || json.length < PAGE) return true;
      }
      return true;
    };
    const next: WellnessCursor = {};
    // 1) 최근 며칠은 매번 다시 읽는다 — 오늘 걸음 수, 늦게 올라온 운동, 고친 제목.
    for (const dataset of DATASETS) {
      const from = [addDays(today, -(dataset.recent - 1)), oldest].sort()[1];
      if (await fetchRange(dataset, from, today) && !isDate(cursor[`b_${dataset.key}`])) next[`b_${dataset.key}`] = from;
    }
    // 2) 처음 연결이면 남은 호출로 과거를 거슬러 받는다. 묶음마다 돌아가며 한 구간씩.
    const earliest = (key: string) => String(next[`b_${key}`] ?? cursor[`b_${key}`] ?? '');
    let progressed = true;
    while (!halted && progressed) {
      progressed = false;
      for (const dataset of DATASETS) {
        const covered = earliest(dataset.key);
        if (!isDate(covered) || covered <= oldest) continue;
        const to = addDays(covered, -1); const from = [addDays(to, -(dataset.chunk - 1)), oldest].sort()[1];
        if (!(await fetchRange(dataset, from, to))) break;
        next[`b_${dataset.key}`] = from; progressed = true;
      }
    }
    const done = DATASETS.every(dataset => { const covered = earliest(dataset.key); return isDate(covered) && covered <= oldest; });
    return {
      batch: { workouts: [...workouts.values()], sleep: [...sleep.values()], metrics },
      cursor: next, more: !done || halted === 'budget',
      ...(halted === 'throttled' ? { throttled: { retry_after_seconds: retryAfter } } : {}),
    };
  },
};
