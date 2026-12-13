// Periodically POST per-process metadata to AWB so the admin
// the AI Agents runtime section can render every running agent-manager.
//
// PresenceHeartbeat already stamps Agent.last_seen_at, but that flag collapses
// every running process for one agent down to a single bit. This heartbeat
// preserves the per-process fan-out the dashboard needs:
//
//   - mode             literal 'manager'
//   - hostname         os.hostname()
//   - plugin_version   manager package version (legacy wire-field name)
//   - cli              the adapter we booted with (claude, antigravity, …)
//   - cli_adapters     all known adapters this binary exposes
//   - pid              process pid
//   - started_at       boot time of the process (set once)
//
// Cadence: same 30s clock as PresenceHeartbeat. Server's TTL is 90s.

import { hostname } from 'node:os';
import { sessionLaunchOptions } from './session-launch-options.js';
import { webPreviewPorts } from './local-web-preview.js';
import { randomUUID } from 'node:crypto';
import { HEARTBEAT_INTERVAL_MS, REQUEST_TIMEOUT_MS, DEFAULT_CLI_ID } from './constants.js';
import { log } from './logging.js';
import type { AwbConfig } from './rest.js';
import type { UpdateChecker } from './self-update.js';
import type { SpawnFailureSnapshot } from './spawn-failure-tracker.js';
import type { RuntimeCapabilityReport } from './runtime/runtime-health.js';
import type { AgentLaunchSpecEntry } from './launch-spec.js';
import type { AcpAdapterEntry } from './clis/acp-adapter-info.js';

export type InstanceMode = 'manager';

/** 이 호스트에 깔린 CLI 설치본 한 줄. 같은 `cli` 가 여러 줄 나올 수 있고,
 *  그게 정상이다 — `active` 가 "지정이 없을 때 spawn 되는 그것" 을 가리킨다. */
export interface CliInstallEntry {
  cli: string;
  /** 절대 경로. `update_cli` 의 `args.bin` 으로 그대로 되돌아온다. */
  path: string;
  /** 그 경로의 `--version`. 못 읽었으면 null. */
  version: string | null;
  /** 사람이 읽는 설치 방법(`npm --prefix /home/x/.npm-global`, `snap package` …). */
  method: string;
  /** AWB 가 이 설치본을 올릴 수 있는지. false 면 UI 는 방법만 보여주고 버튼을 감춘다. */
  updatable: boolean;
  /** 이 **설치본**의 최신 배포 버전. 배포 채널이 npm 인 설치본만 값이 있고,
   *  snap/homebrew 처럼 다른 채널에서 온 설치본은 `null` 이다 — 그쪽 최신을
   *  npm 의 숫자로 판정하면 올바르게 끝난 업데이트를 실패로 읽는다(rolf 의
   *  비공식 snap codex 실측). `null` 은 "최신이다" 가 아니라 "모른다" 다. */
  latest_version: string | null;
  /** 올리려면 root 가 필요한지. true 면 UI 는 Update 를 누를 때 비밀번호를 묻고
   *  일회용 sudo 티켓을 함께 보낸다. false 인 설치본에는 비밀번호를 묻지 않는다 —
   *  필요 없는 비밀번호를 네트워크에 태우지 않기 위해서다. */
  needs_sudo: boolean;
  /** 이 CLI 를 지정 없이 spawn 하면 실행될 설치본인지. */
  active: boolean;
}

