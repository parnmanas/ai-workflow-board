/**
 * Health(docs/wellness.md) — 모든 연결 경로가 공통으로 쓰는 정규화 형식.
 *
 * 어댑터(Garmin 개인 API, Health Connect 브리지, Apple Health 브리지, 파일)는 받은 데이터를 `WellnessBatch`
 * 로 바꾸기만 하고, 검증 · 중복 제거 · 저장은 WellnessService.ingest() 한 곳에서 한다.
 */

/** 정규화한 운동 종류. 공급자 원래 값은 raw_type 에 그대로 둔다. */
export const ACTIVITY_TYPES = [
  'run', 'walk', 'hike', 'ride', 'swim', 'strength', 'hiit', 'yoga', 'rowing', 'elliptical', 'stairs',
  'snow', 'paddle', 'dive', 'climb', 'golf', 'racket', 'team', 'dance', 'martial_arts', 'skate', 'other',
] as const;
export type ActivityType = typeof ACTIVITY_TYPES[number];

/**
 * 지표 표. mode=sum 은 하루 동안 쌓이는 값(여러 앱이 같은 날을 보고하면 가장 큰 값을 쓴다),
 * mode=measure 는 측정값(가장 최근 측정을 쓴다). 단위는 지표마다 하나다.
 */
export const WELLNESS_METRICS = {
  steps: { unit: 'count', mode: 'sum', min: 0, max: 200_000 },
  distance: { unit: 'm', mode: 'sum', min: 0, max: 500_000 },
  active_kcal: { unit: 'kcal', mode: 'sum', min: 0, max: 20_000 },
  total_kcal: { unit: 'kcal', mode: 'sum', min: 0, max: 30_000 },
  floors: { unit: 'count', mode: 'sum', min: 0, max: 2_000 },
  active_minutes: { unit: 'min', mode: 'sum', min: 0, max: 1_440 },
  resting_hr: { unit: 'bpm', mode: 'measure', min: 20, max: 200 },
  avg_hr: { unit: 'bpm', mode: 'measure', min: 20, max: 250 },
  min_hr: { unit: 'bpm', mode: 'measure', min: 20, max: 250 },
  max_hr: { unit: 'bpm', mode: 'measure', min: 20, max: 260 },
  hrv: { unit: 'ms', mode: 'measure', min: 1, max: 400 },
  spo2: { unit: '%', mode: 'measure', min: 50, max: 100 },
  respiratory_rate: { unit: 'brpm', mode: 'measure', min: 3, max: 80 },
  vo2max: { unit: 'ml/kg/min', mode: 'measure', min: 5, max: 110 },
  body_temp: { unit: '°C', mode: 'measure', min: 30, max: 45 },
  weight: { unit: 'kg', mode: 'measure', min: 1, max: 500 },
  body_fat: { unit: '%', mode: 'measure', min: 1, max: 80 },
  lean_mass: { unit: 'kg', mode: 'measure', min: 1, max: 400 },
  muscle_mass: { unit: 'kg', mode: 'measure', min: 1, max: 400 },
  bone_mass: { unit: 'kg', mode: 'measure', min: 0.1, max: 30 },
  bmi: { unit: 'kg/m²', mode: 'measure', min: 5, max: 100 },
  bp_systolic: { unit: 'mmHg', mode: 'measure', min: 40, max: 300 },
  bp_diastolic: { unit: 'mmHg', mode: 'measure', min: 20, max: 200 },
  blood_glucose: { unit: 'mmol/L', mode: 'measure', min: 0.5, max: 50 },
  readiness: { unit: 'score', mode: 'measure', min: 0, max: 100 },
  stress: { unit: 'score', mode: 'measure', min: 0, max: 100 },
  sleep_score: { unit: 'score', mode: 'measure', min: 0, max: 100 },
  water: { unit: 'ml', mode: 'sum', min: 0, max: 20_000 },
  energy_intake: { unit: 'kcal', mode: 'sum', min: 0, max: 20_000 },
} as const satisfies Record<string, { unit: string; mode: 'sum' | 'measure'; min: number; max: number }>;
export type WellnessMetricKey = keyof typeof WELLNESS_METRICS;
export const isMetricKey = (value: unknown): value is WellnessMetricKey => typeof value === 'string' && Object.hasOwn(WELLNESS_METRICS, value);

