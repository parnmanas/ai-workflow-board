import type { PlayRate } from './analysis.types';

/** Play analytics REST shapes (docs/play-analytics.md "화면"). Lengths are milliseconds; days are players' local days. */

export interface PlayAppRow {
  id: string;
  account_id: string;
  app_key: string;
  name: string;
  project_id: string | null;
  project_name: string | null;
  client_kind: string;
  enabled: boolean;
  consent_mode: string;
  privacy_contact: string;
  catalog_at: string | null;
  last_event_at: string | null;
  keys: { client: number; server: number };
  retention?: { from: string; to: string; computed_at: string; d1: PlayRate; d7: PlayRate } | null;
  week: { from: string; to: string; sessions: number; active_installs: number; new_installs: number; active_ms_sum: number; all_sessions: number };
}

export interface PlayFilters { versions: string[]; channels: string[]; actors: string[]; os: string[]; internal: 'exclude' | 'include' | 'only' }
export interface PlayFacet { value: string; sessions: number }
export interface PlayFacets { versions: PlayFacet[]; channels: PlayFacet[]; actors: PlayFacet[]; os: PlayFacet[]; internal_sessions: number; sessions: number }
export type PlayAppInfo = Omit<PlayAppRow, 'project_name' | 'keys' | 'retention' | 'week'> & {
  daily_event_cap: number; store_country: boolean; churn_days: number; raw_retention_days: number; detail_retention_days: number;
};

export interface PlayDay { day: string; sessions: number; active_installs: number; new_installs: number; active_ms_sum: number }

export interface PlayOverview {
  app: PlayAppInfo;
  from: string; to: string; filters: PlayFilters; facets: PlayFacets;
  totals: {
    sessions: number; active_installs: number; new_installs: number; active_ms_sum: number; dur_ms_sum: number;
    median_active_ms: number | null; p90_active_ms: number | null; active_ms_per_install: number | null;
    abnormal_sessions: number; abnormal_rate: number | null; end_reasons: Record<string, number>;
  };
  days: PlayDay[];
}

export interface PlaySessionRow {
  session_id: string; install: string; n: number; started_at: string; ended_at: string | null; local_day: string; tz_min: number;
  dur_ms: number; active_ms: number; idle_ms: number; bg_ms: number; pause_ms: number;
  end_reason: string; end_synthetic: boolean; version: string; channel: string; actor_kind: string; internal: boolean;
  client: string; os: string; events: number; fails: number; end_main: string | null; end_place: string | null;
}

export interface PlaySessions {
  app: PlayAppInfo;
  from: string; to: string; filters: PlayFilters; facets: PlayFacets;
  totals: {
    sessions: number; active_ms_sum: number; dur_ms_sum: number; median_active_ms: number | null; p90_active_ms: number | null;
    end_reasons: Record<string, number>; abnormal_sessions: number;
  };
  length: { edges_ms: number[]; buckets: number[] };
  per_install: { installs: number; median_sessions: number | null; one: number; two: number; three_to_five: number; six_or_more: number };
  list: PlaySessionRow[];
  next_before: string | null;
}

export interface PlayVisit {
  visit: string; section_id: string; lane: string; via: string; source: string;
  enter_ms: number; exit_ms: number | null; active_ms: number; dur_ms: number; outcome: string; closed_by: string; fails: number;
}

export interface PlaySessionDetail {
  session: PlaySessionRow & {
    commit_sha: string; build_number: number | null; engine: string; config: string; os_ver: string; arch: string; device: string; gpu: string;
    screen: string; browser: string; locale: string; tags: string[]; consent: string; sdk: string; fps_avg: number | null; fps_p05: number | null; has_start: boolean;
  };
  visits: PlayVisit[];
}