export interface InstanceMeta {
  mode: InstanceMode;
  version: string;
  cli: string;
  cliAdapters: string[];
  // Full registered-runtime health snapshot captured once at boot. Unlike the
  // deprecated cli_adapters projection, this distinguishes missing, unhealthy,
  // and healthy runtimes and includes the harness capability contract.
  runtimeCapabilities?: RuntimeCapabilityReport | null;
  // ticket c3b767c6 — flat list of dispatch-gated feature flags this BUILD
  // supports (e.g. runtime-profiles.ts MANAGER_CAPABILITIES), unrelated to
  // per-CLI-runtime health above: this describes what the manager binary
  // itself implements regardless of which CLI a given session uses. The
  // server refuses to dispatch a profile that needs a flag this manager
  // never reports, instead of spawning a session an old build would
  // mishandle silently. Optional so callers that don't pass one still
  // construct a valid heartbeat (an empty list, same as omitting it).
  managerCapabilities?: string[] | null;
  // Per-CLI model enumeration captured once at boot (cliType → model ids),
  // via each adapter's listModels(). Shipped verbatim on every heartbeat as
  // `available_models` so AWB can populate a per-agent model selector from the
  // CLIs actually installed on this host. Optional so callers that don't
  // gather models still build a valid heartbeat.
  //
  // 정적 스냅샷이다 — 생성자가 값을 캡처하므로 이후 바뀌지 않는다. 실행 중
  // 갱신이 필요한 호출부는 아래 availableModelsProvider 를 쓸 것.
  availableModels?: Record<string, string[]> | null;
  // ticket 40110b64 — 매 tick 현재 모델 목록을 읽는 provider. 호스트에서 CLI 를
  // 업그레이드한 뒤 매니저를 재시작하지 않고 목록만 갱신할 수 있어야 하는데,
  // 위의 정적 availableModels 는 부팅 시점 값에 영원히 고정되기 때문이다.
  // 배선되면 정적 값보다 우선하고, 다른 provider 들과 같은 best-effort 계약을
  // 따른다(throw 하면 정적 스냅샷으로 접고 하트비트는 계속 돈다).
  availableModelsProvider?: (() => Record<string, string[]> | null) | null;
  // 같은 열거가 본 모델별 effort 단계(cliType → (모델 id → 단계)) — 세션 없이 그것을 알려 주는 CLI
  // (opencode 의 variants)만 들어 있다. 서버 HostModelsService 가 effort 선택지를 만들 때 쓴다.
  availableModelEffortsProvider?: (() => Record<string, Record<string, string[]>> | null) | null;
  // 위 목록을 마지막으로 재열거한 시각(ISO). 서버/클라이언트가 "오래된 목록" 을 판정해
  // 자동 갱신하는 근거. 없으면 필드를 싣지 않는다(구버전과 같은 모양).
  availableModelsAtProvider?: (() => string | null) | null;
  // 이 장비에 설치된 CLI 들의 `--version` (cliType → 버전 문자열). `update_cli` 가
  // CLI 를 올린 뒤 같은 값을 다시 읽어 교체하므로, 모델 목록과 같은 이유로 정적
  // 값이 아니라 provider 다. 버전을 못 읽은 CLI 는 키가 없다(= 미설치/probe 실패).
  cliVersionsProvider?: (() => Record<string, string> | null) | null;
  // 같은 CLI 들의 **최신 배포 버전** (cliType → 버전). cli-latest.ts 가 npm
  // 레지스트리에서 느린 타이머로 채운다. 설치 버전과 짝을 이뤄 UI 가 "올릴 게
  // 있는가" 를 판정한다 — 이것 없이는 Update 버튼이 영원히 활성으로 남는다.
  // 조회에 실패한 CLI 는 키가 없다(= 최신을 모름 ≠ 최신임).
  cliLatestVersionsProvider?: (() => Record<string, string> | null) | null;
  // 설치본 단위 목록. `cli_versions` 는 CLI 당 한 줄이라, 같은 CLI 가 여러 벌
  // 깔린 호스트(vLLM 백엔드용 두 번째 claude)를 표현하지 못한다 — 화면이 어느
  // 설치본을 올릴지 고르려면 경로가 필요하다. 구버전 서버는 이 필드를 무시하고
  // `cli_versions` 만 읽으므로 둘 다 싣는다.
  cliInstallsProvider?: (() => CliInstallEntry[] | null) | null;
  // Agent Session(CLI 직접 세션) — 이 장비에서 ACP 어댑터로 세션을 열 수 있는 CLI
  // (agent-session-runner.ts detectAcpSessionClis). 부팅 시 한 번 계산한 정적 값.
  acpSessionClis?: string[] | null;
  // ticket: 어댑터 버전 가시화. ACP 어댑터는 모델 id 를 자기 번들에 하드코딩하므로
  // **어댑터 버전이 세션의 모델 목록·capability 를 정한다**. 예전에는 AWB 가 CLI 버전만
  // 보고하고 어댑터는 "있다/없다" 만 봤기 때문에, 세 호스트의 claude-agent-acp 가
  // 0.79.0 (최신 0.84.0) 으로 조용히 5버전 썩어도 아무도 볼 수 없었다. 어댑터가 매니저
  // 의존성으로 번들된 뒤에는 `source` 가 "번들본이 실제로 쓰이는지" 까지 알려 준다.
  // 정적 값이 아니라 provider 다 — `update_acp_adapter` 가 매니저 홈에 새 어댑터를 올리면
  // 재시작 없이 바뀌므로, 매 tick 현재 값을 읽어야 화면이 바로 따라온다.
  acpAdapters?: AcpAdapterEntry[] | null;
  acpAdaptersProvider?: (() => AcpAdapterEntry[] | null) | null;
  /** 위 어댑터 패키지들의 **최신 배포 버전**(패키지명 → 버전). cliLatestVersions 와 같은
   *  느린 타이머가 채운다. 설치 버전과 짝을 이뤄 UI 가 뒤처짐을 판정한다 — 이것 없이는
   *  버전만 보이고 "올릴 게 있는가" 를 알 수 없다. 조회 실패한 패키지는 키가 없다. */
  acpAdapterLatestVersionsProvider?: (() => Record<string, string> | null) | null;
  // Agent Session — 지금 살아 있는 세션 프로세스와 상태(AgentSessionRunner.liveStates). 매 tick 전체
  // 목록을 보내 서버 메모리의 유령 상태(마지막 패치를 못 받은 busy/awaiting_*)를 되돌리게 한다.
  // 배선되면 비어 있어도 `[]` 를 보낸다 — "살아 있는 세션 없음" 이 정보이기 때문이다.
  agentSessionsProvider?: (() => AgentSessionHeartbeatEntry[]) | null;
  // Terminal(Runtime Host 셸) — 이 장비의 OS. 화면이 셸 이름을 설명할 때만 쓴다.
  platform?: string | null;
  // Terminal — 이 장비에서 띄울 수 있는 셸(TerminalRunner.availableShells). 부팅 시 한 번
  // 계산한 정적 값이고, **비어 있으면 서버가 이 장비를 터미널 목록에서 뺀다**.
  terminalShells?: TerminalShellHeartbeatEntry[] | null;
  // 채팅 전용 작업 폴더 루트(chat-workdirs.ts). 새 채팅에서 폴더를 비우면 화면이 이 아래 경로를 채운다.
  // 구버전 매니저는 보내지 않는다 — 그 장비에서는 폴더를 직접 적어야 한다.
  chatWorkdirRoot?: string | null;
  // Terminal — 지금 살아 있는 PTY 전체(TerminalRunner.liveStates). agent_sessions 와 같은
  // 규약으로 매 tick 전체 목록을 보내 서버의 유령 행을 정리하게 한다.
  terminalsProvider?: (() => TerminalHeartbeatEntry[]) | null;
  // ST-5b — managed-agent presence reporter. Optional so legacy callers
  // that don't track managed agents still construct a valid heartbeat.
  managedAgents?: ManagedAgentSnapshot | null;
  // Self-update tracker; included in every heartbeat so the admin UI can
  // render `current → latest` + an Update button without polling another
  // endpoint. Optional so harnesses that opt out of auto-update still
  // construct a valid heartbeat.
  updateChecker?: UpdateChecker | null;
  // Per-tick provider that returns one entry per supervised managed
  // agent describing its CLI auth state — auth mode, OAuth access-token
  // expiry, refresh_token presence. Async so adapters can do disk I/O
  // (read `<cli-home>/.credentials.json` etc.) without blocking the
  // payload factory. Errors must NOT throw; the provider is best-effort.
  // Returning [] (or omitting the provider entirely) skips the field;
  // older AWB servers ignore it, newer ones render expiry badges.
  agentCredentialMetaProvider?: AgentCredentialMetaProvider | null;
  // Per-tick provider that enumerates the manager's live worktrees + pool-lease
  // state (ticket 72fc244f). Best-effort/async like the credential provider —
  // errors are swallowed and the field is skipped. Returning [] (or omitting it)
  // means older servers see no change; newer ones render the "Live worktrees"
  // panel with the shared slot→task mapping.
  worktreeStatusProvider?: WorktreeStatusProvider | null;
  // 매니저가 파악 중인 Action-Run / 채팅방 작업폴더(`.awb/act` / `.awb/chat`
  // 아래)를 매 tick마다 열거하는 provider (ticket 9fd27487). worktreeStatusProvider와
  // 동일한 best-effort 계약 — 에러는 삼켜지고, []를 반환하거나(혹은 아예
  // 생략하면) 필드를 건너뛴다.
  runWorkspaceStatusProvider?: RunWorkspaceStatusProvider | null;
  // Per-tick count of currently-open dispatch circuit breakers. Kept as a
  // provider so the heartbeat always reflects the live in-memory state.
  openBreakerCountProvider?: (() => number) | null;
  // ticket 3d180f85 — per-reason count of dispatches suppressed by the
  // provision-spanning twin guard (e.g. { inflight_dispatch: 3 }). Provider so
  // the heartbeat reflects live in-memory counts, like openBreakerCountProvider.
  dispatchSuppressionCountsProvider?: (() => Record<string, number>) | null;
  // ticket d34075b5 — per-reason count of dispatches BLOCKED at the worktree /
  // push-credential preflight gate (e.g. { 'worktree:pool_exhausted': 2 }). The
  // durable, server-visible signal for a dropped dispatch. Provider so the
  // heartbeat reflects live in-memory counts, like dispatchSuppressionCountsProvider.
  dispatchBlockCountsProvider?: (() => Record<string, number>) | null;
  // 매 tick 의 CLI spawn-failure 요약(ticket e299c6b3). provider 라서 heartbeat 이
  // 항상 live in-memory 상태를 반영한다. CLI 가 실행 못 할 때(예: 해소 안 된
  // Windows `.cmd` shim 의 codex ENOENT) 관리자 대시보드에 "degraded" 배지를
  // 렌더하는 REST-only additive 필드.
  spawnFailureProvider?: (() => SpawnFailureSnapshot) | null;
  // 관리 대상 에이전트별 실효 실행 사양 provider (ticket 20fff298). 다른
  // provider 들과 달리 **결과가 비어도 필드를 싣는다** — provider 가 배선된
  // 신규 매니저의 `[]`("보고했고 대상이 없음")와 구버전 매니저의 필드 부재
  // ("실행 인자를 보고하지 않음")를 UI 가 구분해야 하기 때문이다.
  agentLaunchSpecProvider?: AgentLaunchSpecProvider | null;
  // ticket 23753dc7 — 하트비트 POST 가 처음 성공했을 때 한 번 불린다. 자가
  // 업데이트의 부팅 성공 판정 기준이 정확히 "재기동 후 하트비트 1회 성공"이라
  // (정책 C), 그 사실을 아는 유일한 지점이 여기다. best-effort: 콜백이 던져도
  // 하트비트는 계속 돈다.
  onFirstPostSuccess?: (() => void) | null;
}

