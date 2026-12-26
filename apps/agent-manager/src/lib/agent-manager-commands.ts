// ST-5b — handle agent_manager_command SSE events.
//
// Event shape (from server, see common/types/stream-events on AWB):
//   {
//     command_id:   string,
//     instance_id:  string,            // target manager instance
//     agent_id:     string,            // server fills with the MANAGER'S identity
//                                      // (NOT the target managed agent — see below)
//     command:      'spawn_agent' | 'stop_agent' | 'restart_agent'
//                 | 'restart_all_agents'
//                 | 'reload_config'
//                 | 'update_plugins' | 'refresh_mcp_config'
//                 | 'update_manager' | 'restart_manager',
//     args:         Record<string, any>,   // command-specific (e.g. { working_dir })
//     issued_by:    string,            // user id of the admin
//     issued_at:    string,
//     timestamp:    string,
//   }
//
// agent_id semantics (load-bearing): the server-emitted top-level `agent_id`
// is the *manager* instance's identity (used for SSE fan-out scoping).
// The actual *target managed agent* always travels in `args.agent_id`.
// Earlier revisions used `args.agent_id ?? agent_id` which silently picked
// the manager itself as the target when args was malformed; that fallback
// is now removed and the per-command extractor below requires args.agent_id.
//
// Filtering: every manager subscribed to the SSE stream sees every command
// payload (the server fans out per-agent). We drop events whose
// `instance_id` doesn't match this process — that's how multiple manager
// instances sharing one Agent identity stay segregated.
//
// Acks: every command (success or stub) hits POST /api/agent-manager/command/ack
// so the server log surfaces the outcome to the operator.

import { log } from './logging.js';
import { DEFAULT_CLI_ID } from './constants.js';
import { acceptRuntimeCredential } from './runtime-credential.js';
import { validateRuntimeApiKey } from './runtime-api-key.js';
import {
  postCommandAck,
  fetchAgentRecord,
  fetchAgentCredential,
  provisionManagedAgentApiKey,
  requestManagerTriggerRepush,
  type AwbConfig,
} from './rest.js';
import type { ManagedAgentRegistry } from './managed-agents.js';
import type { ManagedAgentContextRegistry } from './managed-agent-context.js';
import type { BaseSessionManager } from './base-session-manager.js';
import type { ChatSessionManager } from './chat-session-manager.js';
import type { SubagentManager } from './subagent-manager.js';
import type { CircuitBreaker } from './circuit-breaker.js';
import type { RuntimeSupervisor } from './runtime/runtime-supervisor.js';
import {
  ensureManagedAgentDir,
  readApiKey,
  readAgentCredential,
  readManagedAgentConfig,
  writeApiKey,
  writeMcpConfig,
  writeManagedAgentConfig,
  writeAgentCredential,
  eraseAgentCredential,
  type ManagedAgentCredential,
  mcpConfigPathFor,
  subagentLogPathFor,
  cliHomeDirFor,
  ensureCliHomeDir,
  eraseSecrets,
  maskKey,
} from './managed-agent-store.js';
import { createRuntimeCliAdapter } from './runtime/runtime-registry.js';
import type { AgentRuntimeConfig } from './runtime/runtime-types.js';
import { cliDispatch, credentialProviderKind, findCliModule } from './clis/index.js';
import { runSelfUpdate, restartManager } from './self-update.js';
import { openProfileWindow } from './browser-profiles.js';
import type { CliLoginManager } from './cli-login.js';
import type { AcpAdapterUpdateResult } from './clis/acp-adapter-update.js';

type CommandKind =
  | 'spawn_agent'
  | 'stop_agent'
  | 'restart_agent'
  | 'restart_all_agents'
  | 'reload_config'
  | 'update_plugins'
  | 'refresh_mcp_config'
  | 'update_manager'
  | 'restart_manager'
  // ticket 6ff827cb — issued by the keep_chat_session_alive MCP tool, not an
  // admin action. args: { agent_id, room_id, minutes?, reason? }.
  | 'extend_chat_keepalive'
  | 'release_chat_keepalive'
  // 미션 step 재실행 — 밀려난 attempt 의 방에서 그 identity 가 돌리던 세션만 끝낸다.
  // args: { agent_id, room_id, run_ids? }. 같은 identity 의 다른 일은 건드리지 않는다.
  | 'stop_chat_session'
  | 'restart_chat_session'
  // ticket b2e79108 — Codex CLI device-auth 자동 로그인. args:
  // { session_id, cli }. #startCliLogin은 프로세스 spawn 확인 즉시 ack하고,
  // 실제 진행/완료는 CliLoginManager가 postCliLoginProgress로 별도 릴레이한다.
  | 'cli_login_start'
  | 'cli_login_cancel'
  // ticket 40110b64 — 호스트의 CLI 를 업그레이드한 뒤 매니저 재시작 없이 모델
  // 목록만 다시 열거한다. args 없음. 재열거 직후 즉시 하트비트 1회를 보내
  // 서버 레지스트리가 다음 정기 tick(최대 30초)을 기다리지 않게 한다.
  | 'refresh_available_models'
  // 호스트에 설치된 CLI 자체를 최신으로 올린다. args: { cli?, bin?, sudo_ticket? } —
  // cli 를 생략하면 대상 에이전트의 CLI, bin 을 생략하면 지금 해석되는 설치본,
  // sudo_ticket 은 권한 상승이 필요한 설치본에만 온다(비밀번호가 아니라 티켓 id).
  // 범위는 에이전트가 아니라 **하나의 설치본**이다: 같은 CLI 를 여러 벌 두는 것은
  // 정상 구성이라(vLLM 백엔드용 두 번째 claude) "이 장비의 claude" 는 애매하다.
  | 'update_cli'
  // 이 호스트의 올릴 수 있는 설치본을 **전부** 올린다. args: { sudo_ticket? }.
  // update_cli 를 설치본마다 따로 보내는 것과 결과가 같아야 하므로 판단 규칙
  // (updatable · 이미 최신인지)을 공유한다. 실패는 설치본 단위로 격리되고 ack 는
  // 요약 한 줄이다 — restart_all_agents / update_plugins 와 같은 fan-out 계약.
  | 'update_all_clis'
  // ACP 어댑터(claude-agent-acp · codex-acp)를 올린다. args: { cli? } — 생략하면 전부.
  // 어댑터 버전이 세션의 모델 목록을 정하는데(모델 id 가 어댑터 번들에 하드코딩돼 있다),
  // 매니저 번들본은 의존성 범위에 묶여 새 어댑터를 따라오지 못한다. 그래서 매니저 홈에
  // 최신을 설치하고, 해석은 홈 설치본과 번들본 중 더 새 것을 쓴다(clis/bundled-acp.ts).
  | 'update_acp_adapter'
  // 운영자가 화면에서 승인한 권한 상승 명령 하나. args: { request_id, sudo_ticket }.
  // **실행할 명령은 args 에 없다** — 매니저가 승인된 정본을 서버에서 다시 받아
  // 간다(claimPrivilegedCommand). 운영자가 읽고 승인한 것과 도는 것이 갈라지면
  // 승인이라는 개념 자체가 무너지기 때문이다.
  | 'run_privileged_command'
  // 개인 금고 로그인의 브라우저 프로필을 이 호스트 화면에 연다(소유자가 직접 로그인).
  // args: { profile, url }. 창이 뜨면 바로 ack 하고, 창이 닫힐 때까지 프로필을 잠근다.
  | 'open_browser_profile';

const KNOWN_COMMANDS: ReadonlySet<CommandKind> = new Set<CommandKind>([
  'spawn_agent',
  'stop_agent',
  'restart_agent',
  'restart_all_agents',
  'reload_config',
  'update_plugins',
  'refresh_mcp_config',
  'update_manager',
  'restart_manager',
  'extend_chat_keepalive',
  'release_chat_keepalive',
  'stop_chat_session',
  'restart_chat_session',
  'cli_login_start',
  'cli_login_cancel',
  'refresh_available_models',
  'update_cli',
  'update_all_clis',
  'update_acp_adapter',
  'run_privileged_command',
  'open_browser_profile',
]);

export interface AgentManagerCommandPayload {
  command_id: string;
  instance_id: string;
  agent_id?: string;
  command: CommandKind | string;
  args?: Record<string, any>;
  issued_by?: string;
  issued_at?: string;
  timestamp?: string;
}

/** What a runtime identity runs as — see `materializeRuntimeIdentity`. */
export interface RuntimeIdentityInput {
  agent_id: string;
  name: string;
  cli: string;
  working_dir: string;
  /** '' = the CLI's own default (no --model flag). */
  model: string;
  runtime_config: AgentRuntimeConfig | null;
  /** The credential the runtime spec selected; '' = none selected. */
  credential_id: string;
  account_id: string;
}

export interface RuntimeIdentityResult {
  /** apiKey was issued now rather than reused from disk. */
  provisioned: boolean;
  apiKey: string;
  credential: ManagedAgentCredential | null;
}

