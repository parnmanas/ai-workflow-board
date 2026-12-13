import { BadRequestException } from '@nestjs/common';
import { BATCH_LIMITS, type WellnessBatch, type WellnessBatchMetric, type WellnessBatchSleep, type WellnessBatchWorkout, type WellnessMetricKey } from '../wellness.types';

/**
 * iPhone 앱 Health Auto Export 의 REST API 자동화가 보내는 JSON(`{ data: { metrics, workouts } }`)을 AWB 묶음으로
 * 바꾼다. Apple Health 에는 서버용 API 가 없어서 iPhone 에서 내보내 주는 앱이 유일한 자동 경로다.
 * 형식: https://help.healthyapps.dev/en/health-auto-export/export-format (2026-12 확인).
 *
 * - 자동화 하나가 한 종류(지표 또는 운동)만 보낸다. 날짜는 `2026-12-13 06:10:00 +0900` 형식이다.
 * - 같은 기간을 다시 보내도 된다: 지표는 시각 + 출처, 운동은 id 로 한 행만 남는다. 쌓이는 지표(걸음 등)는 받은 행을
 *   그대로 두고 읽을 때 출처별로 더하므로, 시간 단위로 나뉘어 와도 하루 합이 맞는다.
 * - 단위는 지표의 `units` 를 읽어 바꾼다(앱의 단위 설정에 따라 lb · mi · kJ 로 온다). 모르는 단위의 값은 버린다.
 */
const lower = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const finite = (value: unknown): number | undefined => { const n = typeof value === 'string' && value.trim() ? Number(value) : value; return typeof n === 'number' && Number.isFinite(n) ? n : undefined; };
/** `{qty, units}` 또는 숫자. */
const qtyOf = (value: unknown): number | undefined => (value && typeof value === 'object' ? finite((value as any).qty) : finite(value));
const unitsOf = (value: unknown, fallback = ''): string => (value && typeof value === 'object' && typeof (value as any).units === 'string' ? lower((value as any).units) : fallback);

const ENERGY: Record<string, number> = { kcal: 1, cal: 1, kilocalories: 1, kj: 1 / 4.184 };
const DISTANCE: Record<string, number> = { m: 1, km: 1000, mi: 1609.344, ft: 0.3048, yd: 0.9144 };
const MASS: Record<string, number> = { kg: 1, lb: 0.45359237, lbs: 0.45359237, g: 0.001, st: 6.35029318 };
const VOLUME: Record<string, number> = { ml: 1, l: 1000, fl_oz_us: 29.5735, 'fl oz': 29.5735, fl_oz: 29.5735, floz: 29.5735, cup_us: 236.588, cup: 236.588 };
const MINUTES: Record<string, number> = { min: 1, '': 1, hr: 60, h: 60, s: 1 / 60 };
const SPEED: Record<string, number> = { 'm/s': 1, 'km/hr': 1 / 3.6, 'km/h': 1 / 3.6, kph: 1 / 3.6, 'mi/hr': 0.44704, 'mi/h': 0.44704, mph: 0.44704 };
type Convert = (value: number, units: string) => number | undefined;
const scale = (table: Record<string, number>): Convert => (value, units) => (Object.hasOwn(table, units) ? value * table[units] : undefined);
const same: Convert = value => value;
/** Apple 의 퍼센트는 0~1 비율이다. 앱이 % 로 바꿔 보내는 경우도 받는다. */
const percent: Convert = value => (value > 0 && value <= 1 ? value * 100 : value);
const celsius: Convert = (value, units) => (['degc', '°c', 'c', ''].includes(units) ? value : ['degf', '°f', 'f'].includes(units) ? (value - 32) * 5 / 9 : undefined);
const mmolPerL: Convert = (value, units) => (units === 'mmol/l' || units === 'mmol<180.1558800000541>/l' ? value : units === 'mg/dl' ? value / 18.016 : undefined);

/** Health Auto Export 지표 이름(앱 서버 예제의 MetricName) → AWB 지표. */
const METRICS: Record<string, { metric: WellnessMetricKey; convert: Convert }> = {
  step_count: { metric: 'steps', convert: same },
  walking_running_distance: { metric: 'distance', convert: scale(DISTANCE) },
  active_energy: { metric: 'active_kcal', convert: scale(ENERGY) },
  flights_climbed: { metric: 'floors', convert: same },
  apple_exercise_time: { metric: 'active_minutes', convert: scale(MINUTES) },
  resting_heart_rate: { metric: 'resting_hr', convert: same },
  heart_rate_variability: { metric: 'hrv', convert: same },
  vo2max: { metric: 'vo2max', convert: same },
  weight_body_mass: { metric: 'weight', convert: scale(MASS) },
  lean_body_mass: { metric: 'lean_mass', convert: scale(MASS) },
  body_fat_percentage: { metric: 'body_fat', convert: percent },
  body_mass_index: { metric: 'bmi', convert: same },
  blood_oxygen_saturation: { metric: 'spo2', convert: percent },
  respiratory_rate: { metric: 'respiratory_rate', convert: same },
  body_temperature: { metric: 'body_temp', convert: celsius },
  blood_glucose: { metric: 'blood_glucose', convert: mmolPerL },
  dietary_water: { metric: 'water', convert: scale(VOLUME) },
  dietary_energy: { metric: 'energy_intake', convert: scale(ENERGY) },
};
/** Apple 수면 단계 이름 → WellnessService 의 단계 이름. */
const STAGES: Record<string, string> = { core: 'core', deep: 'deep', rem: 'rem', awake: 'awake', asleep: 'asleep', 'in bed': 'in_bed', inbed: 'in_bed', unspecified: 'unspecified' };
/**
 * 기록의 출처 이름. 앱이 여러 기기를 합쳐 한 값으로 보낸 경우('Apple Watch|iPhone' — HealthKit 이 이미 중복을 뺐다)는
 * 기기 하나가 아니라 Apple Health 로 둔다(빈 값 → 경로 기본 앱).
 */