/** 어댑터와 기기 브리지가 보내는 한 묶음. 시각은 오프셋이 붙은 ISO 8601 을 권장한다. */
export interface WellnessBatch {
  /** 시각 문자열에 오프셋이 없을 때 쓰는 기기 현지 오프셋(분). */
  utc_offset_minutes?: number | null;
  workouts?: WellnessBatchWorkout[];
  sleep?: WellnessBatchSleep[];
  metrics?: WellnessBatchMetric[];
}
export interface WellnessBatchWorkout {
  id: string;
  /** 기록한 앱: 카탈로그 앱 id, Android 패키지 이름, 또는 Apple Health 의 출처 이름. */
  app?: string;
  type?: string;
  /** 이미 정규화한 종류. 없으면 type 에서 추정한다. */
  activity_type?: ActivityType;
  title?: string;
  start: string | number;
  end?: string | number;
  utc_offset_minutes?: number | null;
  duration_s?: number;
  moving_s?: number;
  distance_m?: number;
  calories_kcal?: number;
  avg_hr?: number;
  max_hr?: number;
  elevation_gain_m?: number;
  avg_speed_mps?: number;
  avg_cadence?: number;
  avg_power_w?: number;
  steps?: number;
  device?: string;
  /** 어댑터만 채운다 — 기기 브리지가 보낸 값은 버린다. */
  source_url?: string;
  /** [위도, 경도] 목록 또는 encoded polyline. */
  route?: Array<[number, number]> | string;
}
export interface WellnessBatchSleep {
  id: string;
  app?: string;
  start: string | number;
  end: string | number;
  utc_offset_minutes?: number | null;
  asleep_s?: number;
  awake_s?: number;
  light_s?: number;
  deep_s?: number;
  rem_s?: number;
  score?: number;
  avg_hr?: number;
  avg_hrv?: number;
  nap?: boolean;
  /** 단계 구간. 합계 필드가 없으면 여기서 계산한다. */
  stages?: Array<{ stage: string; start: string | number; end: string | number }>;
}
export interface WellnessBatchMetric {
  /** 측정 한 건의 원본 id. 하루 합계는 생략한다(지표 + 날짜 + 앱이 열쇠). */
  id?: string;
  app?: string;
  metric: string;
  /** 하루 합계의 현지 날짜(YYYY-MM-DD). */
  date?: string;
  /** 측정 시각. date 대신 주면 측정 한 건으로 저장한다. */
  at?: string | number;
  utc_offset_minutes?: number | null;
  value: number;
}

export const BATCH_LIMITS = { workouts: 2_000, sleep: 2_000, metrics: 20_000 } as const;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 현지 날짜 계산: UTC 시각에 오프셋을 더한 날짜. */
export function localDateOf(ms: number, offsetMinutes: number | null | undefined): string {
  return new Date(ms + (offsetMinutes || 0) * 60_000).toISOString().slice(0, 10);
}
export function addDays(date: string, days: number): string {
  const ms = Date.parse(`${date}T00:00:00Z`);
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}
export function isDate(value: unknown): value is string {
  return typeof value === 'string' && DATE_RE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && addDays(value, 0) === value;
}

const OFFSET_RE = /(?:\s?)(Z|[+-]\d{2}(?::?\d{2})?)$/i;
/**
 * 시각 하나를 UTC ISO 와 현지 오프셋으로 푼다. 받는 형식: 오프셋이 붙은 ISO 8601, `Z`, epoch 밀리초,
 * 그리고 Health Auto Export 의 `2026-12-13 06:10:00 +0900`. 2000년 이전이나 하루 넘게 앞선 시각은 버린다.
 */
export function parseInstant(value: unknown, explicitOffset?: number | null, fallbackOffset?: number | null): { iso: string; ms: number; offset: number | null } | null {
  let ms: number; let offset: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // 10자리는 초, 13자리는 밀리초.
    ms = value < 1e11 ? value * 1000 : value;
  } else if (typeof value === 'string' && value.length >= 10 && value.length <= 40) {
    let text = value.trim();
    const match = text.match(OFFSET_RE);
    if (match && /^\d{4}-\d{2}-\d{2}[T ]/.test(text)) {
      const raw = match[1].toUpperCase();
      text = text.slice(0, text.length - match[0].length).replace(' ', 'T');
      if (raw === 'Z') { text += 'Z'; }
      else {
        const sign = raw[0] === '-' ? -1 : 1; const digits = raw.slice(1).replace(':', '');
        const hours = Number(digits.slice(0, 2)); const minutes = Number(digits.slice(2, 4) || '0');
        if (hours > 14 || minutes > 59) return null;
        offset = sign * (hours * 60 + minutes);
        text += `${raw[0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || '00'}`;
      }
      ms = Date.parse(text);
    } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)) {
      // 오프셋 없는 현지 시각: 알려진 오프셋으로 UTC 로 옮긴다.
      const local = explicitOffset ?? fallbackOffset;
      ms = Date.parse(`${text.replace(' ', 'T')}Z`) - (local || 0) * 60_000;
      offset = local ?? null;
    } else return null;
  } else return null;
  if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0, 1) || ms > Date.now() + 86_400_000) return null;
  if (typeof explicitOffset === 'number' && Number.isFinite(explicitOffset) && Math.abs(explicitOffset) <= 14 * 60) offset = Math.round(explicitOffset);
  else if (offset === null && typeof fallbackOffset === 'number' && Number.isFinite(fallbackOffset) && Math.abs(fallbackOffset) <= 14 * 60) offset = Math.round(fallbackOffset);
  return { iso: new Date(ms).toISOString(), ms, offset };
}