export interface CommandHandlerDeps {
  /** Reconfigure one room's participant; the dispatcher owns the room's execution queue. */
  restartChatSession?: (args: Record<string, any>) => Promise<string>;
  /** Function returning the heartbeating instance id at call time (it's
   * created lazily after pairing, so we can't capture it in the constructor). */
  getInstanceId(): string | null;
  /** ManagedAgentRegistry — populated by the handler. */
  registry: ManagedAgentRegistry;
  /** ST-6: per-agent runtime context registry (cwd / apiKey / mcp-config).
   * Optional so legacy harnesses without multi-tenant routing keep working. */
  contextRegistry?: ManagedAgentContextRegistry | null;
  /** Persistent session managers owned by main.ts. Wired so stop_agent /
   * restart_agent can force-kill the agent's live chat / ticket CLI children
   * — without this, a credential rotation only refreshes disk artefacts and
   * the in-memory child keeps authenticating with the stale credential until
   * its idle / maxTurns timer expires (10+ minutes). Optional so the legacy
   * test harness (deps without session managers) keeps wiring up. */
  /** ticket 6ff827cb: also needs applyRoomKeepAlive for
   *  extend/release_chat_keepalive. Typed against ChatSessionManager
   *  specifically (not BaseSessionManager) because that method encapsulates
   *  the `roomId|agentId` composite session-key format — a detail this
   *  handler must not need to know. */
  chatSessionManager?: Pick<ChatSessionManager, 'stopForAgent' | 'stopForRoom' | 'applyRoomKeepAlive'> | null;
  ticketSessionManager?: Pick<BaseSessionManager, 'stopForAgent'> | null;
  /** SubagentManager — wired so stop_agent / restart_agent also reap the
   * agent's one-shot trigger / chat / mention subagents. These spawn detached
   * and captured their apiKey + cli-home env at spawn time, so without this a
   * credential rotation never reaches them and a zombie keeps burning turns
   * against the expired OAuth until its TTL sweep retires it. Optional so the
   * legacy test harness (deps without a subagent manager) keeps wiring up. */
  subagentManager?: Pick<SubagentManager, 'stopForAgent' | 'stopForRoom'> | null;
  /** Circuit-breaker — reset on restart_agent so re-pushed triggers aren't
   * blocked by stale failure counts from the previous credential. */
  circuitBreaker?: CircuitBreaker | null;
  /** Protocol runtime owner; stops Hermes process trees with the Agent. */
  runtimeSupervisor?: Pick<RuntimeSupervisor, 'stopForAgent' | 'closeRuns'> | null;
  /** Optional config-reload hook; resolves with a short summary string. */
  reloadConfig?: () => Promise<string> | string;
  /** Force-drop and re-establish the SSE connection. Called after a successful
   * `spawn_agent` so the server's cached `managedAgentIds` set (which is
   * snapshotted once per SSE connect — see events.controller.ts:236-244)
   * picks up the freshly-registered managed agent. Without this, the next
   * chat_request/agent_trigger/comment_mention for that agent is silently
   * dropped by the server fan-out filter and no subagent ever spawns.
   * Returns a Promise that resolves once the SSE stream is re-established,
   * so spawn_agent can await it before acking. */
  requestStreamReconnect?: () => Promise<void> | void;
  /** ticket b2e79108 — runs codex login --device-auth in an isolated
   *  CODEX_HOME and relays progress/completion over its own REST channel
   *  (see cli-login.ts). Optional so the legacy test harness (deps without
   *  a login manager) keeps wiring up; #startCliLogin throws a clear error
   *  if a cli_login_start arrives with none wired. */
  cliLoginManager?: Pick<CliLoginManager, 'isBusy' | 'start' | 'cancel'> | null;
  /** ticket 40110b64 — 설치된 CLI 들의 모델 목록을 다시 열거해 하트비트가 싣는
   *  캐시를 교체하고, 즉시 하트비트 1회를 보낸다. 열거·전송 모두 main.ts 가
   *  소유하므로(어댑터 레지스트리 · InstanceHeartbeat 인스턴스) 여기서는 배선된
   *  콜백만 부른다. Optional 이라 이 dep 없이 만든 레거시 테스트 하네스도 그대로
   *  동작한다 — 대신 그 경우 커맨드는 명확한 사유와 함께 error 로 ack 된다. */
  refreshAvailableModels?: (() => Promise<RefreshAvailableModelsResult>) | null;
  /** 호스트에 설치된 CLI 자체를 최신으로 올린다(`claude update` / `codex update`).
   *  어댑터 레지스트리·바이너리 해석·버전 재측정·하트비트가 모두 main.ts 소유라
   *  여기서는 배선된 콜백만 부른다. refreshAvailableModels 와 같은 이유로 optional —
   *  이 dep 없이 만든 레거시 테스트 하네스는 명확한 사유와 함께 error 로 ack 된다. */
  updateCli?:
    | ((cli: string, bin?: string | null, sudoTicket?: string | null) => Promise<UpdateCliResult>)
    | null;
  /** 이 호스트의 올릴 수 있는 설치본을 전부 올린다. updateCli 와 같은 이유로
   *  optional — 배선되지 않은 매니저는 명확한 사유로 error ack 한다. */
  updateAllClis?: ((sudoTicket?: string | null) => Promise<UpdateAllClisResult>) | null;
  /** ACP 어댑터를 올린다(cli 생략 시 전부). 배선되지 않은 매니저는 명확한 사유로 error ack. */
  updateAcpAdapters?:
    | ((cli?: string | null) => Promise<{ results: AcpAdapterUpdateResult[]; heartbeatPosted: boolean }>)
    | null;
  /** 운영자가 승인한 권한 상승 명령 하나를 실행한다. 배선되지 않은 매니저는
   *  명확한 사유로 error ack 한다 — 조용히 성공한 척하지 않는다. */
  runPrivilegedCommand?:
    | ((requestId: string, sudoTicket: string) => Promise<RunPrivilegedCommandResult>)
    | null;
}

/** run_privileged_command 한 번의 결과 — ack 문구를 정하는 데 쓴다. */
export interface RunPrivilegedCommandResult {
  /** 승인된 명령을 실제로 돌렸는지. */
  ran: boolean;
  ok: boolean;
  /** 사람이 읽는 한 줄. 비밀번호는 절대 여기 담기지 않는다. */
  detail: string;
}

/** update_cli 한 번의 결과. */
/** update_all_clis 한 번의 결과 — ack 요약 문구를 정하는 데 쓴다. 설치본 단위로
 *  결과가 갈리므로 "몇 개 성공/실패" 가 아니라 **어느 설치본이** 어떻게 됐는지를
 *  싣는다: 같은 CLI 를 여러 벌 두는 것이 정상 구성이라 CLI 이름만으로는 특정되지
 *  않는다. */
export interface UpdateAllClisResult {
  /** 실제로 시도한 설치본 수(이미 최신이거나 updatable 이 아닌 것은 제외). */
  attempted: number;
  updated: Array<{ cli: string; path: string; detail: string }>;
  failed: Array<{ cli: string; path: string; detail: string }>;
  /** 권한 상승이 필요한데 sudo 티켓이 없어 건너뛴 설치본 — 실패가 아니라 "운영자가
   *  비밀번호를 줘야 올라간다" 는 뜻이므로 따로 센다. */
  skippedSudo: Array<{ cli: string; path: string }>;
  heartbeatPosted: boolean;
}

export interface UpdateCliResult {
  /** 이 CLI 가 자체 업데이터를 갖고 있는지(`CliAdapter.cliUpdate()` 가 null 이 아닌지).
   *  false 면 업데이트를 시도하지도 않았다는 뜻이라 실패가 아니다. */
  supported: boolean;
  /** 업데이터가 성공으로 끝났는지. supported=false 면 의미 없다. */
  ok: boolean;
  /** 업데이트 직전/직후에 다시 읽은 버전 문자열. 못 읽었으면 null. */
  before: string | null;
  after: string | null;
  /** 실패 사유 또는 업데이터의 마지막 출력 — ack 메시지에 그대로 실린다. */
  detail: string;
  /** 사람이 읽는 호스트 이름 — "어느 장비의 CLI 를 올린 건지" 를 ack 에 남긴다. */
  hostLabel: string;
  /** 실제로 올린 설치본의 경로. before/after 는 이 파일에서 읽은 값이다 —
   *  어느 설치본의 버전인지가 ack 를 읽는 운영자에게 중요하다(같은 CLI 를
   *  여러 벌 두는 것은 정상 구성이다: ragnar 의 vLLM 용 두 번째 claude). */
  resolvedPath?: string | null;
  /** 그 설치본을 어떻게 올렸는지(`npm --prefix …` / `claude update` / …). */
  installMethod?: string | null;
  /** 이 설치본을 올리려면 root 가 필요한지 — UI 가 비밀번호를 물을지 정한다. */
  needsSudo?: boolean;
  /** 권한 상승 자체가 실패한 사유(`bad_password` 등). 명령 실패와 구분된다. */
  sudoFailure?: string | null;
  /** 같은 CLI 의 다른 설치본들. **실패가 아니다** — 운영자가 "저것도 올릴까" 를
   *  판단할 수 있도록 그대로 싣는다. */
  otherInstalls?: Array<{ path: string; version: string | null }>;
  /** 즉시 하트비트 1회가 실제로 서버에 도달했는지. false 여도 커맨드는 성공이며,
   *  다음 정기 하트비트(최대 30초)가 같은 버전을 다시 싣고 간다. */
  heartbeatPosted: boolean;
}

