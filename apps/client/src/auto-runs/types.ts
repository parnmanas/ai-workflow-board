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
  /** '' = CLI 의 기본값, null = 모델을 적기 전의 기록. */
  model: string | null;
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
  /** 이어질 때가 됐지만, 그 호스트에서 다른 자동 실행이 끝나기를 기다린다. 프로젝트의 `running` 에만 있다. */
  waits_for_host?: boolean;
  stopping: boolean;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface AutoAgent {
  id: string;
  /** 따르는 Agent 템플릿 — 이름 · 호스트 · CLI · 모델 · effort 는 그 템플릿의 것이다. null = 직접 설정했다. */
  template_id: string | null;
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
  /** 일을 맡는다 — 켜져 있고, 공통 에이전트이거나 이 에이전트를 고른 프로젝트가 있다. */
  enabled: boolean;
  /** 공통 에이전트다 — 에이전트를 따로 고르지 않은 모든 프로젝트를 맡는다. */
  common: boolean;
  /** 이 에이전트를 따로 고른 프로젝트. */
  projects: Array<{ id: string; name: string }>;
  active: number;
  /** 그 가운데 기다리는 실행 수. */
  waiting: number;
  rest: { until: string; code: string; reason: string } | null;
  /** 지금 이 호스트와 CLI 로는 일을 맡길 수 없는 까닭 — 문장은 `problemText` 가 만든다. */
  problem: string | null;
}

/** 에이전트로 고를 수 있는 Agent 템플릿. */
export interface AutoTemplate {
  id: string;
  name: string;
  host_id: string;
  host_name: string;
  host_online: boolean;
  cli: string;
  model: string;
  effort: string;
  /** 고를 수 없는 까닭. */
  problem: string | null;
  /** 이 템플릿을 따르는 에이전트. */
  agent_id: string | null;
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
  /** 이 프로젝트가 따로 고른 에이전트. null = 공통 에이전트를 따른다. 고른 것이 모두 삭제됐으면 []. */
  agents: Array<{ id: string; name: string; enabled: boolean }> | null;
  /** 이 프로젝트의 폴더가 있는 호스트의 id. */
  folder_hosts: string[];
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
  /** 한 호스트에서 동시에 도는 자동 실행 수. null = 제한 없음. */
  max_per_host: number | null;
  digest_hour: number;
  digest_timezone: string;
}

export interface AutoOverview {
  settings: AutoSettings;
  checking: boolean;
  agents: AutoAgent[];
  /** 이 계정의 호스트에 등록된 모든 Agent 템플릿. */
  templates: AutoTemplate[];
  projects: AutoProject[];
  runs: AutoRun[];
}

/** 프로젝트 화면의 자동 실행 탭. */
export interface AutoProjectDetail extends Pick<AutoOverview, 'settings' | 'agents' | 'templates' | 'runs'> {
  project: AutoProject;
}

export interface AutoAgentInput {
  /** 따를 Agent 템플릿의 id. '' = 따르지 않고 지금 값을 직접 설정한 것으로 둔다. */
  template?: string;
  name?: string;
  host_id?: string;
  cli?: string;
  model?: string;
  effort?: string;
  credential?: string;
  max_concurrent?: number;
  enabled?: boolean;
  common?: boolean;
}