const sourceName = (value: unknown): string => {
  const name = typeof value === 'string' ? value : value && typeof value === 'object' && typeof (value as any).name === 'string' ? (value as any).name : '';
  return name.includes('|') ? '' : name;
};

/** 지표 하나의 행들을 옮긴다. 돌려주는 값은 버린 행 수. */
function metricRows(entry: any, out: { metrics: WellnessBatchMetric[]; sleep: WellnessBatchSleep[] }): number {
  const name = lower(entry?.name); const rows: any[] = Array.isArray(entry?.data) ? entry.data : [];
  if (name === 'sleep_analysis') return sleepRows(rows, unitsOf(entry, 'hr'), out.sleep);
  if (name === 'blood_pressure') {
    let skipped = 0;
    for (const row of rows) {
      const at = row?.date ?? row?.start; const app = sourceName(row?.source);
      const systolic = finite(row?.systolic); const diastolic = finite(row?.diastolic);
      if (!at || systolic === undefined || diastolic === undefined) { skipped++; continue; }
      out.metrics.push({ metric: 'bp_systolic', at, value: systolic, app }, { metric: 'bp_diastolic', at, value: diastolic, app });
    }
    return skipped;
  }
  const spec = METRICS[name];
  // 심박 같은 연속 측정과 모르는 지표는 받지 않는다(운동 · 안정 심박 · HRV 로 충분하다).
  if (!spec) return rows.length;
  const units = lower(entry?.units);
  let skipped = 0;
  for (const row of rows) {
    const raw = finite(row?.qty); const value = raw === undefined ? undefined : spec.convert(raw, units);
    if (value === undefined || !row?.date) { skipped++; continue; }
    out.metrics.push({ metric: spec.metric, at: row.date, value, app: sourceName(row.source) });
  }
  return skipped;
}