/** refresh_available_models 한 번의 결과. */
export interface RefreshAvailableModelsResult {
  /** cliType → 모델 id 목록. 열거에 실패했거나 모델이 없는 CLI 는 키가 없다. */
  models: Record<string, string[]>;
  /** 즉시 하트비트 1회가 실제로 서버에 도달했는지. false 여도 커맨드는 성공이며,
   *  다음 정기 하트비트(최대 30초)가 같은 값을 다시 싣고 간다. */
  heartbeatPosted: boolean;
}

/** ack 에 기계용 코드를 함께 싣는 결과. 화면이 이 코드로 이유와 할 일을 그 언어로 보여 준다. */
interface CommandResult {
  detail: string;
  code?: string;
}

/** 코드가 있는 실패. 일반 예외의 `code`(ENOENT 등)와 섞이지 않게 따로 둔다. */
class CommandError extends Error {
  constructor(message: string, readonly ackCode?: string) {
    super(message);
  }
}

export class AgentManagerCommandHandler {
  #config: AwbConfig;
  #deps: CommandHandlerDeps;
  /** agent_id → tail of its in-flight materializations (one at a time per id). */
  #materializing = new Map<string, Promise<void>>();

  constructor(config: AwbConfig, deps: CommandHandlerDeps) {
    this.#config = config;
    this.#deps = deps;
  }

  /**
   * Entry point. Parses the raw SSE data, drops mis-targeted events, and
   * routes to the per-command branch. Always acks (ok|error) so the server
   * audit isn't left guessing.
   */
  async handle(raw: string): Promise<void> {
    let payload: AgentManagerCommandPayload;
    try {
      payload = JSON.parse(raw);
    } catch (err: any) {
      log(`agent_manager_command: parse failed: ${err?.message ?? err}`);
      return;
    }

    if (!payload?.command_id) {
      log('agent_manager_command: missing command_id — dropped');
      return;
    }

    const myInstanceId = this.#deps.getInstanceId();
    if (myInstanceId && payload.instance_id && payload.instance_id !== myInstanceId) {
      // Different manager process on the same agent identity — silently drop.
      return;
    }

    const command = String(payload.command || '') as CommandKind;
    if (!KNOWN_COMMANDS.has(command)) {
      log(`agent_manager_command: unknown command "${command}" id=${payload.command_id}`);
      await postCommandAck(this.#config, payload.command_id, 'error', `unknown command: ${command}`);
      return;
    }

    try {
      const outcome = await this.#dispatch(command, payload);
      const { detail, code }: CommandResult = typeof outcome === 'string' ? { detail: outcome } : outcome;
      await postCommandAck(this.#config, payload.command_id, 'ok', detail, code);
      log(`agent_manager_command ${command} id=${payload.command_id} → ${detail}`);
    } catch (err: any) {
      const detail = err?.message ?? String(err);
      log(`agent_manager_command ${command} id=${payload.command_id} FAILED: ${detail}`);
      await postCommandAck(
        this.#config,
        payload.command_id,
        'error',
        detail,
        err instanceof CommandError ? err.ackCode : undefined,
      );
    }
  }

  async #dispatch(command: CommandKind, payload: AgentManagerCommandPayload): Promise<string | CommandResult> {
    switch (command) {
      case 'spawn_agent':
        return this.#spawnAgent(payload);
      case 'stop_agent':
        return this.#stopAgent(payload);
      case 'restart_agent':
        return this.#restartAgent(payload);
      case 'restart_all_agents':
        return this.#restartAllAgents(payload);
      case 'reload_config':
        return this.#reloadConfig();
      case 'update_plugins':
        return this.#updatePlugins(payload);
      case 'refresh_mcp_config':
        return this.#refreshMcpConfig(payload);
      case 'update_manager':
        return this.#updateManager();
      case 'restart_manager':
        return this.#restartManager();
      case 'extend_chat_keepalive':
        return this.#applyChatKeepalive(payload, 'extend');
      case 'release_chat_keepalive':
        return this.#applyChatKeepalive(payload, 'release');
      case 'stop_chat_session':
        return this.#stopChatSession(payload);
      case 'restart_chat_session':
        if (!this.#deps.restartChatSession) throw new Error('Chat settings restart is not available');
        return this.#deps.restartChatSession(payload.args || {});
      case 'cli_login_start':
        return this.#startCliLogin(payload);
      case 'cli_login_cancel':
        return this.#cancelCliLogin(payload);
      case 'refresh_available_models':
        return this.#refreshAvailableModels();
      case 'update_cli':
        return this.#updateCli(payload);
      case 'update_all_clis':
        return this.#updateAllClis(payload);
      case 'update_acp_adapter':
        return this.#updateAcpAdapter(payload);
      case 'run_privileged_command':
        return this.#runPrivilegedCommand(payload);
      case 'open_browser_profile':
        return openProfileWindow(payload.args || {});
    }
  }

  /**
   * ticket 40110b64 — 설치된 CLI 들의 모델 목록을 다시 열거해, 하트비트가 싣는
   * 캐시를 매니저 재시작 없이 교체한다. 재열거 자체는 어댑터별 try/catch 로
   * 감싼 best-effort 라, 일부 CLI 의 listModels() 가 실패해도 나머지는 갱신되고
   * 커맨드 전체는 성공으로 ack 된다 — 실패한 CLI 는 결과 맵에서 키가 빠질 뿐이다.
   *
   * 즉시 하트비트 전송이 실패한 경우도 커맨드는 성공이다(다음 정기 tick 이 같은
   * 값을 다시 싣고 간다). 다만 운영자가 "왜 아직 UI 에 안 보이지"를 묻지 않도록
   * ack detail 에 그 사실을 덧붙인다.
   */
  async #refreshAvailableModels(): Promise<string> {
    const refresh = this.#deps.refreshAvailableModels;
    if (!refresh) {
      throw new Error('refresh_available_models is not wired on this manager');
    }
    const result = await refresh();
    const entries = Object.entries(result?.models ?? {})
      .map(([cli, models]) => [cli, Array.isArray(models) ? models.length : 0] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    const summary = entries.length
      ? `refreshed ${entries.length} CLI(s): ${entries.map(([cli, n]) => `${cli}=${n}`).join(', ')}`
      : 'refreshed 0 CLI(s): no installed CLI reported any model';
    return result?.heartbeatPosted
      ? summary
      : `${summary} (immediate heartbeat post failed — the next periodic heartbeat carries it)`;
  }

  /**
   * Pull the latest agent-manager source, reinstall deps, rebuild dist/,
   * then schedule a detached re-exec so the new build takes over the
   * lockfile from the dying parent. Same flow on Linux + Windows — the
   * runSelfUpdate helper handles the platform-specific bits (npm.cmd via
   * shell:true on Windows, bare npm everywhere else).
   *
   * The ack lands first (callers always ack on dispatch return); the
   * re-exec is scheduled on a ~1.5s timer inside runSelfUpdate so the
   * ack POST can complete before the parent process exits.
   *
   * Running work does not hold the update back: the restart saves it and
   * AWB resumes it afterwards (restart-resume.ts).
   *
   * Concurrency: runSelfUpdate enforces a module-level in-flight mutex
   * shared with the SIGUSR1 handler. A second update_manager dispatched
   * while one is still running short-circuits to
   * {changed:false, summary:'self-update already in flight'}; we throw on
   * that so the REST ack carries 'error' rather than silently no-op'ing —
   * operators see the contention on the admin UI. `deferred:true` (install
   * failure backoff) is deliberately NOT thrown as an error — the update is
   * pending, not refused or failed. A build that was installed, did not start
   * and was rolled back IS an error: the operator asked for a version this host
   * does not run.
   */
  async #updateManager(): Promise<CommandResult> {
    // ticket 9408b308: 이 명령을 낼 수 있는 주체가 곧 정책 D 가 말하는 승인
    // 주체(account admin)다 — 새 권한 축을 만들지 않고 이 명령 자체를 승인으로
    // 기록한다. `scheduled` 호스트에서 이 설치가 지금 끝나지 못하더라도 다음 창의
    // tick 이 같은 버전을 다시 묻지 않고 이어서 개시한다.
    const result = await runSelfUpdate({ log, approvalSource: 'update_manager' });
    if (result.code === 'rolled_back' || (!result.changed && !result.deferred && !result.upToDate)) {
      throw new CommandError(`update_manager: ${result.summary}`, result.code);
    }
    return { detail: `update_manager ok: ${result.summary}`, code: result.code };
  }

  /**
   * Re-exec the manager in place — no git pull, no install, no build. The
   * old process schedules a detached child on a 1.5s timer (so this method
   * can return + the REST ack POST can land first), then SIGTERMs itself
   * so the platform's shutdown handler tears down chat / ticket sessions
   * cleanly before exit.
   *
   * Shares restartManager's mutex with runSelfUpdate so a restart racing an
   * update doesn't double-schedule the re-exec; the loser gets a
   * `{changed:false}` and we throw so the REST ack carries 'error'.
   */
  async #restartManager(): Promise<string> {
    const result = await restartManager({ log });
    if (!result.changed) {
      throw new Error(`restart_manager: ${result.summary}`);
    }
    return `restart_manager ok: ${result.summary}`;
  }

