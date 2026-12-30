/** 서버 `modules/auto-runs/auto-runs.service.ts` 의 보기와 같은 모양(docs/auto-runs.md). */

export type AutoRunKind = 'improve' | 'qa' | 'both';

/** 지금 시작하지 않는 까닭 — 문장은 `autoRuns.logic.ts` 가 만든다. */
export interface AutoSkip {
  code: string;
  until?: string;
  since?: string;
  host?: string;
  agent?: string;
  what?: string;
  title?: string;
  path?: string;
  branch?: string;
  count?: number;
  files?: string[];
  detail?: string;
}

export interface AutoRun {
  id: string;
  project_id: string;
  project_name: string;
  agent_id: string;
  agent_name: string;
  host_id: string;
  host_name: string;
  cli: string;
  kind: AutoRunKind | string;
  trigger: string;
  status: 'starting' | 'running' | 'waiting' | 'done' | 'failed' | 'stopped' | string;
  outcome: 'committed' | 'no_change' | 'blocked' | string | null;
  summary: string;
  decisions: string[];
  proposals: string[];
  error_code: string | null;
  error: string | null;
  session_path: string | null;
  resume_at: string | null;
  stopping: boolean;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface AutoAgent {
  id: string;
  name: string;
  host_id: string;
  host_name: string;
  host_online: boolean;
  cli: string;
  model: string;
  effort: string;
  credential_id: string | null;
  credential_name: string | null;
  max_concurrent: number;
  enabled: boolean;
  active: number;
  rest: { until: string; code: string; reason: string } | null;
}

export interface AutoCommit { at: string; sha: string; branch: string; host: string; exact: boolean }

export interface AutoManualResult { checking: boolean; run_id: string | null; skip: AutoSkip | null; error: string | null; at: string }

export interface AutoProject {
  project_id: string;
  name: string;
  auto_improve: boolean;
  auto_qa: boolean;
  min_interval_hours: number;
  own_interval_hours: number | null;
  last_commit: AutoCommit | null;
  last_run: AutoRun | null;
  running: AutoRun | null;
  skip: AutoSkip | null;
  checked_at: string | null;
  manual: AutoManualResult | null;
}

export interface AutoSettings {
  paused: boolean;
  paused_at: string | null;
  min_interval_hours: number;
  min_free_gb: number;
  digest_hour: number;
  digest_timezone: string;
}

export interface AutoOverview {
  settings: AutoSettings;
  checking: boolean;
  agents: AutoAgent[];
  projects: AutoProject[];
  runs: AutoRun[];
}

/** 프로젝트 화면의 자동 실행 탭. */
export interface AutoProjectDetail {
  settings: AutoSettings;
  /** 켜져 있는 에이전트 수. */
  agents: number;
  project: AutoProject;
  runs: AutoRun[];
}

export interface AutoAgentInput {
  name?: string;
  host_id?: string;
  cli?: string;
  model?: string;
  effort?: string;
  credential?: string;
  max_concurrent?: number;
  enabled?: boolean;
}