/** 수면: 요약 행(하룻밤 한 줄)과 단계 구간 행(요약 끔)을 모두 받는다. 단계 구간은 출처별로 이어 붙여 한 밤으로 만든다. */
function sleepRows(rows: any[], units: string, out: WellnessBatchSleep[]): number {
  const toSeconds = (value: unknown) => { const n = finite(value); const factor = units === 'min' ? 60 : units === 's' ? 1 : 3600; return n === undefined || n < 0 ? undefined : Math.round(n * factor); };
  const segments = new Map<string, Array<{ start: number; end: number; startText: string; endText: string; stage: string }>>();
  let skipped = 0;
  for (const row of rows) {
    const app = sourceName(row?.source);
    if (row && typeof row.value === 'string') {
      const startText = row.startDate ?? row.start; const endText = row.endDate ?? row.end;
      const start = Date.parse(String(startText || '').replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T').replace(/ ([+-]\d{2}):?(\d{2})$/, '$1:$2'));
      const end = Date.parse(String(endText || '').replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T').replace(/ ([+-]\d{2}):?(\d{2})$/, '$1:$2'));
      const stage = STAGES[lower(row.value)];
      if (!stage || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) { skipped++; continue; }
      const list = segments.get(app) || []; list.push({ start, end, startText, endText, stage }); segments.set(app, list);
      continue;
    }
    const start = row?.sleepStart ?? row?.inBedStart; const end = row?.sleepEnd ?? row?.inBedEnd;
    if (!start || !end) { skipped++; continue; }
    const core = toSeconds(row.core); const deep = toSeconds(row.deep); const rem = toSeconds(row.rem); const awake = toSeconds(row.awake);
    const total = toSeconds(row.totalSleep) ?? ((toSeconds(row.asleep) || 0) + (core || 0) + (deep || 0) + (rem || 0) || undefined);
    out.push({ id: `sleep:${start}:${app}`, app, start, end, asleep_s: total, light_s: core, deep_s: deep, rem_s: rem, awake_s: awake });
  }
  for (const [app, list] of segments) {
    list.sort((a, b) => a.start - b.start);
    let night: typeof list = [];
    const flush = () => {
      if (!night.length) return;
      const first = night[0]; const last = night.reduce((a, b) => (b.end > a.end ? b : a));
      out.push({ id: `sleep:${first.startText}:${app}`, app, start: first.startText, end: last.endText, stages: night.map(s => ({ stage: s.stage, start: s.startText, end: s.endText })) });
      night = [];
    };
    for (const segment of list) {
      // 한 시간 넘게 비면 다른 잠(낮잠 등)이다.
      if (night.length && segment.start - Math.max(...night.map(s => s.end)) > 3_600_000) flush();
      night.push(segment);
    }
    flush();
  }
  return skipped;
}

function workout(w: any): WellnessBatchWorkout | null {
  if (!w || typeof w !== 'object' || !w.start) return null;
  const energy = (value: unknown) => { const n = qtyOf(value); return n === undefined ? undefined : scale(ENERGY)(n, unitsOf(value, 'kcal')); };
  const distance = (value: unknown) => { const n = qtyOf(value); return n === undefined ? undefined : scale(DISTANCE)(n, unitsOf(value, 'km')); };
  const series: any[] = Array.isArray(w.heartRateData) ? w.heartRateData : [];
  const seriesAvg = series.map(p => finite(p?.Avg ?? p?.qty)).filter((n): n is number => n !== undefined);
  const seriesMax = series.map(p => finite(p?.Max ?? p?.qty)).filter((n): n is number => n !== undefined);
  const steps = Array.isArray(w.stepCount) ? w.stepCount.reduce((sum: number, p: any) => sum + (finite(p?.qty) || 0), 0) || undefined : qtyOf(w.stepCount);
  const speed = qtyOf(w.avgSpeed) ?? qtyOf(w.speed); const elevation = qtyOf(w.elevationUp);
  const route = Array.isArray(w.route) ? w.route.slice(0, 200_000).map((p: any) => [finite(p?.latitude ?? p?.lat), finite(p?.longitude ?? p?.lon)]).filter((p: any[]) => p[0] !== undefined && p[1] !== undefined) : undefined;
  return {
    id: String(w.id || `${w.name || 'workout'}:${w.start}`).slice(0, 200), app: sourceName(w.source), type: typeof w.name === 'string' ? w.name : '', title: typeof w.name === 'string' ? w.name : '',
    start: w.start, end: w.end, duration_s: finite(w.duration),
    distance_m: distance(w.distance),
    calories_kcal: energy(w.activeEnergyBurned) ?? (Array.isArray(w.activeEnergy) ? undefined : energy(w.activeEnergy)) ?? energy(w.totalEnergy),
    avg_hr: qtyOf(w.heartRate?.avg) ?? qtyOf(w.avgHeartRate) ?? (seriesAvg.length ? seriesAvg.reduce((a, b) => a + b, 0) / seriesAvg.length : undefined),
    max_hr: qtyOf(w.heartRate?.max) ?? qtyOf(w.maxHeartRate) ?? (seriesMax.length ? Math.max(...seriesMax) : undefined),
    elevation_gain_m: elevation === undefined ? undefined : scale(DISTANCE)(elevation, unitsOf(w.elevationUp, 'm')),
    avg_speed_mps: speed === undefined ? undefined : scale(SPEED)(speed, unitsOf(w.avgSpeed ?? w.speed, 'km/hr')),
    avg_cadence: qtyOf(w.stepCadence), steps,
    route: route && route.length > 1 ? route as Array<[number, number]> : undefined,
  };
}

/** 한 요청을 묶음 한도에 맞춰 여러 묶음으로 나눈다. */
export function healthAutoExportBatches(payload: unknown): WellnessBatch[] {
  const data = payload && typeof payload === 'object' ? (payload as any).data : null;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BadRequestException('Health Auto Export 의 JSON 형식이 아닙니다(data 가 없습니다).');
  const out = { metrics: [] as WellnessBatchMetric[], sleep: [] as WellnessBatchSleep[] };
  for (const entry of Array.isArray(data.metrics) ? data.metrics : []) metricRows(entry, out);
  const workouts = (Array.isArray(data.workouts) ? data.workouts : []).map(workout).filter((w: WellnessBatchWorkout | null): w is WellnessBatchWorkout => !!w);
  const batches: WellnessBatch[] = [];
  for (let i = 0; i < workouts.length; i += BATCH_LIMITS.workouts) batches.push({ workouts: workouts.slice(i, i + BATCH_LIMITS.workouts) });
  for (let i = 0; i < out.sleep.length; i += BATCH_LIMITS.sleep) batches.push({ sleep: out.sleep.slice(i, i + BATCH_LIMITS.sleep) });
  for (let i = 0; i < out.metrics.length; i += BATCH_LIMITS.metrics) batches.push({ metrics: out.metrics.slice(i, i + BATCH_LIMITS.metrics) });
  return batches;
}