  /**
   * Pull the target managed-agent id from `args.agent_id`. The top-level
   * `payload.agent_id` is the manager's own identity (server fan-out
   * scoping) and is intentionally NOT used as a fallback — falling back to
   * it would let a malformed dispatch act on the manager itself.
   */
  #targetAgentId(payload: AgentManagerCommandPayload, command: string): string {
    const id = typeof payload.args?.agent_id === 'string' ? payload.args.agent_id.trim() : '';
    if (!id) throw new Error(`${command}: args.agent_id is required`);
    return id;
  }

  /**
   * ST-6: Real bootstrap for a managed agent.
   *
   * Steps (idempotent):
   *   1. Hydrate canonical record from AWB (cli + working_dir).
   *   2. Ensure on-disk dir at <MANAGER_HOME>/agents/<id>/.
   *   3. Cache record into config.json.
   *   4. Provision (or reuse on-disk) apiKey + write the agent's
   *      mcp-config.json with that apiKey embedded.
   *   5. Register a runtime context so EventDispatcher can route to it.
   *   6. Mark status='running' in the heartbeat registry.
   *
   * No long-lived child process: subagents are forked per event with this
   * context as their cwd / apiKey. spawn_agent is therefore a "register +
   * provision" step, not a process fork. Stop = drop context + mark
   * stopped; in-flight subagents already running are NOT killed (they hold
   * a snapshot of the apiKey/cwd they were spawned with).
   */
  async #spawnAgent(payload: AgentManagerCommandPayload): Promise<string> {
    const agentId = this.#targetAgentId(payload, 'spawn_agent');

    // Pull the canonical record from AWB so we know the cli / working_dir
    // the admin configured. Falls back to in-payload args when present.
    const remote = /^rt-[a-f0-9]{16}$/.test(agentId) ? null : await fetchAgentRecord(this.#config, agentId);
    const name = remote?.name ?? payload.args?.name ?? agentId.slice(0, 8);
    const cli = remote?.type ?? payload.args?.cli ?? DEFAULT_CLI_ID;
    const workingDir = remote?.working_dir || payload.args?.working_dir || '';
    // Per-agent default model. Prefer the canonical AWB record (remote.model);
    // fall back to the spawn payload's args.model. Empty string = unset → the
    // CLI's own default (no --model flag), preserving prior behaviour.
    const model =
      (typeof (remote as any)?.model === 'string' && (remote as any).model.trim()) ||
      (typeof payload.args?.model === 'string' && payload.args.model.trim()) ||
      '';
    const { provisioned, apiKey, credential } = await this.materializeRuntimeIdentity({
      agent_id: agentId,
      name,
      cli,
      working_dir: workingDir,
      model,
      runtime_config: remote?.runtime_config ?? payload.args?.runtime_config ?? null,
      // The credential_id the server enriched the spawn payload with. The
      // manager never trusts client-supplied credential payloads, only what the
      // server returns over its authenticated REST endpoint.
      credential_id: typeof payload.args?.credential_id === 'string' ? payload.args.credential_id : '',
      account_id: String(payload.args?.account_id || (remote as any)?.account_id || this.#config.account_id || '').trim(),
    });

    // Force a fresh SSE connect so the server's cached managedAgentIds
    // set picks up this agent. Without this, the next chat_request /
    // agent_trigger / comment_mention targeted at <agentId> is silently
    // filtered out by the server's per-event fan-out and the user reports
    // a brand-new managed agent that "doesn't respond to anything".
    // Awaited so the ack POST only fires after the SSE stream is live with
    // the new agent in its managedAgentIds set — closing the race window
    // where a user sending a chat message between ack and reconnect would
    // have it silently dropped. The reconnect() Promise has a built-in
    // 10s safety timeout so the ack is never blocked indefinitely.
    await this.#deps.requestStreamReconnect?.();

    const credentialNote = credential ? ` credential=${credential.provider}` : ' credential=none';
    log(
      `spawn_agent: agent=${agentId.slice(0, 8)} name=${name} cli=${cli} cwd=${workingDir}` +
        ` apiKey=${maskKey(apiKey)}${provisioned ? ' (provisioned)' : ' (reused)'}${credentialNote}`,
    );
    return (
      `spawn_agent ok: agent=${agentId.slice(0, 8)} cli=${cli} cwd=${workingDir}` +
      ` apiKey=${provisioned ? 'provisioned' : 'reused'}${credentialNote}`
    );
  }

  /**
   * Prepare a runtime identity on this host so a CLI can run as it: registry
   * entry, on-disk config, AWB apiKey + MCP config, per-identity cli-home, and
   * the identity's CLI credential applied into that home.
   *
   * This is the ONLY place that happens. `spawn_agent` / `restart_agent` call
   * it, and so does EventDispatcher whenever a ticket trigger, chat request,
   * mention or mission step names a runtime this host has no context for yet.
   * The dispatcher used to build a credential-less context of its own in that
   * case, so whichever of the trigger and the server's `spawn_agent` arrived
   * first decided whether the ticket ran logged in — the same credential
   * worked for missions (which wait for spawn_agent) and Agent Sessions, and
   * failed for tickets and chat.
   *
   * A selected credential that cannot be applied throws
   * (`RuntimeCredentialError`, see runtime-credential.ts); it never falls back
   * to the operator's login. Calls for the same agent_id run one at a time so a
   * trigger and a concurrent spawn_agent never write the same cli-home at once.
   */
  materializeRuntimeIdentity(input: RuntimeIdentityInput): Promise<RuntimeIdentityResult> {
    const id = input.agent_id;
    const run = (this.#materializing.get(id) ?? Promise.resolve()).then(() => this.#materialize(input));
    const tail = run.then(() => undefined, () => undefined);
    this.#materializing.set(id, tail);
    void tail.then(() => {
      if (this.#materializing.get(id) === tail) this.#materializing.delete(id);
    });
    return run;
  }

  async #materialize(input: RuntimeIdentityInput): Promise<RuntimeIdentityResult> {
    const { agent_id: agentId, name, cli, working_dir: workingDir, model, runtime_config: runtimeConfig, account_id: accountId } = input;
    if (!accountId || accountId !== this.#config.account_id) {
      throw new Error('spawn_agent: runtime account does not match the connected manager account');
    }
    if (!workingDir) {
      throw new Error('spawn_agent: working_dir is empty — set it before spawning');
    }

    const rec = this.#deps.registry.upsert({ agent_id: agentId, name, cli, working_dir: workingDir });
    rec.status = 'spawning';

    // on-disk dir + cached settings (rehydrated on manager restart)
    await ensureManagedAgentDir(agentId);
    await writeManagedAgentConfig({
      agent_id: agentId,
      name,
      cli,
      working_dir: workingDir,
      account_id: accountId,
      model: model || null,
      runtime_config: runtimeConfig,
      last_spawn_at: new Date().toISOString(),
    });

    // Disk presence does not prove that the server still accepts this key.
    // Validate ownership before reuse; only a definitive rejection rotates it.
    let rawApiKey = await readApiKey(agentId, accountId);
    let provisioned = false;
    if (rawApiKey && !await validateRuntimeApiKey(this.#config, rawApiKey, accountId, agentId)) {
      rawApiKey = null;
    }
    if (!rawApiKey) {
      const issued = await provisionManagedAgentApiKey(this.#config, agentId, accountId);
      if (!issued?.raw_key) {
        this.#deps.registry.markStopped(agentId, 'apiKey provisioning failed');
        throw new Error('spawn_agent: apiKey provisioning failed (server returned no key)');
      }
      rawApiKey = issued.raw_key;
      if (!await validateRuntimeApiKey(this.#config, rawApiKey, accountId, agentId)) {
        this.#deps.registry.markStopped(agentId, 'provisioned apiKey rejected');
        throw new Error('spawn_agent: provisioned apiKey rejected by server');
      }
      await writeApiKey(agentId, rawApiKey, accountId);
      provisioned = true;
    }
    // Ticket ee26302d: same gap as #refreshMcpConfig below — no resolved
    // profile at spawn_agent time, so this static file always starts
    // 'full'; a subsequent ticket/chat spawn corrects it if needed.
    const mcpConfigPath = await writeMcpConfig(agentId, this.#config.url, rawApiKey, accountId);
    // Existing compact files may otherwise pass the profile-only reuse check
    // while retaining a revoked key after the full config was repaired.
    await writeMcpConfig(agentId, this.#config.url, rawApiKey, accountId, { 'X-AWB-Tool-Profile': 'compact' });

    // ST-7 follow-up: per-agent CLI home dir. Created lazily here so the
    // CLI (claude/codex/antigravity) writes its sessions / plugins / settings
    // into a dir scoped to this agent rather than ~/.<cli>/ on the
    // shared host.
    await ensureCliHomeDir(agentId);
    const cliHomeDir = cliHomeDirFor(agentId);

    // Per-agent CLI credential — fetch from AWB (paid via the manager's
    // apiKey, server enforces ownership): none → operator-HOME symlink path;
    // a credential → write it to disk for rehydrate and apply via the adapter;
    // a selected credential that cannot be loaded → fail before registration.
    let credential: ManagedAgentCredential | null;
    try {
      credential = await this.#resolveAgentCredential(agentId, cli, input.credential_id, accountId);
    } catch (err: any) {
      const detail = `spawn_agent: configured credential ${input.credential_id.slice(0, 8) || '(from AWB)'} could not be loaded for ${cli}: ${err?.message ?? err}`;
      this.#deps.registry.markStopped(agentId, detail);
      throw Object.assign(new Error(detail), { code: err?.code });
    }
    if (credential) {
      await writeAgentCredential(agentId, credential);
    } else {
      await eraseAgentCredential(agentId);
    }

    // Adapter-specific cli-home bootstrap — typically credential
    // propagation so the spawned CLI doesn't immediately fail with an
    // auth error on a fresh per-agent home (claude reads
    // .credentials.json from CLAUDE_CONFIG_DIR; without this hook the
    // first turn exited with is_error=true in well under a second).
    // An explicitly selected credential must be applied before registration.
    // Operator-home propagation retains its legacy best-effort behavior.
    let extraEnv: Record<string, string> = {};
    // ACP 런타임(hermes)은 cli-home 을 스스로 관리한다 — CLI 어댑터가 있는 모듈만 준비한다.
    if (findCliModule(cli)?.transport === 'cli') {
    try {
      // Pass AWB URL + per-agent apiKey so adapters that consume MCP
      // servers via a static config file (antigravity → mcp_config.json) can
      // persist the `awb` server into cli-home at spawn_agent time.
      // Codex treats the generated native config as required; the catch
      // branch below aborts registration if materialization fails.
      const prep = await createRuntimeCliAdapter(cli).prepareCliHome(
        cliHomeDir,
        credential,
        { url: this.#config.url, apiKey: rawApiKey },
        // Per-agent model — deepseek folds this into ANTHROPIC_MODEL so its env
        // and the inherited `--model` flag agree; other adapters ignore it.
        model || null,
      );
      extraEnv = prep?.extraEnv ?? {};
    } catch (err: any) {
      const detail = `spawn_agent: cli-home prep failed for agent=${agentId.slice(0, 8)} cli=${cli}: ${err?.message ?? err}`;
      log(detail);
      if (credential || cliDispatch(cli).cliHomePrepFatal) {
        this.#deps.registry.markStopped(agentId, detail);
        throw new Error(detail);
      }
    }
    }

    // context registry — EventDispatcher reads this on every event
    if (this.#deps.contextRegistry) {
      this.#deps.contextRegistry.upsert({
        agent_id: agentId,
        account_id: accountId,
        name,
        cli,
        working_dir: workingDir,
        mcp_config_path: mcpConfigPath,
        api_key: rawApiKey,
        subagent_log_path: subagentLogPathFor(agentId),
        cli_home_dir: cliHomeDir,
        model: model || null,
        runtime_config: runtimeConfig,
        extra_env: extraEnv,
        // Threaded through so spawn sites can strip operator-inherited auth
        // env vars (ANTHROPIC_API_KEY / OPENAI_API_KEY / …) when an agent
        // has its own credential — without this, the operator's shell env
        // silently overrides the per-agent .credentials.json/auth.json.
        credential_provider: credential?.provider ?? null,
        credential_id: credential?.credential_id ?? null,
        // Credential expiry monitoring needs to know the auth mode without
        // re-running the resolver each heartbeat. Stamp it here from the
        // resolved credential's provider suffix (after the cli prefix).
        credential_kind: credentialKind(credential),
        registered_at: new Date().toISOString(),
      });
    }

    // mark running. pid=process.pid means "managed by THIS manager";
    // there's no per-agent permanent process to track, but the heartbeat
    // surface still wants a live pid for the dashboard.
    this.#deps.registry.markRunning(agentId, process.pid);
    return { provisioned, apiKey: rawApiKey, credential };
  }

  /**
   * Pull the per-agent CLI credential from AWB and accept it through the same
   * rule Agent Sessions use (`acceptRuntimeCredential`). Returns null only when
   * no credential is selected and AWB has none for this identity — the caller
   * then uses the operator-HOME path. A selected credential that cannot be
   * loaded, matched or completed throws.
   *
   * `credentialId` is the credential the runtime spec selected. Empty means
   * "none selected", but AWB may still answer with one: restart_agent of an
   * identity whose last spawn lost its credential, or a legacy Agent-era id.
   */
  async #resolveAgentCredential(
    agentId: string,
    cli: string,
    credentialId: string,
    accountId?: string,
  ): Promise<ManagedAgentCredential | null> {
    const fetched = await fetchAgentCredential(this.#config, agentId, accountId);
    if (!fetched && !credentialId) return null;
    return acceptRuntimeCredential(cli, credentialId || fetched!.credential_id, fetched, `spawn_agent: agent=${agentId.slice(0, 8)}`);
  }

  async #stopAgent(payload: AgentManagerCommandPayload): Promise<string> {
    const agentId = this.#targetAgentId(payload, 'stop_agent');
    const { summary } = await this.#reapAgent(agentId, 'stop_agent command');
    return summary;
  }

  /**
   * Tear down everything this manager holds for `agentId`: drop the runtime
   * context, mark the registry stopped, force-kill the agent's live persistent
   * chat/ticket children AND its detached one-shot subagents, then erase its
   * on-disk secrets so the next spawn re-provisions. Shared by stop_agent and
   * restart_agent. Returns a human-readable ack summary plus the de-duplicated
   * in-flight (ticket, role) set the killed children/subagents were holding —
   * restart_agent re-pushes those for immediate resume on the new credential.
   */
  async #reapAgent(
    agentId: string,
    reason: string,
  ): Promise<{ summary: string; inflight: Array<{ ticket_id: string; role: string }> }> {
    const hadContext = this.#deps.contextRegistry?.delete(agentId) ?? false;
    const rec = this.#deps.registry.markStopped(agentId, reason);
    // De-dup in-flight (ticket, role) work across all three managers so a
    // single ticket worked by both a persistent session and a one-shot
    // subagent (or duplicated across them) is only re-pushed once.
    const inflightByKey = new Map<string, { ticket_id: string; role: string }>();
    const captureInflight = (ticketId: string | null | undefined, role: string | null | undefined): void => {
      if (!ticketId) return;
      const r = role || '';
      inflightByKey.set(`${ticketId}:${r}`, { ticket_id: ticketId, role: r });
    };
    // Force-kill the agent's live chat/ticket CLI children FIRST. Each child
    // captured its env (.credentials.json, ANTHROPIC_AUTH_TOKEN, …) at spawn
    // time; without this signal pass, restart_agent + a freshly pasted
    // credential only refresh disk artefacts and the running child keeps
    // dispatching turns against the expired OAuth until its idle timer
    // (default 10min) or maxTurns kicks it out. Failures are non-fatal —
    // we still want to drop the context + secrets even if a manager has
    // somehow constructed the handler without session managers.
    let chatKilled = 0;
    let ticketKilled = 0;
    let subagentKilled = 0;
    let runtimeKilled = 0;
    try {
      const r = await this.#deps.chatSessionManager?.stopForAgent(agentId);
      chatKilled = r?.count ?? 0;
      for (const w of r?.inflight ?? []) captureInflight(w.ticketId, w.role);
    } catch (err: any) {
      log(`${reason}: chatSessionManager.stopForAgent failed: ${err?.message ?? err}`);
    }
    try {
      const r = await this.#deps.ticketSessionManager?.stopForAgent(agentId);
      ticketKilled = r?.count ?? 0;
      for (const w of r?.inflight ?? []) captureInflight(w.ticketId, w.role);
    } catch (err: any) {
      log(`${reason}: ticketSessionManager.stopForAgent failed: ${err?.message ?? err}`);
    }
    // Reap the detached one-shot subagents (trigger / chat / mention). This is
    // the direct fix for "기존에 떠있던 subagent 는 계속 안돼" — they were never
    // wired into stop_agent before, so a restart left them running on the dead
    // credential.
    try {
      const r = await this.#deps.subagentManager?.stopForAgent(agentId);
      subagentKilled = r?.count ?? 0;
      for (const w of r?.inflight ?? []) captureInflight(w.ticket_id, w.role);
    } catch (err: any) {
      log(`${reason}: subagentManager.stopForAgent failed: ${err?.message ?? err}`);
    }
    try {
      const r = await this.#deps.runtimeSupervisor?.stopForAgent(agentId);
      runtimeKilled = r?.count ?? 0;
    } catch (err: any) {
      log(`${reason}: runtimeSupervisor.stopForAgent failed: ${err?.message ?? err}`);
    }
    // Erase on-disk secrets so the next spawn_agent re-provisions a fresh
    // key. This is the expected security posture: an admin stopping an
    // agent invalidates its credentials on the next start.
    await eraseSecrets(agentId).catch(() => undefined);
    const inflight = Array.from(inflightByKey.values());
    if (
      !rec
      && !hadContext
      && chatKilled === 0
      && ticketKilled === 0
      && subagentKilled === 0
      && runtimeKilled === 0
    ) {
      // Unknown to this manager — likely never spawned here. Treat as a
      // no-op success so the operator's ack reflects "nothing to do".
      return {
        summary: `stop_agent: agent=${agentId.slice(0, 8)} not running on this manager`,
        inflight,
      };
    }
    return {
      summary:
        `stop_agent ok: agent=${agentId.slice(0, 8)} ` +
        `(context dropped, secrets erased, chat_sessions=${chatKilled} ` +
        `ticket_sessions=${ticketKilled} subagents=${subagentKilled} runtimes=${runtimeKilled})`,
      inflight,
    };
  }

  async #restartAgent(payload: AgentManagerCommandPayload): Promise<string> {
    // Asserts args.agent_id once up front — both inner calls reuse it via payload.
    const agentId = this.#targetAgentId(payload, 'restart_agent');
    // Runtime identities have no server-side Agent record to hydrate from.
    // Capture launch settings and the credential reference before reaping secrets.
    const stored = await readManagedAgentConfig(agentId);
    const credential = await readAgentCredential(agentId);
    payload = {
      ...payload,
      args: { ...stored, credential_id: credential?.credential_id ?? '', ...payload.args },
    };
    // Reset circuit-breaker for this agent — the operator presumably fixed
    // the config/credential issue that triggered the breaker, so the
    // re-pushed triggers should be allowed through immediately.
    this.#deps.circuitBreaker?.resetAgent(agentId);
    // Capture the in-flight (ticket, role) work BEFORE the teardown so we can
    // re-push it on the fresh credential. A reap failure must not block the
    // respawn — fall back to an empty set (the server supervisor still
    // re-pushes stale work, just on its slower ~30-min cadence).
    let inflight: Array<{ ticket_id: string; role: string }> = [];
    try {
      const reaped = await this.#reapAgent(agentId, 'restart_agent command');
      inflight = reaped.inflight;
    } catch (err: any) {
      log(`restart_agent: reap failed (continuing with respawn): ${err?.message ?? err}`);
    }
    const detail = await this.#spawnAgent(payload);
    // Re-push interrupted work AFTER the fresh spawn — #spawnAgent awaits the
    // SSE reconnect, so by here the server's managedAgentIds snapshot already
    // includes this agent and the emitted trigger will route to the new child.
    let resumeNote = '';
    if (inflight.length > 0) {
      const res = await requestManagerTriggerRepush(this.#config, agentId, inflight);
      if (res) {
        resumeNote = ` · resumed ${res.emitted}/${inflight.length} in-flight ticket(s)`;
      } else {
        resumeNote = ` · resume re-push failed for ${inflight.length} ticket(s) (supervisor will retry)`;
      }
      log(
        `restart_agent: agent=${agentId.slice(0, 8)} re-pushed ${inflight.length} in-flight (ticket,role) — ` +
          (res ? `emitted=${res.emitted} skipped=${res.skipped}` : 'transport failed'),
      );
    }
    return `restart_agent → ${detail}${resumeNote}`;
  }

  /**
   * Reap + respawn EVERY agent this manager currently supervises — the
   * instance-wide counterpart to restart_agent. The manager process itself
   * stays up (no re-exec): heartbeat + lockfile are untouched, so this is a
   * zero-downtime, lightweight way to apply rotated credentials / models /
   * working-dirs to all agents at once.
   *
   * Why this is NOT restart_manager: re-exec'ing the process rehydrates each
   * agent from the on-disk credential snapshot (no AWB re-fetch) and only
   * resumes in-flight work on the server supervisor's slow ~30-min cadence.
   * Fanning out per-agent #restartAgent instead preserves the three things
   * that matter: (1) fresh credential fetch from AWB (#spawnAgent →
   * #resolveAgentCredential after #reapAgent's eraseSecrets), (2) immediate
   * per-agent in-flight (ticket,role) re-push, (3) no process downtime.
   *
   * Targets are the *live* agents (running | spawning) — operator-stopped
   * agents stay stopped (we don't resurrect what an admin deliberately
   * stopped). Iteration is SEQUENTIAL: concurrent restarts would race on the
   * shared ~/.claude/.credentials.json the CLI rewrites on credential refresh.
   * One agent's failure is isolated via per-agent try/catch and does not block
   * the rest. Zero managed agents → clean no-op ack.
   */
  async #restartAllAgents(payload: AgentManagerCommandPayload): Promise<string> {
    const agentIds = this.#deps.registry.liveAgentIds();
    if (agentIds.length === 0) {
      return 'restart_all_agents → no managed agents (no-op)';
    }
    let restarted = 0;
    const failed: string[] = [];
    for (const agentId of agentIds) {
      // Synthesize a per-agent payload so #restartAgent's args.agent_id
      // extractor (#targetAgentId) targets each agent in turn — the inbound
      // restart_all_agents payload carries no agent_id of its own.
      const perAgent: AgentManagerCommandPayload = {
        ...payload,
        args: { ...(payload.args || {}), agent_id: agentId },
      };
      try {
        const detail = await this.#restartAgent(perAgent);
        restarted++;
        log(`restart_all_agents: agent=${agentId.slice(0, 8)} ok — ${detail}`);
      } catch (err: any) {
        failed.push(agentId.slice(0, 8));
        log(`restart_all_agents: agent=${agentId.slice(0, 8)} FAILED: ${err?.message ?? err}`);
      }
    }
    const failNote = failed.length > 0 ? ` (failed: ${failed.join(', ')})` : '';
    return `restart_all_agents → ${restarted} restarted, ${failed.length} failed${failNote}`;
  }


  /**
   * ticket 6ff827cb requirement 3 — apply an extend/release keep-alive grant
   * to the calling agent's own live chat session. Unlike every other command
   * here, this one is issued by the keep_chat_session_alive MCP tool (not an
   * admin action) from WITHIN a live session's own turn — args.agent_id is
   * that session's own agent, not an arbitrary target. The server already
   * checked the caller is an active ChatRoomParticipant of args.room_id
   * before issuing this; #applyChatKeepalive just routes it to the matching
   * (roomId, agentId) session via ChatSessionManager#applyRoomKeepAlive,
   * which encapsulates the `roomId|agentId` composite session-key format.
   */
  #applyChatKeepalive(payload: AgentManagerCommandPayload, action: 'extend' | 'release'): string {
    const agentId = this.#targetAgentId(payload, `${action}_chat_keepalive`);
    const roomId = typeof payload.args?.room_id === 'string' ? payload.args.room_id.trim() : '';
    if (!roomId) throw new Error(`${action}_chat_keepalive: args.room_id is required`);
    if (!this.#deps.chatSessionManager) {
      throw new Error(`${action}_chat_keepalive: no chat session manager wired on this deployment`);
    }
    const minutes = typeof payload.args?.minutes === 'number' ? payload.args.minutes : undefined;
    const reason = typeof payload.args?.reason === 'string' ? payload.args.reason : undefined;
    const result = this.#deps.chatSessionManager.applyRoomKeepAlive(roomId, agentId, { action, minutes, reason });
    if (!result.ok) {
      throw new Error(`${action}_chat_keepalive: ${result.error ?? 'failed (no live session for this room/agent?)'}`);
    }
    return action === 'release'
      ? `release_chat_keepalive ok: agent=${agentId.slice(0, 8)} room=${roomId.slice(0, 8)}`
      : `extend_chat_keepalive ok: agent=${agentId.slice(0, 8)} room=${roomId.slice(0, 8)} ` +
          `until=${result.until ? new Date(result.until).toISOString() : '-'}`;
  }

  /**
   * End what one runtime identity is running for one room — the session of a
   * mission step attempt the server has replaced with a new one (docs/
   * orchestration.md "step 재실행"). The new attempt runs in a room of its own,
   * so this is not about routing: a superseded CLI still holds the settings and
   * credential it started with and can keep editing the step's folder.
   *
   * Narrower than stop_agent on purpose: a runtime identity is (cli, folder,
   * credential), so the mission's orchestrator, sibling steps, tickets and
   * other missions in the same project folder often share it. Nothing else of
   * the identity is stopped and its context and secrets stay — the server
   * re-applies the runtime with spawn_agent before it dispatches the new
   * attempt. `run_ids` names the Hermes ACP runs of that attempt so they are
   * closed rather than restored. "Nothing was running" is a success.
   */
  async #stopChatSession(payload: AgentManagerCommandPayload): Promise<string> {
    const agentId = this.#targetAgentId(payload, 'stop_chat_session');
    const roomId = typeof payload.args?.room_id === 'string' ? payload.args.room_id.trim() : '';
    if (!roomId) throw new Error('stop_chat_session: args.room_id is required');
    const runIds = Array.isArray(payload.args?.run_ids)
      ? payload.args.run_ids.filter((v: unknown): v is string => typeof v === 'string' && !!v.trim())
      : [];
    const sessions = (await this.#deps.chatSessionManager?.stopForRoom(roomId, agentId))?.count ?? 0;
    const oneshots = (await this.#deps.subagentManager?.stopForRoom(roomId, agentId))?.count ?? 0;
    const runs = (await this.#deps.runtimeSupervisor?.closeRuns(agentId, [`chat:${roomId}:${agentId}`, ...runIds])) ?? 0;
    return (
      `stop_chat_session ok: agent=${agentId.slice(0, 8)} room=${roomId.slice(0, 8)} ` +
      `(chat_sessions=${sessions} subagents=${oneshots} runtime_runs=${runs})`
    );
  }

  /**
   * ticket b2e79108 — kick off `codex login --device-auth` in an isolated
   * CODEX_HOME. Only confirms the process spawned (CliLoginManager.start
   * resolves as soon as it sees the child's 'spawn' event, not on
   * completion) — command/ack's ledger 410s anything past 10 minutes and a
   * human completing the browser approval can easily take longer than that.
   * All subsequent state (awaiting_user url/code, succeeded/failed/
   * timed_out/cancelled) is relayed by CliLoginManager itself via
   * postCliLoginProgress, a separate REST channel with no ack-TTL tied to
   * this dispatch.
   */
  async #startCliLogin(payload: AgentManagerCommandPayload): Promise<string> {
    const sessionId = String(payload.args?.session_id || '').trim();
    if (!sessionId) throw new Error('cli_login_start: args.session_id is required');
    const cli = String(payload.args?.cli || '').trim().toLowerCase();
    if (!cli) throw new Error('cli_login_start: args.cli is required');
    if (!this.#deps.cliLoginManager) {
      throw new Error('cli_login_start: no cli-login manager wired on this deployment');
    }
    // opencode 만 쓰는 축 — 그 CLI 안의 어느 provider 로, 어느 방식으로 로그인할지.
    // codex/claude 에는 이 개념이 없어 서버가 빈 문자열을 보낸다.
    const cliProvider = String(payload.args?.cli_provider || '').trim();
    const cliMethod = String(payload.args?.cli_method || '').trim();
    await this.#deps.cliLoginManager.start({ sessionId, commandId: payload.command_id, cli, cliProvider, cliMethod });
    const scope = cliProvider ? ` provider=${cliProvider}` : '';
    return `cli_login_start ok: session=${sessionId.slice(0, 8)} cli=${cli}${scope} process spawned, awaiting user`;
  }

  /**
   * Best-effort — server dispatches this when a user cancels from the UI.
   * If the manager has no memory of the session (already finished, or a
   * stray dispatch for a session another manager instance owns), this is a
   * harmless no-op rather than an error: the server already marks the
   * session cancelled regardless of whether this reaches the right process.
   */
  async #cancelCliLogin(payload: AgentManagerCommandPayload): Promise<string> {
    const sessionId = String(payload.args?.session_id || '').trim();
    if (!sessionId) throw new Error('cli_login_cancel: args.session_id is required');
    const cancelled = (await this.#deps.cliLoginManager?.cancel(sessionId)) ?? false;
    return cancelled
      ? `cli_login_cancel ok: session=${sessionId.slice(0, 8)} cancelled`
      : `cli_login_cancel: session=${sessionId.slice(0, 8)} not active on this manager (already finished?)`;
  }

  async #reloadConfig(): Promise<string> {
    const hook = this.#deps.reloadConfig;
    if (!hook) return 'reload_config: no reload hook wired (no-op)';
    const summary = await hook();
    return `reload_config: ${summary || 'reloaded'}`;
  }

  /**
   * Refresh the on-disk mcp-config.json for a managed agent so spawned
   * subagents pick up the current AWB url + the agent's existing apiKey.
   * Idempotent: if the file is already up-to-date the rewrite is a no-op for
   * downstream consumers (claude reads it on each spawn). The apiKey is NOT
   * rotated — for a fresh provision use stop_agent + spawn_agent. Use cases:
   *   - operator changed the AWB server's public URL (e.g., domain rename)
   *   - upgraded the manager and the mcp-config schema needs a rewrite
   */
  async #refreshMcpConfig(payload: AgentManagerCommandPayload): Promise<string> {
    const agentId = this.#targetAgentId(payload, 'refresh_mcp_config');
    const ctx = this.#deps.contextRegistry?.get(agentId);
    const diskConfig = ctx ? null : await readManagedAgentConfig(agentId);
    const accountId = String(payload.args?.account_id || ctx?.account_id || diskConfig?.account_id || '').trim();
    const rawApiKey = await readApiKey(agentId, accountId || undefined);
    if (!rawApiKey) {
      throw new Error(
        `refresh_mcp_config: no apiKey on disk for agent=${agentId.slice(0, 8)} ` +
          `(spawn_agent first to provision)`,
      );
    }
    // Ticket ee26302d: no resolved Claude backend profile (context_window)
    // is available at this admin-triggered refresh — always writes 'full'.
    // The next actual ticket/chat spawn through base-session-manager.ts /
    // subagent-manager.ts rewrites this same file with the compact header
    // if that session's resolved profile calls for it (see those files'
    // "reuse-if-exists fast path" branches), so this is a transient gap,
    // not a permanent one.
    const path = await writeMcpConfig(agentId, this.#config.url, rawApiKey, accountId || undefined);
    const cli = ctx?.cli ?? diskConfig?.cli;
    if (cli) {
      await ensureCliHomeDir(agentId);
      await createRuntimeCliAdapter(cli).prepareCliHome(
        ctx?.cli_home_dir ?? cliHomeDirFor(agentId),
        await readAgentCredential(agentId),
        { url: this.#config.url, apiKey: rawApiKey },
        ctx?.model ?? diskConfig?.model ?? null,
      );
    }
    return `refresh_mcp_config ok: agent=${agentId.slice(0, 8)} path=${path}`;
  }

  /**
   * Update plugin marketplace checkouts in the managed agent's cli-home. Each
   * marketplace under `<cli-home>/plugins/marketplaces/<id>/` is a git
   * checkout of the marketplace repo, so a `git pull --ff-only` in that dir
   * is the cheapest way to refresh the plugin source without restarting the
   * agent. Implementation:
   *   - List `<cli-home>/plugins/marketplaces/` (silently skip if missing).
   *   - For each entry that is a git repo, run `git pull --ff-only`. Failures
   *     are collected per-entry and reported back; a single failed
   *     marketplace doesn't block the others.
   *   - For non-claude managed agents (codex/antigravity), the dir layout doesn't
   *     match — return a "not applicable" success rather than fail loudly.
   */
  /**
   * 호스트의 CLI 자체를 올린다 — 어댑터가 알려 주는 자체 업데이터를 돌린다
   * (`CliAdapter.cliUpdate()`: claude/codex 는 `update` 서브커맨드, 없는 CLI 는 null).
   *
   * **범위는 Runtime Host** 다: CLI 는 장비 전역에 설치되므로 한 에이전트의 CLI 를 올리면
   * 같은 장비의 모든 에이전트·세션이 같은 바이너리를 쓴다. 대상 CLI 는 `args.cli`, 없으면
   * 그 에이전트가 쓰는 CLI 에서 고른다.
   *
   * 끝나면 버전을 다시 읽어 하트비트 캐시를 교체하고 즉시 한 번 보낸다 — 운영자가 정기 tick
   * (최대 30초)을 기다리지 않고 새 버전을 화면에서 보게 한다.
   */
  /**
   * 이 호스트의 올릴 수 있는 설치본을 **전부** 올린다(`update_all_clis`).
   *
   * 설치본마다 update_cli 를 따로 보내는 것과 결과가 같아야 하므로 "무엇을 올릴지"
   * 는 매니저가 자기 설치 열거(refreshCliInstalls)로 정한다 — 클라이언트가 목록을
   * 실어 보내면 화면이 낡은 순간 엉뚱한 설치본을 올리게 된다.
   *
   * ack 는 요약 한 줄이다. 설치본 단위 성패가 섞이므로 "전부 성공" 이 아닌 경우를
   * 성공으로 뭉개지 않는다: 하나라도 실패하면 throw 해서 error ack 로 보낸다 —
   * 운영자가 토스트 하나만 보고 "다 됐다" 고 믿으면 안 되기 때문이다.
   */
  async #updateAllClis(payload: AgentManagerCommandPayload): Promise<string> {
    const updateAll = this.#deps.updateAllClis;
    if (!updateAll) throw new Error('update_all_clis is not wired on this manager');
    const sudoTicket = typeof payload.args?.sudo_ticket === 'string' ? payload.args.sudo_ticket.trim() : '';
    const r = await updateAll(sudoTicket || null);
    const parts: string[] = [];
    parts.push(`${r.updated.length}/${r.attempted} updated`);
    if (r.updated.length) parts.push(`ok: ${r.updated.map((u) => `${u.cli}@${u.path}`).join(', ')}`);
    if (r.skippedSudo.length) {
      parts.push(`needs sudo (skipped): ${r.skippedSudo.map((u) => `${u.cli}@${u.path}`).join(', ')}`);
    }
    if (r.failed.length) {
      const detail = r.failed.map((f) => `${f.cli}@${f.path}: ${f.detail}`).join(' | ');
      throw new Error(`update_all_clis — ${parts.join('; ')}; failed: ${detail}`);
    }
    if (r.attempted === 0) {
      return r.skippedSudo.length
        ? `update_all_clis → nothing to update without sudo (${parts.join('; ')})`
        : 'update_all_clis → every install is already up to date (no-op)';
    }
    return `update_all_clis — ${parts.join('; ')}`;
  }

  /**
   * ACP 어댑터를 올린다(`update_acp_adapter`). 하나라도 실패하면 error ack — "다 됐다" 로
   * 뭉개지 않는다. 이미 열려 있는 세션은 옛 어댑터 프로세스를 그대로 쓴다는 사실을 ack 에 싣는다
   * (운영자가 "올렸는데 왜 그대로냐" 를 묻지 않도록).
   */
  async #updateAcpAdapter(payload: AgentManagerCommandPayload): Promise<string> {
    const update = this.#deps.updateAcpAdapters;
    if (!update) throw new Error('update_acp_adapter is not wired on this manager');
    const cli = typeof payload.args?.cli === 'string' ? payload.args.cli.trim() : '';
    const { results } = await update(cli || null);
    if (results.length === 0) {
      throw new Error(`update_acp_adapter: no package adapter is known for ${cli ? `cli=${cli}` : 'this manager'}`);
    }
    const failed = results.filter((r) => !r.ok);
    const line = results.map((r) => r.detail).join(' | ');
    if (failed.length) throw new Error(`update_acp_adapter — ${line}`);
    return `update_acp_adapter — ${line}`;
  }

  async #updateCli(payload: AgentManagerCommandPayload): Promise<string> {
    const update = this.#deps.updateCli;
    if (!update) throw new Error('update_cli is not wired on this manager');
    const requested = typeof payload.args?.cli === 'string' ? payload.args.cli.trim() : '';
    let cli = requested;
    if (!cli) {
      const agentId = this.#targetAgentId(payload, 'update_cli');
      const ctx = this.#deps.contextRegistry?.get(agentId);
      if (!ctx) {
        throw new Error(
          `update_cli: agent=${agentId.slice(0, 8)} is not registered and no cli was given ` +
            '(pass args.cli, or spawn the agent first)',
        );
      }
      cli = ctx.cli;
    }
    // args.bin — 같은 CLI 가 여러 벌 깔린 호스트에서 **어느 설치본**을 올릴지.
    // 생략하면 지금 해석되는 설치본. 이 값은 SSE 로 들어온 임의의 문자열이므로
    // 실행 전에 매니저가 스스로 열거한 후보 목록과 대조한다(main.ts 의
    // updateCli 배선) — 여기서는 문자열 정리만 한다.
    const bin = typeof payload.args?.bin === 'string' ? payload.args.bin.trim() : '';
    // args.sudo_ticket — 권한 상승이 필요한 설치본을 올릴 때만 온다. **티켓 id 일
    // 뿐 비밀번호가 아니다**: 매니저가 권한 상승이 실제로 필요한 순간에 이 id 로
    // 서버에서 비밀번호를 1회 당겨 간다(rest.fetchSudoTicket). 그래서 이 값이
    // SSE 페이로드·커맨드 원장·활동 로그에 남아도 비밀이 새지 않는다.
    const sudoTicket = typeof payload.args?.sudo_ticket === 'string' ? payload.args.sudo_ticket.trim() : '';
    const result = await update(cli, bin || null, sudoTicket || null);
    if (!result.ok) throw new Error(`update_cli ${cli}: ${result.detail}`);
    // detail 에는 이미 "무엇이 어느 경로에서 어떤 방법으로" 가 들어 있다
    // (runCliUpdate). installMethod 를 여기서 한 번 더 붙이면 같은 말이 두 번이다 —
    // 그 필드는 UI 와 로그의 몫으로 둔다.
    return (
      `update_cli ok: ${result.detail}` +
      (result.otherInstalls && result.otherInstalls.length
        ? ` — other installs on this host: ${result.otherInstalls
            .map((i) => `${i.path}=${i.version ?? 'unknown'}`)
            .join(', ')}`
        : '') +
      (result.heartbeatPosted ? '' : ' (version reaches the UI on the next heartbeat)')
    );
  }

  /**
   * 운영자가 승인한 권한 상승 명령 하나를 실행한다.
   *
   * 여기서 하는 일은 배선된 콜백을 부르는 것뿐이다 — 정본 argv 를 다시 받아 오고
   * sudo 비밀번호를 티켓으로 당겨 오는 일은 main.ts 가 맡는다. args 에는 명령이
   * 없다는 사실이 이 커맨드의 요점이라, args 로부터 명령을 조립하는 코드가 여기
   * 생기지 않도록 의도적으로 얇게 둔다.
   */
  async #runPrivilegedCommand(payload: AgentManagerCommandPayload): Promise<string> {
    const run = this.#deps.runPrivilegedCommand;
    if (!run) throw new Error('run_privileged_command is not wired on this manager');
    const requestId = typeof payload.args?.request_id === 'string' ? payload.args.request_id.trim() : '';
    const sudoTicket = typeof payload.args?.sudo_ticket === 'string' ? payload.args.sudo_ticket.trim() : '';
    if (!requestId) throw new Error('run_privileged_command: args.request_id is required');
    if (!sudoTicket) throw new Error('run_privileged_command: args.sudo_ticket is required');

    const result = await run(requestId, sudoTicket);
    if (!result.ok) throw new Error(`run_privileged_command: ${result.detail}`);
    return `run_privileged_command ok: ${result.detail}`;
  }

  async #updatePlugins(payload: AgentManagerCommandPayload): Promise<string> {
    const agentId = this.#targetAgentId(payload, 'update_plugins');
    const ctx = this.#deps.contextRegistry?.get(agentId);
    if (!ctx) {
      throw new Error(
        `update_plugins: agent=${agentId.slice(0, 8)} is not registered ` +
          `(spawn_agent first so the manager owns its cli-home)`,
      );
    }
    if (!cliDispatch(ctx.cli).pluginUpdates) {
      return `update_plugins: agent=${agentId.slice(0, 8)} cli=${ctx.cli} (not applicable — claude only)`;
    }
    const result = await runPluginUpdate(ctx.cli_home_dir);
    return (
      `update_plugins ok: agent=${agentId.slice(0, 8)} updated=${result.updated} ` +
      `skipped=${result.skipped} failed=${result.failed}` +
      (result.failed > 0 ? ` — first error: ${result.errors[0] || '(none)'}` : '')
    );
  }

}