/** Tiny duck-typed read-only snapshot of ManagedAgentRegistry. */
export interface ManagedAgentSnapshot {
  liveAgentIds(): string[];
  workingDirs(): string[];
}

/** One row per supervised managed agent. The fields here are derived
 *  metadata only — the raw token never leaves the manager host. The
 *  `agent_id` lets AWB join with the Agent.id it already knows. */
export interface AgentCredentialEntry {
  agent_id: string;
  cli: string;
  /** Auth mode at heartbeat time. 'subscription' / 'api_key' / 'operator_home'
   *  come from spawn-time decisions; 'unknown' / 'missing' come from the
   *  on-disk read result (file shape unrecognized / file absent). */
  kind: 'subscription' | 'api_key' | 'operator_home' | 'unknown' | 'missing';
  /** OAuth access-token expiry (Unix ms). null when the kind doesn't
   *  carry an expiry concept (api_key) or the file couldn't be read. */
  expires_at_ms: number | null;
  /** True when an OAuth refresh_token is present and the access token
   *  can auto-renew silently. False / api_key flagging indicates that
   *  any expiry is silent failure waiting to happen. */
  refresh_token_present: boolean;
}

export type AgentCredentialMetaProvider = () => Promise<AgentCredentialEntry[]>;

/** One live worktree the manager currently knows about, for the admin
 *  "Live worktrees" view (ticket 72fc244f). Mirrors WorktreeSnapshotEntry in
 *  worktree-manager.ts but flattened to snake_case wire keys and tagged with the
 *  managed-agent working_dir it belongs to. The server joins `ticket_id` to the
 *  ticket table to add a human title. QA/Security run clones (`.awb/qa/`) are not
 *  worktrees of the repo and never appear here. */
export interface WorktreeStatusEntry {
  /** The managed-agent base working_dir this worktree's `.awb/wt/` root sits under. */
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
  /** allocated = holding a task; idle = warm/free; orphaned = active lease, no
   *  live owner, past reclaim grace (a leak the reaper will reclaim). */
  state: 'allocated' | 'idle' | 'orphaned';
  /** A live worker session / subagent currently owns this worktree's ticket. */
  live: boolean;
}

/** Per-tick provider that enumerates live worktrees across every supervised
 *  managed agent. Async (shells `git worktree list` per working_dir) and
 *  best-effort — must never throw; returning [] skips the heartbeat field. */
export type WorktreeStatusProvider = () => Promise<WorktreeStatusEntry[]>;