/** 범위 안의 유한한 수만 통과시킨다. 밖이면 null — 한 필드가 이상하다고 기록 전체를 버리지 않는다. */
export function numberIn(value: unknown, min: number, max: number): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max ? n : null;
}
export const cleanText = (value: unknown, max: number): string =>
  // eslint-disable-next-line no-control-regex
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';

const TYPE_RULES: Array<[RegExp, ActivityType]> = [
  [/treadmill|trail.?run|virtual.?run|\brun|jog/, 'run'],
  [/hik|trek|backpack/, 'hike'],
  [/wheelchair|\bwalk/, 'walk'],
  [/bik|cycl|\bride|spin|velo|handcycle/, 'ride'],
  [/swim/, 'swim'],
  [/weight|strength|crossfit|calisthenic|functional|core.?training|gymnastic/, 'strength'],
  [/hiit|interval|boot.?camp|circuit/, 'hiit'],
  [/yoga|pilates|stretch|flexib|barre|mind.?and.?body|breath|meditat|cool.?down/, 'yoga'],
  [/row|ergometer/, 'rowing'],
  [/elliptical|cross.?trainer/, 'elliptical'],
  [/stair|step.?train|floor.?climb/, 'stairs'],
  [/ski|snowboard|snowshoe|snow.?sport/, 'snow'],
  [/kayak|canoe|paddl|surf|sail|kite|wind.?surf|water.?sport|raft/, 'paddle'],
  [/div(e|ing)|snorkel|apnea/, 'dive'],
  [/climb|boulder/, 'climb'],
  [/golf/, 'golf'],
  [/tennis|badminton|squash|racquet|racket|pickle|padel|table.?tennis/, 'racket'],
  [/soccer|football|basket|volley|base.?ball|soft.?ball|hockey|rugby|cricket|handball|lacrosse|frisbee|water.?polo/, 'team'],
  [/danc|zumba/, 'dance'],
  [/box|martial|karate|judo|taekwondo|wrestl|fenc|kick/, 'martial_arts'],
  [/skat/, 'skate'],
];
/** 공급자마다 다른 종류 이름(`trail_running`, `EXERCISE_SESSION_TYPE_BIKING`, `HKWorkoutActivityTypeYoga` …)을 정규화한다. */
export function activityTypeOf(raw: unknown): ActivityType {
  if (typeof raw !== 'string' || !raw) return 'other';
  if ((ACTIVITY_TYPES as readonly string[]).includes(raw)) return raw as ActivityType;
  const text = raw.replace(/^HKWorkoutActivityType|^EXERCISE_SESSION_TYPE_|^EXERCISE_TYPE_/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
  // 'e-bike ride', 'ebike' 같은 표기는 자전거다.
  if (/e.?bike|mountain.?bike|gravel/.test(text)) return 'ride';
  for (const [pattern, type] of TYPE_RULES) if (pattern.test(text)) return type;
  return 'other';
}

/** encoded polyline(정밀도 5). */
export function encodePolyline(points: Array<[number, number]>): string {
  let out = ''; let prevLat = 0; let prevLng = 0;
  const part = (delta: number) => {
    let v = delta < 0 ? ~(delta << 1) : delta << 1; let s = '';
    while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>>= 5; }
    return s + String.fromCharCode(v + 63);
  };
  for (const [lat, lng] of points) {
    const a = Math.round(lat * 1e5); const b = Math.round(lng * 1e5);
    out += part(a - prevLat) + part(b - prevLng); prevLat = a; prevLng = b;
  }
  return out;
}
export function decodePolyline(text: string, limit = 20_000): Array<[number, number]> {
  const points: Array<[number, number]> = []; let index = 0; let lat = 0; let lng = 0;
  const next = (): number | null => {
    let result = 0; let shift = 0; let byte: number;
    do {
      if (index >= text.length || shift > 30) return null;
      byte = text.charCodeAt(index++) - 63;
      if (byte < 0 || byte > 63) return null;
      result |= (byte & 0x1f) << shift; shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < text.length && points.length < limit) {
    const a = next(); const b = a === null ? null : next();
    if (a === null || b === null) return [];
    lat += a; lng += b;
    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}
/** 경로를 윤곽용으로 줄인다: 유효 좌표만 남기고 고르게 솎아 최대 `max` 점. */
export function routeOutline(route: unknown, max = 400): string {
  let points: Array<[number, number]> = [];
  if (typeof route === 'string') points = route.length <= 200_000 ? decodePolyline(route) : [];
  else if (Array.isArray(route)) {
    for (const p of route.slice(0, 200_000)) {
      if (Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number') points.push([p[0], p[1]]);
    }
  }
  points = points.filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0));
  if (points.length < 2) return '';
  if (points.length > max) {
    const step = (points.length - 1) / (max - 1);
    points = Array.from({ length: max }, (_, i) => points[Math.round(i * step)]);
  }
  return encodePolyline(points);
}