// ─── helpers (kept module-scoped to avoid bloating the class API) ───────

/**
 * Map a resolved AdapterCredential (or its absence) to the auth mode the
 * heartbeat surfaces in `agent_credentials`. Only the suffix after the
 * cli prefix is consulted (`<cli>_subscription` / `<cli>_api_key`); the
 * cli prefix itself was already validated by `#resolveAgentCredential`.
 *
 * `null` credential → 'operator_home' (legacy fallback symlinks the
 * operator's HOME credential into cli-home, which still has a usable
 * expiry the heartbeat will report).
 */
/** Heartbeat `agent_credentials.kind` of a materialized identity — spawn and boot rehydrate share it. */
export function credentialKind(
  credential: ManagedAgentCredential | null,
): 'subscription' | 'api_key' | 'operator_home' {
  if (!credential) return 'operator_home';
  return credentialProviderKind(credential.provider);
}


/**
 * Run `git pull --ff-only` for every git checkout under
 * `<cli-home>/plugins/marketplaces/`. Returns counts so the caller can
 * report a single line summary. Per-marketplace errors don't fail the
 * batch — they're collected for the caller to surface.
 */
async function runPluginUpdate(
  cliHomeDir: string,
): Promise<{ updated: number; skipped: number; failed: number; errors: string[] }> {
  const { promises: fsp, existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const marketplacesDir = join(cliHomeDir, 'plugins', 'marketplaces');
  if (!existsSync(marketplacesDir)) {
    return { updated: 0, skipped: 0, failed: 0, errors: [] };
  }
  let entries: string[];
  try {
    entries = await fsp.readdir(marketplacesDir);
  } catch (err: any) {
    return { updated: 0, skipped: 0, failed: 1, errors: [err?.message ?? String(err)] };
  }
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  const errors: string[] = [];
  for (const name of entries) {
    const dir = join(marketplacesDir, name);
    try {
      const stat = await fsp.stat(dir);
      if (!stat.isDirectory()) {
        skipped++;
        continue;
      }
    } catch {
      skipped++;
      continue;
    }
    if (!existsSync(join(dir, '.git'))) {
      skipped++;
      continue;
    }
    const res = await runGitPull(dir);
    if (res.ok) {
      updated++;
    } else {
      failed++;
      errors.push(`${name}: ${res.detail}`);
    }
  }
  return { updated, skipped, failed, errors };
}

/**
 * Run `git pull --ff-only` in a single directory with a hard 30s timeout.
 * Returns ok=false with detail on any failure (not-a-repo, network, conflict,
 * timeout) so callers can decide whether to throw or aggregate. Stderr is
 * preferred over stdout for the detail line because git's interesting
 * failure messages land there.
 */
async function runGitPull(
  dir: string,
): Promise<{ ok: boolean; detail: string }> {
  const { spawn } = await import('node:child_process');
  const { existsSync } = await import('node:fs');
  if (!existsSync(dir)) {
    return { ok: false, detail: `directory does not exist: ${dir}` };
  }

  return new Promise((resolve) => {
    const child = spawn('git', ['-C', dir, 'pull', '--ff-only'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      resolve({ ok: false, detail: 'timeout after 30s' });
    }, 30_000);
    child.stdout?.on('data', (b) => {
      stdout += String(b);
    });
    child.stderr?.on('data', (b) => {
      stderr += String(b);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, detail: `spawn failed: ${err?.message ?? err}` });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const lastLine = (stderr.trim() || stdout.trim()).split('\n').filter(Boolean).pop() || '';
      if (code === 0) {
        resolve({ ok: true, detail: lastLine.slice(0, 200) || 'up-to-date' });
      } else {
        resolve({
          ok: false,
          detail: `exit=${code} ${lastLine.slice(0, 200) || '(no output)'}`,
        });
      }
    });
  });
}