/** 매니저가 현재 파악하고 있는 살아있는 Action-Run 또는 채팅방 작업폴더 하나
 *  (ticket 9fd27487) — 관리자용 "Run workspaces" 화면에 쓰인다. worktree-manager.ts의
 *  RunWorkspaceSnapshotEntry를 그대로 미러링하되 snake_case wire 키로 평탄화하고,
 *  자신이 속한 managed-agent 의 working_dir 를 태그로 붙인다 — WorktreeStatusEntry와
 *  동일한 형태 관례다. worktree와 달리 이들은 평범한 디렉터리일 뿐이다(branch 없음,
 *  pool lease 없음, `git worktree list` 항목도 없음). */
export interface RunWorkspaceStatusEntry {
  /** 이 작업폴더의 `.awb/act|chat/` 루트가 속한 managed-agent 기준 working_dir. */
  working_dir: string;
  /** 절대경로 (`<working_dir>/.awb/act/<leaf>`, `.../.awb/chat/<leaf>`, 또는 `.../.awb/orch/<leaf>`). */
  path: string;
  kind: 'action' | 'chat' | 'orchestration';
  /** 경로 마지막 세그먼트 — action/room id 의 앞 8자리, 또는 커스텀 `workspace_folder` leaf. */
  leaf: string;
  /** 마지막으로 성공한 provision 의 ISO 타임스탬프. liveness 마커보다 먼저 있던 폴더라면 null. */
  last_used_at: string | null;
  /** 현재 이 폴더 안에 살아있는 프로세스가 있음을 나타낸다(`/proc` cross-check). */
  live: boolean;
}

/** 감독 중인 모든 managed agent 전체에서 살아있는 Action-Run / 채팅방 작업폴더를
 *  매 tick마다 열거하는 provider (ticket 9fd27487). WorktreeStatusProvider와 동일한
 *  async / best-effort 계약을 따른다. */
export type RunWorkspaceStatusProvider = () => Promise<RunWorkspaceStatusEntry[]>;

/** 관리 대상 에이전트별 실효 실행 사양을 매 tick 열거하는 provider
 *  (ticket 20fff298). AgentCredentialMetaProvider 와 동일한 best-effort 계약 —
 *  throw 하면 이번 tick 은 필드를 통째로 생략하고 다음 tick 이 다시 시도한다. */
export type AgentLaunchSpecProvider = () => AgentLaunchSpecEntry[];

/** 하트비트 `terminal_shells[]` 한 줄 — 서버 `InstanceRecord.terminal_shells` 와 같은 모양. */
export interface TerminalShellHeartbeatEntry {
  id: string;
  label: string;
  path: string;
  default?: boolean;
}

/** 하트비트 `terminals[]` 한 줄 — 서버 `InstanceRecord.terminals` 와 같은 모양. */
export interface TerminalHeartbeatEntry {
  terminal_id: string;
  status: string;
}

/** 하트비트 `agent_sessions[]` 한 줄 — 서버 `InstanceRecord.agent_sessions` 와 같은 모양. */
export interface AgentSessionHeartbeatEntry {
  /** Process identity + monotonic state order, shared by events, heartbeat and RPC reads. */
  state_id?: string;
  state_seq?: number;
  turn_id?: string;
  cli: string;
  session_id: string;
  status: string;
  /**
   * 그 세션 프로세스의 MCP 연결이 `X-AWB-Session-Id` 로 보내는 참조값 — 세션 id 와 다를 때만(새로 만든 세션은
   * id 를 알기 전에 연결이 고정된다). 서버 `AgentSessionsService.resolveMcpSessionRef` 가 읽는다. server 공동 contract.
   */
  mcp_session_ref?: string;
}

