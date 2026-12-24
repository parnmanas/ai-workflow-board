/** Rates use fractions. No denominator means null, never zero. */
export interface PlayRate {
  count: number; n: number; rate: number | null; low: number | null; high: number | null; small: boolean;
}
export interface PlayRetentionPoint extends PlayRate {
  day: number; pending: number; rolling: PlayRate;
}
export interface PlayCohort {
  day: string; installs: number; points: PlayRetentionPoint[];
}
export interface PlayRank { name: string; count: number }
export interface PlayDistribution { edges_ms: number[]; buckets: number[] }
export interface PlaySectionStats {
  section_id: string; titles: Record<string, string>; lane: string; sort_order: number; expect_seconds: number | null;
  source: string; visits: number; installs: number; revisits: number; active_ms_sum: number;
  median_active_ms: number | null; p90_active_ms: number | null; length: PlayDistribution;
  reach: PlayRate; completion: PlayRate; outcomes: PlayRank[]; fails: number; fail_causes: PlayRank[];
  stuck: PlayRate; stuck_threshold_ms: number; last_steps: PlayRank[]; lost_steps: PlayRank[]; lost_causes: PlayRank[];
  /** First-ever arrivals in range, stopped there on the arrival day, then churn among resolved stops. */
  first_reaches: number; stopped: PlayRate; churn: PlayRate; pending: number; returned_1d: number; returned_7d: number;
  abnormal_stops: number; end_reasons: PlayRank[]; low_fps: PlayRate;
  /** D1 by first-session reach, only confirmed cohorts in both groups. */
  reached_d1: PlayRate; missed_d1: PlayRate; first_15m: PlayRate;
  versions: { version: string; visits: number; completion: PlayRate; median_active_ms: number | null }[];
}
export interface PlayPerformanceRow {
  name: string; sessions: number; installs: number; median_active_ms: number | null;
  hitches: number | null; median_fps: number | null; low_fps: PlayRate; abnormal: PlayRate; d1: PlayRate;
}
export interface PlayInsight {
  rule: 'churn' | 'fail' | 'stuck' | 'duration' | 'early' | 'abnormal' | 'regression' | 'fps' | 'd1';
  section: string | null; n: number; score: number; text: string;
  /** Fractions except fail (per visit) and duration (ms). */
  params: { value: number; baseline: number; version?: string; previous?: string; cause?: string };
}
export interface PlayAnalysis {
  from: string; to: string; as_of: string; churn_days: number; installs: number; new_installs: number;
  catalog_size: number; dropped: number; partial: boolean; event_sessions: number;
  sections: PlaySectionStats[]; retention: PlayRetentionPoint[]; cohorts: PlayCohort[];
  insights: PlayInsight[]; early_exit: PlayRate; first_steps: PlayRank[]; gaps: PlayDistribution;
  performance: { os: PlayPerformanceRow[]; gpu: PlayPerformanceRow[]; screen: PlayPerformanceRow[]; fps: PlayPerformanceRow[] };
  versions: PlayPerformanceRow[];
}
