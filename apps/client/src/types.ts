import type { TicketStatus, TicketPriority } from './tickets/status';
import type { RuntimeSpecDraft } from './runtime/runtimeSpec';

export type { TicketStatus, TicketPriority, RuntimeSpecDraft };

export interface User {
  id: string; // GUID
  name: string;
  email: string;
  avatar_url: string;
  role: 'admin' | 'user';
  status: 'active' | 'pending' | 'rejected';
  discord_user_id: string;
  permissions: string; // JSON array string
  resolved_permissions: string[];
  created_at: string;
  updated_at: string;
}

export interface ApiKey {
  id: string; // GUID
  name: string;
  key_masked: string;
  host_id: string | null;
  scope: string; // 'full' | 'read' | 'write'
  is_active: number;
  expires_at: string | null;
  last_used_at: string | null;
  use_count: number;
  created_at: string;
  updated_at: string;
  // 생성 시에만 반환
  raw_key?: string;
  _notice?: string;
}

export interface MigrationRun {
  id: string; // GUID
  source_url: string;
  status: 'pending' | 'preflight' | 'running' | 'paused' | 'completed' | 'failed';
  phase: 'core' | 'attachments' | 'done';
  skip_attachments: number;
  allow_merge: number;
  current_entity: string | null;
  cursor: string | null;
  entity_order: string[] | null;
  progress: Record<string, { pulled: number; done: boolean }>;
  preflight_report: Record<string, unknown> | null;
  error_message: string;
  created_by: string;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PermissionMeta {
  label: string;
  description: string;
  group: string;
}

// Lifecycle state of a (managed) agent process (ticket bfdd80b7). Additive over
// the binary is_online/last_seen — surfaces the auto-start gap so the UI can
// render 미시작/시작 중/오류 instead of a flat ONLINE/OFFLINE. Mirrors the
// server's optional `lifecycle_state` on the agent objects + agent_status SSE.
//   never_started — created but never started (needs Start)
//   starting      — a spawn was just dispatched (auto-start or manual), not online yet
//   online / offline — as before
//   error         — the last (auto-)start attempt failed
export type AgentLifecycleState =
  | 'never_started'
  | 'starting'
  | 'online'
  | 'offline'
  | 'error';

export type ExecutionStrategy = 'single' | 'delegated' | 'swarm';
export type RuntimePermissionMode = 'strict' | 'approve' | 'trusted';

export interface AgentRuntimeConfig {
  strategy: ExecutionStrategy;
  permission_mode: RuntimePermissionMode;
  profile?: string;
  max_children?: number;
  max_iterations?: number;
  extra?: Record<string, unknown>;
}

export interface RuntimeParticipant {
  id: string; // GUID
  name: string;
  description: string;
  type: string;
  avatar_url: string;
  is_active: number;
  is_online: number;           // 0 = offline, 1 = online (Phase 2)
  connected_at: string | null; // ISO timestamp or null (Phase 2)
  last_seen_at: string | null; // ISO timestamp or null (Phase 2)
  lifecycle_state?: AgentLifecycleState; // 5-state process lifecycle (ticket bfdd80b7)
  lifecycle_detail?: string;   // concrete reason when lifecycle_state==='error' (ticket 1f750878)
  manager_agent_id?: string | null;
  account_id?: string | null;
  manager_name?: string;
  live_instance?: AgentLiveInstance;
  subagents?: AgentSubagentRollup;
  created_at: string;
  updated_at: string;
}

/** Subset of AgentManagerInstance attached to each Agent in /api/agents. The
 *  full record is still available via /api/admin/agent-manager/instances when
 *  the operator wants the master/detail layout. */
export interface AgentLiveInstance {
  instance_id: string;
  mode: 'manager';
  hostname: string;
  plugin_version: string;
  cli: string;
  cli_adapters: string[];
  pid: number;
  started_at: string;
  last_seen_at: string;
  /** True when this agent is supervised by the Runtime Host represented by
    *  this live instance. */
  supervised: boolean;
  working_dirs?: string[];
  agent_ids?: string[];
}

export interface AgentSubagentRollup {
  total: number;
  active: number;
  recent: SubagentSummary[];
}

export type CatalogScope = 'global' | 'account';

/**
 * Project / Account 의 clone 정책(ticket bddb63ee). 모든 키가 optional 이며
 * 지정하지 않은 키는 Project → Account → 시스템 기본값 순으로 흘러내린다.
 */
export interface ClonePolicy {
  /** clone 전체 wall-clock 예산(초). 60~86400. 시스템 기본값 3600(60분). */
  clone_timeout_seconds?: number;
  /** 진행 출력이 완전히 끊긴 채 허용할 시간(초). 0 = 비활성(시스템 기본값 — opt-in). */
  clone_idle_timeout_seconds?: number;
  /** `--depth` — shallow clone 커밋 수. 미지정 = 전체 히스토리. */
  clone_depth?: number;
  /** `--filter` — partial clone 필터(예: `blob:none`). */
  clone_filter?: string;
  /** `--single-branch` — 대상 브랜치 하나만 가져온다. */
  single_branch?: boolean;
}

export interface Resource {
  id: string;
  account_id: string | null;
  scope: CatalogScope;
  credential_id: string | null;
  name: string;
  description: string;
  // Repositories are Projects now (docs/tickets.md) — not a Resource type.
  type: 'document' | 'image' | 'link';
  url: string;
  content: string;
  file_data: string;
  file_name: string;
  file_mimetype: string;
  tags: string[];
  created_at: string;
  updated_at: string;
}

// 자료실 항목 — 바이트는 Resource에, 겉장만 여기. 다운로드는 rawResourceUrl 그대로.
export interface LibraryItem {
  id: string;
  account_id: string | null;
  resource_id: string;
  title: string;
  description: string;
  version: string;
  kind: 'app' | 'file';
  file_name: string;
  file_mimetype: string;
  size: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

// One "blocked-by another ticket" link (ticket 48d14fff). The dependent
// ticket (`ticket_id`) stays parked until `prerequisite_ticket_id` is `done`. `prerequisite` is the server-hydrated snapshot used by the
// detail panel to render a status pill without a second round-trip; it is
// null only for a stale link whose prereq row was deleted.
export interface TicketPrerequisiteRow {
  ticket_id: string;
  prerequisite_ticket_id: string;
  created_at: string;
  created_by: string;
  reason: string;
  prerequisite?: {
    id: string;
    title: string;
    status: TicketStatus;
    /** Prerequisite is `done` — it no longer holds the dependent. */
    is_done: boolean;
    archived_at: string | null;
  } | null;
}

// Result of GET /api/projects/:id/branches — git ls-remote output for a
// project's repository, with the default branch (if configured) pinned first.
export interface RepoBranch {
  name: string;
  sha: string;
}

// ─── server-side git reading (history / diff / file tree) ───────────────────
// Backed by a per-Resource bare blobless cache clone (git-repo-cache.ts). All
// of these come from GET /api/resources/:id/{refs,commits,commits/:sha,tree,file}.

// Branches + tags + resolved HEAD for the ref picker shared by History/Files.
export interface RepoRefs {
  branches: string[];
  tags: string[];
  head: string;
}

// One row in the commit list.
export interface RepoCommitSummary {
  sha: string;
  short_sha: string;
  subject: string;
  author_name: string;
  author_email: string;
  authored_at: string;
  committed_at: string;
}

// One changed file inside a commit detail. `additions`/`deletions` are null for
// binary files (numstat reports `-`).
export interface RepoCommitFileChange {
  path: string;
  old_path?: string;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

// Full commit detail: metadata + changed files + a byte-bounded unified diff.
export interface RepoCommitDetail {
  sha: string;
  short_sha: string;
  subject: string;
  body: string;
  author_name: string;
  author_email: string;
  authored_at: string;
  committed_at: string;
  parents: string[];
  files: RepoCommitFileChange[];
  diff: string;
  diff_truncated: boolean;
}

// One entry in a directory listing. `size` is null for trees/submodules.
export interface RepoTreeEntry {
  name: string;
  path: string;
  type: 'tree' | 'blob' | 'commit';
  sha: string;
  size: number | null;
}

// A single-file preview. `content` is empty when `binary` or `too_large`.
export interface RepoFileContent {
  path: string;
  size: number;
  binary: boolean;
  too_large: boolean;
  truncated: boolean;
  content: string;
}

// User-defined Action: a saved prompt addressed to a target Agent. Each Run
// creates a new ChatRoom and posts the rendered prompt as the first message;
// the agent's reply (and any follow-ups) live in that room.
export interface Action {
  id: string;
  account_id: string;
  name: string;
  description: string;
  prompt: string;
  /**
   * 대표 대상(레거시 미러). 항상 `target_agent_ids[0]` 과 같다 — 서버가 두 컬럼을
   * 함께 쓴다. 대상 전체가 필요하면 아래 배열을 볼 것 (티켓 fc3906c5).
   */
  target_agent_id: string;
  /**
   * 대상 에이전트 전체. 한 번의 트리거가 여기 나열된 에이전트 **각각**에 대해
   * 독립적인 run 을 만든다(fan-out). 서버가 항상 채워 보내지만, 이 필드가
   * 추가되기 전 응답을 캐시한 클라이언트를 위해 optional 로 둔다 — 비어 있으면
   * `target_agent_id` 단일 값으로 읽으면 된다.
   */
  target_agent_ids?: string[];
  schedule_cron: string;
  trigger: string;
  trigger_label: string;
  enabled: boolean;
  tags?: string[];
  max_runs: number;
  last_run_at: string | null;
  // 작업 폴더 옵션(티켓 9fd27487) — QaScenario/SecurityProfile과 동일한 형태이되
  // build_mode는 제외한다(Action Run에는 cold/warm 빌드 개념이 없음).
  // WorkspaceFolderOptions.tsx 참고.
  workspace_folder: string;
  repo_ref: WorkspaceFolderRepoRef | null;
  checkout_mode: CheckoutMode;
  created_at: string;
  updated_at: string;
}

export interface ActionRun {
  id: string;
  action_id: string;
  account_id: string;
  /**
   * 이 run 을 수행한 에이전트 (티켓 fc3906c5). fan-out 이전에 만들어진 run 은
   * '' 다 — 그 시점의 대상은 이후 편집됐을 수 있어 소급 백필하지 않는다.
   * 빈 값은 "기록 없음"으로 표시할 것.
   */
  agent_id?: string;
  /** 같은 트리거 1회에서 나온 run 들의 묶음 키. 레거시 run 은 ''. */
  batch_id?: string;
  /**
   * 이 run 의 대화방. 디스패치가 방을 만들기 **전에** 실패한 대상(예산 초과,
   * 삭제된 에이전트)은 null 이다 — 그 run 은 실행이 시작되지도 못했다는 뜻이라
   * 빈 대화가 아니라 실패로 표시해야 한다 (티켓 fc3906c5).
   */
  room_id: string | null;
  triggered_by_type: 'user' | 'system' | 'agent';
  triggered_by_id: string;
  prompt_rendered: string;
  /**
   * run 수명주기. 'running' 에서 시작해 complete_action_run 이 한 번만
   * 'succeeded'/'failed' 로 확정한다. 이 컬럼이 생기기 전 행은 'running' 으로
   * 읽힌다.
   */
  status?: 'running' | 'succeeded' | 'failed';
  /** 완료 에이전트가 남긴 성공 요약 또는 실패 사유. */
  result_summary?: string;
  /** 1-based 시도 횟수. 재시도가 attempt+1 로 새 run 을 만든다. */
  attempt?: number;
  /** 이 run 을 띄운 티켓(있으면). 배치 전원 종료 후 한 번 재개된다. */
  source_ticket_id?: string;
  completed_at?: string | null;
  created_at: string;
}

export type WorkflowFunctionExecutor = 'builtin' | 'pipeline' | 'http' | 'agent_action';
export type WorkflowFunctionRisk = 'read' | 'write' | 'destructive' | 'high_impact';

export interface WorkflowFunction {
  id: string;
  account_id: string | null;
  scope: CatalogScope;
  key: string;
  version: number;
  name: string;
  description: string;
  executor_type: WorkflowFunctionExecutor;
  input_schema: Record<string, any>;
  output_schema: Record<string, any>;
  config: Record<string, any>;
  risk_level: WorkflowFunctionRisk;
  idempotency_mode: 'none' | 'key';
  timeout_ms: number;
  max_attempts: number;
  approval_policy: 'none' | 'admin';
  enabled: boolean;
  builtin: boolean;
  created_at: string;
  updated_at: string;
}

export interface WorkflowFunctionRun {
  id: string;
  function_id: string;
  function_key: string;
  function_version: number;
  account_id: string;
  ticket_id: string | null;
  parent_run_id: string | null;
  actor_type: string;
  actor_id: string;
  actor_name: string;
  status: 'running' | 'succeeded' | 'failed';
  inputs: Record<string, any>;
  outputs: Record<string, any>;
  evidence: Record<string, any>;
  idempotency_key: string;
  error_code: string;
  error_message: string;
  attempt: number;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  deduplicated?: boolean;
}

// ─── Scenario-based QA (ticket 3c655d20) ───────────────────────────────────
export interface QaScenarioStep {
  idx: number;
  action: string;
  expect?: string;
  mcp_tool?: string;
  params?: Record<string, any>;
  // Coordinated multi-role QA (docs/qa-multi-role.md) — scenarios with roles only.
  /** Role key that performs this step. */
  role?: string;
  /** Steps that must finish first; omitted = the previous step, [] = none. */
  depends_on?: number[];
  /** Runs even when a dependency failed (teardown). */
  always?: boolean;
  /** Values this step publishes for other roles ({{role.name}}). */
  outputs?: string[];
}

/**
 * One part of a coordinated QA scenario: what is tested (project), where and
 * by whom (runtime on its own Runtime Host), with which driver. Mirrors the
 * server QaScenarioRole (normalized by qa-roles.ts).
 */
export interface QaScenarioRole {
  key: string;
  label: string;
  project_id: string | null;
  runtime: Record<string, any>;
  qa_driver: string;
  qa_driver_config: Record<string, any> | null;
  environment: string;
  workspace_folder: string;
  repo_ref: WorkspaceFolderRepoRef | null;
  checkout_mode: CheckoutMode;
  build_mode: BuildMode;
  build_target: string;
  instructions: string;
}

/**
 * Working-folder options shared by QaScenario and SecurityProfile (ticket
 * 4c49f567). Mirrors apps/server/src/common/workspace-folder-options.ts. The
 * server decides cold/warm from build_mode + checkout_mode + last_built_commit;
 * the client only edits the knobs (ticket 5 UI).
 */
export type CheckoutMode = 'reuse' | 'fresh';
export type BuildMode = 'cold_then_warm' | 'always_cold' | 'always_warm';

// repo_ref of a QA scenario / Security profile / Action (docs/tickets.md):
// `project_id` replaces the old repository-Resource `resource_id` (projects were
// migrated with the same id, so a stored `resource_id` still names the project
// — read it as a fallback, never write it).
export interface WorkspaceFolderRepoRef {
  project_id?: string;
  /** @deprecated legacy stored key — read-only fallback for `project_id`. */
  resource_id?: string;
  url?: string;
  branch?: string;
}

// On-failure auto-ticket (docs/tickets.md → QA / Security failure tickets).
// No board/column any more: the ticket lands in the account pool with
// `status` (todo | backlog), `tags` and an optional `project_id`. Assignee:
// `assignee_runtime` → else the scenario/profile target → else the project's
// default_assignee. Stored rows may still carry the old `labels` key — read it
// as a fallback for `tags`, never write it.
export type OnFailureTicketStatus = 'todo' | 'backlog';

export interface QaOnFailureTicketConfig {
  enabled: boolean;
  project_id?: string;
  status?: OnFailureTicketStatus;
  priority?: TicketPriority;
  assignee_runtime?: Record<string, any>;
  tags?: string[];
  /** @deprecated legacy stored key — read-only fallback for `tags`. */
  labels?: string[];
  dedupe?: 'per_run' | 'per_open_ticket';
  title_template?: string;
  // QA → fix → QA closed loop (ticket 467dbc7a). When rerun_on_fix is on, the
  // server re-runs this scenario once its auto-filed fix ticket is `done`,
  // capped at max_rerun_attempts (default 3) reruns. rerun_delay_seconds defers
  // each rerun so a main→prod deploy can land first (deploy-timing gate).
  rerun_on_fix?: boolean;
  max_rerun_attempts?: number;
  rerun_delay_seconds?: number;
  // Deployment-fact gate (ticket 8ce72b18): when true + scenario.target_environment,
  // the rerun waits until that environment actually deploys the fix commit, instead
  // of the fixed rerun_delay_seconds. rerun_delay_seconds stays as a fallback cap.
  deployment_gate?: boolean;
}

/**
 * QA multi-phase model (ticket 90cc22f7). A run can move through ordered phases
 * (e.g. Unity import → build → run), each with its own timeout, so the reaper
 * judges "is THIS phase overdue" instead of "is the whole run overdue". Mirrors
 * the server qa-phases.ts data model. null/absent qa_phases = no phase model →
 * legacy single-running behavior.
 */
export interface QaPhase {
  id: string;          // stable phase id the run stamps as current_phase (e.g. 'import')
  label?: string;      // human label for the timeline UI (defaults to id when omitted)
  timeout_sec: number; // seconds this phase may run before the reaper treats it as hung
}

export interface QaPhasesConfig {
  phases: QaPhase[];   // ordered — array order IS the phase order
}

/** One phase-transition record for a QaRun's timeline (ISO timestamps). */
export interface QaPhaseHistoryEntry {
  phase: string;
  entered_at: string;
  // null while the phase is active; set to the next phase's entry instant on transition.
  left_at: string | null;
}

export interface QaResultDelivery {
  when: 'always' | 'failure';
  channel_ids: string[];
  email: { connection_id: string; from: string; to: string[] } | null;
}

export interface QaScenario {
  project_id: string | null;
  result_delivery: QaResultDelivery | null;
  id: string;
  account_id: string;
  name: string;
  description: string;
  steps: QaScenarioStep[];
  target_agent_id: string;
  qa_driver: string;
  qa_driver_config: Record<string, any> | null;
  enabled: boolean;
  tags: string[];
  on_failure_ticket: QaOnFailureTicketConfig | null;
  created_by: string;
  max_runs: number;
  // Working-folder options (ticket 4c49f567). '' workspace_folder = unset →
  // server default qa/<id>. built_at is an ISO-8601 string (or null).
  workspace_folder: string;
  repo_ref: WorkspaceFolderRepoRef | null;
  checkout_mode: CheckoutMode;
  build_mode: BuildMode;
  last_built_commit: string | null;
  built_at: string | null;
  // Deployment-awareness target environment (ticket 8ce72b18) — the
  // Deployment.environment name this scenario validates. '' = not env-bound.
  target_environment: string;
  // Per-scenario QA phases override (ticket 90cc22f7). Same JSON wire convention
  // as harness_config (the server may ship the parsed object or the raw string).
  // null/absent = legacy single-timeout run.
  qa_phases?: QaPhasesConfig | string | null;
  // Coordinated multi-role QA (docs/qa-multi-role.md). null = single agent.
  roles?: QaScenarioRole[] | null;
  role_build_state?: Record<string, { last_built_commit: string; built_at: string; project_id: string | null }> | null;
  created_at: string;
  updated_at: string;
}

/**
 * Deployment — server-authoritative "what commit is LIVE in this environment"
 * (ticket 8ce72b18). GET /api/deployments returns the current live row per
 * environment visible to a account; the QA screen renders it as a live-commit
 * badge and the run detail shows which commit a run tested against.
 */
export interface Deployment {
  id: string;
  account_id: string | null;
  environment: string;
  base_url: string;
  repo_resource_id: string;
  deployed_commit_sha: string;
  ancestor_shas: string[];
  source: 'self_report' | 'webhook' | 'mcp' | 'poll' | 'manual';
  reported_by: string;
  deployed_at: string | null;
  created_at: string;
  updated_at: string;
}

export type QaRunStatus = 'pending' | 'running' | 'passed' | 'failed' | 'error' | 'build_failed' | 'cancelled';

/**
 * List view-model returned by GET /api/qa/scenarios — a QaScenario plus the
 * last-run rollup the QA dashboard table renders (last-run time + result).
 * Server computes it in a single query (see QaService.list).
 */
export interface QaScenarioListItem extends QaScenario {
  last_run_at: string | null;
  last_run_status: QaRunStatus | null;
  run_count: number;
}

export interface QaStepResult {
  idx: number;
  status: 'pending' | 'passed' | 'failed' | 'skipped';
  log?: string;
  artifact_resource_ids?: string[];
  // Coordinated runs only.
  role?: string;
  recorded_at?: string;
  outputs?: Record<string, string>;
  /** Skipped by the server: these dependencies did not pass. */
  blocked_by?: number[];
  /** Failed by the server: the step's lane ended before recording it. */
  lane_ended?: boolean;
}

/** A coordinated run's frozen plan (QaRun.plan_snapshot on the scenario run). */
export interface QaRunPlan {
  roles: Array<{
    key: string; label: string; project_id: string | null; project_name: string;
    host_id: string; host_name: string; cli: string; model: string | null;
    qa_driver: string; environment: string; agent_id: string; run_id: string;
  }>;
  steps: Array<{
    idx: number; role: string; action: string; expect?: string; mcp_tool?: string;
    params?: Record<string, any>; depends_on: number[]; always: boolean; outputs: string[];
  }>;
}

/** One role's lane of a coordinated run, as embedded in the run (REST/MCP). */
export interface QaRunLane {
  role: string;
  run_id: string;
  status: QaRunStatus;
  room_id: string;
  agent_id: string;
  summary: string;
  built_commit: string;
  tested_commit: string;
  tested_environment: string;
  current_phase: string | null;
  last_seen_at: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface QaRun {
  result_policy_snapshot?: Pick<QaScenario, 'name' | 'project_id' | 'on_failure_ticket' | 'result_delivery'> | null;
  delivery_status?: 'sending' | 'sent' | 'partial' | 'failed' | null;
  delivery_results?: Array<{ target: string; status: 'sent' | 'failed'; error?: string }> | null;
  id: string;
  scenario_id: string;
  account_id: string;
  status: QaRunStatus;
  room_id: string;
  step_results: QaStepResult[];
  artifact_resource_ids: string[];
  summary: string;
  // Agent-reported repo HEAD the run built (warm-build provenance, ticket be2f998a).
  built_commit?: string;
  // Deployment awareness (ticket 8ce72b18): SERVER-authoritative live commit of
  // the scenario's target environment at dispatch — the "tested against" evidence.
  tested_commit?: string;
  tested_environment?: string;
  auto_ticket_id: string | null;
  rerun_generation: number;
  triggered_by_type: string;
  triggered_by_id: string;
  batch_id?: string | null;
  batch_index?: number | null;
  started_at: string | null;
  finished_at: string | null;
  // Multi-phase QA run tracking (ticket 90cc22f7). Populated once the resolved
  // scenario qa_phases config is non-null and the run sets a phase.
  // current_phase = active phase id (null = legacy single-timeout run);
  // current_phase_at = phase entry instant (the active phase's deadline baseline);
  // phase_history = ordered transition log driving the RunDetail timeline.
  current_phase?: string | null;
  current_phase_at?: string | null;
  phase_history?: QaPhaseHistoryEntry[] | null;
  // Coordinated multi-role QA: a lane names its parent + role; the scenario run
  // carries the plan, published values and its lanes.
  parent_run_id?: string | null;
  role_key?: string | null;
  agent_id?: string;
  plan_snapshot?: QaRunPlan | null;
  context?: Record<string, string> | null;
  last_seen_at?: string | null;
  lanes?: QaRunLane[];
  created_at: string;
}

export type QaRunBatchStatus = 'running' | 'done' | 'aborted';

/**
 * QaRunBatch — a manual sequential run of several scenarios (ticket daf06262).
 * Only one scenario runs at a time: index N+1 dispatches when run N terminates.
 * `current_index`/`total` drive the progress display; run_ids[i] is the QaRun
 * dispatched for scenario_ids[i] ('' = that index's dispatch was skipped).
 */
export interface QaRunBatch {
  id: string;
  account_id: string;
  scenario_ids: string[];
  run_ids: string[];
  current_index: number;
  total: number;
  status: QaRunBatchStatus;
  stop_on_fail: boolean;
  passed: number;
  failed: number;
  errored: number;
  triggered_by_type: string;
  triggered_by_id: string;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export type QaScheduleScope = 'all' | 'selected';

/**
 * QaSchedule — automatic trigger layer over the sequential QA batch (ticket
 * b6bb7efd, on top of daf06262). When due, the server kicks a QaRunBatch via the
 * SAME orchestrator the manual "순차 실행" buttons use. scope='all' resolves
 * enabled scenarios in scope at dispatch time (no id snapshot); scope='selected'
 * runs the ordered `scenario_ids`. Cadence is exactly one of `cron` (5-field UTC)
 * or `interval_ms`. `next_run_at`/`last_run_at`/`last_batch_id` track firing.
 */
export interface QaSchedule {
  project_id?: string | null;
  id: string;
  account_id: string;
  name: string;
  scope: QaScheduleScope;
  scenario_ids: string[];
  cron: string | null;
  interval_ms: number | null;
  enabled: boolean;
  stop_on_fail: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_batch_id: string | null;
  triggered_by_type: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/**
 * AutomationSchedule — general-purpose "dispatch this task to one agent on this
 * cadence" trigger (ticket 8845be79 foundation; this UI = ticket 1927ed4a). When
 * due, the server opens a FRESH chat room, seats `target_agent_id`, and sends
 * `task_prompt` as the opening message (the QA/Security RUN dispatch shape).
 *
 * 무엇을 할지는 **둘 중 정확히 하나**다 — 위의 `task_prompt`(+`target_agent_id`),
 * 또는 `action_id` 로 등록된 Action 실행. Action 형태에서는 대상·작업 폴더·승인·
 * run 기록을 전부 Action 이 정의하므로 앞의 두 값은 비어 있다.
 * Cadence is exactly one of `cron` (5-field UTC) or `interval_ms`.
 * `next_run_at`/`last_run_at`/`last_room_id` track firing; `last_room_id`
 * deep-links to the most recent dispatched conversation.
 */
export interface AutomationSchedule {
  id: string;
  account_id: string;
  name: string;
  target_agent_id: string;
  task_prompt: string;
  /** 설정되면 이 Action 을 실행한다 (`task_prompt` 와 택일). */
  action_id: string | null;
  cron: string | null;
  interval_ms: number | null;
  enabled: boolean;
  tags?: string[];
  next_run_at: string | null;
  last_run_at: string | null;
  last_room_id: string | null;
  triggered_by_type: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface AutomationScheduleDispatch {
  schedule_id: string;
  room_id: string;
  agent_id: string;
}

// ─── Security inspection (보안 점검 — sibling of scenario QA) ────────────────
// Mirrors the QA scenario/run model but swaps the step flow for a checklist +
// severity-graded findings model, plus incremental git-diff scoping. Server
// contract: apps/server/src/entities/Security*.ts + modules/security.

export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type SecurityScopeMode = 'incremental' | 'full';
export type SecurityRunStatus = 'pending' | 'running' | 'passed' | 'failed' | 'error';

export interface SecurityChecklistItem {
  id: string;
  title: string;
  /** Grouping label, e.g. 'authz', 'input-validation', 'secrets', 'crypto'. */
  category?: string;
  severity_hint?: SecuritySeverity;
  guidance?: string;
  /** OWASP/CWE reference URL, CVE/GHSA id, or advisory URL backing the item. */
  source?: string;
  /** ISO-8601 timestamp of when this item entered the checklist. */
  added_at?: string;
}

/**
 * On-failure auto-ticket policy for a SecurityProfile. Sibling of
 * QaOnFailureTicketConfig with one extra knob: `min_severity` — the severity
 * gate. A failed/errored run only files a ticket when it carries a finding at or
 * above this severity (default 'high').
 */
export interface SecurityOnFailureTicketConfig {
  enabled: boolean;
  project_id?: string;
  status?: OnFailureTicketStatus;
  priority?: TicketPriority;
  assignee_runtime?: Record<string, any>;
  tags?: string[];
  /** @deprecated legacy stored key — read-only fallback for `tags`. */
  labels?: string[];
  /** Severity gate (default 'high'). critical > high > medium > low > info. */
  min_severity?: SecuritySeverity;
  dedupe?: 'per_run' | 'per_open_ticket';
  title_template?: string;
}

export interface SecurityProfile {
  id: string;
  account_id: string;
  name: string;
  description: string;
  checklist: SecurityChecklistItem[] | null;
  target_agent_id: string;
  /** null = AWB's own codebase (self); <uuid> = a checked-out repo Resource. */
  target_resource_id: string | null;
  scan_driver: string;
  scan_driver_config: Record<string, any> | null;
  category: 'internal' | 'external';
  target_kind: 'code' | 'host' | 'url';
  scope_mode: SecurityScopeMode;
  /** HEAD SHA of the most recent PASS run — baseline for the next incremental run. */
  last_passed_commit: string | null;
  enabled: boolean;
  tags: string[] | null;
  max_runs: number;
  on_failure_ticket: SecurityOnFailureTicketConfig | null;
  created_by: string;
  // Working-folder options (ticket 4c49f567), shared field set with QaScenario.
  // Distinct from target_resource_id (which repo to *inspect*). '' workspace_folder
  // = unset → server default security/<id>. built_at is ISO-8601 (or null).
  workspace_folder: string;
  repo_ref: WorkspaceFolderRepoRef | null;
  checkout_mode: CheckoutMode;
  build_mode: BuildMode;
  last_built_commit: string | null;
  built_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * List view-model returned by GET /api/security/profiles — a SecurityProfile
 * plus the last-run rollup the dashboard table renders. The server computes the
 * rollup fields; pass_rate and highest_severity are enriched client-side from
 * each profile's run history (the list projection does not carry them).
 */
export interface SecurityProfileListItem extends SecurityProfile {
  last_run_at: string | null;
  last_run_status: SecurityRunStatus | null;
  last_scope_used: SecurityScopeMode | null;
  run_count: number;
}

export interface SecurityFinding {
  id: string;
  severity: SecuritySeverity;
  title: string;
  category?: string;
  /** Source file the finding is in, relative to the repo root. */
  file?: string;
  line?: number;
  /** Evidence: the offending snippet / a short proof note. */
  evidence?: string;
  remediation?: string;
  /** The checklist item this finding maps back to (SecurityChecklistItem.id). */
  checklist_item_id?: string;
}

export interface SecurityRun {
  id: string;
  profile_id: string;
  account_id: string;
  status: SecurityRunStatus;
  room_id: string;
  findings: SecurityFinding[] | null;
  /** The worktree HEAD SHA this run inspected (reported by the agent). */
  scanned_commit: string;
  /** The baseline SHA this run diffed against; null for a full scan. */
  baseline_commit: string | null;
  scope_used: SecurityScopeMode;
  batch_id: string | null;
  batch_index: number | null;
  artifact_resource_ids: string[] | null;
  summary: string;
  triggered_by_type: string;
  triggered_by_id: string;
  /** Set once when this run auto-files a severity-gated fix ticket. */
  auto_ticket_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export type SecurityRunBatchStatus = 'running' | 'done' | 'aborted';

/**
 * SecurityRunBatch — a manual sequential run of several profiles ("수동 전체
 * 점검"). Only one profile runs at a time: index N+1 dispatches when run N
 * finalizes. `current_index`/`total` drive the progress display.
 */
export interface SecurityRunBatch {
  id: string;
  account_id: string;
  profile_ids: string[];
  run_ids: string[];
  current_index: number;
  total: number;
  status: SecurityRunBatchStatus;
  stop_on_fail: boolean;
  passed: number;
  failed: number;
  errored: number;
  triggered_by_type: string;
  triggered_by_id: string;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export type SecurityScheduleScope = 'all' | 'selected';
/**
 * What a schedule does when it fires:
 *   'scan'              → kick a sequential SecurityRunBatch (default; legacy rows).
 *   'checklist_refresh' → dispatch a checklist refresh to each in-scope profile's
 *                         target agent — updates the checklist, creates no run row.
 */
export type SecurityScheduleKind = 'scan' | 'checklist_refresh';

/**
 * SecuritySchedule — automatic trigger layer over the security feature. When due,
 * a 'scan' schedule kicks a SecurityRunBatch via the SAME orchestrator the manual
 * "순차 실행" buttons use; a 'checklist_refresh' schedule instead dispatches a
 * checklist refresh per in-scope profile (no run row). Cadence is exactly one of
 * `cron` (5-field UTC) or `interval_ms`.
 */
export interface SecuritySchedule {
  id: string;
  account_id: string;
  name: string;
  kind: SecurityScheduleKind;
  scope: SecurityScheduleScope;
  profile_ids: string[];
  cron: string | null;
  interval_ms: number | null;
  enabled: boolean;
  stop_on_fail: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_batch_id: string | null;
  triggered_by_type: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface Credential {
  id: string;
  // null = global (instance-level) credential shared across all accounts.
  account_id: string | null;
  // 'global' credentials are inherited by every account; 'account' ones are
  // owned by the active account. Unlike the other catalog kinds this is
  // mutable in place — the Edit dialog lets a holder of
  // admin.global_credentials move a credential either way, and everyone else
  // sees globals as read-only.
  scope?: CatalogScope;
  name: string;
  description: string;
  provider: string;
  credential_fields: Record<string, string>;
  credential_status?: 'ok' | 'unreadable';
  // Exposed to agent runs as `<env_prefix>_<FIELD>` env vars (non-CLI
  // providers only); agent_env_names lists what an agent will see.
  agent_env?: boolean;
  env_prefix?: string;
  agent_env_names?: string[];
  // git_http only: the origin agents' git authenticates to.
  agent_git_host?: string | null;
  // npm only: the registry agents' npm authenticates to.
  agent_npm_registry?: string | null;
  created_at: string;
  updated_at: string;
}

// 티켓 b2e79108 — CLI 자동 로그인(device-auth). 매니저 인스턴스 선택 드롭다운용
// 최소 shape (GET /credentials/cli-login/instances).
export interface CliLoginInstanceOption {
  instance_id: string;
  hostname: string;
  account_id: string | null;
  /** Per-CLI install/health keyed by catalog CLI id — the shape new servers
   *  send alongside the legacy flat keys below. Readers check this first. */
  clis?: Record<string, { installed: boolean; healthy: boolean }>;
  // Legacy flat keys (older servers) — kept so the picker degrades gracefully.
  codex_installed?: boolean;
  codex_healthy?: boolean;
  claude_installed?: boolean;
  claude_healthy?: boolean;
  opencode_installed?: boolean;
  opencode_healthy?: boolean;
}

export type CliLoginSessionStatus =
  | 'starting'
  | 'awaiting_user'
  | 'completing'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled';

export interface CliLoginSession {
  id: string;
  account_id: string;
  is_global: boolean;
  cli: string;
  /** opencode 전용 — 어느 provider 로, 어느 방식으로 로그인했는지(`-p`/`-m`). 다른 CLI 는 ''. */
  cli_provider: string;
  cli_method: string;
  credential_name: string;
  target_credential_id?: string | null;
  status: CliLoginSessionStatus;
  verification_url: string | null;
  user_code: string | null;
  raw_output_fallback: string | null;
  error_detail: string;
  created_credential_id: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface Channel {
  id: string; // GUID
  name: string;
  type: string;
  bot_token: string;
  channel_id: string;
  is_active: number;
  notify_on_status_change: number;
  notify_on_update: number;
  notify_on_comment: number;
  created_at: string;
  updated_at: string;
}

/**
 * Per-user outbound notification channel binding (discord/slack/telegram).
 * Server returns `has_credentials: boolean` rather than the encrypted blob —
 * the bot token is never echoed back over the API.
 */
export interface UserNotificationChannel {
  id: string;
  user_id: string;
  provider: string; // 'discord' | 'slack' | 'telegram'
  target: string;
  label: string;
  is_active: number;
  notify_mention: number;
  notify_chat: number;
  notify_ticket: number;
  notify_mail: number;
  has_credentials: boolean;
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ActivityLog {
  id: string; // GUID
  entity_type: string;
  entity_id: string; // GUID — references ticket/comment id
  action: string;
  field_changed: string;
  old_value: string;
  new_value: string;
  actor_id: string; // GUID — references User.id
  actor_name: string;
  ticket_id: string; // GUID — references Ticket.id
  created_at: string;
}

// Hydrated Resource metadata returned with a comment. Metadata only — the
// server no longer ships the base64 payload inline (it bloated every refetch
// and made large videos unusable, ticket ff3e7337). The UI renders thumbnails
// and downloads by pointing media tags at GET /api/resources/:id/raw via
// rawResourceUrl(). `file_data` is kept optional for backward compatibility
// but is not populated by the current server.
export interface CommentAttachment {
  id: string; // Resource.id (type='comment_attachment')
  file_name: string;
  file_mimetype: string;
  file_data?: string;
}

// Ticket-level attachment. Distinct from CommentAttachment — the binary lives
// on the dedicated `ticket_attachments` table (NOT through Resources), which
// is why this row carries no Resource indirection. List responses omit
// `file_data` to keep payloads small; the dedicated GET endpoint returns it.
export interface TicketAttachmentMeta {
  id: string;
  account_id: string;
  ticket_id: string;
  file_name: string;
  file_mimetype: string;
  file_size: number;
  uploaded_by_type: 'user' | 'agent' | string;
  uploaded_by_id: string;
  uploaded_by: string;
  created_at: string;
  file_data?: string; // present only when fetched via getTicketAttachment
}

export type CommentType = 'note' | 'question' | 'answer' | 'decision' | 'chat' | 'system' | 'handoff';
export type CommentStatus = 'open' | 'resolved' | null;

export interface Comment {
  id: string; // GUID
  ticket_id: string; // GUID — references Ticket.id
  author_type: 'user' | 'agent' | 'system';
  author_id: string; // GUID — references User.id or Agent.id
  author: string;
  content: string;
  attachment_resource_ids: string[]; // Resource ids (type='comment_attachment')
  attachments: CommentAttachment[]; // server-hydrated from Resource table
  created_at: string;
  // Discriminator: routes UI rendering and filter chips. Defaults to 'note' for
  // legacy rows and any caller that omits the field. 'system' is reserved for
  // SystemCommentService output (REST endpoint rejects it explicitly).
  type: CommentType;
  // Only populated for type='question'. Server flips it to 'resolved' when an
  // 'answer' child arrives.
  status: CommentStatus;
  // Threading link: 'answer' -> 'question' or generic reply chain. Same-ticket
  // only (server validated).
  parent_id: string | null;
  // Type-specific extension bag (e.g., handoff target_agent_id, decision refs).
  metadata: Record<string, unknown>;
  // Dedupe counters for noisy auto-generated system rows (silent-exit fallback,
  // usage-limit retries, etc.). The server bumps these in place when the same
  // fingerprint repeats as the most recent comment on the ticket; NULL means
  // the row hasn't been deduped yet (treat as 1).
  repeat_count?: number | null;
  last_repeated_at?: string | null;
}

// Project summary the server hydrates onto a full ticket read (loadTicketFull)
// so the panel's project/base-branch pickers render without a second fetch.
export interface TicketProjectSummary {
  id: string;
  name: string;
  repo_url: string;
  default_branch: string;
  use_pr?: boolean;
  host_folders?: ProjectHostFolder[];
}

// Board-less ticket (docs/tickets.md). One account-wide pool: a fixed
// `status` instead of a column, free-form `tags`, an optional `project_id`, and
// ONE assignee RuntimeSpec that does the whole ticket. Children (sub-tasks) are
// a checklist the assignee works through — they have no assignee of their own.
export interface Ticket {
  account_id?: string;
  id: string; // GUID
  parent_id: string | null; // GUID — references parent Ticket.id
  depth: number; // 0=root, 1=subtask, 2=sub-subtask
  title: string;
  description: string;
  priority: TicketPriority;
  status: TicketStatus;
  // Free-form classification (kind, area, old board name, …). Filterable (AND).
  tags: string[];
  // Which repository the work is about. null = not about a repo.
  project_id: string | null;
  project?: TicketProjectSummary | null;
  // Branch the work starts from. Empty → the project's default_branch.
  base_branch?: string;
  // The one agent that does the ticket. null = unassigned (never dispatched).
  assignee: RuntimeSpecDraft | null;
  // runtimeIdentityKey(assignee) or '' — the assignee filter key.
  assignee_key: string;
  // Server-resolved `<Host>/<label>` display name (full ticket reads only).
  assignee_name?: string;
  channel_ids: string[]; // GUID array — references Channel.id
  // Phase 1 ticket prompt snapshot (D-17 / ROLE-08)
  prompt_text?: string;
  // Optional pointer to the next ticket picked up once this one is `done`.
  next_ticket_id?: string | null;
  // Per-ticket on-done action binding (ticket 16a6339c, method "a"). Action
  // ids dispatched exactly once when THIS ticket enters `done`. Server stores
  // it as a JSON string but decodes to an array on every read path, so the
  // client always sees string[]. Empty array = no binding.
  on_done_action_ids?: string[];
  // Ticket parked awaiting user intervention (ticket a57517be). Any pending
  // flag blocks dispatch. The detail panel surfaces a dedicated "User" tab with
  // the reason, set_at, set_by, and an "Unpend" action button.
  pending_user_action?: boolean;
  pending_reason?: string;
  pending_set_at?: string | null;
  pending_set_by?: string;
  // Parked on an external CI run (await_ci_run) — auto-resumes server-side.
  pending_ci_wait?: boolean;
  // 서버가 미결 duplicate decision 행을 확인해 계산한 원인 플래그다.
  // 후보 배열만으로 판정하면 과거 후보가 다른 pending UI에 재노출될 수 있다.
  duplicate_decision_pending?: boolean;
  // Persisted ambiguous chat-duplicate choices. Hydrated by full ticket reads
  // so a report reopened after intake can still be explicitly linked or kept
  // independent.
  duplicate_candidates?: Array<{
    ticket_id: string;
    title: string;
    confidence: number;
    matched_signals: string[];
  }>;
  // "Blocked by another ticket" flag (ticket 48d14fff) — distinct from
  // pending_user_action; auto-resumes when every prerequisite is `done`.
  // `prerequisites` is the hydrated link set (loadTicketFull only);
  // `prerequisite_count` is the cheap count on list rows.
  pending_on_tickets?: boolean;
  prerequisites?: TicketPrerequisiteRow[];
  prerequisite_count?: number;
  // Server-hydrated snapshot of next_ticket_id (loadTicketFull only). null when
  // unset or when the linked ticket is missing / lives in another account.
  next_ticket?: { id: string; title: string; status: TicketStatus } | null;
  created_by: string; // Name of the creator (user or agent)
  created_by_type: 'user' | 'agent' | ''; // Creator type
  created_by_id: string; // GUID — references User.id or Agent.id
  position: number;
  children: Ticket[];
  comments: Comment[];
  // bounded 코멘트 로드 신호: detail GET(loadTicketFull commentLimit)은 `comments`
  // 의 최신 페이지만 싣고, 더 오래된 코멘트가 있으면 이 값을 true 로 세팅한다.
  // 패널은 probe fetch 없이 scroll-load-older 를 켤 수 있다.
  comments_has_more?: boolean;
  // 서버 계산 stale-open-question 플래그(bounded detail 로드). 오래된 미답변
  // 질문이 로드된 코멘트 윈도우 밖에 있어도 패널 헤더 배지가 카드와 일치하도록 한다.
  has_stale_open_question?: boolean;
  // File attachments stored directly on the ticket (NOT via Resources).
  // Populated as metadata only by `loadTicketFull` — `file_data` is fetched
  // on demand via getTicketAttachment.
  attachments?: TicketAttachmentMeta[];
  archived_at?: string | null;
  // Set when the ticket enters `done`, cleared when it leaves.
  terminal_entered_at?: string | null;
  created_at: string;
  updated_at: string;
}

// ─── Ticket list rows (GET /accounts/:accountId/tickets) ──────────────────────
// The list ships a lightened row per root ticket: the comment relation is
// projected to what a card renders (count + stale-open-question badge) and
// children are nested two levels. The detail panel re-fetches the full Ticket
// via getTicket. Typed explicitly so a card reading a dropped field (comment
// body, author, …) fails to build instead of reading `undefined`.
export type TicketCardComment = Pick<Comment, 'id' | 'type' | 'status' | 'created_at'>;

export interface TicketCard {
  id: string;
  account_id?: string;
  parent_id: string | null;
  depth?: number;
  title: string;
  status: TicketStatus;
  priority: TicketPriority;
  tags: string[];
  project_id: string | null;
  base_branch?: string;
  assignee: RuntimeSpecDraft | null;
  assignee_key: string;
  position: number;
  pending_user_action?: boolean;
  pending_reason?: string;
  pending_on_tickets?: boolean;
  pending_ci_wait?: boolean;
  archived_at?: string | null;
  created_at: string;
  updated_at: string;
  comments: TicketCardComment[];
  prerequisite_count?: number;
  children: TicketCard[];
}

export interface TicketTagCount {
  tag: string;
  count: number;
}

/** Things that carry tags (docs/tags.md). Mirror of the kinds in apps/server/src/modules/tags. */
export type TagKind = 'project' | 'host' | 'ticket' | 'action' | 'schedule' | 'resource' | 'qa' | 'security' | 'memo' | 'contact';
/** A tag in use, and how many things of each kind carry it. */
export interface TagUse extends TicketTagCount {
  kinds: Partial<Record<TagKind, number>>;
}

export interface TicketListResponse {
  tickets: TicketCard[];
  tags: TicketTagCount[];
}

// ─── Projects (docs/tickets.md → Project) ──────────────────────────────────
// One git repository + the knowledge every feature needs to work on it.
// Replaces Resources of type='repository' (migrated with the same id).

/** The main clone folder of a project on one Runtime Host. */
export interface ProjectHostFolder {
  host_id: string;
  path: string;
  /** Display name of the host when the server joins it (optional). */
  host_name?: string;
}

/**
 * How far work handed to a session in a project's folder goes by default:
 * commit locally / commit and push / commit, push and deploy. Mirror of
 * apps/server/src/common/project-completion.ts — keep in sync.
 */
export type ProjectCompletion = 'commit' | 'push' | 'deploy';

export interface Project {
  id: string;
  account_id: string;
  name: string;
  description: string;
  repo_url: string;
  default_branch: string;
  credential_id: string | null;
  // Parsed object (project ⊕ account default at dispatch). null = no override.
  clone_policy: ClonePolicy | null;
  use_pr: boolean;
  completion_default: ProjectCompletion;
  // Auto improvement and auto QA of this project (docs/auto-runs.md). Interval null = the account's.
  auto_improve?: boolean;
  auto_qa?: boolean;
  auto_min_interval_hours?: number | null;
  instructions: string;
  // Applied to new tickets of this project that name no assignee.
  default_assignee: RuntimeSpecDraft | null;
  tags?: string[];
  host_folders: ProjectHostFolder[];
  created_at: string;
  updated_at: string;
}

/** Body of POST /accounts/:accountId/projects and PATCH /projects/:id. */
export interface ProjectInput {
  name?: string;
  repo_url?: string;
  description?: string;
  default_branch?: string;
  credential_id?: string | null;
  clone_policy?: ClonePolicy | null;
  use_pr?: boolean;
  completion_default?: ProjectCompletion;
  auto_improve?: boolean;
  auto_qa?: boolean;
  auto_min_interval_hours?: number | null;
  instructions?: string;
  default_assignee?: RuntimeSpecDraft | Record<string, any> | null;
  tags?: string[];
}

export interface ProjectTestConnectionResult {
  ok: boolean;
  branches?: RepoBranch[];
  default_branch?: string;
  error?: string;
}

// Agent harness configuration (ticket 7122600c). Mirror of the server-side
// zod schema in apps/server/src/common/harness-config.ts — keep in sync.
// Stored JSON-encoded in Account.harness_config (shipped on every ticket
// dispatch of the account).
export interface HarnessConfig {
  system_prompt_append?: string; // merged into subagent --append-system-prompt
  allowed_tools?: string[];      // claude CLI --allowedTools
  disallowed_tools?: string[];   // claude CLI --disallowedTools
  model?: string;                // --model override
  fallback_models?: string[];    // 우선순위 순 폴백 모델 체인 (ticket 61f4dd18)
  permission_mode?: string;      // --permission-mode
}

export interface RuntimeProfileConfig {
  id: string;
  kind?: 'claude-backend';
  protocol: 'anthropic-compatible' | 'openai-compatible';
  base_url: string;
  model: string;
  omit_effort?: boolean;
  claude_executable?: string;
  cwd?: string;
  env?: Record<string, string>;
  args?: string[];
  credential_required?: boolean;
  credential_ref?: string;
  auth_env?: string;
  adapter?: {
    command?: string;
    module?: string;
    executable?: string;
    python?: string;
    venv?: string;
    cwd?: string;
    env?: Record<string, string>;
    args?: string[];
    base_url: string;
    startup_timeout_ms?: number;
    health_check?: string;
    lifecycle?: 'on_release' | 'manager_exit' | 'reuse';
  };
}

export interface Account {
  id: string; // GUID
  name: string;
  description: string;
  /** 공용 메모리(Knowledge) — 이 계정의 모든 Agent 지시문에 실린다. 프로젝트별은 Project.instructions. */
  knowledge_memory?: string;
  // Account-wide agent harness, shipped on every ticket dispatch. Raw JSON
  // string of HarnessConfig.
  harness_config?: string | null;
  // Account 기본 repo clone 정책(ticket bddb63ee). harness_config 와 같이 원문
  // JSON 문자열로 내려오며, Project 가 키 단위로 덮는다.
  clone_policy?: string | null;
  // ─── Ticket dispatch settings (moved from boards — docs/tickets.md) ───
  // Output language for agents working a ticket here ("Korean", …). null = agent default.
  language?: string | null;
  // Distinct non-pending in_progress tickets one agent identity works at once (≥1, default 1).
  max_concurrent_tickets_per_agent?: number;
  // Done tickets idle for this many days are archived. null = disabled; 1..365.
  auto_archive_days?: number | null;
  // Non-null = ticket dispatch is paused for the whole account (ISO timestamp).
  dispatch_paused_at?: string | null;
  // GET /accounts list rows: number of tickets in the pool.
  ticket_count?: number;
  // GET /accounts/:id: tickets per status.
  ticket_counts?: Partial<Record<TicketStatus, number>>;
  created_at: string;
  updated_at: string;
}

export interface ClaudeBackendProfile extends RuntimeProfileConfig {
  name: string;
  credential_status?: 'configured' | 'missing';
}

// Phase 2 chat types — backed by server ChatMessage entity and ChatService aggregations.
export interface ChatMessage {
  id: string; // GUID
  account_id: string; // GUID — references Account.id
  agent_id: string; // GUID — references Agent.id
  sender_type: 'user' | 'agent';
  sender_id: string; // GUID — User.id or Agent.id
  content: string;
  ticket_id: string | null; // null = global thread, GUID = ticket-scoped thread (D-25)
  created_at: string;
  updated_at: string;
}

export interface ChatThread {
  agent_id: string; // GUID — references Agent.id
  ticket_id: string | null; // null = global thread, GUID = ticket-scoped thread (D-25)
  last_message: ChatMessage | null; // null for synthetic empty threads the UI may inject
  unread_count: number;
}

// ─── Phase 3: Dashboard types ────────────────────────────────
// These mirror the wire shapes emitted by Plan 03-01 (AgentStatusPayload) and
// Plan 03-02 (REST dashboard endpoints). Server-side source of truth:
// - apps/server/src/common/types/stream-events.ts (AgentStatusPayload)
// - apps/server/src/modules/agents/agents.controller.ts (dashboard + :id + :id/activity)
// - apps/server/src/modules/activity/activity.controller.ts (recent activity)

export interface AgentCurrentTask {
  ticket_id: string;
  ticket_title: string;
  claimed_at: string; // ISO-8601
  // Role slug the subagent was spawned for (assignee/reporter/reviewer or
  // account-custom). Optional — older plugins don't pin a role.
  role?: string;
  // Discriminates a board-ticket subagent task from a QA-run task. Absent on
  // the legacy singular current_task — treat absent as 'ticket'. For 'qa',
  // ticket_id is the QA run id (not a board ticket) and ticket_title the
  // scenario name; the UI renders it non-clickable with a QA badge.
  kind?: 'ticket' | 'qa';
}

export interface DashboardAgent {
  id: string;
  name: string;
  /** ST-7 — same semantics as Agent.manager_name. Server populates on
   *  /api/agents/dashboard so the dashboard tile can render
   *  "<ManagerName>/<AgentName>". Optional for back-compat. */
  manager_agent_id?: string | null;
  manager_name?: string;
  avatar_url?: string;
  is_online: boolean;
  last_seen_at: string | null;
  connected_at: string | null;
  // 5-state process lifecycle (ticket bfdd80b7). Absent on older servers →
  // the card falls back to deriving state from is_online/last_seen/connected.
  lifecycle_state?: AgentLifecycleState;
  // Concrete reason when lifecycle_state==='error' (ticket 1f750878) — the card
  // shows it as a tooltip on the 오류 badge. Absent for non-error states.
  lifecycle_detail?: string;
  account_id: string;
  pending_trigger_count: number;
  // Legacy singular — most-recently-claimed task. Prefer active_tasks; kept for
  // back-compat with the pre-multi-task server.
  current_task?: AgentCurrentTask;
  // Full live task list for concurrency N + in-progress QA runs. On the SSE
  // agent_status wire this carries board-ticket tasks only (kind:'ticket'); the
  // REST /dashboard and /:id responses additionally merge kind:'qa' entries.
  // Absent (old server) → clients fall back to current_task.
  active_tasks?: AgentCurrentTask[];
  // ── 목록을 카테고리로 묶는 데 쓰는 정체성 사실 (server dashboard projection).
  // 구버전 서버는 보내지 않으므로 전부 optional — 없으면 그 축으로 그룹이 안 잡힐
  // 뿐이고 목록 자체는 그대로 그려진다.
  /** CLI id (`claude` / `codex` / …). 카탈로그가 라벨을 안다. */
  type?: string;
  description?: string;
  working_dir?: string;
  model?: string | null;
  /** `''` 또는 `'orchestration'` — 팀이 발급한 정체성 표시. */
  origin?: string;
}


// ActivityRow mirrors the ActivityLog entity shape emitted by GET /api/activity
// and GET /api/agents/:id/activity, with an optional `row_id` used by DashboardPage
// to dedupe between the REST snapshot and live SSE envelopes that may echo the
// same activity event.
export interface ActivityRow {
  id?: string | number;
  row_id?: string;
  entity_type?: string;
  entity_id?: string;
  action: string;
  field_changed?: string;
  old_value?: string;
  new_value?: string;
  actor_id?: string;
  actor_name?: string;
  ticket_id?: string;
  ticket_title?: string;
  role?: string;
  trigger_source?: string;
  created_at: string; // ISO-8601
}

// ── Phase 7: Room-based chat ─────────────────────────
export interface ChatRoomListItem {
  id: string;
  type: 'dm' | 'group';
  // Raw room.name from the server — possibly empty for un-renamed DMs. Use
  // `name || dm_partner_name || 'Direct Message'` (DM) or `name || 'Unnamed
  // Group'` (group) to derive the display label.
  name: string;
  last_message_at: string | null;  // ISO-8601
  created_at: string;
  // Computed by server in room list query:
  unread_count: number;
  last_message_preview: string | null;  // "SenderName: content..." truncated
  last_message_sender: string | null;
  // For DM rooms: the other participant's display name (per-viewer)
  dm_partner_name: string | null;
  dm_partner_type: string | null; // 'user' | 'agent'
  // Light projection of every active participant — drives the room-list
  // filter input (matches members by display name without an extra fetch).
  // Server-side projection added in v0.42; older responses may omit it.
  //
  // **필드 이름이 스코프마다 다르다** (티켓 70e62a9d 요구사항 6). 두 응답이 같은
  // `ChatRoomListItem[]` 로 오지만 서버가 프로젝션을 각각 손으로 만든다:
  //   - 내 방 (`listRooms`)                       `{ participant_type, participant_id }`
  //   - 관전 (`?scope=account`, `listAllAccountRooms`)  `{ type, id }`
  // 유니온으로 선언해 둔 이유는 한쪽 필드를 곧장 읽는 코드를 tsc 가 막게 하기
  // 위해서다 — 예전 선언은 앞의 shape 하나뿐이라 관전 모드에서 `participant_id` 가
  // 조용히 undefined 가 되는 것을 잡지 못했다. 읽을 때는
  // `normalizeRoomListParticipant`(components/chat/utils/participantFlow)를 쓸 것.
  participants?: Array<
    | { participant_type: 'user' | 'agent'; participant_id: string; name: string }
    | { type: 'user' | 'agent'; id: string; name: string }
  >;
  // 자유 참여(open join, ticket 995a9519). 켜진 방은 참여자가 아닌 사용자에게도
  // 이 목록에 실리므로, 방 하나가 두 상태로 올 수 있다:
  //   open_join && is_participant  — 이미 참여 중인 열린 방
  //   open_join && !is_participant — 아직 참여하지 않은 열린 방 (첫 발언 시 auto-join)
  // 서버가 항상 채워 보내지만, 이 필드 이전 응답과 섞이지 않게 optional 로 둔다.
  open_join?: boolean;
  is_participant?: boolean;
}

export interface ChatRoomDetail {
  id: string;
  type: 'dm' | 'group';
  // Raw room.name — may be empty for un-renamed DMs. See ChatRoomListItem.name
  // for the display-fallback contract.
  name: string;
  // Partner display name for DMs (per-viewer); null for group rooms or when
  // the viewer is the only active participant.
  dm_partner_name?: string | null;
  account_id: string;
  last_message_at?: string | null;
  created_at: string;
  participants: ChatRoomParticipantInfo[];
  // ChatRoomListItem 과 같은 의미 (ticket 995a9519).
  open_join?: boolean;
  is_participant?: boolean;
  can_remove_participants?: boolean;
  can_edit_agent_nicknames?: boolean;
  can_edit_agent_settings?: boolean;
}

export interface ChatRoomParticipantInfo {
  id: string;
  participant_type: 'user' | 'agent';
  participant_id: string;
  name: string;
  nickname?: string | null;
  has_runtime_settings?: boolean;
  participant_name?: string;
  joined_at: string;
}

export interface ChatAgentSettings {
  connection_settings: AgentSessionCliSettings | null;
  participant_row_id: string;
  participant_id: string;
  runtime: import('./runtime/runtimeSpec').RuntimeSpecDraft;
  revision: string;
  host_name: string;
  can_restart: boolean;
  approve_available?: boolean;
  unavailable_reason: string | null;
  application?: 'restarted' | 'next_message' | 'session_reopened';
}

export interface ChatAttachment {
  id: string;
  attachment_id?: string;
  account_id?: string;
  room_id?: string;
  message_id?: string;
  filename: string;
  file_name?: string;
  mime_type: string;
  file_mimetype?: string;
  size_bytes: number;
  file_size?: number;
  download_url: string;
  thumbnail_url?: string;
  uploaded_by_type?: string;
  uploaded_by_id?: string;
  uploaded_by?: string;
  created_at?: string;
}

export type ChatRoomMessageType = 'message' | 'progress' | 'ticket_action';

// F-1 (ticket 24694916): structured ticket-action reference the agent-manager
// captured mechanically from an mcp__awb__* tool result. Rendered as a reliable
// TicketRefCard in the message list, independent of any @[ticket:...] prose token.
export interface ChatMessageTicketRef {
  action: string; // 'create' | 'move' | 'update' | 'comment' | 'claim' | ...
  ticket_id: string;
  title?: string; // falls back to ticket_id when absent
  // F2-4 ⓑ 승인 카드: propose_move 의 대상 컬럼 이름 등 제안/합의 부가 맥락.
  detail?: string;
}
// F2-4 ⓒ 결과물 카드: 빌드/배포 결과물성 tool 캡처(비-ticket이라 ticket_refs 로 못 실음).
export interface ChatMessageArtifactRef {
  kind: string;     // 'build' | 'deploy'
  title: string;    // 빌드 target / 배포 environment
  status?: string;  // 'ok' | 'building' | 'failed' | 'deployed' ...
  commit?: string;  // 커밋 SHA
  url?: string;     // 배포 base_url 등
}
// F-3 (ticket 3ca88253): agent 상태 카드 ref. server 의 stream-events.ts 와
// 동일 shape — id(+표시용 라벨)만 싣고, 카드 클릭 시 클라이언트가 최신 상세를 다시
// fetch 한다(TicketRefCard/TicketArtifact 와 동일 패턴).
export interface ChatMessageAgentRef {
  agent_id: string;
  name?: string;
}
export interface ChatMessageTicketAction {
  kind: 'unpend';
  ticket_id: string;
  title: string;
}
export interface ChatRoomMessageMetadata {
  ticket_refs?: ChatMessageTicketRef[];
  artifact_refs?: ChatMessageArtifactRef[];
  agent_refs?: ChatMessageAgentRef[];
  ticket_action?: ChatMessageTicketAction;
}

export interface ChatRoomMessageItem {
  id: string;
  room_id: string;
  sender_type: 'user' | 'agent' | 'system';
  sender_id: string;
  sender_name: string;           // denormalized by server
  // Discriminator added in v0.41:
  //   'message'  — real chat turn rendered as a bubble.
  //   'progress' — agent-manager tool-call heartbeat, rendered as a compact
  //                muted line (no bubble, no avatar).
  // Optional/undefined collapses to 'message' for legacy rows persisted before
  // the column was added.
  type?: ChatRoomMessageType;
  content: string;
  images?: string | Array<{ data: string; filename: string; mimetype: string }>; // JSON string or parsed array (legacy inline images)
  attachments?: ChatAttachment[]; // new uniform attachment surface (any mimetype)
  // F-1 (ticket 24694916): structured metadata (ticket-action refs) the
  // agent-manager attached. Absent on ordinary chat turns.
  metadata?: ChatRoomMessageMetadata;
  created_at: string;
}

// ─── Agent Error Logs (Phase C) ──────────────────────────────
// Error logs uploaded by a Runtime Host on behalf of an agent.
// Server source of truth: apps/server/src/modules/agent-logs/*.
export interface AgentErrorLog {
  id: string;
  agent_id: string;
  agent_name?: string;  // joined from Agent table (server may populate)
  account_id: string | null;
  occurred_at: string;   // ISO
  level: 'error' | 'warn' | 'fatal';
  category: string;      // 'crash' | 'sse' | 'presence' | 'subagent' | 'ipc' | 'misc'
  message: string;
  raw_line: string | null;
  pid: string | null;
  plugin_version: string | null;
  created_at: string;
}

export interface AgentErrorLogAgentSummary {
  agent_id: string;
  agent_name: string;
  error_count: number;
}

// SSE envelope wrapping AgentStatusPayload (Plan 03-01 wire shape).
export interface AgentStatusEnvelope {
  event_type: 'agent_status';
  scope: { agent_id: string };
  payload: {
    agent_id: string;
    is_online: boolean;
    last_seen_at: string | null;
    // 5-state process lifecycle (ticket bfdd80b7) — pushed live so the card
    // badge reflects starting/never_started/error, not just online/offline.
    lifecycle_state?: AgentLifecycleState;
    // Concrete reason when lifecycle_state==='error' (ticket 1f750878), pushed
    // live alongside the state so the 오류 badge tooltip updates in real time.
    lifecycle_detail?: string;
    current_task?: AgentCurrentTask;
    // Full concurrency-N task list. On this SSE wire it carries board-ticket
    // tasks only (all kind:'ticket'); QA runs are merged into the REST
    // /dashboard and /:id responses, not the live event. Absent → idle/old server.
    active_tasks?: AgentCurrentTask[];
  };
  timestamp: string;
}

// ─── Agent File Browser (v0.31.0) ───────────────────────────
// Responses returned by the plugin (via /api/agents/:id/fs/*) when browsing
// files on an agent's machine. Path enforcement happens on the plugin side
// against configured scope roots; server is a pure forwarder.
export interface FsListEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  mtime: string;
  mode: number;
}

export interface FsListResult {
  path: string;
  entries: FsListEntry[];
  truncated: boolean;
}

export interface FsStatResult {
  path: string;
  real_path?: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  mtime: string;
  mode: number;
}

export interface FsReadResult {
  path: string;
  content: string;           // utf8 text, or base64 bytes — see encoding
  encoding: 'utf8' | 'base64';
  size: number;              // full file size at stat time
  read_bytes: number;        // bytes this response actually contains
  offset: number;
  truncated: boolean;        // true when size > offset + read_bytes
  mtime: string;
}

export interface FsRootsResult {
  cwd: string;               // plugin process cwd (may or may not be in scope)
  roots: string[];           // configured scope roots (realpath'd)
  enabled: boolean;          // false when plugin has fs_browser off or no valid roots
  // os.platform() reported by the manager. Lets the picker enable
  // Windows-only affordances (drive-list mode) without sniffing path
  // shapes. Older managers may omit this field.
  platform?: string;
}

// Result of POST /api/agents/:id/fs/mkdir. Shape is a subset of FsStatResult
// so the picker can render the new entry without an extra round-trip.
export interface FsMkdirResult {
  path: string;
  type: 'directory';
  size: number;
  mtime: string;
  mode: number;
}

// Drive-letter / volume-root listing for cross-volume navigation. On
// Windows the picker fetches this when the user goes "up" from a drive
// root (`C:\`) so they can switch to D:/E:/etc; on UNIX the result is
// always the single `/` root.
export interface FsDriveEntry {
  name: string;
  path: string;
}
export interface FsDrivesResult {
  drives: FsDriveEntry[];
}

// ─── Subagent monitor (v0.32) ───────────────────────────────
export type SubagentKind = 'chat' | 'ticket' | 'oneshot';

export interface SubagentSummary {
  subagent_id: string;
  agent_id: string;
  account_id: string;
  kind: SubagentKind;
  session_key: string;
  pid: number;
  started_at: string;
  label?: string;
  ended_at?: string;
  exit_code?: number | null;
  signal?: string | null;
  duration_ms?: number;
  line_count: number;
  // Set once `ended_at` is set; ISO-8601 instant the server will purge the
  // record (default 48h after end). undefined while live.
  expires_at?: string;
  // v0.34: ticket + role context for ticket-kind subagents. Lets the UI show
  // "Ticket title · reviewer" instead of the raw session_key.
  ticket_id?: string;
  ticket_title?: string;
  role?: string;
}

export interface SubagentLogLine {
  direction: 'in' | 'out';
  line: string;
  ts: string;
}

export interface SubagentTranscript {
  summary: SubagentSummary;
  lines: SubagentLogLine[];
}

// One Runtime Host session row synthesized from the server's live registry.
export interface AgentLiveSession {
  source: 'manager';
  session_id: string;
  connected_at: string;
  ip: string;
  plugin_version: string;
  user_agent: string;
  instance_id?: string;
  manager_agent_id?: string;
  manager_name?: string;
  cli?: string;
  cli_adapters?: string[];
  hostname?: string;
  pid?: number;
  started_at?: string;
  paired_at?: string;
  working_dir?: string;
}

/** 매니저가 보고한 argv 토큰 하나와 그 출처 (ticket 20fff298).
 *  `value` 는 매니저가 이미 마스킹한 표시용 문자열이다 — 원문이 아니다. */
export interface LaunchArgEntry {
  value: string;
  /** `harness`/`effort`/`prompt` 는 **디스패치 시점** 입력이라 추정(`modes`)에는
   *  나타날 수 없고 `last_spawn` 의 실제 argv 에서만 귀속된다 (리뷰 3R). */
  source:
    | 'adapter' | 'model' | 'permission' | 'mcp' | 'session'
    | 'harness' | 'effort' | 'prompt'
    | 'runtime_profile' | 'unattributed';
  /** 실행 시점에만 정해지는 자리(프롬프트 본문, 세션 id)를 메운 값. */
  placeholder?: boolean;
}

/** spawn 경로 하나와 그 경로의 argv . 경로가 둘이고 argv 모양이 달라서
 *  (session 은 `--session-id`/`--input-format`, oneshot 은 `--print`) 하나만
 *  보여 주면 나머지 경로에서 실행되지 않는 명령을 보여 주게 된다. */
export interface LaunchModeSpec {
  mode: 'session' | 'oneshot';
  args: LaunchArgEntry[];
  /** argv 만으로는 드러나지 않는 조건부 동작(예: 역할 고정 여부에 따라 MCP 설정
   *  출처가 갈리는 것). 매니저가 계산해 보낸 문구를 그대로 보여준다. */
  notes: string[];
}

export interface LaunchEnvEntry {
  key: string;
  /** 매니저가 마스킹한 값. 자격증명 원문은 wire 에 오르지 않는다. */
  value: string;
  source: 'cli_home' | 'credential' | 'runtime_profile';
}

/** 실제로 spawn 된 한 번의 실행 사양 (ticket 20fff298 리뷰 2R).
 *
 *  `modes` 는 heartbeat 시점 정보만으로 만든 **추정**이라 디스패치 시점 입력
 *  (harness / 티켓 effort / 티켓별 프로파일)이 덮는 부분을 반영하지 못한다.
 *  이 필드는 spawn 사이트가 argv·env·cwd 를 확정한 직후 기록한 ground truth 다. */
export interface RecordedLaunchSpec {
  mode: 'session' | 'oneshot';
  bin: string | null;
  args: LaunchArgEntry[];
  /** 인자별 출처를 붙일 수 있었나 (리뷰 3R). 서버가 모르는 값을 false 로 접으므로
   *  구버전 매니저의 기록은 여기서 false 로 온다 — UI 는 그때 출처 열을 그리는
   *  대신 왜 없는지 말해야 한다. */
  args_attributed: boolean;
  cwd: string | null;
  env: LaunchEnvEntry[];
  context: {
    ticket_id: string | null;
    role: string | null;
    harness_keys: string[];
    effort: string | null;
    runtime_profile_id: string | null;
  };
  recorded_at: string;
}

/** 관리 대상 에이전트 하나의 "다음 spawn 시 실효 실행 사양" (ticket 20fff298). */
export interface AgentLaunchSpecEntry {
  agent_id: string;
  cli: string;
  /** 해석된 실행 파일 경로. resolve 실패 시 null 이고 사유가 bin_error 에. */
  bin: string | null;
  bin_error: string | null;
  /** 이 CLI 가 지원하는 spawn 경로들. **첫 항목이 기본 경로**다. */
  modes: LaunchModeSpec[];
  cwd: string | null;
  /** `'exact'` = 이 경로에서 그대로 돈다(런타임 프로파일이 고정).
   *  `'base'` = 기준 경로이고, 티켓 디스패치는 그 아래 티켓별 worktree 에서
   *  돌기 때문에 실제 프로세스 cwd 는 매번 다르다. */
  cwd_kind: 'exact' | 'base';
  mcp_config_path: string | null;
  model: string | null;
  permission: { tier: string; source: string; harness_mode: string | null };
  runtime_profile: { id: string; protocol: string; model: string | null; arg_count: number } | null;
  env: LaunchEnvEntry[];
  /** 마지막 실제 spawn 사양 (ground truth). 아직 없으면 null. */
  last_spawn: RecordedLaunchSpec | null;
  /** 디스패치 시점에만 정해져 **추정(`modes`)** 에 반영되지 않은 입력들의 이름.
   *  `last_spawn` 에는 이미 반영되어 있다. */
  varies_per_dispatch: string[];
  computed_at: string;
}

// One Runtime Host instance heartbeating against AWB.
/** Runtime Host 가 쓰는 ACP 어댑터 한 줄 (하트비트 `acp_adapters`).
 *  `source` = 어디서 온 어댑터인가: managed(운영자가 update_acp_adapter 로 올린 것) ·
 *  bundled(매니저와 함께 설치 — 정상) ·
 *  path(장비 전역 설치 — 번들 없는 구버전 매니저) · npx · override · builtin. */
export interface AcpAdapterReport {
  cli: string;
  package: string | null;
  version: string | null;
  source: 'override' | 'managed' | 'bundled' | 'path' | 'npx' | 'builtin';
}

/** Runtime Host 에 깔린 CLI 설치본 한 줄 (하트비트 `cli_installs`). */
/**
 * 세션/채팅의 agent 가 요청하고 운영자 승인을 기다리는 권한 상승 명령 하나.
 *
 * 소유자가 비밀번호 관리자에서 그 호스트의 비밀번호를 에이전트에게 허용하지 않았으면,
 * 운영자가 이 명령을 읽고 승인할 때만 실행된다 — agent 에게 상시 sudo 를 주면 그 agent 가
 * 곧 root 이기 때문이다. 기본값은 거부다: 승인 없이 창이 지나면 만료된다.
 */
export interface PrivilegedCommandRequest {
  request_id: string;
  account_id: string | null;
  agent_id: string;
  /** 런타임 이름이나 세션 제목. 서버가 세션의 제목을 모르면 비어 있다. */
  agent_name: string;
  /** 요청한 AWB 세션과 그 CLI, 그리고 Runtime Host. */
  session_id?: string | null;
  cli?: string | null;
  instance_id: string;
  host_id?: string | null;
  hostname: string;
  /** 내가 비밀번호 관리자에 저장해 둔 이 호스트의 비밀번호로 승인할 수 있다. */
  saved_password?: boolean;
  /** 승인하면 **이대로** 실행된다. 매니저가 서버에서 이 정본을 다시 받아 간다. */
  command: string;
  args: string[];
  cwd: string | null;
  /** agent 가 밝힌 이유 — 승인 판단의 근거다. */
  reason: string;
  status: 'pending' | 'approved' | 'running' | 'done' | 'denied' | 'expired';
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  ok: boolean | null;
  output: string;
  failure: string | null;
}

/** root 단계에 쓸 비밀번호: 방금 입력한 것, 또는 비밀번호 관리자에 저장된 것. */
export type SudoPassword = { password: string } | { use_saved_password: true };

export interface CliInstallEntry {
  cli: string;
  path: string;
  version: string | null;
  /** 사람이 읽는 설치 방법 — `npm --prefix /home/x/.npm-global`, `snap package` 등. */
  method: string;
  /** AWB 가 이 설치본을 올릴 수 있는지. false 면 방법만 보여주고 버튼은 감춘다. */
  updatable: boolean;
  /** 이 **설치본**의 최신 배포 버전. npm 채널에서 온 설치본만 값이 있고,
   *  snap/brew 처럼 다른 채널에서 온 것은 `null`(= 모른다). 구버전 매니저는
   *  아예 보내지 않으므로 `undefined` 와 `null` 은 뜻이 다르다 — 전자는
   *  CLI 단위 값으로 접고, 후자는 "최신 모름" 으로 둔다. */
  latest_version?: string | null;
  /** 올리려면 root 가 필요한지. true 면 Update 를 누를 때 비밀번호를 묻고 일회용
   *  sudo 티켓을 함께 보낸다. false 면 묻지 않는다. */
  needs_sudo: boolean;
  active: boolean;
}

export interface AgentManagerInstance {
  instance_id: string;
  host_id?: string | null;
  agent_id: string;
  account_id: string | null;
  mode: 'manager';
  hostname: string;
  plugin_version: string;
  cli: string;
  cli_adapters: string[];
  runtime_capabilities?: Record<string, RuntimeHealth>;
  pid: number;
  started_at: string;
  last_seen_at: string;
  // Runtime Host display name; the wire name is retained for manager compatibility.
  agent_name?: string | null;
  // The host's tags, kept by AWB and not by the manager.
  tags?: string[];
  // ST-4 manager-mode fields. Daemons/proxies leave these undefined.
  agent_ids?: string[];
  working_dirs?: string[];
  paired_at?: string;
  // Per-managed-agent CLI credential metadata. One row per supervised
  // agent the manager could read auth state for. Older managers leave
  // this undefined; the UI degrades to "no credential metadata" then.
  agent_credentials?: AgentCredentialEntry[];
  // 관리 대상 에이전트별 실효 실행 사양 (ticket 20fff298). REST 전용이라
  // SSE 로는 오지 않는다 — `agent_instance_update` 는 재조회 힌트로만 쓴다.
  // `undefined` 는 **매니저가 이 필드를 보고하지 않음**(구버전), `[]` 는
  // **보고했지만 대상 에이전트가 없음**이다. 화면은 이 둘을 다르게 그려야 한다.
  agent_launch_specs?: AgentLaunchSpecEntry[];
  // Live worktrees + pool-lease state across the manager's supervised agents
  // (ticket 72fc244f). One row per live/leased worktree under each working_dir's
  // `.awb/wt/`. `ticket_title` is joined server-side on the instance-list fetch.
  // Older managers leave this undefined; the "Live worktrees" panel hides then.
  active_worktrees?: WorktreeStatusEntry[];
  // Per-CLI model lists the manager's installed CLIs accept (cliType →
  // model ids), gathered via each adapter's listModels() at boot. Drives the
  // per-agent model selector in ManagedAgentDialog. Older managers leave
  // this undefined; the UI degrades to a free-text model input then.
  available_models?: Record<string, string[]>;
  // 이 장비에 설치된 CLI 들의 버전(cliType → `--version`). `update_cli` 버튼 옆에
  // 현재 버전을 보여주고, 업데이트 후 바뀐 값을 그대로 드러낸다. 버전을 못 읽은
  // CLI 는 키가 없고, 구버전 매니저는 필드 자체를 보내지 않는다.
  cli_versions?: Record<string, string>;
  // 같은 CLI 들의 최신 배포 버전(cliType → npm latest). 설치 버전과 짝을 이뤄
  // Update 버튼을 활성/비활성으로 가른다(utils/cliVersions 의 cliUpdateState).
  // 조회 실패·npm 배포가 아닌 CLI 는 **키가 없고, 그건 "최신" 이 아니라 "모름"**
  // 이다 — 그 경우 버튼을 잠그면 올릴 수 있는데도 못 올리게 된다.
  cli_latest_versions?: Record<string, string>;
  // 설치본 단위 목록 — 같은 `cli` 가 여러 줄일 수 있고 그게 정상이다(한 호스트에
  // vLLM 백엔드용 두 번째 claude 를 두는 구성). `active` 가 "지정 없이 spawn 하면
  // 실행될 설치본", `path` 는 `update_cli` 의 `args.bin` 으로 그대로 돌아간다.
  // 구버전 매니저는 보내지 않으므로, 없으면 화면은 `cli_versions` 한 줄로 접는다.
  cli_installs?: CliInstallEntry[];
  // 이 장비가 쓰는 ACP 어댑터와 버전. **어댑터 버전이 세션의 모델 목록·capability 를
  // 정한다** — 어댑터가 모델 id 를 자기 번들에 하드코딩하므로, CLI 를 올려도 어댑터가
  // 뒤처지면 새 모델을 세션에서 고를 수 없다(실측: claude-agent-acp 0.79.0 이 세 호스트에서
  // 조용히 5버전 썩어 Opus 5.5 가 세션에 안 떴다). 구버전 매니저는 보내지 않는다.
  acp_adapters?: AcpAdapterReport[];
  // 위 어댑터 패키지의 npm 최신 버전(패키지명 → 버전). 조회 실패는 키가 없다(= 모름).
  acp_adapter_latest_versions?: Record<string, string>;
  // 이 매니저 빌드가 지원하는 기능 플래그(하트비트 `manager_capabilities`). 화면은 기능이 있는
  // 매니저에만 그 기능의 버튼을 낸다 — 예: `acp_adapter_update` 가 없으면 어댑터 Update 를 숨긴다.
  // 구버전 매니저는 보내지 않는다(= 아무 기능도 광고하지 않음).
  manager_capabilities?: string[];
  // Self-update fields — manager-mode only (managed by the manager's
  // UpdateChecker). Pre-update managers leave these undefined; the UI's
  // version compare degrades to "no info" in that case.
  latest_version?: string | null;
  update_available?: boolean;
  // 디스크 설치본 버전. plugin_version(실행 중)과 다르면 restart_required — 프로세스 밖에서
  // `npm i -g` 가 돌아 재기동만 남은 상태. 구버전 매니저는 undefined.
  installed_version?: string | null;
  restart_required?: boolean;
  // How the manager was installed. npm is the only distribution channel, so
  // 'npm-global' is the sole auto-updatable mode (Update button works).
  // null: npm on the host has not answered yet (update_last_error says why).
  // Anything else renders "manual updates only": 'unknown' (no npm there),
  // the retired 'git' mode still reported by managers that haven't updated
  // yet, or a manager too old to send the field at all.
  install_mode?: 'npm-global' | 'unknown' | 'git' | null;
  // Active npm update channel: 'latest', a dist-tag, an exact version, or
  // 'off' when the operator pinned the build (badge reads "(pinned)").
  update_channel?: string | null;
  update_last_checked_at?: string | null;
  update_last_error?: string | null;
  // 업데이트 실패 버전·사유 — 실패한 버전만 스킵하고 새 버전 오퍼는 막지 않는다.
  // `null` = 실패 없음, undefined = 모르는 구버전 매니저.
  update_skipped_version?: string | null;
  update_failed_version?: string | null;
  update_failure_reason?: string | null;
  open_breaker_count?: number;
  /** ticket 3d180f85 — per-reason count of dispatches suppressed by the manager's
   *  provision-spanning twin guard (e.g. { inflight_dispatch: 3 }). Informational
   *  (the guard working as intended), not a degraded-state signal. */
  dispatch_suppression_counts?: Record<string, number>;
  /** ticket d34075b5 — per-reason count of dispatches BLOCKED at the manager's
   *  worktree / push-credential preflight gate (e.g. { 'worktree:pool_exhausted': 2 }).
   *  Unlike dispatch_suppression_counts this IS a degraded-state signal — a dropped
   *  dispatch — so `degradedReason` surfaces it (esp. shared-pool exhaustion). */
  dispatch_block_counts?: Record<string, number>;
  /** ticket e299c6b3 — CLI spawn-failure telemetry. spawn_failure_count 는 부팅
   *  이후 monotonic 총계, last_spawn_error* 는 가장 최근의 미해소 실패를 기술한다
   *  (해당 CLI 가 다시 spawn 되면 null). null 이 아닌 last_spawn_error 는
   *  degraded-state 신호다(degradedReason 참고). */
  spawn_failure_count?: number;
  last_spawn_error?: string | null;
  last_spawn_error_cli?: string | null;
  last_spawn_error_at?: string | null;
  /** Latest error-log upload among the manager identity and its managed agents. */
  last_error_upload_at?: string | null;
}

export interface RuntimeHealth {
  installed: boolean;
  healthy: boolean;
  version: string | null;
  reason: string | null;
  capabilities: {
    protocol: 'stream-json' | 'jsonl' | 'acp';
    session: 'oneshot' | 'persistent' | 'resumable';
    native_mcp: boolean;
    native_approvals: boolean;
    steering: boolean;
    cancellation: boolean;
    usage: 'none' | 'tokens' | 'tokens-and-cost';
    collaboration: Array<'delegated' | 'swarm'>;
    skill_delivery: Array<'prompt' | 'filesystem' | 'native'>;
    /** 등급별 표현력 (ticket 5851e435). Runtime Host 가 보고하지 않는 구버전
     *  매니저에서는 undefined — "알 수 없음"이며 기본값을 지어내지 않는다. */
    permission_tiers?: Record<'strict' | 'approve' | 'trusted', 'native' | 'approximated' | 'unsupported'>;
  };
  /** Hermes 전용: Runtime Host가 현재 열거할 수 있는 프로파일 이름 목록. */
  profiles?: string[];
}

export interface SkillVersion {
  id: string;
  account_id: string;
  skill_id: string;
  version: number;
  body: string;
  support_files: Array<{ path: string; content: string }>;
  digest: string;
  created_by: string;
  source_proposal_id: string;
  created_at: string;
}

export interface Skill {
  id: string;
  /** null = global (inherited by every account). See docs/catalog-scopes.md. */
  account_id: string | null;
  /** Server-computed from account_id — render this rather than re-deriving. */
  scope?: 'global' | 'account';
  /** true when this GLOBAL row is overridden by a account fork of the same
   *  slug. Only present with `?include_shadowed=1`. */
  shadowed?: boolean;
  slug: string;
  name: string;
  description: string;
  status: 'active' | 'quarantined';
  /** Where the definition came from: authored here, the in-repo built-in pack,
   *  or an external git tap. Determines whether a sync may republish it. */
  source_kind?: 'local' | 'builtin' | 'tap';
  source_id?: string;
  source_path?: string;
  source_version?: string;
  source_license?: string;
  source_author?: string;
  created_at: string;
  updated_at: string;
}

/** An external git registry AWB can pull global skills from. Admin-only. */
export interface SkillTap {
  id: string;
  name: string;
  repo_url: string;
  ref: string;
  path: string;
  enabled: number;
  allowed_licenses: string;
  last_synced_at: string | null;
  last_sync_status: '' | 'ok' | 'error';
  last_sync_error: string;
  last_synced_commit: string;
  last_sync_summary: Record<string, any> | null;
  created_at: string;
  updated_at: string;
}

export interface SkillSyncSummary {
  created: number;
  updated: number;
  alreadyCurrent: number;
  quarantined: number;
  conflicted: number;
  skipped: number;
  details: string[];
}

export interface SkillDetail extends Skill {
  versions: SkillVersion[];
}

export interface SkillProposal {
  id: string;
  account_id: string;
  skill_id: string;
  title: string;
  body: string;
  support_files: Array<{ path: string; content: string }>;
  digest: string;
  status: 'pending' | 'approved' | 'rejected';
  source_agent_id: string;
  source_run_id: string;
  reviewed_by: string;
  review_note: string;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface HermesChildRun {
  id: string;
  account_id: string;
  parent_run_id: string;
  parent_agent_id: string;
  runtime_child_id: string;
  strategy: 'delegated' | 'swarm';
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  depth: number;
  budget: number;
  title: string;
  summary: string;
  runtime_metadata: Record<string, unknown>;
  started_at: string;
  finished_at: string | null;
}

/**
 * Per-managed-agent CLI credential snapshot, reported on the manager's
 * heartbeat. Mirrors AgentCredentialEntry on the manager + server. Never
 * carries the raw token.
 *
 * `kind`:
 *   - 'subscription' — per-agent OAuth credential (OAuth file in cli-home).
 *   - 'api_key' — env-var auth; no expiry concept.
 *   - 'operator_home' — fallback symlink/copy of operator's HOME credential.
 *   - 'unknown' — file present but unrecognized shape.
 *   - 'missing' — no credential file on disk for this agent.
 */
export interface AgentCredentialEntry {
  agent_id: string;
  cli: string;
  kind: 'subscription' | 'api_key' | 'operator_home' | 'unknown' | 'missing';
  /** OAuth access-token expiry (Unix ms); null when not applicable. */
  expires_at_ms: number | null;
  refresh_token_present: boolean;
}

/**
 * One live worktree reported on a manager heartbeat (ticket 72fc244f). Mirrors
 * WorktreeStatusEntry on the manager + server. `ticket_title` is joined
 * server-side on the admin instance-list fetch (absent on the raw SSE payload).
 */
export interface WorktreeStatusEntry {
  /** The managed-agent base working_dir whose `.awb/wt/` root this sits under. */
  working_dir: string;
  /** Absolute worktree path (`<working_dir>/.awb/wt/<slot>`). */
  path: string;
  /** Last path segment: `shared-<i>` (shared pool slot) or `<ticket8>` (per_ticket). */
  slot: string;
  mode: 'shared' | 'per_ticket';
  /** Full ticket uuid when known (shared active lease / live per_ticket), else null. */
  ticket_id: string | null;
  /** Current branch; null when detached / at base HEAD. */
  branch: string | null;
  /** allocated = holding a task; idle = warm/free; orphaned = active lease with
   *  no live owner past the reclaim grace (a leak the manager's reaper reclaims). */
  state: 'allocated' | 'idle' | 'orphaned';
  /** A live worker session / subagent currently owns this worktree's ticket. */
  live: boolean;
  /** Human ticket title, joined server-side from ticket_id (null when unknown). */
  ticket_title?: string | null;
}

// ST-5 — pairing tokens. PairingTokenMint is the response of
// POST /admin/agent-manager/pair (raw token shown ONCE); PairingTokenSafe is
// the masked listing form (no `token` field). Both share the rest of the
// shape so list rows can render the same metadata.
export interface PairingTokenSafe {
  id: string;
  code: string;
  account_id: string;
  created_by_user_id: string;
  agent_name?: string;
  created_at: string;
  expires_at: string;
  redeemed_at: string | null;
  redeemed_instance_id: string | null;
}

export interface PairingTokenMint extends PairingTokenSafe {
  token: string; // raw bearer — show once, never persist client-side beyond the modal session
}

// ST-4 control commands surfaced to the manager-mode instance over SSE. The
// UI maps each to a button on the instance detail panel.
export type AgentManagerCommandKind =
  | 'spawn_agent'
  | 'stop_agent'
  | 'restart_agent'
  | 'restart_all_agents'
  | 'reload_config'
  | 'update_plugins'
  | 'refresh_mcp_config'
  | 'update_manager'
  | 'restart_manager'
  // ticket 40110b64 — 호스트에 설치된 CLI 들의 모델 목록을 다시 열거한다.
  // 매니저 프로세스는 재시작되지 않고 실행 중 세션도 끊기지 않는다.
  | 'refresh_available_models'
  // 호스트에 설치된 CLI 자체를 최신으로 올린다(`claude update` / `codex update`).
  // args: { cli? }. 범위는 에이전트가 아니라 Runtime Host 전체.
  | 'update_cli'
  // 같은 호스트의 올릴 수 있는 설치본을 **전부** 올린다. args: { sudo_ticket? }.
  // 무엇을 올릴지는 매니저가 자기 설치 열거로 정한다 — 화면이 목록을 실어 보내면
  // 그 목록이 낡은 순간 엉뚱한 설치본을 올리게 된다.
  | 'update_all_clis'
  // ACP 어댑터를 올린다. args: { cli? } — 생략하면 전부. 매니저 홈에 설치하고 매니저 번들본과
  // 비교해 더 새 쪽을 쓴다(번들본은 의존성 범위에 묶여 새 어댑터를 따라오지 못한다).
  | 'update_acp_adapter';

export interface AgentManagerCommandResult {
  ok: boolean;
  command_id: string;
  issued_at: string;
}

/**
 * 디스패치한 제어 커맨드의 종단 결과 (ticket 40110b64).
 *
 * `AgentManagerCommandResult` 의 202 는 "SSE 로 실어 보냈다" 는 수락 신호일 뿐이다.
 * 화면이 완료를 판정하려면 그 `command_id` 의 ack 를 직접 조회해야 한다 — 하트비트
 * 도착 같은 간접 신호는 커맨드와 무관한 정기 하트비트로도 충족되기 때문이다.
 *
 * `unknown` = 서버가 그 id 를 모른다(오타) 또는 ack 없이 원장 TTL 이 지났다.
 */
export interface AgentManagerCommandOutcome {
  state: 'pending' | 'ok' | 'error' | 'unknown';
  command_id: string;
  instance_id?: string;
  command?: string;
  /** 매니저가 ack 에 실어 보낸 결과 문자열. pending/unknown 이면 빈 문자열. */
  detail: string;
  /** 매니저가 실은 기계용 결과 코드(예: `npm_slow`). 예전 매니저는 보내지 않는다. */
  code?: string | null;
  issued_at?: string;
  acked_at: string | null;
}

export interface ManagedAgentCreateBody {
  name: string;
  /** Catalog CLI id — validated by the server catalog, not a client union. */
  cli: string;
  working_dir?: string;
  manager_agent_id: string;
  runtime_config: AgentRuntimeConfig;
  account_id?: string | null;
  description?: string;
  /** Optional per-agent CLI credential — see Agent.credential_id. */
  credential_id?: string | null;
  /** Optional per-agent default model — see Agent.model. */
  model?: string | null;
  /** Optional Claude backend profile id ('' / undefined = inherit board / global default, 'none' = Anthropic default) — see Agent.cli_runtime_profile. */
  cli_runtime_profile?: string | null;
}

// ─── Workflow Health (ticket 3970db66 — /admin/workflow-health/*) ──────────

export interface WorkflowHealthTicketUsage {
  ticket_id: string;
  ticket_title: string;
  input_tokens: number;
  output_tokens: number;
  total_cost_usd: number;
  runs: number;
}

/** Token/cost usage rollup (ticket 6dd3f968) — see server AgentUsageService.
 *  All money/token figures are a LOWER BOUND: only Claude-family CLIs report
 *  a dollar cost (Codex has no cost concept, DeepSeek's is deliberately
 *  nulled — see `coverage` / `priced_runs` to gauge how much of the window
 *  is actually instrumented). `null` on the two derived fields means "no
 *  priced runs in this window to estimate from", not zero. */
export interface WorkflowHealthTokenUsage {
  window_minutes: number;
  coverage: { runs_with_usage: number; runs_total: number };
  totals: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
    total_cost_usd: number;
  };
  priced_runs: number;
  avg_cost_per_run_usd_priced_only: number | null;
  top_tickets: WorkflowHealthTicketUsage[];
  suppressed_attempts_in_window: number;
  estimated_saved_usd: number | null;
}

// Board-less rollup (docs/tickets.md → Workflow health): only the usage rollups
// survive — storms / respawns / suppressions went with the respawn-storm
// detector, and there is no `?board_id=` filter any more.
export interface WorkflowHealthRollup {
  generated_at: string;
  window_minutes: number;
  // null when the usage sub-query itself failed (controller-level defensive
  // catch) — the tile must render an empty/unavailable state, not a zeroed one.
  token_usage: WorkflowHealthTokenUsage | null;
}

/** All-time/장기 구간 누적 사용량 (ticket 8d5c6f5d 설계 → 090abc77 노출) — server
 *  AgentUsageService.getLongTermUsageStats. `from: null`은 하한 없음(all-time)을
 *  뜻한다. 롤업(영속) + 아직 reap 안 된 live 구간을 day-aligned로 합산한 값이라
 *  WorkflowHealthTokenUsage(윈도우)와 달리 마진/gap이 없다. */
export interface WorkflowHealthLongTermUsage {
  from: string | null;
  to: string;
  coverage: { runs_with_usage: number; runs_total: number };
  totals: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
    total_cost_usd: number;
  };
  priced_runs: number;
  avg_cost_per_run_usd_priced_only: number | null;
}

// ─── Orchestration mode (팀 기반 자율 업무 오케스트레이션) ────────────────────
// A Team of Agents led by one orchestrator plans a Mission at runtime and
// delegates its Steps to members. Mirrors the server projections in
// modules/orchestration/orchestration-{team,mission}.service.ts.

export type OrchestrationMissionStatus =
  | 'draft'
  | 'planning'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type OrchestrationStepStatus =
  | 'pending'
  | 'ready'
  | 'dispatched'
  | 'running'
  | 'done'
  | 'failed'
  | 'blocked'
  | 'skipped'
  | 'cancelled'
  /** lease 만료 + retry_policy='manual' — 자동 재실행이 금지된 복구 대기 상태. */
  | 'needs_recovery'
  /** confirm 노드가 사람의 Pass/Fail 판정을 기다리는 durable pause(티켓 5dbe4aa2). */
  | 'awaiting_user';

/**
 * Where a mission's steps run inside their project's folder: `shared` = in the
 * folder itself (members on one host share the tree), `isolated` = a fresh
 * checkout per step under it. See the server's MemberFolderScope.
 */
export type OrchestrationFolderScope = 'shared' | 'isolated';

/**
 * A roster slot, as declared in the team editor: Runtime Host + CLI + model
 * (+ credential / backend / execution config). No folder — a team is reused
 * across missions, and each mission's projects decide where a slot works (that
 * project's folder on the slot's host).
 */
export interface OrchestrationSlotSpecInput {
  label?: string;
  manager_agent_id: string;
  cli: string;
  model?: string | null;
  credential_id?: string | null;
  cli_runtime_profile?: string | null;
  runtime_config?: Record<string, any> | null;
}

/** The same spec read back, with the names the UI renders. */
export interface OrchestrationSlotRuntime extends OrchestrationSlotSpecInput {
  manager_name: string;
  manager_online: boolean;
  model: string | null;
  credential_id: string | null;
  cli_runtime_profile: string | null;
  runtime_config: Record<string, any> | null;
}

export interface OrchestrationTeamMember {
  /** The slot's address — a mission excludes it, and assigns steps to it, by this id. */
  id: string;
  agent_name: string;
  agent_type: string;
  is_online: boolean;
  role_label: string;
  capabilities: string;
  max_concurrent: number;
  position: number;
  /** null for a legacy row saved before slots carried a spec — re-save to edit. */
  runtime: OrchestrationSlotRuntime | null;
}

/**
 * 이번 미션에서만 함께 쓰는 임시 멤버 — 팀 로스터에 기록되지 않는다.
 * 서버의 MissionExtraMember 와 같은 모양이다.
 */
export interface OrchestrationMissionExtraMember {
  /** 로스터 주소 — step 이 배정되는 값. */
  slot_id: string;
  role_label: string;
  capabilities: string;
  max_concurrent: number;
  spec: OrchestrationSlotSpecInput;
}

/** 새 미션에 얹을 임시 멤버 입력 — 저장 전이라 agent_id 가 아직 없다. */
export interface OrchestrationMissionExtraMemberInput {
  runtime: OrchestrationSlotSpecInput;
  role_label?: string;
  capabilities?: string;
  max_concurrent?: number;
}

export interface OrchestrationTeam {
  id: string;
  account_id: string | null;
  /** account_id가 null이면 true — 모든 account에서 보이는 글로벌 팀. */
  is_global: boolean;
  /** 이 팀을 만든 account; 글로벌 팀을 편집할 수 있는 유일한 account. */
  owner_account_id: string | null;
  /** 글로벌 팀 전용: orchestrator가 create_orchestration_mission으로 대상 지정 가능한 account 목록. */
  allowed_account_ids: string[];
  name: string;
  description: string;
  orchestrator_name: string;
  orchestrator_online: boolean;
  orchestrator_runtime: OrchestrationSlotRuntime | null;
  orchestrator_prompt: string;
  max_parallel_steps: number;
  max_open_missions: number;
  enabled: boolean;
  members: OrchestrationTeamMember[];
  active_mission_count: number;
  created_at: string;
  updated_at: string;
}

export interface OrchestrationStepArtifact {
  kind: string;
  ref: string;
  label: string;
}

export interface OrchestrationCompletionCriterion {
  key: string;
  description: string;
  met: boolean;
  met_at: string | null;
  note?: string;
}

export type OrchestrationPostActionCondition = 'always' | 'on_success' | 'on_failure';
export type OrchestrationPostActionStatus = 'pending' | 'dispatched' | 'dispatch_failed' | 'skipped';

export interface OrchestrationPostAction {
  action_id: string;
  order: number;
  condition: OrchestrationPostActionCondition;
  status: OrchestrationPostActionStatus;
  run_id?: string | null;
  room_id?: string | null;
  error?: string;
  dispatched_at?: string | null;
}

/** One project a mission works on. `branch` '' = the project's default branch. */
export interface OrchestrationMissionProjectInput {
  project_id: string;
  branch?: string;
}

export interface OrchestrationMissionProject {
  project_id: string;
  branch: string;
  /** Resolved project name ('' when the project no longer exists). */
  name: string;
}

/** A started mission's frozen roster: which slot works on which project, in which folder. */
export interface OrchestrationMissionRoster {
  folder_scope: OrchestrationFolderScope;
  orchestrator: { name: string; project_id: string; working_dir: string } | null;
  members: Array<{
    slot_id: string;
    kind: string;
    name: string;
    nickname?: string;
    role_label: string;
    cli: string;
    model: string | null;
    max_concurrent: number;
    projects: Array<{ project_id: string; working_dir: string }>;
  }>;
}

// Mission repo (docs/tickets.md): `project_id` replaces the repository-Resource
// `resource_id` (same ids after migration — read `resource_id` as a fallback).
export interface OrchestrationRepoRef {
  project_id?: string;
  /** @deprecated legacy stored key — read-only fallback for `project_id`. */
  resource_id?: string;
  url?: string;
  branch?: string;
}

export interface OrchestrationCounts {
  total: number;
  done: number;
  failed: number;
  inFlight: number;
  pending: number;
  /** 사람의 confirm 판정을 기다리는 step 수(티켓 5dbe4aa2). pending 과 별개 축. */
  awaitingUser: number;
  /**
   * 사용자에게 온 실행 승인 요청 수(docs/orchestration.md "실행 승인"). step 상태가 아니라 요청에서
   * 센다 — 승인을 기다리는 멤버의 step 은 `running` 그대로다. 구 서버 응답에는 없다.
   */
  awaitingApproval?: number;
}

export type OrchestrationApprovalDecision = 'allow' | 'allow_session' | 'deny';

/** 미션 runtime 의 도구 사용 승인 요청 하나(docs/orchestration.md "실행 승인"). */
export interface OrchestrationApproval {
  id: string;
  mission_id: string;
  step_id: string | null;
  step_key: string | null;
  /** 'member' | 'orchestrator' */
  requester_role: string;
  requester_agent_id: string;
  requester_name: string;
  tool_name: string;
  title: string;
  description: string;
  /** 도구 입력(JSON, 잘린 사본). 표시용. */
  input: string;
  can_allow_session: boolean;
  status: 'pending' | 'approved' | 'denied' | 'cancelled';
  /** 지금 답할 쪽 — 'orchestrator' | 'user'. */
  route: 'orchestrator' | 'user';
  /** orchestrator_trusted | orchestrator_not_trusted | orchestrator_request | orchestrator_escalated | orchestrator_timeout | orchestrator_unreachable */
  route_reason: string;
  routed_at: string;
  decision: OrchestrationApprovalDecision | null;
  decided_by_type: 'orchestrator' | 'user' | 'system' | null;
  decided_by_name: string;
  decision_note: string;
  decided_at: string | null;
  created_at: string;
}

/** Mission 단위 사용자 확인 강도(티켓 5dbe4aa2). */
export type OrchestrationConfirmPolicy = 'none' | 'auto' | 'key_steps' | 'every_step';

/**
 * 미션 대화에서 사람이 발화할 수 있는가 — 티켓 9cfd8161.
 *
 * `open`(기본) 계정 운영자면 참여자가 아니어도 발화 · `participants_only`
 * 참여자만 발화 · `off` 아무도 발화 불가(읽기 전용). 세 값 모두 읽기는 막지 않는다.
 */
export type OrchestrationUserChatMode = 'open' | 'participants_only' | 'off';

/** confirm 노드에 사람이 내린 판정. */
export interface OrchestrationConfirmDecision {
  verdict: 'pass' | 'fail';
  feedback: string;
  decided_by_user_id: string;
  decided_by_name: string;
  decided_at: string;
  visit: number;
}

export interface OrchestrationMissionListItem {
  id: string;
  account_id: string;
  team_id: string;
  team_name: string;
  title: string;
  status: OrchestrationMissionStatus;
  orchestrator_agent_id: string | null;
  orchestrator_name: string;
  plan_version: number;
  counts: OrchestrationCounts;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
  /**
   * 지금 진행 중인 step 들 — 목록 카드가 "몇 개 남았나"를 넘어 **무엇이** 돌고 있고
   * 마지막 신호가 언제인지까지 말할 수 있게 한다. 구 서버 응답에는 없으므로 옵셔널.
   */
  live_steps?: OrchestrationMissionLiveStep[];
}

/** 목록 카드용 진행 중 step 한 줄. `last_signal_at` 은 heartbeat → 시작 → 디스패치 순 첫 값. */
export interface OrchestrationMissionLiveStep {
  id: string;
  step_key: string;
  title: string;
  status: OrchestrationStepStatus;
  last_signal_at: string | null;
}

/**
 * step 이 지금 실제로 무엇을 하고 있는지의 한 줄.
 *
 * `cli` 는 매니저가 step 방에 중계한 CLI 툴 하트비트(몇 초 단위, 에이전트가 한 번도
 * 보고하지 않아도 찍힌다), `agent` 는 에이전트 자신의 진행 보고다. 진행 중인 step 에만
 * 채워지고, 진행 중인데도 null 이면 "디스패치 후 아무 신호 없음"이라는 신호다.
 */
export interface OrchestrationStepActivity {
  at: string;
  source: 'cli' | 'agent';
  text: string;
}

/**
 * step 작업 세션의 한 줄. `kind` 가 렌더링을 가른다 — `system` 은 AWB 가 넣은
 * 지시(work order·재연결 요청)라 접어서 제목만 보이고, `progress` 는 CLI 툴
 * 하트비트라 한 줄 muted 로, `agent` 는 담당자의 보고라 본문으로 그린다.
 */
export type OrchestrationStepSessionKind = 'system' | 'agent' | 'progress' | 'user';

export interface OrchestrationStepSessionItem {
  id: string;
  at: string;
  kind: OrchestrationStepSessionKind;
  sender_type: string;
  sender_id: string;
  sender_name: string;
  text: string;
  /** 메시지에 묶인 파일 메타. 바이트는 `getOrchestrationStepAttachment` 로 따로 받는다. */
  attachments?: OrchestrationStepAttachment[];
}

/** step 방 첨부 메타. `is_media` 면 화면이 썸네일/플레이어로 그린다. */
export interface OrchestrationStepAttachment {
  id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  is_media: boolean;
  uploaded_by_type: string;
  uploaded_by_id: string;
  uploaded_by: string;
  created_at: string;
}

/**
 * 미션 검증 증거 한 장 — step 방·미션 방의 이미지·동영상. `step_id` 가 null 이면 미션 방
 * (사람이나 orchestrator 가 올린 것)이고, 그 바이트는 채팅 경로로 읽는다(사람이 참여자다).
 */
export interface OrchestrationEvidenceItem {
  id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  uploaded_by_type: string;
  uploaded_by_id: string;
  uploaded_by: string;
  created_at: string;
  room_id: string;
  message_id: string;
  step_id: string | null;
  step_key: string;
  step_title: string;
}

export interface OrchestrationStepSession {
  step_id: string;
  step_key: string;
  room_id: string | null;
  /** 최신순(DESC). 화면은 역순으로 그린다. */
  items: OrchestrationStepSessionItem[];
  has_more: boolean;
  next_before_id: string | null;
}

export interface OrchestrationStep {
  id: string;
  step_key: string;
  title: string;
  instructions: string;
  acceptance_criteria: string;
  depends_on: string[];
  /** The roster slot the orchestrator assigned the step to. Absent on old server responses. */
  assignee_slot?: string | null;
  /** The execution identity the step runs as (slot × project folder). */
  assignee_agent_id: string | null;
  assignee_name: string;
  assignee_online: boolean;
  /** The mission project the step works on. Absent on old server responses. */
  project_id?: string | null;
  project_name?: string;
  /** The folder the step runs in on its host ('' when unassigned). */
  working_dir?: string;
  status: OrchestrationStepStatus;
  position: number;
  plan_version: number;
  room_id: string | null;
  result_summary: string;
  artifacts: OrchestrationStepArtifact[];
  attempt: number;
  max_attempts: number;
  dispatched_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  /** isolated 미션에서 이 step 의 project 폴더 아래 체크아웃 상대 경로. */
  workspace_folder: string;
  /** loop 재진입 횟수(1-based, 미실행 0). attempt(같은 iteration의 재시도)와 다른 축. */
  visit: number;
  /** 마지막으로 보고된 verdict — 조건 분기의 근거. '' = 없음. */
  verdict: string;
  /** 'auto' | 'manual'. manual 이면 lease 만료 시 자동 재실행 대신 needs_recovery. */
  retry_policy: string;
  /** needs_recovery 사유. 다른 상태에서는 ''. */
  recovery_reason: string;
  /** 마지막 생존 신호 시각 — 리퍼 타임아웃의 기준선. */
  last_heartbeat_at: string | null;
  /** confirm 노드의 사용자 판정. null = 아직 판정 전/해당 없음. */
  confirm_decision: OrchestrationConfirmDecision | null;
  /** 진행 중 step 의 최신 활동. 구 서버 응답에는 없으므로 옵셔널. */
  activity?: OrchestrationStepActivity | null;
  /** 이 step 방에 올라온 이미지·동영상 수. 구 서버 응답에는 없으므로 옵셔널. */
  evidence_count?: number;
}

// ── 실행 그래프(티켓 1ca9e49b) ───────────────────────────────────────────────

export type OrchestrationGraphNodeKind = 'task' | 'evaluator' | 'router' | 'confirm';
export type OrchestrationGraphEdgeKind = 'sequence' | 'conditional' | 'loop_back';
export type OrchestrationGraphJoinPolicy = 'all' | 'any';

export interface OrchestrationGraphCondition {
  status?: string[];
  verdict?: string[];
}

export interface OrchestrationGraphNode {
  key: string;
  kind: OrchestrationGraphNodeKind;
  join: OrchestrationGraphJoinPolicy;
  max_visits: number;
}

export interface OrchestrationGraphEdge {
  from: string;
  to: string;
  kind: OrchestrationGraphEdgeKind;
  when?: OrchestrationGraphCondition;
  label?: string;
}

export interface OrchestrationGraphSpec {
  version: number;
  nodes: OrchestrationGraphNode[];
  edges: OrchestrationGraphEdge[];
  entry: string[];
  terminal: string[];
  max_total_visits: number;
}

export interface OrchestrationTimelineEvent {
  id: string;
  type: string;
  step_id: string | null;
  step_key: string;
  actor_type: string;
  actor_id: string;
  actor_name: string;
  message: string;
  data: Record<string, any> | null;
  created_at: string;
  /** 같은 created_at 안의 삽입 순서 — 커서 페이지네이션의 타이브레이커. */
  write_seq?: number;
}

export interface OrchestrationMissionDetail extends OrchestrationMissionListItem {
  objective: string;
  context: string;
  acceptance_criteria: string;
  method: string;
  completion_criteria: OrchestrationCompletionCriterion[];
  post_actions: OrchestrationPostAction[];
  /**
   * 이번 미션에서만 제외된 팀 멤버(행 id) 목록. `[]` = 제외 없음.
   * 구 서버 응답에는 없으므로 옵셔널 — 없을 때는 제외 없음으로 취급한다.
   */
  excluded_member_ids?: string[];
  /**
   * 이번 미션에서만 함께 쓰는 임시 멤버. 팀 로스터에 기록되지 않는다.
   * 구 서버 응답에는 없으므로 옵셔널 — 없을 때는 추가 없음으로 취급한다.
   */
  extra_members?: OrchestrationMissionExtraMember[];
  /** 이 미션의 project 들 — 첫 항목이 primary. 이름은 서버가 조회해 붙인다(사라진 project 는 ''). */
  projects: OrchestrationMissionProject[];
  /** step 이 project 폴더 자체에서 도는지(shared), step 별 체크아웃에서 도는지(isolated). */
  folder_scope: OrchestrationFolderScope;
  /** 시작 때 확정한 로스터(누가 어느 project 를 어느 폴더에서 맡는지). 시작 전이면 null. */
  roster: OrchestrationMissionRoster | null;
  /** isolated 미션의 step 체크아웃 루트(project 폴더 기준 상대 경로). */
  resolved_workspace_folder: string;
  workspace_folder: string;
  checkout_mode: 'reuse' | 'fresh';
  plan_summary: string;
  result_summary: string;
  failure_reason: string;
  room_id: string | null;
  max_parallel_steps: number;
  max_steps: number;
  max_plan_versions: number;
  step_timeout_minutes: number;
  created_by_type: string;
  created_by: string;
  /** 그래프 모드 여부 — false면 기존 depends_on 실행 계약 그대로다. */
  graph_enabled: boolean;
  /** 확정된 실행 그래프. null = wave/DAG 모드. */
  graph_spec: OrchestrationGraphSpec | null;
  /** 지금까지 소진된 node 실행 횟수(global budget). */
  total_visits: number;
  /** 사용자 확인 강도 — 서버가 항상 정규화해 보낸다(티켓 5dbe4aa2). */
  confirm_policy: OrchestrationConfirmPolicy;
  /** 미션 대화의 사용자 chat 옵션 — 서버가 항상 정규화해 보낸다(티켓 9cfd8161). */
  user_chat_mode: OrchestrationUserChatMode;
  /** 미션 방에 올라온 이미지·동영상 수. 구 서버 응답에는 없으므로 옵셔널. */
  mission_evidence_count?: number;
  /** 실행 승인 요청 — 미결 전부(오래된 순) + 최근에 끝난 것. 구 서버 응답에는 없다. */
  approvals?: OrchestrationApproval[];
  steps: OrchestrationStep[];
  events: OrchestrationTimelineEvent[];
  /** Present only on the create-with-start response when the brief failed to send. */
  start_error?: string;
}

/**
 * A Runtime Host (paired agent-manager machine) a roster slot may be placed on,
 * with everything the slot editor needs to offer as choices.
 *
 * Replaces the old assignable-Agent feed: a team is now built from machines,
 * CLIs and folders rather than from identities somebody created in advance.
 */
export interface OrchestrationRuntimeHost {
  manager_agent_id: string;
  /**
   * P4: dual-write 시절 manager Agent 행 uuid 별칭. 기존 슬롯의
   * spec.manager_agent_id 가 이 값이면 같은 Host 로 본다
   * (matchHost() — 직접 비교하지 말 것). 이력 rewrite 때 제거.
   */
  legacy_agent_id?: string | null;
  manager_name: string;
  hostname: string;
  is_online: boolean;
  instance_id: string | null;
  last_seen_at: string | null;
  /** CLIs installed on this host. */
  clis: string[];
  /**
   * cliType → model ids. **화면에서 이 필드를 읽지 말 것** — 모델 dropdown 은
   * `useHostModels()`(src/cli/hostModels.ts)만 본다. 서버는 이제 그 훅과 **같은**
   * 단일 출처(HostModelsService)로 이 값을 채우지만, 여기서 직접 읽는 코드가 생기면
   * 화면마다 갱신 시점이 갈려 또 목록이 달라진다(팀 슬롯이 정확히 그랬다).
   */
  available_models: Record<string, string[]>;
  cli_versions: Record<string, string>;
}

/** Payload of the `orchestration_update` SSE frame (UI-only event). */
export interface OrchestrationUpdateEvent {
  event_type: 'orchestration_update';
  mission_id: string;
  account_id: string;
  team_id: string;
  title: string;
  status: OrchestrationMissionStatus;
  plan_version: number;
  counts: OrchestrationCounts;
  last_event: { type: string; message: string; step_key: string } | null;
  /**
   * 이 미션이 방금 삭제됐다(티켓 03ca8b5b). 삭제는 REST 로만 일어나므로 목록을
   * 그리는 화면은 이 프레임 없이는 사라진 미션을 계속 보여준다. 서버는 항상 이
   * 키를 실어 보낸다(상태 변화 프레임은 false).
   */
  deleted: boolean;
  timestamp: string;
}

// ─── Ontology Graph (ticket d22b83b4, DESIGN.md 축 5) ──────────────────────

export type OntologyGraphStatusValue = 'building' | 'ready' | 'stale' | 'error';

/** GET /api/ontology/status 응답 — MCP `graph_status` 툴(ticket d35b7b7d)과
 *  같은 provisioning helper를 쓰지만, UI 전용 필드(dirty_ratio/behind/ahead/
 *  freshness_error)가 추가로 얹힌다. */
export interface OntologyGraphStatusResponse {
  graph_id: string;
  status: OntologyGraphStatusValue;
  indexed_at: string | null;
  commit: string;
  progress: Record<string, unknown>;
  error?: string;
  /** research-ontology.md §8.6 point 6 — status='stale' 활성 엣지 비율.
   *  엣지가 아직 없으면(building 등) null. */
  dirty_ratio: number | null;
  /** indexed_at 시점 commit이 현재 HEAD보다 몇 커밋 뒤처졌는지
   *  (countBehindAhead 기반). git 접근 실패 시 null — freshness_error 참고. */
  behind: number | null;
  /** 정상 케이스는 항상 0 — 0이 아니면 인덱싱된 커밋이 더 이상 이
   *  브랜치의 조상이 아니다(리베이스/force-push로 역사가 바뀜). */
  ahead: number | null;
  freshness_error: string | null;
}

/** POST /api/ontology/refresh 응답 — 기존 그래프를 building으로 되돌리고
 *  재빌드를 킥오프한다("Refresh Graph" 액션, GET /status와 달리 이미
 *  존재하는 그래프도 실제로 재시작한다). `started=false`면 이미 building
 *  중이던 그래프에 대한 중복 호출 — 새 빌드를 또 킥오프하지 않았다는 뜻. */
export interface OntologyGraphRefreshResponse {
  graph_id: string;
  status: OntologyGraphStatusValue;
  started: boolean;
}

export interface OntologyGraphSnapshotNode {
  id: string;
  type: string;
  kind: string;
  name: string;
  qualified_name: string;
  path: string;
  start_line: number | null;
  end_line: number | null;
  layer: string;
  degree: number;
  pagerank: number;
}

export interface OntologyGraphSnapshotEdge {
  id: string;
  src_id: string;
  dst_id: string;
  type: string;
  layer: string;
  confidence: number;
}

export interface OntologyGraphSnapshotResponse {
  graph_id: string;
  nodes: OntologyGraphSnapshotNode[];
  edges: OntologyGraphSnapshotEdge[];
  total_nodes: number;
  total_edges: number;
  truncated: boolean;
  limits: { nodes: number; edges: number };
}

/** Payload of the `ontology_graph_progress` SSE frame (UI-only event,
 *  ticket 964014f5) — server(event-registry.ts)/client(BoardStreamContext.tsx)
 *  배선은 이미 완료돼 있음, 이 타입만 신규(ticket d22b83b4). */
export interface OntologyGraphProgressEvent {
  event_type: 'ontology_graph_progress';
  account_id: string;
  graph_id: string;
  resource_id: string;
  job_id: string;
  phase: 'phase_a' | 'phase_b' | 'phase_c' | 'sweep';
  graph_status: OntologyGraphStatusValue;
  files_processed: number;
  edges_extracted: number;
  edges_total: number | null;
  nodes_extracted: number;
  short_circuited: boolean;
  error: string | null;
  timestamp: string;
}

// ─── Agent Session (CLI 직접 세션) ───────────────────────────────────────
// 세션 단위는 (Runtime Host, CLI, 네이티브 세션 id). 서버 contract:
// apps/server/src/common/types/stream-events.ts + common/types/agent-sessions.ts.
// AWB 는 세션 내용을 저장하지 않는다 — 목록/기록은 매니저 장비의 CLI 홈에서 온다.
export type AgentSessionStatus =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'busy'
  | 'awaiting_permission'
  | 'awaiting_input'
  | 'error'
  | 'closed';

export type AgentSessionEventType =
  | 'user_prompt'
  | 'text'
  | 'reasoning'
  | 'tool_call'
  | 'tool_update'
  | 'permission_request'
  | 'permission_decision'
  | 'elicitation_request'
  | 'elicitation_decision'
  | 'plan'
  | 'usage'
  | 'usage_limits'
  | 'turn'
  | 'error'
  | 'system';

export interface AgentSessionModeOption {
  id: string;
  name: string;
  description?: string;
}

/** ACP session config option(모델·reasoning·mode …) — 어댑터가 준 전체 목록과 현재값. */
export interface AgentSessionConfigOption {
  config_id: string;
  name: string;
  description?: string;
  /** 'model' | 'mode' | 'thought_level' | 'model_config' | 그 외 — 배치 힌트일 뿐. */
  category: string;
  type: 'select' | 'boolean' | string;
  current_value: string | boolean | null;
  options: Array<{ value: string; name: string; description?: string; group?: string }>;
}

/**
 * 이 세션이 어떤 계정으로 도는지. `source` 는 자격증명의 출처(계정 Credential vs 장비 운영자의
 * CLI 로그인)로 매니저가 아는 사실이고, 나머지는 CLI 가 실제 쓰는 신원으로 어댑터가 알려 준다.
 */
export interface AgentSessionAuth {
  source: 'credential' | 'operator';
  kind: string;
  label: string;
  detail?: string;
  account?: { email?: string; organization?: string; plan?: string };
}

/** 어댑터가 알려 준 slash command — 프롬프트에 `/name …` 로 보낸다. */
export interface AgentSessionCommand {
  name: string;
  description: string;
  input_hint?: string;
}

/** CLI 설정에 묶인 credential 의 공개 투영(비밀 없음). */
export interface AgentSessionCredentialRef {
  id: string;
  name: string;
  provider: string;
  scope: 'global' | 'account';
}

/** 세션을 열 수 있는 Runtime Host 한 대. */
export interface AgentSessionHost {
  manager_id: string;
  instance_id: string;
  hostname: string;
  name: string;
  clis: string[];
  plugin_version: string;
  last_seen_at: string;
  /** cli → 이 계정의 CLI 설정(credential). 없거나 null 이면 장비 운영자 로그인. */
  cli_settings?: Record<string, AgentSessionCredentialRef | null>;
}

/** 세션을 띄울 Claude backend(엔드포인트·모델). 인스턴스 전역 목록에서 고른다. */
export interface AgentSessionBackendRef {
  id: string;
  name: string;
  protocol: string;
  model: string;
  base_url: string;
}

export interface AgentSessionCliSettings {
  manager_id: string;
  cli: string;
  supports_credential: boolean;
  /** Optional for compatibility with servers that only return the resolved ref. */
  credential_id?: string | null;
  credential: AgentSessionCredentialRef | null;
  candidates: AgentSessionCredentialRef[];
  /** 이 CLI 가 backend profile 을 받을 수 있는가(Claude backend profile 이라 claude 뿐). */
  supports_backend: boolean;
  /** 고른 backend — null 이면 CLI 기본 엔드포인트. */
  backend: AgentSessionBackendRef | null;
  backend_candidates: AgentSessionBackendRef[];
  /** 세션을 열 때마다 다시 거는 설정 — `{ [configId]: value }`. `__mode` 는 레거시 set_mode. */
  default_config: Record<string, string | boolean>;
  /** 마지막으로 본 선택지 — 세션이 열리기 전에도 고를 수 있게 한다. */
  known_config_options: AgentSessionConfigOption[];
  launch_options?: AgentSessionConfigOption[];
  updated_at: string | null;
}

export interface AgentSessionProcessSettings extends AgentSessionCliSettings {
  session_id: string;
  revision: string;
}

export interface AgentSessionRestartSettings {
  expected_revision: string;
  credential_id?: string | null;
  backend_profile_id?: string | null;
  config_overrides?: Record<string, string | boolean | null>;
}

/** `default_config` 안에서 레거시 세션 모드를 가리키는 예약 키(서버 AGENT_SESSION_MODE_DEFAULT_KEY). */
export const AGENT_SESSION_MODE_DEFAULT_KEY = '__mode';

/** 장비의 CLI 홈에서 읽은 세션 한 줄. */
export interface AgentSessionSummary {
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
  created_at: string | null;
  updated_at: string;
  source: 'cli' | 'awb';
  size_bytes?: number;
  live_status?: AgentSessionStatus | string;
}

/** An MCP server every session and run of the account gets (Settings → Session MCP servers, docs/session-mcp-servers.md). */
export interface SessionMcpServer {
  id: string;
  name: string;
  enabled: boolean;
  /** null = every host. */
  host_ids: string[] | null;
  transport: 'http' | 'sse' | 'stdio';
  url: string;
  /** Values come hidden (`abcd••••wxyz`); sent back like that, they stay as they are. */
  headers: SessionMcpPair[];
  command: string;
  args: string[];
  env: SessionMcpPair[];
  /** The saved definition cannot be read any more and has to be entered again. */
  unreadable: boolean;
  updated_at: string;
}
export interface SessionMcpPair { name: string; value: string }
export type SessionMcpServerInput = Partial<Pick<SessionMcpServer, 'name' | 'enabled' | 'host_ids' | 'transport' | 'url' | 'headers' | 'command' | 'args' | 'env'>>;
/** `supported`: its Agent Manager hands these servers on; null while it is offline. */
export interface SessionMcpHost { id: string; name: string; online: boolean; supported: boolean | null }
/** What one host found when it connected to a server itself. */
export interface SessionMcpHostCheck {
  host_id: string;
  host: string;
  status: 'ok' | 'failed' | 'offline' | 'update_needed';
  tools: string[];
  code: string | null;
  detail: string;
}

export interface AgentSessionLiveSnapshot {
  manager_id: string;
  manager_name: string;
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
  status: AgentSessionStatus | string;
  current_mode: string | null;
  available_modes: AgentSessionModeOption[];
  config_options: AgentSessionConfigOption[];
  available_commands: AgentSessionCommand[];
  /** 어댑터가 알려 주지 않으면 null — "모른다" 이고, 로그아웃(`kind:'none'`)과는 다르다. */
  auth: AgentSessionAuth | null;
  /** 도는 프로세스가 계정의 로그인 없이 떴으면 그 까닭 — 다시 시작해야 채워진다. 구버전 서버는 없음. */
  logins_missing?: string | null;
  resume_supported: boolean;
  last_error: string | null;
  /** last_error 의 기계용 코드. `resume_locked_external` 이면 "강제로 열기" 를 낸다. 구버전 서버는 없음. */
  last_error_code?: string | null;
  driver_user_id: string | null;
  updated_at: string;
}

export interface AgentSessionEventRecord {
  id: string;
  seq: number;
  turn_id: string;
  type: AgentSessionEventType | string;
  payload: Record<string, any>;
  created_at: string;
}

export interface AgentSessionDetail {
  session: AgentSessionSummary | null;
  live: AgentSessionLiveSnapshot;
  events: AgentSessionEventRecord[];
  next_before?: string | null;
}

export interface AgentSessionUpdateEvent {
  event_type: 'agent_session_update';
  session: AgentSessionLiveSnapshot;
  reason: string;
  timestamp: string;
}

export interface AgentSessionEventEvent {
  event_type: 'agent_session_event';
  manager_id: string;
  cli: string;
  session_id: string;
  driver_user_id: string;
  event: AgentSessionEventRecord;
  timestamp: string;
}

// ─── Voice (docs/voice-operator.md) ─────────────────────────────────────────
// 서버 `apps/server/src/modules/voice` 의 `/api/voice/config` 응답.

export interface VoiceEngineStatus {
  /** 설정된 공급자 id. 'none' 이면 꺼져 있다. */
  provider: string;
  /** 바로 쓸 수 있는가(공급자를 알고 키가 있다). */
  ready: boolean;
  /** ready 가 아닐 때의 사유 — 화면에 그대로 보여 준다. */
  error: string | null;
}

export type LiveVoiceProvider = 'openai' | 'gemini' | 'elevenlabs';
/** 실시간 대화의 기본 선택 — `engines` 는 공급자가 아니라 STT → AWB operator → TTS 로 대화하는 방식(브라우저 전용). */
export type LiveVoiceChoice = LiveVoiceProvider | 'engines' | 'none';

/** Admin → Voice 의 실시간 대화 "연결 확인" 결과. */
export interface LiveVoiceCheck {
  provider: LiveVoiceProvider;
  ok: boolean;
  /** 결과 종류 — 화면은 이 값으로 번역한다(서버 live-check.ts 의 LiveCheckCode). */
  code: 'connected' | 'no_key' | 'unreachable' | 'key_rejected' | 'model_unavailable' | 'rate_limited' | 'http_error' | string;
  /** 영어 결과 문장 — 모르는 code 일 때 보인다. */
  message: string;
  model: string;
  status?: number;
  checked_at: string;
}

/** 전화 에이전트에 설정된 목소리(읽기 전용). 연결 정보가 없으면 null. */
export interface PhoneAgentVoices {
  elevenlabs: null | { voice_id: string; voice_name: string; override_allowed: boolean; error?: string; error_status?: number };
  kat: null | { voice: string | null; error?: string; error_status?: number };
  /** KAT Cloud numbers GPT-Live calls can be placed from. null without a KAT key. `error` is a phone error code. */
  kat_numbers?: null | { main_number: string; numbers: { number: string; name: string }[]; error: string };
}
export interface VoicePhoneOptions {
  enabled: boolean;
  default_provider?: LiveVoiceProvider | 'none';
  monthly_call_limit: number;
  providers: Record<LiveVoiceProvider, boolean>;
}
export interface VoicePhoneCall {
  id: string;
  provider: LiveVoiceProvider;
  destination: string;
  objective: string;
  conditions: string;
  status: 'dispatching' | 'dialing' | 'connected' | 'analyzing' | 'ended' | 'failed' | 'unknown' | 'canceling' | 'canceled' | 'no_answer';
  outcome: 'unconfirmed' | 'confirmed' | 'alternative' | 'declined';
  summary: string | null;
  error?: string | null;
  created_at: string;
  updated_at: string;
}
export interface VoiceConfigView {
  live?: {
    provider: LiveVoiceChoice;
    providers: Record<LiveVoiceProvider, boolean>;
    voices?: Partial<Record<LiveVoiceProvider, { selected: string; options: string[] }>>;
    /** 엔진 설정으로 대화 — 음성 입력 · 출력이 둘 다 준비됐는가. */
    engines?: { ready: boolean; error: string | null };
  };
  stt: VoiceEngineStatus;
  tts: VoiceEngineStatus & { voice: string; streaming?: boolean; voice_fallback?: VoiceFallbackView };
  /** operator 를 이름으로 부르는 상시 청취를 켤 수 있는가(자체 호스팅 STT 에서만). */
  wake: { ready: boolean; error: string | null };
  /** admin 에게만 — 키가 있어 Voice lab 이 비교할 수 있는 공급자. */
  lab?: { stt: string[]; tts: string[] };
}

/**
 * operator 의 작업 제안(docs/voice-operator.md "작업 제안") — 서버 `SessionProposalView` 와 같은 모양.
 * status: pending(승인 대기) · queued(승인됨, 대상의 턴이 끝나거나 호스트가 다시 연결되면 보낸다) · sent · failed · dismissed · withdrawn · superseded.
 */
export interface SessionProposal {
  id: string;
  operator: { id: string; name: string };
  origin: string;
  target: { manager_id: string; manager_name: string; cli: string; cli_label: string; session_id: string; title: string };
  /** 대상이 operator 세션인가 — 그때 열린 턴은 작업 턴으로 표시돼 "사용자 턴" 으로 세어지지 않는다. */
  target_is_operator: boolean;
  text: string;
  reason: string;
  status: string;
  error: string | null;
  decided_via: string | null;
  delivered_turn_id: string | null;
  /** `queued` 인데 대상의 턴이 아니라 끊긴 호스트를 기다린다 — 다시 연결되면 보낸다. */
  waiting_for_host: boolean;
  created_at: string;
  decided_at: string | null;
}

export interface SessionProposalEvent {
  event_type: 'agent_session_proposal';
  proposal: SessionProposal;
  /** proposed · approved · sent · failed · dismissed · withdrawn · superseded · waiting_host · host_back */
  reason: string;
}

/** 음성 알림(`voice_announcement` SSE) — 서버 `VoiceAnnouncementPayload` 와 같은 모양. */
export type VoiceAnnouncementTarget =
  | { type: 'session'; manager_id: string; cli: string; session_id: string }
  | { type: 'mission'; account_id: string; mission_id: string }
  /** 챙길 사람(docs/contacts.md). 한 사람이면 그 사람의 카드다. */
  | { type: 'contacts'; contact_id?: string };

export interface VoiceAnnouncementEvent {
  event_type: 'voice_announcement';
  id: string;
  user_id: string;
  /** `operator_report`(operator 가 작업 보고를 요약) · `operator_reply`(operator 의 답) · `session_*` · `mission_*` · `contact_day`. */
  kind: string;
  text: string;
  target: VoiceAnnouncementTarget;
  /** operator 가 쓴 글이면 그 operator. */
  operator?: { id: string; name: string };
  /** 사용자의 결정(승인·답)을 기다리는 보고 — 알림음을 내고 사용자가 설명을 요청하면 선택지를 읽는다. */
  needs_decision?: boolean;
  created_at: string;
}

/** Operator — 이름 붙은 Agent Session(서버 `operator-config.ts` 의 `OperatorEntry`). */
export interface VoiceOperator {
  id: string;
  account_id?: string;
  /** 부르는 이름 — "헤이 <name>". */
  name: string;
  /** 음성 인식이 이름을 적을 수 있는 다른 철자들. */
  aliases: string[];
  manager_id: string;
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
  /** 계정의 세션 점검 전담 — 정시·매니저 시작 점검을 이 operator 하나가 모든 호스트에 대해 한다. 계정마다 하나. */
  session_checker?: boolean;
  /** 계정의 프로젝트 점검 전담 — 주기마다 모든 호스트의 끝나지 않은 git 상태를 보고받는다(docs/project-check.md). 계정마다 하나. */
  project_checker?: boolean;
  /** 프로젝트 점검 주기(시간). 서버 기본값 24. */
  project_check_interval_hours?: number;
  created_at: string;
  created_by: string;
  updated_at: string;
}

/** 계정의 운영 지침(docs/voice-operator.md "지침") — operator 지침의 고칠 수 있는 부분. */
export interface OperatorGuidance {
  account_id: string;
  /** 지금 쓰이는 글. `{{model.top}}` 같은 자리는 채우기 전 그대로다. */
  guidance: string;
  /** 따로 고치지 않아 기본값(위임 규칙)을 쓰고 있다. */
  is_default: boolean;
  default_guidance: string;
  max_chars: number;
  /** `{{model.<tier>}}` 에 들어갈 값 — Admin Settings `operator.model_tier.*`. */
  model_tiers: Record<'top' | 'high' | 'standard' | 'light', string>;
}

/** 공급자 API 가 알려 준 목소리(Voice lab 의 목소리 고르기). */
/** 엔진이 알려 준 목소리 하나 — 서버 `VoiceOption`. `languages` 가 비면 언어를 가리지 않는 다국어 목소리. */
export interface VoiceOptionView {
  id: string;
  name: string;
  languages: string[];
  gender?: 'female' | 'male' | 'neutral';
  description?: string;
  preview_url?: string;
}

export type TtsEngineId = 'elevenlabs' | 'typecast' | 'azure' | 'google' | 'openai' | 'openai-realtime' | 'local';

/** 저장한 목소리가 엔진 목록에서 사라져 `used` 로 읽는 중(빈 `used` = 대신할 목소리도 없다). */
export interface VoiceFallbackView {
  selected: string;
  used: string;
  at: string;
}

/** Admin → Voice 의 TTS 엔진 카드 — 서버 `TtsEngineView`. */
export interface TtsEngineView {
  provider: TtsEngineId;
  active: boolean;
  ready: boolean;
  error: string | null;
  voice: string;
  model: string;
  default_voice: string;
  default_model: string;
  has_model: boolean;
  streaming: boolean;
  voice_fallback: VoiceFallbackView | null;
}

/** 엔진의 목소리 목록 — 서버 `VoiceListView`. source: 공급자 API · 셀프호스팅 서버 · 공식 문서를 옮긴 목록. */
export interface VoiceListView {
  provider: TtsEngineId;
  voices: VoiceOptionView[];
  source: 'api' | 'server' | 'docs';
  reference?: string;
  default?: string;
  complete: boolean;
  fetched_at: string;
  default_voice: string;
}

export interface VoiceTranscript {
  text: string;
  provider: string;
  model: string;
  latency_ms: number;
  ignored?: 'vocabulary_echo' | 'speaker_mismatch' | 'no_speech' | 'insufficient_speech';
  speaker_score?: number;
}

export interface VoiceSpeakerProfile {
  enrolled: boolean;
  enabled: boolean;
  threshold: number;
  samples: number;
  updated_at: string | null;
}

// ─── Terminal (Runtime Host 셸) ────────────────────────────────────────────
// 서버 contract: apps/server/src/common/types/terminals.ts. 터미널은 매니저의 PTY
// 프로세스이고 살아 있는 동안만 존재한다 — 기록이 없으므로 목록에 죽은 것은 없다.

export type TerminalStatus = 'starting' | 'live' | 'exited' | 'error';

export interface TerminalShellInfo {
  id: string;
  label: string;
  path: string;
  default?: boolean;
}

export interface TerminalHost {
  manager_id: string;
  instance_id: string;
  hostname: string;
  name: string;
  /** 'win32' | 'linux' | 'darwin' | '' — 구버전 매니저는 빈 문자열. */
  platform: string;
  shells: TerminalShellInfo[];
  plugin_version: string;
  last_seen_at: string;
  live_count: number;
}

export interface TerminalSummary {
  manager_id: string;
  manager_name: string;
  terminal_id: string;
  shell: string;
  shell_label: string;
  cwd: string;
  title: string;
  cols: number;
  rows: number;
  pid: number | null;
  status: TerminalStatus | string;
  exit_code: number | null;
  last_error: string | null;
  driver_user_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface TerminalSnapshot {
  terminal: TerminalSummary;
  /** base64 원문 바이트 — 그대로 디코드해 xterm 에 write 한다. */
  data: string;
  /** 이 스냅샷에 담긴 마지막 청크의 seq. 이하의 라이브 청크는 버린다. */
  seq: number;
  truncated: boolean;
}

export interface TerminalOutputChunk {
  seq: number;
  data: string;
  created_at: string;
}

export interface TerminalUpdateEvent {
  event_type: 'terminal_update';
  terminal: TerminalSummary;
  reason: string;
  timestamp: string;
}

export interface TerminalOutputEvent {
  event_type: 'terminal_output';
  manager_id: string;
  terminal_id: string;
  driver_user_id: string;
  chunk: TerminalOutputChunk;
  timestamp: string;
}

/** Saved preferences copied into an execution; never an execution identity. */
export interface AgentTemplate {
  id: string;
  name: string;
  host_id: string;
  cli: string;
  model: string | null;
  effort: string | null;
  runtime_config: Record<string, any>;
  /** 자동 실행의 에이전트가 이 템플릿을 따른다 — 고치거나 지우면 그 에이전트도 바뀐다. 목록에만 있다. */
  auto_runs?: boolean;
  /** 그 에이전트만 골라 둔 프로젝트의 이름 — 지우면 다시 고를 때까지 자동 실행이 시작하지 않는다. 목록에만 있다. */
  auto_run_projects?: string[];
  created_at: string;
  updated_at: string;
}

// ─── CLI Memory (docs/cli-memory.md) ─────────────────────────────────────
// 서버 apps/server/src/common/types/cli-memory.ts 의 미러. 메모리는 Runtime Host 장비의 파일이고
// 서버는 중계만 한다 — 분석·변환은 components/memory/*.logic.ts 가 이 스냅샷 위에서 한다.

export type MemoryScope = 'global' | 'project';
export type MemoryKind = 'instructions' | 'rules' | 'auto_index' | 'auto_topic' | 'entries' | 'persona' | 'generated' | 'knowledge';
export type MemoryFormat = 'markdown' | 'section_entries';
export type MemoryLoadMode = 'always' | 'index_head' | 'conditional' | 'on_demand';

// ─── AWB memory (docs/memory.md) — entries AWB owns and copies into each host's auto memory ───

export type AwbMemoryScope = 'shared' | 'project' | 'host' | 'local';

export interface AwbMemoryEntry {
  id: string;
  account_id: string;
  scope: AwbMemoryScope;
  project_id: string;
  host_id: string;
  /** Local entries outside a project: the folder on that host. */
  folder: string;
  name: string;
  description: string;
  /** The index line, when it says more than the description. */
  hook: string;
  type: string;
  /** Why it is filed where it is: marked | project_folder | names_project | work_habit | folder_only | chosen. */
  scope_reason: string;
  scope_detail: string;
  /** Written in a folder its scope does not reach — that folder keeps a copy too. */
  origin_host_id: string;
  origin_folder: string;
  /** user | mcp | cli | proposal | restore — how the text last changed. */
  source: string;
  source_host_id: string;
  /** When the text was written, if that is known to differ from when AWB stored it. */
  content_at: string | null;
  updated_at: string;
  created_at: string;
  /** Lists carry the size only; the editor loads the body. */
  body_bytes?: number;
  body?: string;
}

export interface AwbMemoryFolder {
  id: string;
  host_id: string;
  path: string;
  label: string;
}

export interface AwbMemoryFolderState {
  folder: string;
  project_id: string | null;
  label: string;
  memory_dir: string;
  entries: number;
  index_lines: number;
  index_bytes?: number;
  managed_lines: number;
  withheld: number;
}

export interface AwbMemoryHostStatus {
  host_id: string;
  name: string;
  online: boolean;
  /** ok | offline | unsupported */
  support: string;
  /** synced | pending | error | unsupported | off */
  status: string;
  error: string;
  synced_at: string | null;
  attempted_at: string | null;
  folders: AwbMemoryFolderState[];
  other_dirs: Array<{ memory_dir: string; folder: string | null; files: number }>;
}

export interface AwbMemoryIssue {
  id: string;
  host_id: string;
  folder: string;
  project_id: string;
  name: string;
  /** both_changed | deleted_on_host | kept_after_removal | secret | unreadable */
  kind: string;
  path: string;
  entry_id: string;
  host_side: { description: string; type: string; scope: string; body: string; hash: string | null; mtime: string | null } | null;
  detail: string;
  /** open | resolving | ignored */
  status: string;
  resolution: string;
  updated_at: string;
}

export interface AwbMemoryProposal {
  id: string;
  action: string;
  scope: AwbMemoryScope;
  project_id: string;
  host_id: string;
  folder: string;
  name: string;
  description: string;
  type: string;
  body: string;
  reason: string;
  created_at: string;
}

/** One row of an entry's history — the state after that change. */
export interface AwbMemoryVersion {
  id: string;
  entry_id: string;
  rev: number;
  /** created | edited | moved | restored | older (found on a host, not used) | deleted */
  action: string;
  scope: AwbMemoryScope;
  project_id: string;
  host_id: string;
  folder: string;
  name: string;
  description: string;
  hook: string;
  type: string;
  scope_reason: string;
  scope_detail: string;
  origin_host_id: string;
  origin_folder: string;
  source: string;
  source_host_id: string;
  note: string;
  /** Deleted because it was merged into this entry. */
  replaced_by: string;
  content_at: string | null;
  created_at: string;
  body_bytes?: number;
  body?: string;
}

export interface AwbMemoryFolderRef {
  host_id: string;
  path: string;
}

/** Which host folders receive copies: none, the folders of chosen projects, or every folder. */
export interface AwbMemoryCopying {
  mode: 'off' | 'projects' | 'all';
  project_ids: string[];
  /** With mode `projects`: the operator folders and added work folders to include. */
  other_folders: AwbMemoryFolderRef[];
  /** Hosts left alone whatever the mode. */
  paused_hosts: string[];
  /** Single folders left alone whatever the mode. */
  paused_folders: AwbMemoryFolderRef[];
}

export interface AwbMemoryLimits {
  description: number;
  hook: number;
  body_bytes: number;
  index_lines: number;
  index_warn_lines: number;
  index_bytes: number;
  index_warn_bytes: number;
  types: string[];
}

export interface AwbMemoryOverview {
  copying: AwbMemoryCopying;
  /** Folders that are not project folders but can receive memory: operator folders and added work folders. */
  other_folders: Array<AwbMemoryFolderRef & { label: string }>;
  entries: AwbMemoryEntry[];
  folders: AwbMemoryFolder[];
  hosts: AwbMemoryHostStatus[];
  review: { issues: number; proposals: number };
  limits: AwbMemoryLimits;
}

export interface AwbMemorySyncResult {
  host_id: string;
  status: string;
  error: string;
  written: number;
  deleted: number;
  ingested: number;
  issues: number;
}

export interface MemoryHostInfo {
  manager_id: string;
  name: string;
  hostname: string;
  platform: string;
  plugin_version: string;
  last_seen_at: string;
  supported: boolean;
  project_count: number;
}

export interface MemoryHomeInfo {
  id: string;
  kind: 'operator' | 'session' | 'profile';
  path: string;
  display_path: string;
  credential_id: string | null;
  credential_name?: string | null;
  profile: string | null;
  exists: boolean;
}

export interface MemoryFileInfo {
  home_id: string;
  path: string;
  display_path: string;
  scope: MemoryScope;
  kind: MemoryKind;
  format: MemoryFormat;
  label: string;
  group: string;
  project_dir: string | null;
  loaded: MemoryLoadMode;
  load_limit_lines: number | null;
  char_limit: number | null;
  editable: boolean;
  exists: boolean;
  size: number;
  mtime: string | null;
  hash: string | null;
  content: string | null;
  truncated: boolean;
  omitted: boolean;
  link_target: string | null;
  shared_with: string | null;
  missing_paths?: string[];
}

export interface MemoryDirInfo {
  home_id: string;
  path: string;
  display_path: string;
  scope: MemoryScope;
  kind: MemoryKind;
  label: string;
  group: string;
  project_dir: string | null;
  exists: boolean;
}

export interface CliMemorySnapshot {
  cli: string;
  label: string;
  summary: string;
  detected: boolean;
  homes: MemoryHomeInfo[];
  files: MemoryFileInfo[];
  dirs: MemoryDirInfo[];
  settings: Record<string, string | number | boolean | null>;
}

export interface MemoryProjectDir {
  path: string;
  project_id: string;
  project_name: string;
}

export interface MemoryHostSnapshot {
  manager_id: string;
  manager_name: string;
  hostname: string;
  platform: string;
  generated_at: string;
  project_dirs: MemoryProjectDir[];
  clis: CliMemorySnapshot[];
  content_budget_exhausted: boolean;
}

export interface MemoryVersionInfo {
  version_id: string;
  created_at: string;
  size: number;
  hash: string;
  reason: string;
}

export interface MemoryBatchOp {
  op: 'write' | 'delete' | 'link';
  cli: string;
  path: string;
  content?: string;
  base_hash?: string | null;
  target?: string;
  reason?: string;
}

export interface MemoryBatchResultItem {
  ok: boolean;
  op: string;
  path: string;
  file?: MemoryFileInfo | null;
  error?: string;
  code?: string;
}

// ─── Knowledge — skill 배정 범위 (docs/skills.md "배정 범위") ──────────────

export type SkillAssignmentScope = 'account' | 'project' | 'runtime';

export interface SkillAssignment {
  id: string;
  scope: SkillAssignmentScope;
  project_id: string | null;
  project_name: string | null;
  runtime_key: string | null;
  target_label: string;
  skill_id: string;
  skill_slug: string;
  skill_name: string;
  skill_status: string;
  skill_version_id: string;
  version: number | null;
  latest_version: number | null;
  assigned_by: string;
  created_at: string;
}

export type SkillAssignmentTarget =
  | { scope: 'account' }
  | { scope: 'project'; project_id: string }
  | { scope: 'runtime'; runtime: Record<string, any> };

// ─── Marketing (docs/marketing.md) ──────────────────────────────────────────
// 서버 `modules/marketing/marketing-json.ts` 직렬화의 모양 그대로다. 금액은 전부 정수
// 최소 단위(minor units)이고 통화는 캠페인 하나에 하나다 — 표기는
// components/marketing/marketing.logic.ts 의 formatMinor() 한 곳에서 한다.

export type MarketingCapability =
  | 'channel_discovery'
  | 'community_post'
  | 'email'
  | 'feedback_collect'
  | 'feedback_to_product'
  | 'analytics'
  | 'paid_spend';

export type MarketingCampaignStatus = 'draft' | 'active' | 'paused' | 'archived';
export type MarketingBudgetPeriod = 'none' | 'week' | 'month';
export type MarketingPaymentProvider = 'manual' | 'webhook';
/** 수취인마다 정하는 직접 결제 공급자 — 광고 캠페인의 지출 상한을 올린다(docs/marketing.md "직접 결제 어댑터"). */
export type MarketingDirectPaymentProvider = 'meta_ads' | 'google_ads' | 'stripe_issuing';
/** 지출 요청이 스냅샷한 결제 경로 — 캠페인 결제 방식 또는 수취인의 직접 공급자. */
export type MarketingSpendProvider = MarketingPaymentProvider | MarketingDirectPaymentProvider;
export type MarketingFeedbackTicketStatus = 'backlog' | 'todo';

export type MarketingLimitKey =
  | 'drafts_per_day'
  | 'spend_requests_per_day'
  | 'allocation_proposals_per_day'
  | 'links_per_day'
  | 'channel_proposals_per_day'
  | 'feedback_per_day'
  | 'metrics_per_day'
  | 'feedback_tickets_per_day'
  | 'open_feedback_tickets';

export interface MarketingPayee {
  name: string;
  ref?: string;
  note?: string;
  /** 직접 결제 공급자 — 있으면 ref 는 그 공급자의 대상(광고 캠페인 · 카드 소지자)이고 credential_id 가 필요하다. 없으면 캠페인 결제 방식. */
  provider?: MarketingDirectPaymentProvider;
  credential_id?: string;
  /** Stripe Issuing 수취인만: 첫 결제 뒤 자동 해지(서버 기본 true). */
  card_single_use?: boolean;
  card_id?: string;
  /** Stripe Issuing 수취인만: 허용 업종(정렬) — 비면 업종 제한 없음. */
  card_categories?: string[];
  /** Stripe Issuing 수취인만: 카드 한 장의 최대 금액(최소 단위). */
  card_max_minor?: number;
}

/** 연결 확인(POST /campaigns/:id/payment/check)의 수취인 한 줄 — 공급자를 읽기만 한 결과. */
export interface MarketingPayeePaymentCheck {
  payee: string;
  provider: MarketingDirectPaymentProvider;
  ref: string;
  credential_id: string;
  ok: boolean;
  problems: string[];
  ceiling_minor: number | null;
  ceiling_text: string;
  ceiling_units: string | null;
  target_name_untrusted: string;
  facts: Record<string, string | number | boolean | null>;
  api_version: string;
  /** 다른 계정의 열린 요청은 `{ id: '', status: 'other_account' }` 로 온다(id · 상태 없이). */
  open_request: { id: string; status: string } | null;
  /** 읽기가 실패했을 때 공급자가 준 글(비신뢰, 표시용). */
  provider_message_untrusted?: string;
}

export interface MarketingPaymentCheckResult {
  checked_at: string;
  payees: MarketingPayeePaymentCheck[];
}

/** 요청별 공급자 확인의 카드 한 장 — 번호 · 소지자 정보는 없다. */
export interface MarketingIssuedCard {
  id: string;
  status: string;
  currency: string;
  limit_minor: number | null;
  single_use: boolean;
  livemode: boolean | null;
  created: number | null;
}

/**
 * 요청별 공급자 확인 — 판정이 아니라 대조를 돕는 표시다. 상한 공급자는 지금 상한이 계획(from → to)의 어디에 있나,
 * 카드 공급자는 이 요청의 카드가 있나(실행 시각 ±1일 범위).
 */
export type MarketingSpendInspection =
  | {
    kind: 'ceiling';
    spend_request_id: string;
    status: string;
    from: string;
    to: string;
    from_minor: number;
    to_minor: number;
    observed: string | null;
    observed_minor: number | null;
    position: 'at_target' | 'at_from' | 'other' | 'no_ceiling';
    report: Omit<MarketingPayeePaymentCheck, 'payee' | 'provider' | 'ref' | 'credential_id' | 'open_request' | 'provider_message_untrusted'>;
    checked_at: string;
  }
  | {
    kind: 'card';
    spend_request_id: string;
    status: string;
    limit_minor: number;
    result: 'found' | 'none' | 'incomplete';
    cards: MarketingIssuedCard[];
    api_version: string;
    checked_at: string;
  };

export interface MarketingSpendingReconciliation {
  provider: MarketingDirectPaymentProvider;
  currency: string;
  ceiling_minor: number | null;
  ceiling_units: string | null;
  spend_minor: number;
  spend_exact: string;
  stopped: boolean;
  complete: boolean;
  card_id?: string;
  pending_minor: number;
  notes: string[];
  status: string;
  observed_at: string;
  net_capture_minor: number;
  refundable_minor: number;
  overrun_minor: number;
  ledger_shortfall_minor?: number;
  return_status: MarketingSpendReturnStatus;
  return_operation: Record<string, unknown>;
}

export type MarketingSpendReturnStatus = '' | 'executing' | 'unknown' | 'completed' | 'failed';

export interface MarketingCampaign {
  id: string;
  account_id: string;
  project_id: string | null;
  name: string;
  slug: string;
  status: MarketingCampaignStatus;
  product_brief: string;
  goal: string;
  target_audience: string;
  capabilities: MarketingCapability[];
  /** 캠페인 에이전트(RuntimeSpec). 없으면 시작할 수 없다. */
  agent_runtime: RuntimeSpecDraft | null;
  agent_key: string;
  cycle_cron: string | null;
  cycle_interval_ms: number | null;
  next_cycle_at: string | null;
  last_cycle_at: string | null;
  cycle_count: number;
  currency: string;
  budget_total_minor: number;
  budget_period: MarketingBudgetPeriod;
  budget_period_minor: number;
  max_transaction_minor: number;
  dual_approval_threshold_minor: number;
  payment_provider: MarketingPaymentProvider;
  payment_credential_id: string | null;
  payees: MarketingPayee[];
  allowed_domains: string[];
  disclosure: string;
  /** 기본값과 합친 실제 상한. */
  limits: Record<MarketingLimitKey, number>;
  /** 캠페인이 직접 정한 값만. */
  limit_overrides: Partial<Record<MarketingLimitKey, number>>;
  feedback_ticket_status: MarketingFeedbackTicketStatus;
  improvement_assignee: RuntimeSpecDraft | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/** POST /api/marketing/campaigns · PATCH /api/marketing/campaigns/:id 본문(snake_case 그대로, 정의된 키만 바뀐다). */
export interface MarketingCampaignInput {
  name?: string;
  project_id?: string | null;
  product_brief?: string;
  goal?: string;
  target_audience?: string;
  capabilities?: MarketingCapability[];
  agent_runtime?: Record<string, any> | null;
  cycle_cron?: string | null;
  cycle_interval_ms?: number | null;
  currency?: string;
  budget_total_minor?: number;
  budget_period?: MarketingBudgetPeriod;
  budget_period_minor?: number;
  max_transaction_minor?: number;
  dual_approval_threshold_minor?: number;
  payees?: MarketingPayee[];
  allowed_domains?: string[];
  disclosure?: string;
  limits?: Partial<Record<MarketingLimitKey, number>>;
  feedback_ticket_status?: MarketingFeedbackTicketStatus;
  improvement_assignee?: Record<string, any> | null;
  /** marketing.approve_spend 가 있어야 바꿀 수 있다. */
  payment_provider?: MarketingPaymentProvider;
  payment_credential_id?: string | null;
}

export type MarketingCycleStatus = 'running' | 'completed' | 'timed_out' | 'cancelled' | 'failed';

export interface MarketingCycle {
  id: string;
  campaign_id: string;
  cycle_no: number;
  status: MarketingCycleStatus;
  trigger: string;
  triggered_by: string;
  room_id: string | null;
  agent_key: string;
  started_at: string;
  completed_at: string | null;
  summary: string;
  next_actions: string[];
  untrusted_items: number;
  error: string;
}

export interface MarketingAuditEvent {
  id: string;
  campaign_id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  actor_type: 'user' | 'agent' | 'system' | 'public' | string;
  actor_id: string;
  actor_name: string;
  summary: string;
  detail: Record<string, any>;
  created_at: string;
}

export type MarketingChannelKind = 'outreach' | 'email' | 'manual';
export type MarketingChannelStatus = 'proposed' | 'awaiting_credential' | 'active' | 'paused' | 'rejected';

/** 메일 채널 설정 — 비밀 값은 credential 에만 있고 여기에는 id 만 있다. */
export interface MarketingEmailConfig {
  brand_id: string;
  credential_id: string;
  from_name: string;
  from_address: string;
  reply_to: string;
  postal_address: string;
  contact_email: string;
  ad_label: string;
  list_name: string;
  provider?: string;
}

export interface MarketingChannel {
  id: string;
  account_id: string;
  campaign_id: string;
  platform: string;
  kind: MarketingChannelKind;
  name: string;
  target: string;
  status: MarketingChannelStatus;
  rationale: string;
  audience_fit: string;
  audience_size: number | null;
  audience_observed_at: string | null;
  evidence_urls: string[];
  rules_summary: string;
  rules_url: string;
  guidelines: string;
  outreach_channel_id: string | null;
  email: MarketingEmailConfig | null;
  /** 메일 채널 목록(GET campaigns/:id/channels)에만 — 신고율 · 하드 바운스율로 멈춘 수신 목록. */
  email_hold?: MarketingListHold | null;
  /** 메일 채널 목록에만 — 공급자에 붙여 넣을 webhook 주소와 서명 키가 있는지(키 값은 없다). */
  email_webhooks?: MarketingEmailWebhooks | null;
  proposed_by_type: string;
  proposed_by_id: string;
  proposed_by_name: string;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string;
  created_at: string;
  updated_at: string;
}

/** 메일 공급자 webhook 설정(docs/marketing.md "공급자 이벤트"). */
export interface MarketingEmailWebhooks {
  provider: string;
  /** 바운스 · 신고 · 수신거부(Resend 는 받은 메일도). AWB_PUBLIC_URL 이 없으면 null. */
  events_url: string | null;
  /** SendGrid Inbound Parse 주소 — Resend 는 events_url 하나라 null. */
  inbound_url: string | null;
  events_signing: boolean;
  inbound_signing: boolean;
}

/** 신고율 · 하드 바운스율이 높아 발송을 멈춘 수신 목록(docs/marketing.md "목록 발송 중지"). */
export interface MarketingListHold {
  id: string;
  account_id: string;
  list_name: string;
  status: 'held' | 'released' | string;
  reason: string;
  stats: { since?: string; hard_bounced?: number; sent?: number; bounced?: number; complained?: number; rate?: number; threshold?: number };
  held_at: string;
  released_by: string;
  released_by_name: string;
  released_at: string | null;
  release_note: string;
}

/** POST /api/marketing/channels/:id/approve · /connect 본문. */
export interface MarketingChannelApproval {
  mode: MarketingChannelKind;
  outreach_channel_id?: string;
  create_outreach?: { credential_id: string; rate_limit_per_hour?: number; collect_feedback?: boolean };
  email?: Partial<MarketingEmailConfig>;
  note?: string;
}

export type MarketingPostKind = 'post' | 'reply' | 'email';
export type MarketingPostStatus = 'draft' | 'approved' | 'publishing' | 'sending' | 'published' | 'rejected' | 'failed';

export interface MarketingPost {
  id: string;
  account_id: string;
  campaign_id: string;
  channel_id: string;
  kind: MarketingPostKind;
  title: string;
  body: string;
  /** 승인하면 실제로 나갈 본문(공개 문구 포함). */
  preview_body: string;
  final_body: string;
  reply_to: string;
  /**
   * reddit/github 답글이 달릴 곳 — 서버가 그 스레드가 채널의 subreddit/repo 안에 있는지 확인한 것.
   * 확인하지 않은 글(수동 채널 · 예전 행)은 `{}` 다. `title` 은 외부인이 쓴 글이라 글자로만 보여 준다.
   */
  reply_context?: { target?: string; permalink?: string; title?: string } | null;
  target: string;
  status: MarketingPostStatus;
  rationale: string;
  created_by_type: string;
  created_by_name: string;
  cycle_id: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string;
  edited: boolean;
  permalink: string;
  published_at: string | null;
  error: string;
  link_codes: string[];
  /**
   * 서버가 마지막으로 읽은 참여(docs/marketing.md "참여 지표 자동 수집") — reddit · GitHub outreach 채널에 서버가 게시한
   * 글만. `engagements` 는 reddit 점수 · GitHub 반응 합계, `replies` 는 댓글 수(답글인 글은 null). 읽은 적 없으면 null.
   */
  engagement?: MarketingPostEngagement | null;
  /** 다음에 읽을 시각. null = 읽지 않는다(수집 끝 · 멈춤 · 서버가 게시한 글이 아님). */
  engagement_next_at?: string | null;
  /** 마지막 읽기가 실패했거나 수집을 멈춘 이유. */
  engagement_error?: string;
  created_at: string;
  updated_at: string;
}

export interface MarketingPostEngagement {
  engagements: number | null;
  replies: number | null;
  read_at: string;
  availability?: 'removed' | 'deleted' | 'locked' | 'unavailable';
  availability_checked_at?: string;
}

export interface MarketingEmailSend {
  id: string;
  post_id: string;
  contact_id: string;
  status: string;
  attempts: number;
  next_attempt_at: string | null;
  provider_message_id: string;
  error: string;
  sent_at: string | null;
  /** 공급자 webhook 이 알려 온 미도달 — '' | hard | soft | suppressed. */
  bounce_type?: string;
  bounced_at?: string | null;
  complained_at?: string | null;
  event_note?: string;
}

export interface MarketingPostSends {
  counts: Record<string, number>;
  /** 공급자 webhook 이 알려 온 결과의 수(전체 발송 기준). */
  outcomes?: { hard: number; soft: number; suppressed: number; complained: number };
  sends: MarketingEmailSend[];
}

export interface MarketingBudgetChannelRow {
  channel_id: string;
  name: string;
  platform: string;
  status: MarketingChannelStatus;
  allocation_minor: number | null;
  allocation_id: string | null;
  period_held_minor: number;
  period_spent_minor: number;
  period_available_minor: number | null;
  spent_all_time_minor: number;
}

export interface MarketingBudgetSummary {
  currency: string;
  payment_provider: MarketingPaymentProvider;
  caps: {
    budget_total_minor: number;
    budget_period: MarketingBudgetPeriod;
    budget_period_minor: number;
    max_transaction_minor: number;
    dual_approval_threshold_minor: number;
  };
  period: { key: string; start: string | null; end: string | null };
  total: { held: number; spent: number; cap: number; available: number };
  period_usage: { held: number; spent: number; cap: number | null; available: number | null };
  allocated_total_minor: number;
  pending_allocations: number;
  spend_counts: Record<string, number>;
  channels: MarketingBudgetChannelRow[];
  text: { total: string; period: string };
}

export type MarketingAllocationStatus = 'proposed' | 'active' | 'superseded' | 'rejected';

export interface MarketingAllocation {
  id: string;
  campaign_id: string;
  channel_id: string;
  batch_id: string;
  amount_minor: number;
  amount_text: string;
  currency: string;
  status: MarketingAllocationStatus;
  rationale: string;
  proposed_by_type: string;
  proposed_by_name: string;
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string;
  supersedes_id: string | null;
  created_at: string;
}

export type MarketingSpendStatus =
  | 'pending' | 'approved' | 'executing' | 'paid' | 'failed' | 'unknown' | 'denied' | 'expired' | 'cancelled';

export interface MarketingSpendApproval {
  user_id: string;
  name: string;
  at: string;
}

export interface MarketingLedgerEntry {
  id: string;
  campaign_id: string;
  channel_id: string;
  spend_request_id: string;
  kind: 'reserve' | 'release' | 'capture' | 'refund';
  amount_minor: number;
  amount_text: string;
  currency: string;
  period_key: string;
  actor_type: string;
  actor_name: string;
  note: string;
  created_at: string;
}

export interface MarketingSpendRequest {
  return_status?: MarketingSpendReturnStatus;
  return_operation?: Record<string, unknown>;
  id: string;
  account_id: string;
  campaign_id: string;
  channel_id: string;
  amount_minor: number;
  amount_text: string;
  currency: string;
  payee: string;
  payee_ref: string;
  purpose: string;
  expected_outcome: string;
  provider: MarketingSpendProvider;
  payload: Record<string, any>;
  /** 승인 시 그대로 돌려보내야 하는 실행 내용의 해시(사람이 본 것 = 서버가 실행하는 것). */
  payload_sha256: string;
  /** 직접 공급자의 실행 계획 한 문장(서버가 쓴다). 그 밖은 ''. 구버전 서버는 싣지 않는다. */
  plan_text?: string;
  /** 직접 공급자의 결과를 사람이 기록할 때 거래 id 자리에 넣을 값. */
  suggested_provider_ref?: string;
  /**
   * 요청이 들어올 때 2인 승인 대상이었는가 — 그 뒤 임계값을 바꿔도 내려가지 않는다. 서버는 승인할 때
   * 이것과 그때의 임계값 중 더 엄격한 쪽을 쓴다. 구버전 서버는 싣지 않는다.
   */
  dual_required?: boolean;
  status: MarketingSpendStatus;
  requested_by_type: string;
  requested_by_name: string;
  cycle_id: string | null;
  approvals: MarketingSpendApproval[];
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string;
  expires_at: string;
  period_key: string;
  executing_at: string | null;
  paid_at: string | null;
  provider_ref: string;
  receipt_url: string;
  provider_response: Record<string, any>;
  error: string;
  created_at: string;
  updated_at: string;
  /** GET /spend-requests/:id 에만 실린다. */
  ledger?: MarketingLedgerEntry[];
}

export interface MarketingReportMetrics {
  clicks: number;
  impressions: number;
  views: number;
  engagements: number;
  replies: number;
  signups: number;
  conversions: number;
  revenue_minor: number;
  followers?: number;
  subscribers?: number;
}

export interface MarketingReportRow {
  posts_published: number;
  metrics: MarketingReportMetrics;
  spent_minor: number;
  feedback: number;
  inbound_items: number;
  feedback_tickets: number;
  derived: {
    cpc_minor: number | null;
    cost_per_signup_minor: number | null;
    cost_per_conversion_minor: number | null;
    ctr: number | null;
    conversion_rate: number | null;
    roas: number | null;
  };
}

export interface MarketingReportChannel extends MarketingReportRow {
  channel_id: string;
  name: string;
  platform: string;
  kind: MarketingChannelKind;
  status: MarketingChannelStatus;
  allocation_minor: number | null;
}

export interface MarketingReport {
  since: string;
  until: string;
  currency: string;
  channels: MarketingReportChannel[];
  totals: MarketingReportRow;
  lines: string[];
  caveats: string[];
}

export interface MarketingLink {
  id: string;
  campaign_id: string;
  channel_id: string;
  post_id: string;
  code: string;
  /** 공개 추적 주소. 서버에 AWB_PUBLIC_URL 이 없으면 null. */
  url: string | null;
  destination_url: string;
  redirect_url: string;
  label: string;
  clicks: number;
  created_by_type: string;
  created_by_name: string;
  created_at: string;
}

export interface MarketingMetric {
  id: string;
  campaign_id: string;
  channel_id: string;
  post_id: string;
  link_id: string;
  metric: string;
  value: number;
  source: string;
  observed_at: string;
  note: string;
  recorded_by_type: string;
  recorded_by_name: string;
  created_at: string;
}

export interface MarketingMetricObservation {
  metric: string;
  value: number;
  channel_id?: string;
  observed_at?: string;
  note?: string;
}

export type MarketingFeedbackCategory = 'bug' | 'feature_request' | 'question' | 'praise' | 'complaint' | 'other';
export type MarketingFeedbackSentiment = 'positive' | 'neutral' | 'negative';

export interface MarketingFeedback {
  id: string;
  campaign_id: string;
  channel_id: string;
  post_id: string;
  source_url: string;
  /** 외부인이 쓴 글 — 데이터로만 보여 준다. */
  author: string;
  content: string;
  summary: string;
  category: MarketingFeedbackCategory;
  sentiment: MarketingFeedbackSentiment;
  status: 'recorded' | 'ticketed' | 'capped' | string;
  ticket_id: string | null;
  recorded_by_type: string;
  recorded_by_name: string;
  cycle_id: string | null;
  created_at: string;
  /** 메일 답장이면 답장한 연락처(사람용 화면에만 — 에이전트는 연락처를 보지 못한다). */
  contact_id?: string;
  contact?: { id: string; email: string | null; name: string; status: string } | null;
}

/** 연결된 OutreachChannel 이 폴링으로 모은 글(outreach ingest 의 분류 · 티켓). */
export interface MarketingCollectedFeedback {
  id: string;
  channel_id: string;
  channel_name: string;
  permalink: string;
  author: string;
  classification: string;
  status: string;
  ticket_id: string | null;
  collected_at: string;
}

export interface MarketingFeedbackList {
  recorded: MarketingFeedback[];
  collected: MarketingCollectedFeedback[];
}

export interface MarketingFeedbackInput {
  category: MarketingFeedbackCategory;
  content: string;
  source_url: string;
  summary?: string;
  sentiment?: MarketingFeedbackSentiment;
  author?: string;
  channel_id?: string;
}

export type MarketingContactStatus = 'subscribed' | 'unsubscribed' | 'bounced' | 'complained' | 'erased';
export type MarketingConsentMethod = 'signup_form' | 'checkout' | 'event' | 'import' | 'other';

export interface MarketingBrand {
  id: string;
  account_id: string;
  name: string;
}

export interface MarketingContactConsent {
  id: string;
  brand_id: string;
  status: MarketingContactStatus;
  consent_method: string;
  consent_source: string;
  consent_at: string;
  consent_renewed_at?: string | null;
  consent_due_at?: string;
  consent_text_version: string;
  night_consent: boolean;
  consent_notice?: MarketingContactConsentNotice | null;
}

export interface MarketingContact {
  consents?: MarketingContactConsent[];
  legacy_consent_migrated?: boolean;
  id: string;
  account_id: string;
  /** erase 하면 null(억제용 해시만 남는다). */
  email: string | null;
  name: string;
  lists: string[];
  status: MarketingContactStatus;
  /** 가져온 방법(MarketingConsentMethod) 또는 재확인 안내의 유지 링크(`reconfirm`). */
  consent_method: MarketingConsentMethod | 'reconfirm' | string;
  consent_source: string;
  consent_at: string;
  /** "응답이 없으면 유지" 로 재확인 안내가 나간 주기의 기한 — 동의는 이때부터 다시 2년(docs/marketing.md "동의 재확인 안내"). */
  consent_renewed_at?: string | null;
  /** 동의가 유효한 마지막 시각. 재확인 안내는 이 전에 나간다. */
  consent_due_at?: string;
  consent_text_version: string;
  night_consent: boolean;
  country: string;
  timezone: string;
  unsubscribed_at: string | null;
  unsubscribe_source: string;
  /** 가장 최근 주기의 재확인 안내. */
  consent_notice?: MarketingContactConsentNotice | null;
  created_at: string;
  updated_at: string;
}

export type MarketingConsentNoticeStatus = 'queued' | 'deferred' | 'sending' | 'sent' | 'failed' | 'skipped';
/** keep: 응답이 없으면 유지 · lapse: 응답이 없으면 철회(유지 링크를 눌러야 계속). */
export type MarketingConsentNoticePolicy = 'keep' | 'lapse';

export interface MarketingContactConsentNotice {
  id: string;
  status: MarketingConsentNoticeStatus | string;
  due_at: string;
  policy: MarketingConsentNoticePolicy | '';
  sent_at: string | null;
  kept_at: string | null;
  /** keep 안내의 기한이 와서 동의를 이어 준 시각. */
  renewed_at?: string | null;
  /** '' | hard | soft | suppressed — 닿지 않은 안내(동의를 잇지 않는다). */
  bounce_type?: string;
}

/** GET/PUT /api/marketing/consent-notices/settings 의 settings. version 0 = 저장한 적 없음(기본 문구). */
export interface MarketingConsentNoticeSettings {
  enabled: boolean;
  subject: string;
  body: string;
  lead_days: number;
  on_no_response: MarketingConsentNoticePolicy;
  version: number;
  updated_by_name: string;
  updated_at: string | null;
}

export interface MarketingConsentNoticeCounts {
  in_window: number;
  not_yet_queued: number;
  waiting: number;
  waiting_no_sender: number;
  sent_30d: number;
  failed_30d: number;
  /** 실패했지만 기한 전이라 다시 보낼 수 있는 안내. */
  failed_retryable: number;
  skipped_30d: number;
  kept_30d: number;
  expired: number;
}

export interface MarketingConsentNoticeOverview {
  settings: MarketingConsentNoticeSettings;
  counts: MarketingConsentNoticeCounts;
}

export interface MarketingConsentNoticeSettingsInput {
  enabled?: boolean;
  subject?: string;
  body?: string;
  lead_days?: number;
  on_no_response?: MarketingConsentNoticePolicy;
}

export interface MarketingConsentNoticePreview {
  subject: string;
  text: string;
  sender: { channel_id: string; campaign_id: string; channel_name: string; from_name: string; from_address: string } | null;
  warnings: string[];
}

/** GET /api/marketing/consent-notices 의 한 통(사람용 — 받은 사람의 주소가 실린다). */
export interface MarketingConsentNotice {
  id: string;
  contact_id: string;
  contact_email: string | null;
  contact_name: string;
  contact_status: string;
  due_at: string;
  status: MarketingConsentNoticeStatus | string;
  policy: MarketingConsentNoticePolicy | '';
  settings_version: number;
  attempts: number;
  next_attempt_at: string;
  channel_id: string;
  provider_message_id: string;
  sent_at: string | null;
  kept_at: string | null;
  renewed_at: string | null;
  bounce_type: string;
  event_note: string;
  error: string;
  created_at: string;
}

export interface MarketingContactList {
  total: number;
  contacts: MarketingContact[];
}

/** POST /api/marketing/contacts/import 의 연락처 한 명. */
export interface MarketingContactImportRow {
  email: string;
  name?: string;
  lists?: string[];
  consent_method: MarketingConsentMethod;
  consent_source: string;
  consent_at: string;
  consent_text_version?: string;
  consent_ip?: string;
  night_consent?: boolean;
  country?: string;
  timezone?: string;
}

export interface MarketingContactImportResult {
  created: number;
  updated: number;
  suppressed: number;
  invalid: Array<{ index: number; email: string; error: string }>;
}

/** OutreachChannel 목록(GET /api/outreach-channels) 중 채널 연결에 필요한 부분. */
export interface OutreachChannelSummary {
  id: string;
  account_id: string;
  kind: string;
  name: string;
  targets: string[];
  has_credential: boolean;
  enabled: boolean;
}

/**
 * GET /api/marketing/inbox — 접근 가능한 계정의 캠페인마다 사람을 기다리는 수. `actionable` · `total` 은 **이 사용자가
 * 처리할 수 있는 것**만 센다(manage: 채널 제안 + 초안 · 기록 대기 게시물, approve_spend: 편성 제안 + 지출 대기 +
 * 결과 불명 + 수동 결제 기록 대기). actionable 이 0 인 캠페인은 목록에 없다.
 */
export interface MarketingInboxCampaignCounts {
  campaign_id: string;
  account_id: string;
  name: string;
  lists_held: number;
  channels_proposed: number;
  posts_draft: number;
  allocations_proposed: number;
  spend_pending: number;
  spend_unknown: number;
  manual_awaiting_payment: number;
  actionable: number;
}

export interface MarketingInboxSummary {
  total: number;
  campaigns: MarketingInboxCampaignCounts[];
}

/** `marketing_update` SSE — UI 전용. 내용은 싣지 않으니 화면이 REST 로 다시 읽는다. */
export interface MarketingUpdateEvent {
  event_type: 'marketing_update';
  account_id: string;
  campaign_id: string;
  kind: string;
  entity_id: string;
  action: string;
  timestamp: string;
}
