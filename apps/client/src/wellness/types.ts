/**
 * Health workspace types (docs/wellness.md). Mirrors the `/api/wellness/*` responses — the server is the only
 * source of these shapes (apps/server/src/modules/wellness).
 */

export type RouteKind = 'key' | 'device' | 'push' | 'file';
export type DataKind = 'workouts' | 'activity' | 'sleep' | 'heart' | 'body';

export interface WellnessRoute {
  id: string;
  kind: RouteKind;
  name: string;
  available: boolean;
  data: DataKind[];
  /** New connections start open (true) or closed (false) to agents. */
  agent_default: boolean;
  needs?: 'android_app' | 'ios_app';
  key_url?: string;
  docs_url?: string;
}

export interface WellnessAppRoute { route: string; via?: string; partial?: boolean }
export interface WellnessApp { id: string; name: string; data: DataKind[]; routes: WellnessAppRoute[]; android: string[]; match: string[] }

export type ConnectionStatus = 'pending' | 'connected' | 'error' | 'disconnected';
/** Fixed codes the server stores instead of provider messages. */
export type ConnectionError = '' | 'key_rejected' | 'rate_limited' | 'provider_unavailable' | 'invalid_key' | 'failed';

export interface WellnessConnection {
  id: string;
  provider: string;
  kind: RouteKind;
  label: string;
  status: ConnectionStatus;
  /** Health Connect: the install id the Android app made, so a phone can find its own connection. Empty elsewhere. */
  device_id: string;
  ready: boolean;
  auto_sync: boolean;
  interval_minutes: number;
  agent_access: boolean;
  synced_at: string | null;
  next_sync_at: string | null;
  last_error: ConnectionError | string;
  last_result: { workouts: number; sleep: number; metrics: number; skipped: number } | null;
  revision: number;
  created_at: string;
  records: { workouts: number; sleep: number; metrics: number };
  latest_date: string | null;
  source_apps: string[];
}

export interface AppsResponse {
  routes: WellnessRoute[];
  apps: WellnessApp[];
  connections: WellnessConnection[];
  ingest_url: string;
  health_auto_export_url: string;
}

export interface SourceRef { connection_id: string; provider: string; source_app: string }
export interface ResolvedValue { value: number; at: string | null; date: string; sources: Array<SourceRef & { value: number }> }

export interface WellnessDay {
  date: string;
  steps: number | null; distance_m: number | null; active_kcal: number | null; total_kcal: number | null; active_minutes: number | null;
  resting_hr: number | null; hrv: number | null; weight: number | null; body_fat: number | null;
  sleep_seconds: number | null; sleep_score: number | null;
  workout_count: number; workout_seconds: number; workout_distance_m: number;
}

export interface WorkoutSource { id: string; connection_id: string; provider: string; source_app: string; source_url?: string }
export interface Workout {
  id: string;
  activity_type: string;
  raw_type: string;
  title: string;
  start_at: string;
  end_at: string;
  local_date: string;
  utc_offset_minutes: number | null;
  duration_seconds: number;
  moving_seconds: number | null;
  distance_m: number | null;
  calories_kcal: number | null;
  avg_hr: number | null;
  max_hr: number | null;
  elevation_gain_m: number | null;
  avg_speed_mps: number | null;
  avg_cadence: number | null;
  avg_power_w: number | null;
  steps: number | null;
  device: string;
  has_route: boolean;
  sources: WorkoutSource[];
  /** Detail only: encoded polyline (precision 5). */
  route?: string;
}

export interface SleepNight {
  id: string;
  local_date: string;
  start_at: string;
  end_at: string;
  utc_offset_minutes: number | null;
  duration_seconds: number;
  asleep_seconds: number;
  awake_seconds: number | null;
  light_seconds: number | null;
  deep_seconds: number | null;
  rem_seconds: number | null;
  score: number | null;
  avg_hr: number | null;
  avg_hrv: number | null;
  is_nap: boolean;
  sources: Array<{ id: string; connection_id: string; provider: string; source_app: string }>;
}

export interface Overview {
  date: string;
  metrics: Partial<Record<string, ResolvedValue>>;
  body: Partial<Record<string, ResolvedValue>>;
  sleep: SleepNight | null;
  workouts_today: Workout[];
  recent_workouts: Workout[];
  week: {
    days: WellnessDay[];
    steps_total: number;
    steps_average: number | null;
    sleep_average_seconds: number | null;
    workout_count: number;
    workout_seconds: number;
    workout_distance_m: number;
  };
  has_data: boolean;
}

export interface Trends { from: string; to: string; days: WellnessDay[] }
export interface WorkoutPage { workouts: Workout[]; next_before: string | null }
export interface IngestResult { ok: true; workouts: number; sleep: number; metrics: number; skipped: number }