export interface InstanceHeartbeatPayload {
  instance_id: string;
  agent_id: string | null;
  // P4 (manager identity → RuntimeHost): pairing-time Host id. 서버는 이
  // 필드(없으면 키의 host_id 바인딩)로 runtime_hosts 에서 정체성을 먼저
  // 해소하고, Agent 행은 best-effort 로만 읽는다.
  host_id?: string | null;
  account_id: string | null;
  mode: InstanceMode;
  hostname: string;
  plugin_version: string;
  cli: string;
  cli_adapters: string[];
  web_preview_ports: number[];
  runtime_capabilities?: RuntimeCapabilityReport;
  // ticket c3b767c6 — dispatch-gated feature flags this build supports (see
  // InstanceMeta.managerCapabilities doc comment above). Omitted (rather than
  // sent as []) when empty so an old AWB server's whole-record replace on
  // upsert doesn't matter either way, and so the field's mere presence never
  // implies "this build knows about capability reporting" when it actually
  // has nothing to declare.
  manager_capabilities?: string[];
  pid: number;
  started_at: string;
  // cliType → model ids each installed CLI accepts. Gathered once at boot.
  // Older AWB servers ignore it; newer ones expose it for the model selector.
  available_models?: Record<string, string[]>;
  // cliType → (model id → effort levels) for CLIs that list them without a session (opencode variants).
  available_model_efforts?: Record<string, Record<string, string[]>>;
  // ST-4 — populated when InstanceMeta carries a managedAgents snapshot.
  agent_ids?: string[];
  working_dirs?: string[];
  paired_at?: string;
  // Per-managed-agent CLI credential snapshots — one row per supervised
  // agent, only when the heartbeat factory was given a provider. See
  // AgentCredentialEntry for the field semantics.
  agent_credentials?: AgentCredentialEntry[];
  /** Agent Session — 살아 있는 세션 프로세스 전체(비어 있으면 `[]`). 구버전 서버는 무시한다. */
  agent_sessions?: AgentSessionHeartbeatEntry[];
  /** Terminal — 이 매니저가 도는 OS(`process.platform`). */
  platform?: string;
  /** Terminal — 이 장비에서 띄울 수 있는 셸. 없으면 아예 싣지 않는다(= 터미널 미지원). */
  terminal_shells?: TerminalShellHeartbeatEntry[];
  /** Terminal — 살아 있는 PTY 전체(비어 있으면 `[]`). */
  terminals?: TerminalHeartbeatEntry[];
  // 관리 대상 에이전트별 "다음 spawn 시 실효 실행 사양" (ticket 20fff298).
  // agent_credentials 와 같은 presence 계약 — provider 가 배선돼 있고 row 를
  // 반환할 때만 실린다. 이 필드를 모르는 구버전 AWB 서버는 무시하고, 반대로
  // 구버전 매니저는 아예 보내지 않으므로 서버/UI 는 `undefined`(보고 안 함)와
  // `[]`(보고했는데 대상 없음)를 구분할 수 있어야 한다.
  agent_launch_specs?: AgentLaunchSpecEntry[];
  // Live worktrees + pool-lease state across all supervised agents (ticket
  // 72fc244f). Only present when the worktree provider is wired and returns
  // rows. Older AWB servers ignore it; newer ones render the "Live worktrees"
  // panel with the shared slot→task mapping.
  active_worktrees?: WorktreeStatusEntry[];
  // 살아있는 Action-Run / 채팅방 작업폴더 목록 (ticket 9fd27487). active_worktrees와
  // 동일한 presence 계약 — provider 가 배선되어 있고 row 를 반환할 때만 설정된다.
  // 이전 버전 AWB 서버는 이 필드를 무시한다.
  active_run_workspaces?: RunWorkspaceStatusEntry[];
  // Self-update fields — populated when InstanceMeta carries an UpdateChecker.
  // Older AWB servers ignore them; newer ones surface them on the admin UI.
  latest_version?: string | null;
  update_available?: boolean;
  /** 디스크 설치본 버전 — plugin_version(실행 중)과 다르면 restart_required. */
  installed_version?: string | null;
  restart_required?: boolean;
  // Install mode ('npm-global' | 'unknown') — lets the admin UI show a working
  // Update button for npm-global installs instead of "manual updates only".
  // Older managers omit it, or report the retired 'git' mode; either way the UI
  // falls back to "manual updates only".
  install_mode?: string | null;
  // Active npm update channel ('latest', a dist-tag, an exact version, or 'off'
  // when the operator pinned this build). Undefined from managers predating it.
  update_channel?: string | null;
  update_last_checked_at?: string | null;
  update_last_error?: string | null;
  // ticket 9408b308 — `scheduled` 정책이 운영자 승인을 기다리는 대상 버전.
  // 대기 중이 아니면 null 로 보낸다. `null`(대기 없음)과 `undefined`(이 필드를
  // 아예 모르는 구버전 매니저)를 서버가 구분할 수 있어야, 서버가 구버전 매니저의
  // 침묵을 "승인 요청이 사라졌다"로 오독하지 않는다.
  update_approval_pending_version?: string | null;
  open_breaker_count?: number;
  // ticket 3d180f85 — per-reason dispatch-suppression counts from the
  // provision-spanning twin guard. Omitted when nothing was suppressed.
  dispatch_suppression_counts?: Record<string, number>;
  // ticket d34075b5 — per-reason dispatch-BLOCK counts from the worktree /
  // push-credential preflight gate (incl. shared-pool 'worktree:pool_exhausted').
  // Omitted when nothing has been blocked.
  dispatch_block_counts?: Record<string, number>;
  // ticket e299c6b3 — CLI spawn-failure telemetry(REST-only, open_breaker_count
  // 과 동일 방식). spawn_failure_count 는 부팅 이후 monotonic 총계이고,
  // last_spawn_error* 3종은 가장 최근의 미해소 실패를 기술하며 해당 CLI 가 다시
  // 정상 spawn 되면 null 로 지워진다.
  spawn_failure_count?: number;
  last_spawn_error?: string | null;
  last_spawn_error_cli?: string | null;
  last_spawn_error_at?: string | null;
}

export class InstanceHeartbeat {
  #config: AwbConfig;
  #agentId: string | null;
  #hostId: string | null;
  #payloadFactory: () => Promise<InstanceHeartbeatPayload>;
  #instanceId: string;
  #startedAt: string;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  /** 첫 성공 POST 에서 한 번만 불리는 콜백 (ticket 23753dc7). */
  #onFirstPostSuccess: (() => void) | null = null;

  constructor(config: AwbConfig, agentId: string | null, meta: InstanceMeta, hostId: string | null = null) {
    this.#config = config;
    this.#agentId = agentId;
    this.#hostId = typeof hostId === 'string' && hostId ? hostId : null;
    this.#onFirstPostSuccess = meta?.onFirstPostSuccess ?? null;
    this.#instanceId = randomUUID();
    this.#startedAt = new Date().toISOString();
    const cliAdapters = Array.isArray(meta?.cliAdapters)
      ? meta.cliAdapters.map((s) => String(s)).filter(Boolean)
      : [];
    const managedSnapshot = meta?.managedAgents ?? null;
    const availableModels =
      meta?.availableModels && typeof meta.availableModels === 'object'
        ? meta.availableModels
        : null;
    const availableModelsProvider = meta?.availableModelsProvider ?? null;
    const availableModelEffortsProvider = meta?.availableModelEffortsProvider ?? null;
    const availableModelsAtProvider = meta?.availableModelsAtProvider ?? null;
    const cliVersionsProvider = meta?.cliVersionsProvider ?? null;
    const cliLatestVersionsProvider = meta?.cliLatestVersionsProvider ?? null;
    const acpAdapterLatestVersionsProvider = meta?.acpAdapterLatestVersionsProvider ?? null;
    const cliInstallsProvider = meta?.cliInstallsProvider ?? null;
    const runtimeCapabilities =
      meta?.runtimeCapabilities && typeof meta.runtimeCapabilities === 'object'
        ? meta.runtimeCapabilities
        : null;
    const managerCapabilities = Array.isArray(meta?.managerCapabilities)
      ? meta.managerCapabilities.map((s) => String(s)).filter(Boolean)
      : [];
    const updateChecker = meta?.updateChecker ?? null;
    const credentialMetaProvider = meta?.agentCredentialMetaProvider ?? null;
    const worktreeStatusProvider = meta?.worktreeStatusProvider ?? null;
    const runWorkspaceStatusProvider = meta?.runWorkspaceStatusProvider ?? null;
    const openBreakerCountProvider = meta?.openBreakerCountProvider ?? null;
    const dispatchSuppressionCountsProvider = meta?.dispatchSuppressionCountsProvider ?? null;
    const dispatchBlockCountsProvider = meta?.dispatchBlockCountsProvider ?? null;
    const spawnFailureProvider = meta?.spawnFailureProvider ?? null;
    const agentLaunchSpecProvider = meta?.agentLaunchSpecProvider ?? null;
    const agentSessionsProvider = meta?.agentSessionsProvider ?? null;
    const terminalsProvider = meta?.terminalsProvider ?? null;
    this.#payloadFactory = async () => {
      // 다른 provider 와 같은 best-effort 계약 — throw 하면 이번 tick 은 필드를 생략한다.
      let agentSessions: AgentSessionHeartbeatEntry[] | null = null;
      if (agentSessionsProvider) {
        try {
          agentSessions = agentSessionsProvider()
            .filter((e) => e && typeof e.cli === 'string' && typeof e.session_id === 'string' && typeof e.status === 'string')
            .slice(0, 500);
        } catch (err: any) {
          log(`Instance heartbeat: agent-sessions provider failed: ${err?.message ?? err}`);
        }
      }
      let terminals: TerminalHeartbeatEntry[] | null = null;
      if (terminalsProvider) {
        try {
          terminals = terminalsProvider()
            .filter((e) => e && typeof e.terminal_id === 'string' && typeof e.status === 'string')
            .slice(0, 200);
        } catch (err: any) {
          log(`Instance heartbeat: terminals provider failed: ${err?.message ?? err}`);
        }
      }
      const agentIds = managedSnapshot ? managedSnapshot.liveAgentIds() : [];
      const workingDirs = managedSnapshot ? managedSnapshot.workingDirs() : [];
      const updateStatus = updateChecker ? updateChecker.status() : null;
      let openBreakerCount = 0;
      try {
        openBreakerCount = Math.max(0, Math.trunc(openBreakerCountProvider?.() ?? 0));
      } catch (err: any) {
        log(`Instance heartbeat: open-breaker provider failed: ${err?.message ?? err}`);
      }
      // Best-effort like the breaker count: a throwing provider must never
      // wedge the heartbeat. Coerce to a clean {reason: non-negative-int} map.
      let dispatchSuppressionCounts: Record<string, number> = {};
      try {
        const raw = dispatchSuppressionCountsProvider?.() ?? {};
        for (const [reason, n] of Object.entries(raw)) {
          const v = Math.max(0, Math.trunc(Number(n) || 0));
          if (v > 0) dispatchSuppressionCounts[reason] = v;
        }
      } catch (err: any) {
        log(`Instance heartbeat: dispatch-suppression provider failed: ${err?.message ?? err}`);
        dispatchSuppressionCounts = {};
      }
      // Same best-effort contract for the dispatch-BLOCK counter (ticket d34075b5).
      let dispatchBlockCounts: Record<string, number> = {};
      try {
        const raw = dispatchBlockCountsProvider?.() ?? {};
        for (const [reason, n] of Object.entries(raw)) {
          const v = Math.max(0, Math.trunc(Number(n) || 0));
          if (v > 0) dispatchBlockCounts[reason] = v;
        }
      } catch (err: any) {
        log(`Instance heartbeat: dispatch-block provider failed: ${err?.message ?? err}`);
        dispatchBlockCounts = {};
      }
      // 같은 best-effort 계약: throw 하는 spawn-failure provider 도 heartbeat 을
      // 절대 막지 못한다. null snapshot 은 필드를 스킵하고(구 서버는 어차피 무시),
      // 유효하면 count 포함해 항상 실어 보낸다.
      let spawnFailure: SpawnFailureSnapshot | null = null;
      if (spawnFailureProvider) {
        try {
          spawnFailure = spawnFailureProvider();
        } catch (err: any) {
          log(`Instance heartbeat: spawn-failure provider failed: ${err?.message ?? err}`);
          spawnFailure = null;
        }
      }
      // 같은 best-effort 계약. 다만 실패는 `[]`(빈 보고)가 아니라 null 로
      // 접어 필드를 통째로 생략한다 — 계산에 실패한 tick 을 "실행 인자가
      // 없는 매니저"로 보이게 하면 그게 곧 요구사항 C 가 금지하는 오표시다.
      let agentLaunchSpecs: AgentLaunchSpecEntry[] | null = null;
      if (agentLaunchSpecProvider) {
        try {
          agentLaunchSpecs = agentLaunchSpecProvider();
        } catch (err: any) {
          log(`Instance heartbeat: launch-spec provider failed: ${err?.message ?? err}`);
          agentLaunchSpecs = null;
        }
      }
      // Best-effort: a provider that throws should never wedge the
      // heartbeat. Treat any failure as "no credentials this tick" and
      // let the next tick try again — the field is purely informational.
      let agentCredentials: AgentCredentialEntry[] = [];
      if (credentialMetaProvider) {
        try {
          agentCredentials = await credentialMetaProvider();
        } catch (err: any) {
          log(`Instance heartbeat: credential-meta provider failed: ${err?.message ?? err}`);
          agentCredentials = [];
        }
      }
      // Same best-effort contract: a throwing worktree provider must never wedge
      // the heartbeat — treat failure as "no worktrees this tick".
      let activeWorktrees: WorktreeStatusEntry[] = [];
      if (worktreeStatusProvider) {
        try {
          activeWorktrees = await worktreeStatusProvider();
        } catch (err: any) {
          log(`Instance heartbeat: worktree-status provider failed: ${err?.message ?? err}`);
          activeWorktrees = [];
        }
      }
      // 동일한 best-effort 계약: run-workspace provider 가 throw 하더라도 heartbeat 이
      // 절대 wedge 되어서는 안 된다 — 실패는 "이번 tick 에는 run workspace 없음"으로 취급한다.
      let activeRunWorkspaces: RunWorkspaceStatusEntry[] = [];
      if (runWorkspaceStatusProvider) {
        try {
          activeRunWorkspaces = await runWorkspaceStatusProvider();
        } catch (err: any) {
          log(`Instance heartbeat: run-workspace-status provider failed: ${err?.message ?? err}`);
          activeRunWorkspaces = [];
        }
      }
      // ticket 40110b64 — provider 가 배선돼 있으면 부팅 시점 스냅샷 대신 매
      // tick 현재 값을 읽는다(그래야 refresh_available_models 로 교체한 목록이
      // 재시작 없이 다음 하트비트에 실린다). 다른 provider 들과 같은 best-effort
      // 계약: throw 하면 정적 스냅샷으로 접고 하트비트는 계속 돈다.
      let models = availableModels;
      if (availableModelsProvider) {
        try {
          const live = availableModelsProvider();
          models = live && typeof live === 'object' ? live : null;
        } catch (err: any) {
          log(`Instance heartbeat: available-models provider failed: ${err?.message ?? err}`);
          models = availableModels;
        }
      }
      let modelEfforts: Record<string, Record<string, string[]>> | null = null;
      try {
        const live = availableModelEffortsProvider?.() ?? null;
        modelEfforts = live && typeof live === 'object' ? live : null;
      } catch (err: any) {
        log(`Instance heartbeat: model-efforts provider failed: ${err?.message ?? err}`);
        modelEfforts = null;
      }
      let modelsAt: string | null = null;
      try {
        modelsAt = availableModelsAtProvider?.() ?? null;
      } catch {
        modelsAt = null;
      }
      // CLI 버전도 모델 목록과 같은 best-effort provider 계약을 따른다 — throw 하면
      // 이 tick 만 필드를 빼고 하트비트는 계속 돈다.
      let cliVersions: Record<string, string> | null = null;
      if (cliVersionsProvider) {
        try {
          const live = cliVersionsProvider();
          cliVersions = live && typeof live === 'object' ? live : null;
        } catch (err: any) {
          log(`Instance heartbeat: cli-versions provider failed: ${err?.message ?? err}`);
          cliVersions = null;
        }
      }
      let cliLatestVersions: Record<string, string> | null = null;
      if (cliLatestVersionsProvider) {
        try {
          const live = cliLatestVersionsProvider();
          cliLatestVersions = live && typeof live === 'object' ? live : null;
        } catch (err: any) {
          log(`Instance heartbeat: cli-latest-versions provider failed: ${err?.message ?? err}`);
          cliLatestVersions = null;
        }
      }
      let acpAdaptersNow: AcpAdapterEntry[] | null = meta?.acpAdapters ?? null;
      if (meta?.acpAdaptersProvider) {
        try {
          acpAdaptersNow = meta.acpAdaptersProvider() ?? acpAdaptersNow;
        } catch (err: any) {
          log(`Instance heartbeat: acp-adapters provider failed: ${err?.message ?? err}`);
        }
      }
      // 어댑터 최신 버전 — cliLatestVersions 와 같은 best-effort 계약(실패하면 필드가
      // 빠질 뿐, 하트비트는 계속 간다).
      let acpAdapterLatest: Record<string, string> | null = null;
      if (acpAdapterLatestVersionsProvider) {
        try {
          const live = acpAdapterLatestVersionsProvider();
          acpAdapterLatest = live && typeof live === 'object' ? live : null;
        } catch (err: any) {
          log(`Instance heartbeat: acp-adapter-latest provider failed: ${err?.message ?? err}`);
          acpAdapterLatest = null;
        }
      }
      let cliInstalls: CliInstallEntry[] | null = null;
      if (cliInstallsProvider) {
        try {
          const live = cliInstallsProvider();
          cliInstalls = Array.isArray(live) ? live : null;
        } catch (err: any) {
          log(`Instance heartbeat: cli-installs provider failed: ${err?.message ?? err}`);
          cliInstalls = null;
        }
      }
      return {
        instance_id: this.#instanceId,
        agent_id: this.#agentId,
        ...(this.#hostId ? { host_id: this.#hostId } : {}),
        account_id: (config?.account_id as string) || null,
        mode: meta?.mode === 'manager' ? 'manager' : 'manager',
        hostname: hostname() || 'unknown',
        plugin_version: String(meta?.version || 'unknown'),
        cli: String(meta?.cli || DEFAULT_CLI_ID),
        cli_adapters: cliAdapters,
        ...(runtimeCapabilities ? { runtime_capabilities: runtimeCapabilities } : {}),
        ...(managerCapabilities.length ? { manager_capabilities: managerCapabilities } : {}),
        pid: process.pid,
        started_at: this.#startedAt,
        // Only include the managed-agent fields when the snapshot is wired
        // and non-empty; legacy AWB servers (pre-ST-4) don't expect them.
        ...(agentIds.length ? { agent_ids: agentIds } : {}),
        ...(workingDirs.length ? { working_dirs: workingDirs } : {}),
        ...(models && Object.keys(models).length ? { available_models: models } : {}),
        ...(modelEfforts && Object.keys(modelEfforts).length ? { available_model_efforts: modelEfforts } : {}),
        ...(modelsAt ? { available_models_at: modelsAt } : {}),
        ...(cliVersions && Object.keys(cliVersions).length ? { cli_versions: cliVersions } : {}),
        ...(cliLatestVersions && Object.keys(cliLatestVersions).length
          ? { cli_latest_versions: cliLatestVersions }
          : {}),
        ...(cliInstalls && cliInstalls.length ? { cli_installs: cliInstalls } : {}),
        ...(meta?.acpSessionClis?.length ? { acp_session_clis: meta.acpSessionClis } : {}),
        web_preview_ports: webPreviewPorts(this.#config.web_preview_ports),
        session_launch_options: Object.fromEntries((meta?.acpSessionClis ?? []).map((cli) => [cli, sessionLaunchOptions(cli)])),
        ...(acpAdaptersNow?.length ? { acp_adapters: acpAdaptersNow } : {}),
        ...(acpAdapterLatest && Object.keys(acpAdapterLatest).length
          ? { acp_adapter_latest_versions: acpAdapterLatest }
          : {}),
        ...(agentSessions ? { agent_sessions: agentSessions } : {}),
        ...(meta?.platform ? { platform: meta.platform } : {}),
        ...(meta?.terminalShells?.length ? { terminal_shells: meta.terminalShells } : {}),
        ...(meta?.chatWorkdirRoot ? { chat_workdir_root: meta.chatWorkdirRoot } : {}),
        ...(terminals ? { terminals } : {}),
        ...(agentCredentials.length ? { agent_credentials: agentCredentials } : {}),
        ...(agentLaunchSpecs ? { agent_launch_specs: agentLaunchSpecs } : {}),
        ...(activeWorktrees.length ? { active_worktrees: activeWorktrees } : {}),
        ...(activeRunWorkspaces.length ? { active_run_workspaces: activeRunWorkspaces } : {}),
        ...(openBreakerCountProvider ? { open_breaker_count: openBreakerCount } : {}),
        ...(dispatchSuppressionCountsProvider && Object.keys(dispatchSuppressionCounts).length > 0
          ? { dispatch_suppression_counts: dispatchSuppressionCounts }
          : {}),
        ...(dispatchBlockCountsProvider && Object.keys(dispatchBlockCounts).length > 0
          ? { dispatch_block_counts: dispatchBlockCounts }
          : {}),
        ...(spawnFailure
          ? {
              spawn_failure_count: spawnFailure.spawn_failure_count,
              last_spawn_error: spawnFailure.last_spawn_error,
              last_spawn_error_cli: spawnFailure.last_spawn_error_cli,
              last_spawn_error_at: spawnFailure.last_spawn_error_at,
            }
          : {}),
        ...(updateStatus
          ? {
              latest_version: updateStatus.latest_version,
              update_available: updateStatus.update_available,
              installed_version: updateStatus.installed_version,
              restart_required: updateStatus.restart_required,
              install_mode: updateStatus.install_mode,
              update_channel: updateStatus.update_channel,
              update_last_checked_at: updateStatus.last_checked_at,
              update_last_error: updateStatus.last_error,
              update_approval_pending_version: updateStatus.update_approval_pending_version ?? null,
              update_skipped_version: updateStatus.update_skipped_version ?? null,
              update_failed_version: updateStatus.update_failed_version ?? null,
              update_failure_reason: updateStatus.update_failure_reason ?? null,
            }
          : {}),
      };
    };
  }

  start(): void {
    if (!this.#agentId) {
      log('Instance heartbeat skipped — agent_id not in agent.json (run pairing first)');
      return;
    }
    this.#stopped = false;
    this.#post().catch((err) =>
      log(`Instance heartbeat (initial) failed: ${err?.message ?? err}`),
    );
    this.#armTimer();
    log(`Instance heartbeat started (instance=${this.#instanceId.slice(0, 8)}…)`);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  get instanceId(): string {
    return this.#instanceId;
  }

  /**
   * 정기 tick 을 기다릴 수 없는 호출자를 위한 즉시 1회 전송 (ticket 40110b64 —
   * `refresh_available_models` 로 모델 목록을 재열거한 직후). 이게 없으면 갱신된
   * 목록이 서버 레지스트리에 닿기까지 최대 HEARTBEAT_INTERVAL_MS(30초) 걸린다.
   *
   * 절대 throw 하지 않고 성공 여부만 돌려준다: 즉시 전송이 실패해도 다음 정기
   * tick 이 같은 값을 다시 싣고 가므로, 이걸 호출한 커맨드까지 실패시킬 이유가
   * 없다. start() 전이거나 stop() 이후, 혹은 페어링 전(agent_id 없음)이면
   * 아무것도 보내지 않고 false 를 돌려준다.
   *
   * 이중 전송 방지: 전송 뒤 정기 타이머를 재무장해, 방금 보낸 것과 몇 초 간격의
   * tick 이 곧바로 따라붙지 않고 온전한 한 주기 뒤에 오게 한다.
   */
  async postNow(): Promise<boolean> {
    if (this.#stopped || !this.#agentId) return false;
    try {
      await this.#post();
      return true;
    } catch (err: any) {
      log(`Instance heartbeat (immediate) failed: ${err?.message ?? err}`);
      return false;
    } finally {
      if (!this.#stopped && this.#timer) {
        clearInterval(this.#timer);
        this.#armTimer();
      }
    }
  }

  /** 정기 tick 타이머를 건다. start() 와 postNow() 의 재무장이 같은 주기를
   *  쓰도록 한 곳에 모아 둔다. */
  #armTimer(): void {
    this.#timer = setInterval(() => {
      this.#post().catch((err) =>
        log(`Instance heartbeat failed: ${err?.message ?? err}`),
      );
    }, HEARTBEAT_INTERVAL_MS);
    this.#timer.unref?.();
  }

  async #post(): Promise<void> {
    if (this.#stopped) return;
    const payload = await this.#payloadFactory();
    if (!payload.agent_id) return;
    const url = `${this.#config.url.replace(/\/$/, '')}/api/agent/instance-heartbeat`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': this.#config.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      // 404 expected on older AWB servers — keep noise low.
      // 구버전 서버라 엔드포인트가 없는 것뿐이므로 "매니저가 부팅해 서버까지
      // 말을 걸었다"는 사실은 성립한다 — 부팅 검증에는 성공으로 친다.
      if (resp.status === 404) {
        this.#notifyFirstSuccess();
        return;
      }
      throw new Error(`POST /api/agent/instance-heartbeat HTTP ${resp.status}`);
    }
    await resp.text().catch(() => null);
    this.#notifyFirstSuccess();
  }

  /** 첫 성공에서만 콜백을 부르고 참조를 버린다(이후 tick 은 비용 0). */
  #notifyFirstSuccess(): void {
    const cb = this.#onFirstPostSuccess;
    if (!cb) return;
    this.#onFirstPostSuccess = null;
    try {
      cb();
    } catch (err: any) {
      log(`Instance heartbeat: boot-verification callback failed: ${err?.message ?? err}`);
    }
  }
}
