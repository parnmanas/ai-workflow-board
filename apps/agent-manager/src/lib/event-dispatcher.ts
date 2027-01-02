// Routes parsed SSE events (trigger / chat_request / chat_room_message /
// board_update / comment_mention / fs_request) to the appropriate session or
// subagent manager. Extracted from EventStream so the SSE pipe can stay a thin
// connect/parse loop.
//
// Runtime Host invariant: events run only through an explicitly owned Agent
// runtime. There is no editor/stdin main-session fallback; unavailable routes
// fail closed and are logged.

import { log } from './logging.js';
import { reportTurn, type ReportEnd } from './report-turn.js';
import { validateRuntimeApiKey } from './runtime-api-key.js';
import type { AgentSessionRunner, AgentSessionRequest } from './agent-session-runner.js';
import type { TerminalRunner, TerminalRequest } from './terminal-runner.js';
import type { MemoryRunner, MemoryRequest } from './cli-memory-runner.js';
import { ensureChatWorkdir } from './chat-workdirs.js';
import { loadAgentInfo } from './config.js';
import { spawnFailureTracker } from './spawn-failure-tracker.js';
import {
  fetchTicketContext,
  prepareSuppressedReplay,
  fetchChatRoomHistory,
  fetchOrdinaryWorkCandidates,
  fetchAgentRecord,
  fetchRepositoryCredentialStatus,
  hasNewAgentComment,
  postFsResponse,
  postChatRoomMessage,
  postDispatchAck,
  provisionManagedAgentApiKey,
} from './rest.js';
import { readApiKey, readMcpConfigServerNames, writeApiKey, writeMcpConfig } from './managed-agent-store.js';
import { recordEvent } from './event-log-recorder.js';
import type { AwbConfig, OrdinaryWorkBoardCandidate, OrdinaryWorkCandidates } from './rest.js';
import type { RunSessionBinding } from './base-session-manager.js';
import type { ManagedAgentContext, ManagedAgentContextRegistry } from './managed-agent-context.js';
import type { RuntimeIdentityInput } from './agent-manager-commands.js';
import type { TicketRepositoryContext, WorktreeManager, WorktreeMode } from './worktree-manager.js';
import { prepareChatAttachments } from './chat-attachment-prep.js';
import { injectWorkFolder, repositoryContextInstructions, worktreeInstructionsFor } from './prompts.js';
import { AGENT_CONTEXT_VERSION, AgentContextPreflightError } from './agent-context-contract.js';
import { TERMINAL_TICKET_STATUS, isBoardlessTicket, isTicketStatusMove, parseTicketStatus } from './ticket-status.js';
import type { ChatReplyMode } from './prompts.js';
import { DispatchBlockerTracker, DispatchBlockTracker, InflightDispatchTracker, PendingDispatchRetry, RoleSpawnSuppressor, classifyWorktreeOutcome, decideCliAuthReadiness, decideCliTrustReadiness, isSafeTicketProvisioningFallback, managedWorktreePath, provisioningPendReason } from './dispatch-preflight.js';
import {
  APPROVE_BLOCKER_REASON,
  decideApproveDispatch,
  describePermissionPolicy,
  resolveEffectivePermissionPolicy,
} from './permission-policy.js';
import type { PendingRetryEntry, RetryScheduler } from './dispatch-preflight.js';
import { SessionLimitDeferStore } from './session-limit-defer.js';
import type { HarnessSpec, RuntimeProfileSpec, ResolvedEffortPreset, EffortLevel, EffortSlice } from './cli-adapters/base.js';
import { cliDispatch, isAcpRuntime } from './clis/index.js';
import { effortKeysForSlice, effortSliceKeys } from './clis/effort.js';
import type { AgentRuntimeConfig } from './runtime/runtime-types.js';
import type {
  RuntimeDispatchRequest,
  RuntimeDispatchResult,
  RuntimeSupervisor,
} from './runtime/runtime-supervisor.js';
import type { AcpMcpServer } from './runtime/acp/acp-types.js';
import type { RuntimeEvent } from './runtime/runtime-events.js';
import { ADAPTER_CAPABILITIES } from './cli-adapters/index.js';
import { createRuntimeCliAdapter, getRuntimeDescriptor } from './runtime/runtime-registry.js';
import { acpAccountMcp, logAccountMcp } from './account-mcp-servers.js';
import { accountMcpServersFor, agentGitEnvFor } from './agent-env-credentials.js';
import { withGitHostEnv } from './git-host-env.js';
import {
  parseRunProvision,
  provisionRunWorkspace,
  reconcileRunBaseWorkingDir,
  resolveRunFolder,
  resolveRunCompletionRoute,
} from './run-provisioner.js';

interface ResolvedEnvironmentConfig {
  repositories: Array<{ resource_id?: string; url: string; target_dir: string; branch: string; post_clone_commands: string[] }>;
  env_vars: Record<string, string>;
  setup_commands: string[];
  setup_timeout_seconds: number;
  version: number;
}
import { FolderMutex } from './run-execution-lock.js';
import type { RunLockHandle } from './run-execution-lock.js';
import { tryMcpServers } from './mcp-check.js';
import { fireAndForgetTool } from './mcp-client.js';
import { mentionTriggerId } from './trigger-id.js';
import { SHARED_WORKTREE_COLD_IMPORT_TTL_MINUTES, DEFAULT_CLI_ID } from './constants.js';
import { parseClonePolicy, type CloneWirePolicy } from './repo-credential.js';
import { createHash } from 'node:crypto';
import { acpApprovalRelay, createOrchestrationApprovalBridge, type ApprovalBridge } from './orchestration-approval-bridge.js';
import {
  SkillMaterializer,
  type RuntimeSkillSnapshot,
} from './skills/skill-materializer.js';

/**
 * 일반 작업 티켓 후보(프로젝트·태그)는 non-native 일반 채팅의 ticket-first 라우팅에만
 * 필요하다. Action room은 capability-first 실행 경로이므로 후보 API의 장애가 실행을
 * 막지 않게 조회 자체를 생략한다(null).
 */
export async function ordinaryWorkCandidatesForChat(
  config: AwbConfig,
  usesNativeMcp: boolean,
  isActionRoom: boolean,
): Promise<OrdinaryWorkCandidates | null> {
  return usesNativeMcp || isActionRoom
    ? null
    : fetchOrdinaryWorkCandidates(config);
}

/**
 * Defensive parse of the `harness_config` field on a flattened agent_trigger
 * event (ticket e9c7a896). The server ships the resolved account (older
 * servers: board ⊕ account) harness as a JSON object (or omits it — older
 * servers / unconfigured accounts). Accepts an object or a JSON string, keeps only the known keys
 * with the right runtime types, and degrades to null on anything else —
 * a malformed harness must never block the dispatch it rides on.
 */
export function parseHarnessConfig(raw: unknown): HarnessSpec | null {
  let obj: any = raw;
  if (typeof obj === 'string') {
    if (!obj.trim()) return null;
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out: HarnessSpec = {};
  if (typeof obj.system_prompt_append === 'string' && obj.system_prompt_append.trim()) {
    out.system_prompt_append = obj.system_prompt_append;
  }
  for (const key of ['allowed_tools', 'disallowed_tools'] as const) {
    if (Array.isArray(obj[key])) {
      const list = obj[key].filter((t: unknown) => typeof t === 'string' && (t as string).trim());
      if (list.length > 0) out[key] = list;
    }
  }
  for (const key of ['model', 'permission_mode'] as const) {
    if (typeof obj[key] === 'string' && obj[key].trim()) out[key] = obj[key].trim();
  }
  // Ordered fallback model chain (ticket 61f4dd18) — priority order preserved,
  // blanks dropped. NOT a CLI flag (see HarnessSpec.fallback_models): the spawn
  // site reads it off the pre-partition harness to build the model chain.
  if (Array.isArray(obj.fallback_models)) {
    const list = obj.fallback_models
      .filter((m: unknown) => typeof m === 'string' && (m as string).trim())
      .map((m: string) => m.trim());
    if (list.length > 0) out.fallback_models = list;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * P3a: `agent_trigger` / `chat_request` 에 동봉되는 RuntimeSpec 스냅샷의
 * 매니저 측 읽기 계약. 서버(`apps/server/src/common/runtime-spec.ts`)가
 * 쓰는 모양과 키 단위로 일치해야 한다 — 어긋나면 여기서 null로 낮춰 기존
 * agent_id 경로로 폴백한다 (wire break 금지).
 *
 * P3a에서는 파싱+관측만 한다 (spawn 경로는 그대로 agent_id). P4에서 서버가
 * Agent 행을 끊으면 이 파서가 spawn 컨텍스트의 정본이 된다.
 */
export interface TriggerRuntimeSpec {
  manager_agent_id: string;
  cli: string;
  model: string | null;
  working_dir: string;
  folder_scope: string;
  credential_id: string | null;
  cli_runtime_profile: string | null;
  runtime_config: unknown;
  label: string;
  role_prompt: string;
}

/**
 * Defensive parse of the `runtime` field on a trigger/chat event (P3a).
 * Object 또는 JSON 문자열을 받아 required 3키(manager_agent_id, cli,
 * working_dir)가 문자열이면 정규화 객체, 아니면 null — malformed 는 절대
 * dispatch를 막지 않는다 (harness_config/effort_preset 파서와 동일 자세).
 */
export function parseTriggerRuntime(raw: unknown): TriggerRuntimeSpec | null {
  let obj: any = raw;
  if (obj === null || obj === undefined) return null;
  if (typeof obj === 'string') {
    if (!obj.trim()) return null;
    try {
      obj = JSON.parse(obj);
    } catch {
      log('parseTriggerRuntime: not an object or JSON string — dropping');
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    log('parseTriggerRuntime: expected an object — dropping');
    return null;
  }
  const managerAgentId = typeof obj.manager_agent_id === 'string' ? obj.manager_agent_id.trim() : '';
  const cli = typeof obj.cli === 'string' ? obj.cli.trim().toLowerCase() : '';
  const workingDir = typeof obj.working_dir === 'string' ? obj.working_dir.trim() : '';
  if (!managerAgentId || !cli || !workingDir) {
    log(
      'parseTriggerRuntime: missing required field(s) ' +
        `(manager_agent_id=${!!managerAgentId} cli=${!!cli} working_dir=${!!workingDir}) — dropping`,
    );
    return null;
  }
  const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    manager_agent_id: managerAgentId,
    cli,
    model: strOrNull(obj.model),
    working_dir: workingDir,
    folder_scope: str(obj.folder_scope) || 'shared',
    credential_id: strOrNull(obj.credential_id),
    cli_runtime_profile: strOrNull(obj.cli_runtime_profile),
    runtime_config: obj.runtime_config ?? null,
    label: str(obj.label),
    role_prompt: str(obj.role_prompt),
  };
}

/**
 * P4c-2a: stable on-disk identity for a runtime tuple. `rt-` + sha256 hex16 of
 * `cli\0working_dir\0credential_id` — model is a spawn flag (not identity),
 * label/role_prompt are display/prompt (not identity). Same tuple → same key
 * across restarts, so keys + cli-homes are reused, not re-minted. The server
 * validates the `rt-[0-9a-f]{16}` shape on provision.
 */
export function runtimeIdentityKey(
  spec: Pick<TriggerRuntimeSpec, 'cli' | 'working_dir' | 'credential_id'>,
): string {
  const norm = (v: string | null | undefined) => (v || '').trim();
  const digest = createHash('sha256')
    .update(`${norm(spec.cli).toLowerCase()}\0${norm(spec.working_dir)}\0${norm(spec.credential_id)}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `rt-${digest}`;
}

/**
 * P4c-1: tuple match between a registry entry and a server runtime snapshot.
 * 4키 (cli, working_dir, model, credential_id) — manager는 암묵적 self이므로
 * spec.manager_agent_id는 비교하지 않는다 (서버 id 공간과 매니저가 아는
 * agent_id가 P4c-2까지 다르기 때문). 네 키가 모두 같으면 같은 실행 위치다.
 */
export function matchRuntimeContextEntry(
  entry: { cli?: string | null; working_dir?: string | null; model?: string | null; credential_id?: string | null },
  spec: Pick<TriggerRuntimeSpec, 'cli' | 'working_dir' | 'model' | 'credential_id'>,
): boolean {
  const norm = (v: string | null | undefined) => (v || '').trim();
  return (
    norm(entry.cli).toLowerCase() === norm(spec.cli).toLowerCase() &&
    norm(entry.working_dir) === norm(spec.working_dir) &&
    norm(entry.model) === norm(spec.model) &&
    norm(entry.credential_id) === norm(spec.credential_id)
  );
}

/**
 * P4c-1: registry 스캔 — 첫 일치 반환. 순수 함수라 단위 테스트 가능.
 */
export function findRuntimeContextEntry<T extends { cli?: string | null; working_dir?: string | null; model?: string | null; credential_id?: string | null }>(
  entries: readonly T[],
  spec: Pick<TriggerRuntimeSpec, 'cli' | 'working_dir' | 'model' | 'credential_id'>,
): T | undefined {
  return entries.find((e) => matchRuntimeContextEntry(e, spec));
}

/** Required fields of RuntimeProfileSpec (cli-adapters/base.ts) — NOT
 *  `provider`, which was never part of the actual wire/DB schema (ticket
 *  7d8ea7c9 root cause B). The old `provider` check meant every real profile
 *  failed validation and silently returned null, so no per-agent Claude
 *  backend profile could ever apply. */
function isRuntimeProfileShape(value: any): value is RuntimeProfileSpec {
  return (
    typeof value.id === 'string'
    && (value.protocol === 'anthropic-compatible' || value.protocol === 'openai-compatible')
    && typeof value.base_url === 'string'
    && typeof value.model === 'string'
  );
}

export function parseRuntimeProfile(raw: unknown): RuntimeProfileSpec | null {
  if (raw === null || raw === undefined || raw === '' || raw === 'default' || raw === 'none') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    log(`parseRuntimeProfile: expected an object, got ${Array.isArray(raw) ? 'array' : typeof raw} — dropping`);
    return null;
  }
  const value = raw as any;
  if (!isRuntimeProfileShape(value)) {
    log(
      `parseRuntimeProfile: malformed runtime profile (id=${String(value?.id ?? '')}) — ` +
        `missing/invalid required field(s), dropping and spawning without a runtime profile`,
    );
    return null;
  }
  return value as RuntimeProfileSpec;
}

/** Only a backend selected for this execution may change Claude's endpoint.
 * Empty/default means native Anthropic, even on a host started with a legacy
 * --runtime-profile flag. The optional second argument is ignored for callers
 * still passing the old host override. */
export function resolveTriggerRuntimeProfile(
  rawCliRuntimeProfile: unknown,
  _instanceOverride?: RuntimeProfileSpec | null,
): RuntimeProfileSpec | null {
  return parseRuntimeProfile(rawCliRuntimeProfile);
}

/** Broadcasts resolve only the current responder's explicitly selected profile. */
export function resolveRoomBroadcastRuntimeProfile(
  payload: any,
  responderAgentId: string,
  _instanceOverride?: RuntimeProfileSpec | null,
): RuntimeProfileSpec | null {
  if (!responderAgentId) return null;
  const map = payload?.cli_runtime_profiles;
  const raw = map && typeof map === 'object' ? map[responderAgentId] : undefined;
  return resolveTriggerRuntimeProfile(raw);
}

/** Valid claude `--effort` levels (current AWB vocabulary). A preset slice
 *  carrying anything else has its `effort` dropped (the rest of the slice
 *  survives) so a malformed level can never reach the CLI flag. */
const EFFORT_LEVELS = new Set<EffortLevel>(['low', 'medium', 'high', 'max']);

/** Retired effort levels that may still sit in stale effort settings, mapped to
 *  their nearest live tier. The claude CLI dropped its old top tier `xhigh` in
 *  favour of `max` (ticket 3188fd1b); a stale `xhigh` preset is folded to `max`
 *  before validation so it survives as a valid level instead of being silently
 *  dropped. */
const LEGACY_EFFORT_ALIASES: Record<string, EffortLevel> = { xhigh: 'max' };

/** `trigger_source`s whose work a MENTION holder either already does or that
 *  re-fire on their own, so an `agent_trigger` suppressed against a mention seat
 *  needs no release-time replay (ticket c249a47e).
 *
 *  A DENYLIST on purpose, not an allowlist: EVERY `agent_trigger` carries the
 *  column workflow guide (`column_prompt`), so losing one to a mention seat
 *  strands the ticket, while an unnecessary replay only costs one extra
 *  dispatch. Defaulting a NEW/unknown source to "replay" therefore fails in the
 *  cheap direction — an allowlist would silently go stale the next time the
 *  server adds a source and re-open this exact bug.
 *
 *   - `comment`  — the mention holder was woken BY a comment and its whole turn
 *                  is the response to it. The same comment routinely produces
 *                  both a `comment_mention` and a `comment` fan-out trigger for
 *                  the identical (ticket, role, agent) seat, so replaying would
 *                  double-dispatch on the most common path of all.
 *   - `supervisor` — the TicketSupervisor re-pushes on its own ~60s cadence, so
 *                  the trigger is not lost; replaying only adds a spawn. */
const MENTION_HOLDER_SERVES_TRIGGER_SOURCES = new Set(['comment', 'supervisor']);

/** Nack reason + comment de-dup key for RuntimeContextRefusedError on a ticket. */
export const RUNTIME_CREDENTIAL_BLOCKER = 'runtime_credential_unavailable';

export const PI_TICKET_DISPATCH_BLOCK_REASON = 'pi_ticket_mcp_unsupported';
export const PI_TICKET_DISPATCH_BLOCK_COMMENT =
  '⚠️ **PI 티켓 디스패치 차단** — PI CLI는 현재 MCP를 지원하지 않아 AWB의 ' +
  '`get_ticket`, `add_comment`, `move_ticket` 도구를 호출할 수 없고, 티켓을 자율적으로 진행할 수 없습니다. ' +
  '조용히 정체되는 세션을 만들지 않도록 spawn 전에 디스패치를 중단하고 티켓을 대기 상태로 전환했습니다.\n\n' +
  'PI는 현재 **chat 전용**으로 사용하세요. 이 티켓을 진행하려면 Claude/Codex 등 AWB MCP 지원 agent에 ' +
  '배정한 뒤 User 탭에서 Resume 하세요.';

/**
 * Defensive parse of the `effort_preset` field on a flattened agent_trigger
 * event (ticket-level abstract effort preset). The server ships the resolved,
 * matched preset object (or omits it — older servers / boards with no preset).
 * Accepts an object or a JSON string, keeps only the known per-CLI slices with
 * the right runtime types, and degrades to null on anything else — a malformed
 * preset must never block the dispatch it rides on (mirror parseHarnessConfig).
 *
 * A preset with no usable `id` is dropped (the id is the stable slug every
 * downstream consumer keys on). Unknown effort levels are stripped rather than
 * rejecting the whole preset, so a preset can still ship `model` / `ultracode`.
 *
 * Board-less servers send `effort_preset: null`; effort then rides the trigger's
 * RuntimeSpec (`runtime.runtime_config.extra.effort`), which the spawn sites read
 * from `agentContext.runtime_config` (see BaseSessionManager / SubagentManager).
 */
export function parseEffortPreset(raw: unknown): ResolvedEffortPreset | null {
  let obj: any = raw;
  if (typeof obj === 'string') {
    if (!obj.trim()) return null;
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (typeof obj.id !== 'string' || !obj.id.trim()) return null;
  const out: ResolvedEffortPreset = { id: obj.id.trim() };
  if (typeof obj.label === 'string' && obj.label.trim()) out.label = obj.label;
  // 어느 슬라이스 키가 있고 각 키가 무엇을 담을 수 있는지는 CLI 모듈이 선언한다
  // (`clis/<id>/index.ts` → effort). 낯선 키·낯선 필드는 조용히 버린다.
  for (const key of effortSliceKeys()) {
    const slice = obj[key];
    if (!slice || typeof slice !== 'object' || Array.isArray(slice)) continue;
    const allowed = effortKeysForSlice(key);
    const c: EffortSlice = {};
    if (allowed.has('model') && typeof slice.model === 'string' && slice.model.trim()) c.model = slice.model.trim();
    if (allowed.has('effort') && typeof slice.effort === 'string') {
      const level = slice.effort.trim().toLowerCase();
      const mapped = (LEGACY_EFFORT_ALIASES[level] ?? level) as EffortLevel;
      if (EFFORT_LEVELS.has(mapped)) c.effort = mapped;
    }
    if (allowed.has('ultracode') && typeof slice.ultracode === 'boolean') c.ultracode = slice.ultracode;
    if (Object.keys(c).length > 0) out[key] = c;
  }
  return out;
}

/**
 * Defensive parse of the `environment_config` field on a flattened agent_trigger
 * event (ticket 354d336b). The server ships the resolved environment setup —
 * repositories with concrete urls, env_vars, setup_commands — as a JSON object
 * (or omits it for older servers / unconfigured accounts). Accepts an object or a
 * JSON string, keeps only the known keys with the right runtime types, and
 * degrades to null on anything else — a malformed environment_config must never
 * block the dispatch it rides on (mirror parseHarnessConfig). A repository
 * without a usable url is dropped (it can't be cloned).
 */
export function parseEnvironmentConfig(raw: unknown): ResolvedEnvironmentConfig | null {
  let obj: any = raw;
  if (typeof obj === 'string') {
    if (!obj.trim()) return null;
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const repositories: ResolvedEnvironmentConfig['repositories'] = [];
  if (Array.isArray(obj.repositories)) {
    for (const r of obj.repositories) {
      if (!r || typeof r !== 'object') continue;
      const url = typeof r.url === 'string' ? r.url.trim() : '';
      if (!url) continue;
      const target_dir = typeof r.target_dir === 'string' && r.target_dir.trim() ? r.target_dir.trim() : '';
      if (!target_dir) continue;
      repositories.push({
        // board-less servers may name the repository by project (same id space).
        resource_id: typeof r.resource_id === 'string' && r.resource_id.trim()
          ? r.resource_id.trim()
          : typeof r.project_id === 'string' ? r.project_id.trim() : '',
        url,
        target_dir,
        branch: typeof r.branch === 'string' ? r.branch.trim() : '',
        post_clone_commands: Array.isArray(r.post_clone_commands)
          ? r.post_clone_commands.filter((c: unknown) => typeof c === 'string' && (c as string).trim())
          : [],
      });
    }
  }

  const env_vars: Record<string, string> = {};
  if (obj.env_vars && typeof obj.env_vars === 'object' && !Array.isArray(obj.env_vars)) {
    for (const [k, v] of Object.entries(obj.env_vars)) {
      if (typeof k === 'string' && k.trim() && typeof v === 'string') env_vars[k] = v;
    }
  }

  const setup_commands = Array.isArray(obj.setup_commands)
    ? obj.setup_commands.filter((c: unknown) => typeof c === 'string' && (c as string).trim())
    : [];

  if (repositories.length === 0 && Object.keys(env_vars).length === 0 && setup_commands.length === 0) {
    return null;
  }

  const timeout = Number(obj.setup_timeout_seconds);
  return {
    repositories,
    env_vars,
    setup_commands,
    setup_timeout_seconds: Number.isFinite(timeout) && timeout > 0 ? Math.floor(timeout) : 600,
    version: Number.isFinite(Number(obj.version)) ? Math.floor(Number(obj.version)) : 0,
  };
}

/** A `main_clone_dir` usable as the base repository: a non-empty ABSOLUTE path
 *  (POSIX, drive-letter or UNC). Anything else → null, i.e. the managed
 *  `<working_dir>/.awb/base/<slug>` clone as before. */
export function parseMainCloneDir(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const dir = raw.trim();
  if (!dir) return null;
  const absolute = dir.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(dir) || dir.startsWith('\\\\');
  return absolute ? dir : null;
}

/** Select the checkout used to bootstrap an empty managed-agent working_dir.
 * Ticket binding (board-less: the ticket's project) is authoritative; the
 * environment's first repository is the fallback when the ticket names none.
 * `mainCloneDir` is the project's folder on this host (docs/tickets.md) — when
 * set, it replaces the managed `.awb/base/<slug>` clone as the base repository. */
export function resolveBootstrapRepository(
  baseRepo: unknown,
  baseBranch: unknown,
  environment: ResolvedEnvironmentConfig | null,
): { resourceId: string; url: string; branch: string; defaultBranch: string | null; name?: string; mainCloneDir?: string } | null {
  const repo = baseRepo && typeof baseRepo === 'object' ? baseRepo as any : null;
  const ticketUrl = typeof repo?.url === 'string' ? repo.url.trim() : '';
  if (ticketUrl) {
    const branch = (typeof baseBranch === 'string' ? baseBranch.trim() : '')
      || (typeof repo?.default_branch === 'string' ? repo.default_branch.trim() : '');
    const defaultBranch = typeof repo?.default_branch === 'string' && repo.default_branch.trim()
      ? repo.default_branch.trim()
      : null;
    const mainCloneDir = parseMainCloneDir(repo?.main_clone_dir);
    if (!mainCloneDir && typeof repo?.main_clone_dir === 'string' && repo.main_clone_dir.trim()) {
      log(`resolveBootstrapRepository: ignoring non-absolute main_clone_dir '${repo.main_clone_dir.trim().slice(0, 120)}'`);
    }
    return {
      resourceId: typeof repo?.id === 'string' ? repo.id : '',
      url: ticketUrl,
      branch,
      defaultBranch,
      ...(typeof repo?.name === 'string' && repo.name ? { name: repo.name } : {}),
      ...(mainCloneDir ? { mainCloneDir } : {}),
    };
  }
  const envRepo = environment?.repositories[0];
  return envRepo ? { resourceId: envRepo.resource_id || '', url: envRepo.url, branch: envRepo.branch, defaultBranch: null } : null;
}

/** The ticket's `base_repo` as the prompt/contract should see it after the
 *  dispatcher resolved the checkout — keeps the wire's name/main_clone_dir. */
function dispatchedBaseRepo(selectedRepo: NonNullable<ReturnType<typeof resolveBootstrapRepository>>): {
  id: string; name: string; url: string; default_branch: string; main_clone_dir?: string;
} {
  return {
    id: selectedRepo.resourceId,
    name: selectedRepo.name || '',
    url: selectedRepo.url,
    default_branch: selectedRepo.defaultBranch || selectedRepo.branch,
    ...(selectedRepo.mainCloneDir ? { main_clone_dir: selectedRepo.mainCloneDir } : {}),
  };
}

/**
 * Parse the worktree placement mode off the flattened agent_trigger event
 * (worktree 규약 ②). Board-less servers always send `per_ticket`; `shared` is
 * kept for older (board) servers. Returns the concrete enum only for a recognized
 * value; anything else (absent / typo / pre-② server) → undefined, which makes
 * WorktreeManager.resolveCwd fall back to its per_ticket default. Never throws.
 */
export function parseWorktreeMode(raw: unknown): WorktreeMode | undefined {
  return raw === 'per_ticket' || raw === 'shared' ? raw : undefined;
}

export function buildDispatchEnvVars(
  environmentEnv: Record<string, string> | null | undefined,
  cwd: string | undefined,
  worktreeMode: WorktreeMode | undefined,
  ticketId: unknown,
): Record<string, string> {
  return {
    ...(environmentEnv ?? {}),
    ...(cwd ? { AWB_WORK_FOLDER: cwd } : {}),
    AWB_WORKTREE_MODE: worktreeMode ?? 'per_ticket',
    AWB_TICKET_ID: String(ticketId || ''),
  };
}

/** Every ticket dispatch is fail-closed until an isolated checkout can be
 * produced. Old events never fall back to the storage container. */
export function validateWorktreeProvisioningInputs(args: {
  mode: WorktreeMode | undefined;
  hasAgentContext: boolean;
  hasManager: boolean;
  ticketId?: string;
  role?: string;
  repositoryResourceId?: string;
}): string | null {
  if (!args.hasAgentContext) return 'missing_agent_context';
  if (!args.hasManager) return 'missing_worktree_manager';
  if (!args.ticketId) return 'missing_ticket_id';
  if (!args.role) return 'missing_role';
  if (!args.repositoryResourceId) return 'missing_repository_resource';
  return null;
}

// Hard cap on consecutive agent-to-agent turns within a single chat room OR
// a single ticket's comment-mention chain. Server stamps `agent_chain_depth`
// on every chat_room_message AND comment_mention (ticket 07402c57 ported the
// chat-room mechanism to the ticket-comment `@[...]` mention path); when the
// depth reaches the cap we record into history but stop delegating — the
// chain resets once a human sends/comments next.
export const AGENT_CHAIN_DEPTH_CAP = 3;

// ticket d34075b5 — one-time comment posted when a shared warm-pool `pool_exhausted`
// dispatch is queued for the manager-owned backoff retry (the on-demand reclaim
// couldn't free a slot). Deliberately NOT the "유효한 Git 체크아웃" broken-checkout
// copy: pool exhaustion is a transient, self-healing condition, so this states that
// recovery is autonomous (no operator action needed unless it persists).
const POOL_EXHAUSTED_RETRY_COMMENT =
  `⚠️ **shared worktree 풀 고갈 (pool_exhausted)** — 공유 warm-pool 의 모든 슬롯이 활성 lease 라 에이전트를 실행하지 않고 디스패치를 보류했습니다.\n\n` +
  `on-demand lease 재조정을 즉시 시도했지만 회수 가능한 슬롯이 없었습니다 (reclaim grace(20분) 이내의 lease 이거나, 같은 working_dir 를 공유하는 다른 보드와의 일시적 경합).\n\n` +
  `매니저가 이 트리거를 **자동 재시도 큐**에 넣었습니다 — 백오프로 재시도하며, 활성 티켓이 끝나 슬롯을 반납하거나(또는 주기/부팅 재조정이 leaked lease 를 회수하는) 즉시 재프로비저닝합니다. **서버 재푸시가 필요 없습니다.**\n\n` +
  `재시도 한도까지 계속 고갈이면 운영자 확인을 위해 자동으로 pend 되며, max_concurrent_tickets_per_agent(풀 크기 N)와 이 working_dir 를 공유하는 보드 구성을 점검하세요.`;

/** terminal 정리 완료 키의 보관 상한(FIFO) — 오래 뜬 매니저에서 무한 증가를 막는다.
 *  키는 (ticketId, terminal_entered_at) 라 티켓 수만큼만 늘고, 넘치면 가장 오래된
 *  것부터 버린다. 버려진 키의 티켓에 뒤늦게 같은 이동 이벤트가 또 오면 정리가 한 번
 *  더 도는데, 정리 자체가 멱등이고 알림은 서버의 dedupe_key 합치기가 흡수한다. */
const TERMINAL_CLEANUP_DONE_LIMIT = 512;

// ─── ST-6 per-call agent execution context ──────────────────────────────
// Manager-side multi-tenancy. When an event targets a managed agent the
// dispatcher resolves that agent's runtime context (cwd, on-disk
// mcp-config path, raw apiKey) and threads it through to every spawn site
// so child claude/codex/antigravity processes:
//   - run ticket work in a prepared WT checkout; non-ticket chat uses the
//     configured storage directory without treating it as a repository
//   - authenticate to AWB MCP under the agent's own apiKey (not the
//     manager's), so tool-call attribution lands on the agent
//   - reuse the manager's pre-written mcp-config.json instead of a fresh
//     per-spawn tempfile (skipped automatically when configPath given)
//
// Always optional. When undefined, every manager falls back to its own
// config.apiKey and the inherited process cwd — matching pre-ST-6
// behavior so single-agent setups keep working unchanged.
export interface AgentExecutionContext {
  agent_id: string;
  account_id: string;
  api_key: string;
  cwd: string;
  /** Pre-written `claude --mcp-config` file. Manager writes once per agent. */
  mcp_config_path: string;
  /** ST-6 follow-up: which CLI to fork (claude / codex / antigravity / custom).
   *  Per-agent rather than manager-wide so one manager host can drive a
   *  mix of agents. SubagentManager / BaseSessionManager memoize the
   *  adapter per cliType so the cost is one createAdapter() per cli over
   *  the manager's lifetime. */
  cli: string;
  /** ST-7 follow-up: per-agent CLI home dir. Spawn injects this into the
   *  child env via the adapter's configDirEnv() (CLAUDE_CONFIG_DIR /
   *  GEMINI_HOME / CODEX_HOME) so per-agent sessions / plugins /
   *  settings stay isolated under <MANAGER_HOME>/agents/<id>/cli-home/. */
  cli_home_dir: string;
  /** Per-agent credential extras (e.g. ANTHROPIC_API_KEY for api_key-mode
   *  credentials). Empty / undefined for subscription-mode and unset
   *  agents — those carry auth via files inside cli_home_dir instead. */
  extra_env?: Record<string, string>;
  /** Provider string of the per-agent credential applied at spawn time
   *  (`claude_subscription`, `claude_api_key`, `codex_subscription`, …).
   *  null / undefined when no per-agent credential was set — spawn sites
   *  read this to decide whether to strip operator-inherited auth env vars
   *  (ANTHROPIC_API_KEY etc.) before merging the agent's credential. */
  credential_provider?: string | null;
  credential_id?: string | null;
  /** Per-agent default model (Agent.model). Passed into the adapter build
   *  spec so the spawned subagent / session runs under `--model <id>`.
   *  null/undefined = the CLI's own default (no flag). */
  model?: string | null;
  /** Required explicit runtime strategy and permission policy. */
  runtime_config?: AgentRuntimeConfig | null;
}

// ─── Session manager interfaces ──────────────────────────────────────────
// These thin contracts mirror the duck-typed surface the dispatcher uses.
// Concrete implementations land in ST-2 phase C.

export interface SubagentSpawnArgs {
  onReportEnd?: ReportEnd;
  kind: 'trigger' | 'chat';
  taskText: string;
  rolePrompt: string;
  triggerId?: string;
  chatRequestId?: string;
  ticketId: string;
  agentId: string;
  /** Account role slug the spawn is acting as. When set together with
   *  ticketId, SubagentManager pins it onto the per-spawn mcp-config via
   *  X-AWB-Subagent-Role / X-AWB-Subagent-Ticket-Id headers so server-side
   *  resolveAuthorRole attributes the comment to the single triggered role
   *  instead of the agent's full multi-role set. Empty for chat / non-role
   *  spawns. */
  role?: string;
  /** Server trigger_source that caused this spawn. Sensitive tools can use
   *  the per-session header to distinguish post-Done retrospective reviewer
   *  runs from other reviewer wake-ups on the same ticket. */
  triggerSource?: string;
  /** Internal: server-arbitrated retry attempt for a standalone mention. */
  _silentExitAttempt?: 0 | 1;
  /** Chat room id for one-shot chat spawns. When set, non-MCP adapters
   *  (codex, antigravity) post their collected result to this room via REST
   *  instead of as a ticket comment. */
  roomId?: string;
  /** ticket e6d32e9d marker forwarded from the `chat_room_message` SSE: this
   *  room is an Action / QA / orchestration-step run room where a reply tool
   *  call (report_orchestration_step / send_chat_room_message) is mandatory.
   *  Read by the exit handler's no-reply fallback; plain chat rooms leave it
   *  unset so an agent that legitimately chose silence stays silent. */
  isActionRoom?: boolean;
  /** ST-6: per-event managed-agent runtime context. Optional. */
  agentContext?: AgentExecutionContext;
  /** Resolved account harness from the trigger event (e9c7a896; older
   *  servers: board ⊕ account). Null/absent → spawn exactly as before. */
  harness?: HarnessSpec | null;
  runtimeProfile?: RuntimeProfileSpec | null;
  /** Ticket-level abstract effort preset, resolved server-side and shipped on
   *  the trigger event (`effort_preset`). SEPARATE channel from `harness`; the
   *  spawn site picks the per-CLI slice via selectEffortSlice. Null/absent →
   *  no effort override. */
  effortPreset?: ResolvedEffortPreset | null;
  /** Per-spawn lifetime override for unusually long initialization work. */
  ttlMinutes?: number;
  /** Non-secret env vars from the account environment_config (ticket 354d336b),
   *  injected into the spawned CLI's environment. Applied on every spawn (not
   *  persisted on disk like the cloned repos). Absent → none. */
  envVars?: Record<string, string>;
  /** 내부용 (ticket 61f4dd18): fallback 모델 체인. 최초 spawn 은 비워두고
   *  spawn() 이 harness.model + harness.fallback_models 로 계산한다. 폴백
   *  respawn 에서만 exit 핸들러가 채워 넘긴다 — 재계산을 피하고 시도 인덱스를
   *  이어가기 위함. head=주 모델(null=CLI 기본), 이후=우선순위 순 폴백. */
  _modelChain?: (string | null)[];
  /** 내부용 (ticket 61f4dd18): 이번 spawn 이 사용하는 _modelChain 인덱스.
   *  0=주 모델. 폴백 respawn 마다 1씩 증가. */
  _chainAttempt?: number;
  /** ticket e9d0e8bc: fired ONCE when this spawn's subagent process exits (any
   *  reason — normal, crash, kill). Used to release a run-lifetime folder lock
   *  the dispatcher acquired before provisioning. Invoked even when a kill/reaper
   *  path force-dropped the record, so it must be idempotent on the caller side. */
  onExit?: () => void;
  /** ticket 55d3063f: QA/security run identity, threaded so the one-shot exit
   *  handler can sweep the turn end for orphaned background tasks and finalize a
   *  stranded run as `error` — the one-shot twin of the `run` binding the
   *  persistent chat path carries on ChatDispatchArgs (89716f04). Undefined for
   *  an ordinary chat / non-run spawn. */
  run?: RunSessionBinding;
  /** ticket 970d6692 (review round 2): precomputed circuit-breaker verdict for
   *  THIS logical spawn attempt. Set (including explicit `null`) only by
   *  event-dispatcher.ts's dispatchTrigger→one-shot fallback, where
   *  dispatchTrigger already called CircuitBreaker.shouldBlock() for the same
   *  (agent, ticket, role) key moments earlier and did NOT decline with
   *  `circuit_breaker_open` — meaning the breaker already cleared this
   *  attempt. SubagentManager.spawn() trusts this instead of re-querying,
   *  because a second shouldBlock() call for the SAME attempt would consume
   *  the just-granted half-open probe's `lastProbeAt` stamp and re-block it
   *  (the original bug). `undefined` (the default for every other spawn()
   *  call site — chat one-shots, mention triggers) preserves the original
   *  self-contained check. */
  circuitBreakerDecision?: string | null;
}

export interface SubagentSpawnResult {
  spawned: boolean;
  pid?: number;
  reason?: string;
  /** Secret-free detail for a classified failure reason (e.g. the exact
   *  `mcp_servers.<name>` config key an `invalid_mcp_transport` reason names) —
   *  ticket da4358ee. Absent for reasons that carry no extra detail. */
  detail?: string;
  /** Bare `mcp_servers.<name>` key for an `invalid_mcp_transport` reason
   *  (ticket da4358ee review round 2) — the operator notification must name
   *  THIS key, not assume it's always `awb`. Absent for every other reason. */
  serverKey?: string;
}

export interface SubagentManager {
  stopForRoom?(roomId: string, agentId: string, waitForExit?: boolean): Promise<{ count: number }>;
  canSpawn(): boolean;
  spawn(args: SubagentSpawnArgs): Promise<SubagentSpawnResult>;
}

export interface ChatDispatchArgs {
  onReportEnd?: ReportEnd;
  /** Open an idle process; replay the room context when its first real message arrives. */
  warmup?: boolean;
  roomId: string;
  /** Agent identity that should respond to this message. For self-handling
   *  this is the manager's own agent id; for managed-agent fan-out it is
   *  the matched managed agent's id. Used as part of the chat session key
   *  so multiple agents in the same room get separate persistent CLI
   *  sessions instead of clobbering each other. */
  agentId: string;
  senderId: string;
  senderName: string;
  /** Persisted chat_room_messages.id. Preferred over event timestamps for
   * cross-event idempotency between chat_request and chat_room_message. */
  messageId?: string;
  createdAt: string;
  content: string;
  rolePrompt: string;
  /** Current room title (server SSE `room_name`). Empty string for an
   *  untitled room — the first-turn prompt then asks the subagent to generate
   *  a title and persist it via the set_chat_room_name MCP tool. */
  roomName?: string;
  /** ticket e6d32e9d: server SSE `is_action_room`. True when this room was
   *  minted by an Action dispatch (ChatRoom.action_id set). The first-turn
   *  prompt then tells the subagent to perform the task DIRECTLY instead of
   *  filing an AWB ticket, and skips the auto-title instruction. */
  isActionRoom?: boolean;
  /** ticket 9fd27487: 이번 디스패치가 실제로 프로비저닝된 절대경로 cwd
   *  (`.awb/act/<action8>` 또는 `.awb/chat/<room8>`) — opt-in하지 않은 채팅
   *  account라면 그냥 에이전트의 통상적인 working_dir 루트일 뿐인 `agentContext.cwd`와는
   *  다르다. 프로비저닝이 실행되어 성공했을 때만 값이 설정되므로, 기본값(여기서는
   *  undefined)일 때는 첫 턴 프롬프트의 폴더 경계 블록이 working_dir 루트 자체를
   *  "네게 배정된 작업폴더"라고 잘못 주장하지 않고 그대로 부재 상태를 유지한다. */
  provisionedWorkFolder?: string;
  onProgress?: (stage: string) => void;
  /** ST-6: per-event managed-agent runtime context. When set, the chat
   *  session spawns under this agent's identity (apiKey + cwd + cli) so the
   *  reply is attributed to the right agent and lands in the room they're
   *  a member of. Undefined when the manager itself is the participant. */
  agentContext?: AgentExecutionContext;
  /** ticket 7d8ea7c9: resolved agent > account Claude backend profile for
   *  this chat turn — the chat-path twin of TicketTriggerArgs.runtimeProfile.
   *  Undefined/null when the responder isn't a Claude agent or no profile
   *  resolves; BaseSessionManager then spawns exactly as before (Anthropic
   *  default endpoint, agentContext.model / harness / CLI default). */
  runtimeProfile?: RuntimeProfileSpec | null;
  /** Per-message attachments as projected by the server in the SSE / history
   *  payload. ChatSessionManager fetches the bytes it needs (vision content
   *  blocks for Claude, inline text for text-ish mime) before assembling the
   *  turn. Undefined / empty when the message has no attachments. */
  attachments?: any[];
  /** ticket 89716f04 — set when this chat dispatch carries a QA/security
   *  run_provision hint. ChatSessionManager stamps it on the session so the
   *  one-shot run's turn end is swept for orphaned background tasks. Undefined
   *  for an ordinary chat turn. */
  run?: RunSessionBinding;
  /** ticket e9d0e8bc: fired ONCE when the dispatched session's subagent process
   *  exits (any reason). Used to release a run-lifetime folder lock. Only wired
   *  when this dispatch actually spawns / owns a session (result.dispatched);
   *  a declined dispatch never calls it, so the dispatcher releases on that path
   *  itself. Idempotent on the caller side (kill paths may double-fire). */
  onExit?: () => void;
  /** 실행 승인(docs/orchestration.md "실행 승인") — 서버가 이 방에 `approval_route` 를 실었을 때만.
   *  세션이 `approve` 등급이면 CLI 의 권한 요청을 이 브리지로 AWB 에 올린다. */
  approvalBridge?: ApprovalBridge | null;
}

export interface ChatDispatchResult {
  dispatched: boolean;
  pid?: number;
  firstTurn?: boolean;
  reason?: string;
}

export interface ChatSessionManager {
  stopForRoom?(roomId: string, agentId: string, waitForExit?: boolean): Promise<{ count: number }>;
  dispatch(args: ChatDispatchArgs): Promise<ChatDispatchResult>;
  recordRoomMessage(payload: any): void;
}

export interface ColumnPrompt {
  name?: string;
  content?: string;
  /** Board-less servers: `builtin:ticket-work-order` (the single-agent work order). */
  template_id?: string;
}

export interface TicketTriggerArgs {
  ticketId: string;
  role: string;
  triggerId: string;
  agentId: string;
  rolePrompt: string;
  ticketPrompt: string;
  columnPrompt: ColumnPrompt | null;
  ticket: any;
  forceRespawn: boolean;
  triggerSource?: string;
  /** ST-6: per-event managed-agent runtime context. Optional. */
  agentContext?: AgentExecutionContext;
  /** Per-account cap (older servers: per-board) for distinct active tickets per agent. Server's
   *  TriggerLoopService already enforces this; the manager keeps a
   *  defensive drop in case two triggers raced past the server gate
   *  before the first set_current_task arrived. Defaults to 1 when the
   *  server didn't include it (older server). */
  maxConcurrentTicketsPerAgent?: number;
  /** Resolved account harness from the trigger event (e9c7a896; older
   *  servers: board ⊕ account). Applied at SESSION CREATION only — a live session's CLI flags are
   *  fixed at spawn; follow-up turns into an existing pid keep the
   *  harness the session was born with. Null/absent → spawn as before. */
  harness?: HarnessSpec | null;
  runtimeProfile?: RuntimeProfileSpec | null;
  /** Ticket-level abstract effort preset (`effort_preset`). Like harness it is
   *  applied at SESSION CREATION only — a live session's `--effort` flag is
   *  fixed at spawn. Null/absent → no effort override. */
  effortPreset?: ResolvedEffortPreset | null;
  /** Non-secret env vars from the account environment_config (ticket 354d336b),
   *  injected into the spawned CLI's environment at SESSION CREATION. A live
   *  session keeps the env it was born with. Absent → none. */
  envVars?: Record<string, string>;
  /** Manager-owned worktree policy appended to every initial and follow-up
   * ticket turn. Unlike repository files, this is present even for a newly
   * created empty checkout. */
  worktreeInstructions?: string;
  /** ticket 3d180f85: handleTrigger already reserved this (ticket, role, agent)
   *  key in the authoritative `_inflight` map for the whole provision→spawn
   *  window (via tryReserveDispatch). When true, dispatchTrigger must NOT
   *  re-drop on its own `_inflight.has` self-check, nor set/delete `_inflight`
   *  itself — the dispatcher owns that reservation's lifecycle. Absent/false →
   *  legacy behavior (dispatchTrigger manages its own spawn-window reservation). */
  dispatchReserved?: boolean;
}

/** Outcome of `TicketSessionManager.tryReserveDispatch` (ticket 3d180f85). */
export interface DispatchReservation {
  /** false → a fresh spawn for this exact key is already in flight (provisioning
   *  or spawning); the caller suppresses the twin. true → proceed. */
  acquired: boolean;
  /** true → a live session already exists for the key (no reservation placed;
   *  the dispatch will reuse it as a follow-up turn). false → the provisioning→
   *  spawn reservation was just placed and the caller MUST release it. */
  live: boolean;
  /** Refused reservation has an OS-confirmed live process; distinct from provisioning. */
  holderAlive?: boolean;
  /** 좀비 예약을 강제 회수하고 이 dispatch 가 새 예약을 잡았다는 신호
   *  (ticket 7c3ba9cf). 'stale' = TTL(`INFLIGHT_RESERVATION_STALE_MS`) 초과
   *  예약을 evict, 'safety_valve' = TTL 미도달이나 연속 억제가 임계에 도달해
   *  강제 해제, 'dead_pid' = pid 부착된 예약의 소유 프로세스가 OS 레벨에서
   *  이미 종료됨을 확인해 즉시 회수(ticket e90294e7 round 3). dispatcher 는
   *  이때 티켓에 경고를 남긴다. 정상 취득이면 undefined. */
  evicted?: 'stale' | 'safety_valve' | 'dead_pid';
  /** generation nonce (ticket 26a92722). 예약이 실제로 배치된 경우(acquired &&
   *  !live)에만 채워진다. dispatcher 는 이 값을 finally 의 releaseDispatch 에
   *  그대로 넘겨, 이 예약이 이후 evict 되고 슬롯이 재예약된 뒤 지연 도착한
   *  release 가 새 예약을 지우지 못하도록 CAS 를 성립시킨다. */
  nonce?: string;
}

export interface TicketDispatchResult {
  dispatched: boolean;
  pid?: number;
  firstTurn?: boolean;
  reason?: string;
}

export interface TicketSessionManager {
  dispatchTrigger(args: TicketTriggerArgs): Promise<TicketDispatchResult>;
  /** ticket 3d180f85 — authoritative provision-spanning single-flight. Reserve
   *  the (ticket, role, agent) key in the SAME `_inflight` registry the spawn
   *  consults, BEFORE provisioning, so a concurrent supervisor re-send during a
   *  provisioning stall is suppressed instead of twin-spawning. Optional so a
   *  minimal/legacy TicketSessionManager (or a test fake) that omits it makes
   *  the dispatcher fall back to a process-local slot. */
  tryReserveDispatch?(ticketId: string, role: string, agentId: string): DispatchReservation;
  /** Release a reservation placed by tryReserveDispatch (live===false). Idempotent.
   *  `nonce` (ticket 26a92722): tryReserveDispatch 가 반환한 값을 그대로 넘기면
   *  현재 예약의 nonce 와 일치할 때만 삭제하는 CAS 가 적용된다 — evict 된 좀비
   *  홀더의 지연 release 가 새 예약을 지우는 no-op 이 되도록. */
  releaseDispatch?(ticketId: string, role: string, agentId: string, nonce?: string): void;
  /** ticket e90294e7 round 3 — promote a provisioning reservation to a
   *  pid-verified one once a caller's spawn() resolves with a real OS pid, so
   *  tryReserveDispatch's zombie recovery trusts an OS-level liveness probe
   *  instead of the provisioning-window TTL/safety-valve for the remainder of
   *  that process's lifetime. Nonce-CAS guarded like releaseDispatch. Optional
   *  so a minimal/legacy contract (or test fake) that omits it just keeps
   *  today's TTL-only behavior. */
  attachDispatchPid?(ticketId: string, role: string, agentId: string, nonce: string | undefined, pid: number): void;
  /** targetAgentId — comment_mention 이벤트의 수신 agent(per-agent 스코프).
   *  식별되면 그 agent 의 세션에만 주입하고, 라이브 세션이 없으면 false 를
   *  반환해 one-shot 스폰 경로를 살린다(멘션 swallow/오배달 방지, T7 리뷰 #3). */
  forwardCommentMention(ticketId: string, mention: any, targetAgentId?: string): boolean;
  forwardBoardUpdate(ticketId: string, ev: any): boolean;
  /** Read-only peek — true when (ticketId, role, agentId) already owns a LIVE
   *  session OR an in-flight provisioning reservation (ticket e90294e7).
   *  `forwardCommentMention` only sees sessions that finished spawning, so it
   *  misses a column-move trigger for the SAME (ticket, role, agent) seat that
   *  is still provisioning (worktree checkout / rebase). `handleCommentMention`
   *  consults this right before its one-shot spawn fallback so a role-shortcut
   *  mention doesn't race a second, independent session into that seat. Does
   *  NOT reserve anything — the caller only needs to know whether to skip its
   *  own spawn. Optional so a minimal/legacy contract (or test fake) that omits
   *  it just keeps today's behavior (never suppresses on this check).*/
  hasInflightOrLiveDispatch?(ticketId: string, role: string, agentId: string): boolean;
}

/** Which registry backs a claimed dispatch seat — the REAL
 *  TicketSessionManager `_inflight` map (persistent ticket sessions on) or the
 *  process-local InflightDispatchTracker fallback slot (sessions off).
 *  Mirrors the branch handleTrigger's own `canAuthoritative` already makes. */
export type DispatchSeatKind = 'authoritative' | 'fallback';

/** A claimed (ticket, role, agent) dispatch seat (ticket 77b28217 — common
 *  factory for handleTrigger's `triggerSeat` and handleCommentMention's
 *  `mentionSeat`, which independently hand-rolled this same contract and let
 *  the same twin-dispatch bug recur across four tickets: 13160d20 → fdf6714e
 *  → f0d1da19 → 6de97a41. Ticket 8c15e7f7's `SEAT_CELLS` parity table
 *  (dispatch-inflight-guard.test.mjs Part I) is the safety net this factory is
 *  built to keep green). Held for the spawned one-shot's FULL lifetime via
 *  `SubagentSpawnArgs.onExit`, not just until `spawn()` resolves a pid. */
export interface DispatchSeat {
  /** Set by the caller once ownership hands off to the spawned process's
   *  `onExit` hook, so the caller's own provisioning-window `finally` no
   *  longer releases out from under the still-running one-shot. */
  transferred: boolean;
  /** Release the underlying reservation. Idempotent; CAS-guarded by `nonce`
   *  on the backing registry (a stale-generation release is a no-op). */
  release: () => void;
  /** Promote the provisioning-window reservation to a pid-verified one, so
   *  the backing registry's zombie recovery trusts OS-level liveness over its
   *  TTL/safety-valve for the rest of the one-shot's lifetime. */
  promote: (pid: number) => void;
}

export interface CreateDispatchSeatArgs {
  kind: DispatchSeatKind;
  ticketId: string;
  role: string;
  agentId: string;
  nonce?: string;
  /** Consulted only when kind==='authoritative'. */
  tsm?: TicketSessionManager | null;
  /** Consulted only when kind==='fallback'. */
  inflightDispatch: InflightDispatchTracker;
  /** The InflightDispatchTracker.key(...) this seat was reserved under.
   *  Required when kind==='fallback'. */
  inflightKey?: string | null;
  /** Extra step run AFTER the core release — e.g. the shared
   *  #replaySuppressedDispatch, which replays a single trigger suppressed during
   *  the hold: a force-respawn (ticket f0d1da19) or a column-workflow trigger
   *  swallowed by a mention seat (ticket c249a47e). Shared with
   *  handleCommentMention's mentionSeat since ticket 3b8f24ec. */
  onReleased?: () => void;
}

/** Build a `{transferred, release, promote}` seat handle over whichever
 *  registry backs this dispatch. Pure registry dispatch: callers still decide
 *  WHEN to construct one (only on a freshly-placed reservation, never a live-
 *  session reuse) and wire `release`/`promote` into
 *  `SubagentSpawnArgs.onExit` / the spawn-success branch themselves — this
 *  factory only unifies the authoritative-vs-fallback branching both call
 *  sites previously duplicated. */
export function createDispatchSeat(args: CreateDispatchSeatArgs): DispatchSeat {
  return {
    transferred: false,
    release: () => {
      if (args.kind === 'authoritative') {
        args.tsm?.releaseDispatch?.(args.ticketId, args.role, args.agentId, args.nonce);
      } else {
        args.inflightDispatch.releaseFallback(args.inflightKey!, args.nonce);
      }
      args.onReleased?.();
    },
    promote: (pid: number) => {
      if (args.kind === 'authoritative') {
        args.tsm?.attachDispatchPid?.(args.ticketId, args.role, args.agentId, args.nonce, pid);
      } else {
        args.inflightDispatch.attachDispatchPid(args.inflightKey!, args.nonce, pid);
      }
    },
  };
}

export interface FsBrowserResult {
  ok: boolean;
  error?: string;
  code?: string;
  [key: string]: any;
}

export interface FsBrowser {
  handle(args: {
    op: string;
    path: string;
    offset?: number;
    limit?: number;
    name?: string;
  }): Promise<FsBrowserResult>;
}

export interface PromptComposer {
  composeTriggerPrompt(
    ticket: any,
    rolePrompt: string,
    ticketPrompt: string,
    ticketId: string,
    columnPrompt: ColumnPrompt | null,
    extraInstructions?: string | null,
  ): string;
  composeChatPrompt(
    rolePrompt: string,
    history: any[],
    newMessage: string,
    roomId?: string,
    usesNativeMcp?: ChatReplyMode,
    workFolder?: string,
  ): string;
  composeChatRoomPrompt(
    roomId: string,
    history: any[],
    msg: { content: string; sender_name: string; sender_id: string },
    attachments?: any[],
    usesNativeMcp?: ChatReplyMode,
    historyAttachments?: Map<any, any[]>,
    roomName?: string,
    isActionRoom?: boolean,
    workFolder?: string,
    ordinaryWork?: OrdinaryWorkCandidates | OrdinaryWorkBoardCandidate[] | null,
  ): string;
  composeCommentMentionPrompt(
    ticket: any,
    rolePrompt: string,
    mention: any,
    ticketId: string,
  ): string;
}

export interface AgentManagerCommandSink {
  handle(raw: string): Promise<void>;
  /** The routine spawn_agent runs (agent-manager-commands.ts) — the dispatcher
   *  prepares a runtime it has no context for through it, never on its own. */
  materializeRuntimeIdentity?(input: RuntimeIdentityInput): Promise<unknown>;
}

/**
 * A runtime selected a credential this host could not apply. The event is not
 * run at all — running it on the operator's login (or the manager's own
 * identity) instead would hide the failure behind a different account.
 */
export class RuntimeContextRefusedError extends Error {
  constructor(readonly key: string, readonly credentialId: string, readonly detail: string) {
    super(`runtime ${key} refused: credential ${credentialId.slice(0, 8)} could not be applied — ${detail}`);
    this.name = 'RuntimeContextRefusedError';
  }
}

export interface EventDispatcherDeps {
  subagentManager?: SubagentManager | null;
  chatSessionManager?: ChatSessionManager | null;
  ticketSessionManager?: TicketSessionManager | null;
  /** Process-lifetime CLI override. undefined inherits the event snapshot;
   * null explicitly disables runtimes. Never persists to the server. */
  /** @deprecated Host profiles do not apply to dispatched work. */
  runtimeProfileOverride?: RuntimeProfileSpec | null;
  // Agent Session(CLI 직접 세션) 러너 — `agent_session_request` SSE 를 처리한다.
  // 선택적이라 러너 없는 하네스/테스트는 그 이벤트를 조용히 버린다.
  agentSessionRunner?: AgentSessionRunner | null;
  // Terminal(Runtime Host 셸) 러너 — `terminal_request` SSE 를 처리한다. 같은 이유로 선택적이다.
  terminalRunner?: TerminalRunner | null;
  // CLI Memory 러너 — `cli_memory_request` SSE 를 처리한다(docs/cli-memory.md). 같은 이유로 선택적이다.
  memoryRunner?: MemoryRunner | null;
  fsBrowser?: FsBrowser | null;
  prompts?: PromptComposer | null;
  // ST-5b — handler for agent_manager_command SSE events. Optional so the
  // dispatcher stays usable in pre-ST-5b harnesses (and tests that don't
  // care about manager control commands).
  agentManagerCommandHandler?: AgentManagerCommandSink | null;
  // ST-6 — managed-agent runtime context registry. When set, events
  // targeted at managed agents owned by this manager dispatch with the
  // managed agent's apiKey + cwd + mcp-config (instead of the manager's
  // defaults).
  managedAgentContexts?: ManagedAgentContextRegistry | null;
  // Required ticket checkout manager. Missing provisioning is fail-closed.
  worktreeManager?: WorktreeManager | null;
  // ticket 3d180f85 — shared provision-spanning single-flight coordinator.
  // Injected as a singleton (like circuitBreaker) so main.ts can read its
  // suppression-reason metric for the instance heartbeat. Omitted → the
  // dispatcher makes its own (fine for tests that don't inspect the metric).
  inflightDispatchTracker?: InflightDispatchTracker | null;
  // ticket d34075b5 — cumulative per-reason dispatch-BLOCK counter. Injected as a
  // singleton so main.ts can surface it on the instance heartbeat
  // (`dispatch_block_counts`), mirroring inflightDispatchTracker. Omitted → the
  // dispatcher makes its own (fine for tests that don't inspect the metric).
  dispatchBlockTracker?: DispatchBlockTracker | null;
  // ticket d34075b5 — on-demand warm-pool lease reclaim. Invoked the instant a
  // shared-mode dispatch hits `pool_exhausted` so a leaked lease is reclaimed
  // immediately (accelerated reconciliation) instead of waiting up to the periodic
  // reconcile tick + a lucky server re-push. Returns the number of leases
  // reclaimed. Wired in main.ts to reconcilePoolLeasesAll; omitted in tests /
  // per_ticket-only setups → the fast-path degrades to the legacy abort.
  poolReclaimTrigger?: (() => Promise<number>) | null;
  // ticket d34075b5 review follow-up — injectable timer surface for the
  // manager-owned pool_exhausted retry queue, so the integration harness drives the
  // backoff deterministically. Omitted → real unref'd setTimeout/clearTimeout.
  poolRetryScheduler?: RetryScheduler | null;
  // ticket d34075b5 review follow-up — attempt bound for the pool_exhausted retry
  // queue before it gives up and pends for the operator. Omitted → production
  // default (8, ≈22.5 min of backoff spanning the 20-min reclaim grace). Tests
  // shrink it for a fast give-up assertion.
  poolRetryMaxAttempts?: number | null;
  // ticket 467f714a — durable harness session-limit defer store. Injected as a
  // singleton so main.ts constructs it with the persistence path (and boot
  // rehydrate) and wires the exit-side recorder into it. Omitted → the dispatcher
  // makes an in-memory-only one (fine for tests that inject their own or don't
  // exercise the defer path).
  sessionLimitDeferStore?: SessionLimitDeferStore | null;
  /** ACP runtime owner. Hermes events never fall back to CLI managers. */
  runtimeSupervisor?: RuntimeSupervisor | null;
}

export class EventDispatcher {
  private readonly chatOperations = new Map<string, Promise<void>>();
  #config: AwbConfig;
  #subagentManager: SubagentManager | null;
  #chatSessionManager: ChatSessionManager | null;
  #ticketSessionManager: TicketSessionManager | null;
  #fsBrowser: FsBrowser | null;
  #prompts: PromptComposer | null;
  #agentManagerCommandHandler: AgentManagerCommandSink | null;
  #managedAgentContexts: ManagedAgentContextRegistry | null;
  #worktreeManager: WorktreeManager | null;
  #runtimeSupervisor: RuntimeSupervisor | null;
  #agentSessionRunner: AgentSessionRunner | null;
  #terminalRunner: TerminalRunner | null;
  #memoryRunner: MemoryRunner | null;
  // ticket a3047a86: per-ticket de-dup for dispatch-preflight blocker comments
  // (broken worktree / missing push credential). The abort already suppresses
  // the spawn; this keeps the SAME blocker from re-posting a ticket comment on
  // every re-trigger, while a different blocker or a post-recovery failure still
  // posts once. Singleton dispatcher → one tracker covers all this manager's
  // tickets; cleared on a fully-green preflight.
  readonly #dispatchBlockers = new DispatchBlockerTracker();
  // ticket feaa7ab0: per-(ticket,role) suppressor for the supervisor
  // re-dispatch storm. Once a ticket-role aborts preflight for a durable
  // blocker (broken/foreign worktree, missing push credential), supervisor-
  // sourced re-triggers for the SAME ticket-role are DROPPED before
  // re-provisioning (within a cooldown), while human/state-changed triggers
  // always pass and a green preflight re-arms it. This is what actually stops
  // the repeated spawn/provision churn; the abort alone only skips the spawn.
  readonly #spawnSuppressor = new RoleSpawnSuppressor();
  // ticket 3d180f85: provision-spanning single-flight coordinator. handleTrigger
  // reserves the (ticket, role, agent) key in the AUTHORITATIVE
  // TicketSessionManager._inflight registry (via tryReserveDispatch) BEFORE
  // worktree provisioning and releases it after the spawn outcome, so a
  // concurrent supervisor re-send during a provisioning stall is suppressed
  // instead of twin-spawning past the spawn-window guards. This tracker owns the
  // process-local fallback slot (persistent sessions off), the suppression-reason
  // metric surfaced on the instance heartbeat, and the suppressed-force-respawn
  // intent replayed once on release.
  readonly #inflightDispatch: InflightDispatchTracker;
  /** Per-reason dispatch-suppression counts for the instance-heartbeat metric
   *  (ticket 3d180f85, mirrors circuitBreaker → open_breaker_count). Empty when
   *  nothing has been suppressed. */
  dispatchSuppressionCounts(): Record<string, number> {
    return this.#inflightDispatch.suppressionCounts();
  }
  // ticket d34075b5: cumulative per-reason dispatch-BLOCK counter (worktree /
  // push-credential preflight aborts, incl. shared-pool `pool_exhausted`). A
  // singleton injected from main.ts so its counts ride the instance heartbeat as
  // `dispatch_block_counts` — the durable, server-visible signal that a dispatch
  // was dropped. Own instance for tests that don't inject one.
  readonly #dispatchBlockTracker: DispatchBlockTracker;
  // ticket d34075b5: on-demand warm-pool lease reclaim, invoked when a shared-mode
  // dispatch hits `pool_exhausted` (accelerated reconciliation). null when unwired.
  readonly #poolReclaimTrigger: (() => Promise<number>) | null;
  /** Per-reason dispatch-BLOCK counts for the instance-heartbeat metric (ticket
   *  d34075b5, mirrors dispatchSuppressionCounts). Empty when nothing has been
   *  blocked. */
  dispatchBlockCounts(): Record<string, number> {
    return this.#dispatchBlockTracker.counts();
  }
  // ticket d34075b5 review follow-up: manager-owned bounded-backoff retry queue for
  // shared warm-pool `pool_exhausted` dispatches. A dispatch that can't provision a
  // pool slot (and whose on-demand reclaim freed nothing) is queued here and
  // re-driven autonomously — no lucky server re-push required. Constructed in the
  // ctor so its callbacks can close over `this` (handleTrigger / config).
  readonly #poolRetry: PendingDispatchRetry;
  /** A slot is known to have freed — re-drive every queued pool_exhausted retry now
   *  (ticket d34075b5). Called by the terminal/archive cleanup and by main.ts's
   *  periodic/boot reconcile (via EventStream) when a lease is reclaimed. */
  wakePoolRetries(reason: string): void {
    this.#poolRetry.wake(reason);
  }
  /** Queued pool_exhausted retry count — test / observability. */
  pendingPoolRetryCount(): number {
    return this.#poolRetry.size();
  }
  // ticket 467f714a: durable harness session-limit defer store. A session-limit
  // exit (`You've hit your session limit · resets …`) opens a per-agent defer
  // WINDOW here; handleTrigger then coalesces every re-dispatch in the window into
  // a single pending intent (no spawn, no twin) and replays each exactly once at
  // the reset instant. Owned so its resume callback can close over handleTrigger;
  // main.ts injects the persisted instance so the window survives a restart.
  readonly #sessionDefer: SessionLimitDeferStore;
  /** ticket 467f714a blocker #1 — the freshest trigger `raw` this manager
   *  dispatched per (ticket, role, agent) key, captured in handleTrigger. When a
   *  session dies of a harness session limit, `recordHarnessSessionLimit` looks
   *  up the dead task's key here and SEEDS a durable pending intent from that raw,
   *  so the original work replays at reset even if NO further supervisor/mention
   *  trigger arrives in the window. Bounded: consumed on seed, evicted when the
   *  ticket leaves the flow (moved/archived), and hard-capped (FIFO) as a backstop.
   *  In-memory only — the seed lands as a DURABLE intent in #sessionDefer, so this
   *  need only survive dispatch→exit within one lifetime. */
  readonly #inflightTriggerRaw = new Map<string, string>();
  static readonly #INFLIGHT_RAW_CAP = 512;
  /** terminal Git 정리의 단일 실행 가드(ticket 62407d4e) — 티켓당 실행 중인 정리와,
   *  `(ticketId, terminal_entered_at)` 로 키잉한 완료 기록. 자세한 근거는
   *  `#cleanupTerminalTicketWorktrees` 주석 참고. */
  readonly #terminalCleanupInFlight = new Map<string, Promise<void>>();
  readonly #terminalCleanupDone = new Set<string>();
  /** Remember the raw of a trigger we are about to dispatch (blocker #1). FIFO-
   *  capped so a long-lived manager can't grow it unbounded from keys that never
   *  hit a session limit. */
  #rememberTriggerRaw(key: string, raw: string): void {
    this.#inflightTriggerRaw.delete(key); // re-insert to move to newest (FIFO)
    this.#inflightTriggerRaw.set(key, raw);
    while (this.#inflightTriggerRaw.size > EventDispatcher.#INFLIGHT_RAW_CAP) {
      const oldest = this.#inflightTriggerRaw.keys().next().value;
      if (oldest === undefined) break;
      this.#inflightTriggerRaw.delete(oldest);
    }
  }
  /** Evict every remembered trigger raw for a ticket (blocker #1) — the ticket
   *  left the active flow (moved/archived), so a late session-limit death must
   *  not seed a stale re-drive. Keys are `${ticketId}:${role}:${agentId}`. */
  #forgetTriggerRawForTicket(ticketId: string): void {
    if (!ticketId) return;
    const prefix = `${ticketId}:`;
    for (const key of [...this.#inflightTriggerRaw.keys()]) {
      if (key.startsWith(prefix)) this.#inflightTriggerRaw.delete(key);
    }
  }
  /** Record a recognized harness session-limit exit — open/extend the agent's
   *  defer window AND seed the dead task itself as a durable pending intent
   *  (ticket 467f714a blocker #1), so it replays exactly once at reset even with
   *  no later trigger. Called by the ticket-session / one-shot exit handlers
   *  (wired through EventStream). `deferUntilMs` is already resolved (parsed reset,
   *  or a conservative default) by the caller. `ticketId`/`role` identify the dead
   *  task (present for ticket triggers; a one-shot mention death omits a usable
   *  role). Returns whether a fresh window opened. */
  recordHarnessSessionLimit(info: {
    agentId: string;
    ticketId?: string;
    role?: string;
    deferUntilMs: number;
    reason?: string;
    resetLabel?: string;
  }): { opened: boolean } {
    const res = this.#sessionDefer.recordSessionLimit(info.agentId, {
      deferUntilMs: info.deferUntilMs,
      reason: info.reason,
      resetLabel: info.resetLabel,
    });
    if (res.opened) {
      log(
        `[dispatch] harness session-limit defer opened agent=${info.agentId.slice(0, 8)} ` +
          `until=${new Date(info.deferUntilMs).toISOString()} label="${info.resetLabel ?? ''}" ` +
          `— supervisor/mention re-dispatch deferred until reset`,
      );
    }
    // blocker #1: seed the failed original task as a durable intent from the raw
    // we captured when we dispatched it, so a reset with NO intervening trigger
    // still replays it exactly once. Consume the raw (the durable intent now owns
    // the re-drive). Skipped when there is no usable ticket key or captured raw
    // (e.g. a one-shot mention death) — the mention/trigger coalesce paths and the
    // server supervisor's own re-push cover those.
    if (info.ticketId) {
      const key = InflightDispatchTracker.key(info.ticketId, info.role || '', info.agentId);
      const raw = this.#inflightTriggerRaw.get(key);
      if (raw) {
        const { created } = this.#sessionDefer.addPendingIntent(
          info.agentId,
          { ticketId: info.ticketId, role: info.role || '', agentId: info.agentId },
          raw,
          { kind: 'trigger' },
        );
        this.#inflightTriggerRaw.delete(key);
        if (created) {
          log(
            `[dispatch] harness session-limit seeded dead task as pending intent ` +
              `ticket=${info.ticketId.slice(0, 8)} role=${info.role || '_'} agent=${info.agentId.slice(0, 8)}`,
          );
          this.#postDeferAuditComment(info.ticketId, info.resetLabel ?? '');
        }
      }
    }
    return res;
  }
  /** Current session-limit defer state for an agent — test / observability. */
  sessionDeferState(agentId: string): ReturnType<SessionLimitDeferStore['deferState']> {
    return this.#sessionDefer.deferState(agentId);
  }
  /** Count of coalesced pending resume intents (all agents, or one) — test /
   *  observability. */
  pendingSessionDeferCount(agentId?: string): number {
    return this.#sessionDefer.pendingIntentCount(agentId);
  }
  /** Post the ONE audit-visible defer comment for a newly-deferred ticket-role
   *  (ticket 467f714a — the "audit-visible defer 사유" completion criterion).
   *  Fired exactly once per intent creation across all three sources (exit-time
   *  seed, supervisor trigger, comment mention); repeats coalesce silently. Plain
   *  note (no @mention) so it never re-triggers an agent. Fire-and-forget — a
   *  failed POST must never affect dispatch. */
  #postDeferAuditComment(ticketId: string, resetLabel: string): void {
    if (!ticketId) return;
    fireAndForgetTool(this.#config, 'add_comment', {
      ticket_id: ticketId,
      content:
        '⏸️ **Harness 세션 한도로 재디스패치 유예** — 이 agent 의 CLI 세션 한도가 소진되어 ' +
        '(`session limit`) 재설정 시각까지 이 (ticket, role) 의 dispatch 를 spawn 하지 않고 ' +
        '단일 pending intent 로 합쳤습니다. supervisor/mention 재트리거는 세션을 새로 만들지 ' +
        '않으며, 재설정 후 **정확히 1회** 재개됩니다' +
        (resetLabel ? ` (reset: ${resetLabel})` : '') +
        '. (ticket 467f714a)',
      // 순수 자동 알림은 auto_notice:true 로 activity-log actor_id 를 'system' 으로
      // 남긴다. TicketDispatchService.onComment 는 이를 실제 작업 진전으로
      // 세지 않으므로 supervisor 재시도 카운트를 초기화하지 않는다.
      // 코멘트 본문의 author 표시는 그대로 유지한다.
      metadata: { auto_notice: true },
    });
  }
  // ticket e9d0e8bc: folder-keyed run-lifetime lock. One per manager process
  // (this dispatcher is a singleton), so it serializes same-scenario QA/security
  // runs across the whole provision→execute window. Keyed by the absolute run
  // folder; different scenarios never contend.
  readonly #runExecLock = new FolderMutex();

  constructor(config: AwbConfig, deps: EventDispatcherDeps = {}) {
    this.#config = config;
    this.#subagentManager = deps.subagentManager ?? null;
    this.#chatSessionManager = deps.chatSessionManager ?? null;
    this.#ticketSessionManager = deps.ticketSessionManager ?? null;
    this.#fsBrowser = deps.fsBrowser ?? null;
    this.#prompts = deps.prompts ?? null;
    this.#agentManagerCommandHandler = deps.agentManagerCommandHandler ?? null;
    this.#managedAgentContexts = deps.managedAgentContexts ?? null;
    this.#worktreeManager = deps.worktreeManager ?? null;
    this.#runtimeSupervisor = deps.runtimeSupervisor ?? null;
    this.#agentSessionRunner = deps.agentSessionRunner ?? null;
    this.#terminalRunner = deps.terminalRunner ?? null;
    this.#memoryRunner = deps.memoryRunner ?? null;
    this.#inflightDispatch = deps.inflightDispatchTracker ?? new InflightDispatchTracker();
    this.#dispatchBlockTracker = deps.dispatchBlockTracker ?? new DispatchBlockTracker();
    this.#poolReclaimTrigger = deps.poolReclaimTrigger ?? null;
    // ticket d34075b5 review follow-up: the pool_exhausted retry queue replays via
    // handleTrigger (the same idempotent unit the force_respawn replay uses), pends
    // for the operator on give-up, and pre-checks ticket eligibility so a pended /
    // terminal ticket's queued retry is dropped before it fires.
    this.#poolRetry = new PendingDispatchRetry({
      onRetry: (raw) => this.#replayWork('agent_trigger', raw),
      onGiveUp: (entry) => this.#pendExhaustedPoolRetry(entry),
      verify: (entry) => this.#isPoolRetryEligible(entry),
      scheduler: deps.poolRetryScheduler ?? undefined,
      maxAttempts: deps.poolRetryMaxAttempts ?? undefined,
      log,
    });
    // ticket 467f714a: the session-limit defer store replays each pending intent
    // through handleTrigger at the reset instant (the same idempotent unit the
    // pool retry + force_respawn replay use — so the twin reservation re-engages).
    // main.ts injects the persisted, disk-backed instance; a bare dispatcher makes
    // an in-memory one. Either way we (re-)wire the resume + rehydrate here.
    this.#sessionDefer = deps.sessionLimitDeferStore ?? new SessionLimitDeferStore();
    // Route each replayed intent by kind: a trigger re-drives the ticket-role via
    // handleTrigger (re-acquiring the twin reservation — the process-local dedupe);
    // a coalesced mention is re-delivered via handleCommentMention. For triggers we
    // forward the spawned pid back to the store via `onSpawned` (blocker #3): the
    // store persists it on the `dispatching` intent so a crash between spawn and ack
    // leaves a reapable survivor handle that the next boot terminates before
    // re-driving — the durable exactly-once the process-local reservation can't give
    // across a restart. A mention has no durable session to reap, so it passes none.
    this.#sessionDefer.setResumeHandler((intent, onSpawned) =>
      this.#replayWork(intent.kind === 'mention' ? 'comment_mention' : 'agent_trigger', intent.raw,
        { onDispatched: (pid) => onSpawned(pid) }),
    );
    this.#sessionDefer.load();
  }

  /**
   * ticket 9f26f091: rewrite a managed agent's execution-context cwd to a
   * dedicated per-(ticket,role) git worktree before a trigger spawn. The
   * worktree dir is deterministic, so a fresh spawn after an idle-reap / unpend
   * reattaches to the SAME tree (branch + uncommitted work intact) — the
   * follow-up reuse path doesn't re-spawn, so it stays in the worktree the live
   * child already holds. Mutates the passed context object in place (it is a
   * fresh literal from #resolveAgentContext, never the registry record).
   */
  async #applyWorktreeCwd(
    agentContext: AgentExecutionContext | undefined,
    ticketId: string | undefined,
    role: string | undefined,
    mode: WorktreeMode | undefined,
    poolSize: number | undefined,
    bootstrapRepo: { resourceId?: string; url: string; branch?: string; credential?: { username?: string; token: string } | null; clonePolicy?: CloneWirePolicy | null; mainCloneDir?: string | null } | null,
  ): Promise<{ ok: boolean; reason?: string; blockerKind?: string; detail?: string; path?: string; coldSharedWorktree?: boolean; repositoryContext?: TicketRepositoryContext; recoveryInstructions?: string }> {
    const requiredError = validateWorktreeProvisioningInputs({
      mode,
      hasAgentContext: Boolean(agentContext),
      hasManager: Boolean(this.#worktreeManager),
      ticketId,
      role,
      repositoryResourceId: bootstrapRepo?.resourceId,
    });
    if (requiredError) return { ok: false, reason: requiredError, blockerKind: `worktree:${requiredError}` };
    if (!agentContext || !this.#worktreeManager || !ticketId || !role) return { ok: true };
    try {
      // worktree 규약 ②: the manager fixes the root at `<working_dir>/.awb/wt`
      // (or `<main_clone_dir>/.awb/wt` for a project with a main clone folder on
      // this host) internally, so no worktreesRoot is passed. mode is what the
      // server flattened onto the trigger (board-less: always per_ticket; older
      // board servers may send shared). poolSize (규약 ⑥, shared mode only) = the
      // concurrency the server also flattened on — N = max_concurrent_tickets_per_agent.
      // Clone / fetch / `worktree add` run LFS smudge — give them the account's
      // exposed git hosts (a repo's .lfsconfig may point at one).
      const gitEnv = await agentGitEnvFor(this.#config, agentContext.account_id, `[worktree] ticket=${ticketId.slice(0, 8)}`);
      const worktreeManager = this.#worktreeManager;
      const res = await withGitHostEnv(gitEnv, () => worktreeManager.resolveCwd({
        baseWorkingDir: agentContext.cwd,
        ticketId,
        role,
        mode,
        poolSize,
        bootstrapRepo,
      }));
      if (res.isWorktree) {
        log(
          `[worktree] ticket=${ticketId.slice(0, 8)} role=${role} agent=${agentContext.agent_id.slice(0, 8)} mode=${res.mode ?? mode ?? 'per_ticket'} cwd=${res.cwd}${res.reused ? ' (reused)' : ' (new)'}`,
        );
        // ticket feaa7ab0: a successful `git worktree add` is NOT proof the cwd
        // is a usable checkout of the EXPECTED repo. Verify (is-inside-work-tree
        // + HEAD resolves + origin matches) before handing it to a spawn, so an
        // empty/half-written/foreign checkout aborts here instead of burning a
        // CLI session and triggering a re-dispatch storm.
        const checkout = await this.#worktreeManager.verifyCheckout(res.cwd, bootstrapRepo?.url);
        if (!checkout.ok) {
          const reason = checkout.reason || 'invalid_checkout';
          // Report WHICH checkout path failed (completion criterion #5). The cwd
          // is credential-free, but reduce it to the working_dir-relative managed
          // form (`.awb/wt/…`) when possible so we never echo an absolute host
          // layout into the ticket comment/activity.
          const path = managedWorktreePath(agentContext.cwd, res.cwd);
          log(
            `[worktree] checkout verification failed for ticket=${ticketId.slice(0, 8)} role=${role}: ${reason}${checkout.detail ? ` (${checkout.detail})` : ''} path=${path}`,
          );
          return { ok: false, reason, blockerKind: `worktree:${reason}`, detail: checkout.detail, path };
        }
        agentContext.cwd = res.cwd;
        return {
          ok: true,
          coldSharedWorktree: res.mode === 'shared' && res.reused === false,
          repositoryContext: res.repositoryContext,
        };
      }
      const gate = classifyWorktreeOutcome(res);
      if (gate.blocked) {
        log(
          `[worktree] isolation provisioning failed for ticket=${ticketId.slice(0, 8)} role=${role}: ${gate.reason}`,
        );
        if (isSafeTicketProvisioningFallback(gate.reason)) {
          const detail = res.detail ? `\n- 재현 정보: ${res.detail}` : '';
          const managedFolders = bootstrapRepo?.mainCloneDir
            ? `main clone 폴더(${bootstrapRepo.mainCloneDir}) 아래 .awb/wt 와 그 저장소의 원격 상태만 진단하고(main clone 자체의 checkout/reset/clean 금지)`
            : '현재 working_dir 아래 기존 .awb/base 및 .awb/wt만 진단하고';
          return {
            ok: true,
            reason: gate.reason,
            blockerKind: gate.kind,
            detail: res.detail,
            recoveryInstructions:
              `AWB 저장소 준비 fallback(본 작업 전에 해결):\n` +
              `- 실패 단계/원인: ${gate.reason}${detail}\n` +
              `- 원래 의도: 연결된 저장소(project)를 최신 원격 base에서 티켓 전용 worktree/feature branch로 준비\n` +
              `- 기대 결과: 준비를 복구한 뒤 같은 티켓 본 작업을 계속 수행\n` +
              `- 허용 범위: ${managedFolders}, 비파괴 fetch/worktree/branch 준비만 재시도\n` +
              `- 금지: credential 원문 요청·출력, 기존 dirty 변경 초기화, 강제 삭제, 다른 작업 폴더 생성\n` +
              `- 권한/비밀/파괴 조치가 필요하면 즉시 중단하고 최소 승인만 요청\n` +
              `- 복구 뒤 재발 방지 가치가 있는 구조적 결함을 발견한 경우에만 기존 개선 티켓을 먼저 검색하고, 동일 항목이 없을 때 최대 1건만 등록하세요. 일회성 오류나 중복 항목은 등록하지 마세요.`,
          };
        }
        return { ok: false, reason: gate.reason, blockerKind: gate.kind, detail: res.detail };
      }
      return { ok: true };
    } catch (err: any) {
      const reason = err?.message ?? String(err);
      log(`[worktree] resolveCwd failed (${reason})`);
      return { ok: false, reason, blockerKind: 'worktree:error' };
    }
  }

  /** ticket d34075b5 — pre-retry eligibility for a queued pool_exhausted trigger.
   *  Returns false the moment the ticket leaves the active flow so the queued retry
   *  is dropped instead of replayed: a human/give-up PEND (no inbound SSE, so this
   *  is the ONLY signal for it) or a TERMINAL column (work finished). A failed fetch
   *  returns true (fail OPEN) — a transient REST hiccup must never abandon a live
   *  ticket; the terminal/archive/move board_update path cancels proactively anyway. */
  async #isPoolRetryEligible(entry: PendingRetryEntry): Promise<boolean> {
    const ticket = await fetchTicketContext(this.#config, entry.ticketId);
    if (!ticket) return true;
    if (ticket.pending_user_action) return false;
    if (ticket.terminal_entered_at) return false;
    return true;
  }

  /** ticket d34075b5 — the pool_exhausted retry queue gave up after its attempt
   *  bound: the pool stayed exhausted with no reclaimable lease across the whole
   *  backoff window, i.e. genuine sustained over-subscription (not a leaked lease).
   *  Pend for operator attention — the same operator-exposure guarantee the legacy
   *  transient-blocker backoff gave, now decoupled from lucky server re-pushes.
   *  e7c87517's 24h no-progress backstop remains the ultimate net. */
  async #pendExhaustedPoolRetry(entry: PendingRetryEntry): Promise<void> {
    if (!entry.ticketId) return;
    const reason =
      `shared worktree 풀 고갈(pool_exhausted)이 매니저 자동 재시도 ${entry.attempts}회(약 20분 이상) 후에도 지속 — ` +
      `회수 가능한 leaked lease 가 없어 실제 풀 과다구독으로 판단됩니다. max_concurrent_tickets_per_agent(풀 크기 N)와 이 working_dir 를 공유하는 보드 구성을 점검하고 unpend 로 재개하세요.`;
    await fireAndForgetTool(this.#config, 'pend_ticket', { ticket_id: entry.ticketId, reason });
    await fireAndForgetTool(this.#config, 'add_comment', {
      ticket_id: entry.ticketId,
      content:
        `⛔ **shared worktree 풀 고갈 지속 — 자동 재시도 한도 초과, pend** — 매니저가 ${entry.attempts}회 자동 재시도했지만 슬롯이 반납/회수되지 않아 디스패치를 pend 했습니다.\n\n` +
        `leaked lease 는 이미 회수 grace(20분) 를 넘겨 재조정 대상이었으므로, 남은 원인은 이 working_dir 를 공유하는 보드들의 실제 동시 실행 수가 풀 크기 N 을 초과하는 과다구독입니다.\n\n` +
        `**조치:** max_concurrent_tickets_per_agent 를 늘리거나, 이 working_dir 를 공유하는 보드/에이전트 구성을 분리한 뒤 unpend 하세요. (원인-불문 no-progress 백스톱: e7c87517)`,
      metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음 — #postDeferAuditComment 참고
    });
    log(`[pool-retry] pended ticket=${entry.ticketId.slice(0, 8)} role=${entry.role} after ${entry.attempts} exhausted retries`);
  }

  /**
   * 티켓이 terminal 컬럼에 진입하면 매니저가 소유한 checkout에서 해당 티켓의
   * Git 흔적을 정리한다. 서버의 terminal_entered_at을 재확인하고, worktree가
   * clean하며 티켓 branch가 base에 포함된 경우에만 worktree와 로컬/origin ref를
   * 삭제한다. 보류 결과는 티켓 코멘트에 남기며 전체 처리는 best-effort다.
   *
   * **단일 실행 보장(ticket 62407d4e)** — 이 진입점은 `board_update` 하나마다
   * 불리고, 같은 이동이 재전달되거나(SSE 재연결 replay) 이동 이벤트가 겹쳐 오면
   * 정리가 중복 실행돼 같은 실패 알림이 티켓에 두 번 쌓였다(실측: 1.3초 간격).
   * 두 겹으로 막는다:
   *   1. 티켓당 직렬화 — 이 티켓의 정리는 절대 겹쳐 돌지 않는다. 실행 중에 새
   *      호출이 오면 뒤로 줄을 세운다. 그냥 버리지 않는 이유는, 그 사이 티켓이
   *      reopen 후 다시 terminal 로 들어왔을 수 있기 때문이다 — 버리면 그 새
   *      진입은 아무도 정리하지 않는다.
   *   2. `(ticketId, terminal_entered_at)` 완료 키 — 그 terminal 진입에 대한
   *      정리가 **성공적으로 끝났으면** 다시 실행하지 않는다. 줄을 서서 들어온
   *      호출은 여기서 걸러지고(REST 재조회 한 번이 비용의 전부), 진입이 실제로
   *      바뀌었으면 키가 달라 정상적으로 다시 돈다.
   * 완료 키는 실패 시 찍지 않는다 — 중간에 터진 실행은 다음 이동 이벤트에서 다시
   * 시도될 수 있어야 한다(중복 알림은 서버의 dedupe_key 합치기가 흡수한다).
   */
  async #cleanupTerminalTicketWorktrees(ticketId: string): Promise<void> {
    if (!this.#worktreeManager) return;
    // 아래 두 문장 사이에 await 가 없어야 한다 — 그래야 읽기와 등록이 원자적이고
    // 두 이벤트가 같은 선행 실행을 보고 각각 체인을 만드는 일이 없다.
    const previous = this.#terminalCleanupInFlight.get(ticketId);
    const run = (previous ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.#runTerminalTicketCleanup(ticketId));
    this.#terminalCleanupInFlight.set(ticketId, run);
    try {
      await run;
    } finally {
      // 내가 마지막 주자일 때만 지운다 — 그 사이 더 온 이벤트가 이어 붙인 체인을
      // 끊으면 그 뒤 호출이 다시 겹쳐 돌 수 있다.
      if (this.#terminalCleanupInFlight.get(ticketId) === run) {
        this.#terminalCleanupInFlight.delete(ticketId);
      }
    }
  }

  /** Main clone folders (docs/tickets.md) that may hold this ticket's worktree:
   *  every folder this manager provisioned from (persisted registry) plus the
   *  one the REST ticket names, if any. Deduped; never throws. */
  async #mainCloneDirsFor(ticket: any): Promise<string[]> {
    const dirs = new Map<string, string>();
    const add = (dir: string | null | undefined) => {
      if (dir) dirs.set(dir.replace(/[/\\]+$/, ''), dir);
    };
    try {
      for (const dir of (await this.#worktreeManager?.knownMainClones?.()) ?? []) add(dir);
    } catch (err: any) {
      log(`[worktree] main clone registry read failed: ${err?.message ?? err}`);
    }
    add(parseMainCloneDir(ticket?.base_repo?.main_clone_dir));
    return [...dirs.values()];
  }

  async #runTerminalTicketCleanup(ticketId: string): Promise<void> {
    if (!this.#worktreeManager) return;
    try {
      const ticket = await fetchTicketContext(this.#config, ticketId);
      // terminal_entered_at is null whenever the ticket is NOT currently in a
      // terminal column / `done` status — that's our gate. A failed fetch (null
      // ticket) is treated as "unknown → skip" so a transient REST error can't
      // nuke a live ticket's worktree. A board-less ticket (no board_id) whose
      // REST status is `done` also counts — its status is authoritative (the
      // legacy root status of a board ticket is not).
      const terminalAt = ticket?.terminal_entered_at
        || (isBoardlessTicket(ticket) && parseTicketStatus(ticket.status) === TERMINAL_TICKET_STATUS
          ? `status:${TERMINAL_TICKET_STATUS}:${ticket.updated_at || ''}`
          : '');
      if (!ticket || !terminalAt) return;
      const runKey = `${ticketId}:${terminalAt}`;
      if (this.#terminalCleanupDone.has(runKey)) {
        log(`[worktree] terminal cleanup already done ticket=${ticketId.slice(0, 8)} entered=${terminalAt} — 재실행 생략`);
        return;
      }
      let total = 0;
      const heldReasons: string[] = [];
      const benignHolds: string[] = [];
      const benignHeldBranches: string[] = [];
      const remainingBranches: string[] = [];
      const baseBranch = ticket.base_branch || ticket.base_repo?.default_branch || 'main';
      const repositoryResourceId = ticket.base_repo?.id || ticket.project_id || undefined;
      // Each target is either an agent working_dir (`.awb/base/*` clones) or a
      // project main clone folder (`<main>/.awb/wt`).
      const targets: Array<{ baseWorkingDir?: string; mainCloneDir?: string }> = [];
      const seenDirs = new Set<string>();
      for (const ctx of this.#managedAgentContexts?.list() ?? []) {
        if (!ctx.working_dir) continue;
        // worktree 규약 ②: the worktree root is derived from working_dir
        // (`<working_dir>/.awb/wt`) inside the manager, so agents sharing one
        // working_dir dedupe on that alone.
        if (seenDirs.has(ctx.working_dir)) continue;
        seenDirs.add(ctx.working_dir);
        targets.push({ baseWorkingDir: ctx.working_dir });
      }
      for (const mainCloneDir of await this.#mainCloneDirsFor(ticket)) targets.push({ mainCloneDir });
      for (const target of targets) {
        const cleanup = await this.#worktreeManager.cleanupTerminalTicketGit({
          ...target,
          ticketId,
          baseBranch,
          repositoryResourceId,
        });
        total += cleanup.removedWorktrees;
        // home 마다 코멘트를 쓰지 않고 한 번에 모은다 — 매니저가 여러 agent home 을
        // 관리하면(awb.programmer / awb.reviewer / …) 예전 구현은 home 수만큼
        // 같은 알림을 발행했다. 이게 중복 알림의 두 번째 원인이었다.
        // `?? []`: 정리는 best-effort 경로라 리포트 한 필드가 비어 있다고 예외로
        // 죽으면 안 된다(회수 자체는 이미 끝난 뒤다).
        heldReasons.push(...(cleanup.heldReasons ?? []));
        benignHolds.push(...(cleanup.benignHolds ?? []));
        benignHeldBranches.push(...(cleanup.benignHeldBranches ?? []));
        remainingBranches.push(...(cleanup.remainingBranches ?? []));
      }
      await this.#reportTerminalCleanup(ticketId, terminalAt, {
        heldReasons: [...new Set(heldReasons)],
        benignHolds: [...new Set(benignHolds)],
        benignHeldBranches: [...new Set(benignHeldBranches)],
        remainingBranches: [...new Set(remainingBranches)],
      });
      this.#rememberTerminalCleanupDone(runKey);
      if (total > 0) {
        log(
          `[worktree] terminal ticket=${ticketId.slice(0, 8)} reclaimed ${total} worktree(s)`,
        );
        // ticket d34075b5: a terminal move just released this ticket's shared pool
        // slot — re-drive any pool_exhausted retry starved on a full pool now,
        // instead of waiting out its backoff (the "slot release → re-dispatch" path).
        this.#poolRetry.wake(`slot_release:terminal:${ticketId.slice(0, 8)}`);
      }
    } catch (err: any) {
      log(
        `[worktree] terminal cleanup failed for ticket=${ticketId.slice(0, 8)}: ${err?.message ?? err}`,
      );
    }
  }

  /**
   * 정리 결과를 티켓에 알린다 — **조치가 필요할 때만**(ticket 62407d4e).
   *
   * 정상 보류(원격 ref 는 이미 없고 살아 있는 worktree 가 로컬 ref 를 물고 있는
   * 상태)만 남은 경우에는 코멘트를 쓰지 않고 로그만 남긴다. 그 상태는 잃는 것이
   * 없고 다음 sweep 이 회수하는데, "⚠️ 정리를 보류했습니다 / 잔여 브랜치: …" 로
   * 알리면 Merging 절차를 정확히 마친 담당자와 이후 감사에게 정리가 덜 끝난
   * 것처럼 읽힌다(보드에 그 오독 사례가 기록돼 있다).
   */
  async #reportTerminalCleanup(
    ticketId: string,
    terminalEnteredAt: string,
    summary: {
      heldReasons: string[];
      benignHolds: string[];
      benignHeldBranches: string[];
      remainingBranches: string[];
    },
  ): Promise<void> {
    const benign = new Set(summary.benignHeldBranches);
    // 정상 보류로 설명되는 ref 는 "잔여" 소음에서 뺀다. 원격 ref 가 이미 없는 것이
    // 정상 보류의 조건이므로 로컬 이름만 대조하면 된다.
    const unexplainedRemaining = summary.remainingBranches.filter((branch) => !benign.has(branch));
    if (summary.heldReasons.length === 0 && unexplainedRemaining.length === 0) {
      if (summary.benignHolds.length > 0) {
        log(`[worktree] terminal cleanup ticket=${ticketId.slice(0, 8)} 정상 보류만 남음(코멘트 생략): ${summary.benignHolds.join(' | ')}`);
      }
      return;
    }
    const benignSection = summary.benignHolds.length > 0
      ? `\n\n정상 보류(조치 불필요):\n- ${summary.benignHolds.join('\n- ')}`
      : '';
    await fireAndForgetTool(this.#config, 'add_comment', {
      ticket_id: ticketId,
      content:
        `⚠️ Git 자동 정리를 보류했습니다.\n\n사유:\n- ${summary.heldReasons.join('\n- ') || '잔여 브랜치 확인 필요'}\n\n` +
        `잔여 브랜치: ${unexplainedRemaining.join(', ') || '없음'}` +
        benignSection,
      metadata: { dedupe_key: `terminal-git-cleanup-held:${terminalEnteredAt}` },
    });
  }

  /** 완료 키 보관 — 프로세스가 오래 떠 있어도 무한정 자라지 않도록 상한을 둔다. */
  #rememberTerminalCleanupDone(runKey: string): void {
    this.#terminalCleanupDone.add(runKey);
    while (this.#terminalCleanupDone.size > TERMINAL_CLEANUP_DONE_LIMIT) {
      const oldest = this.#terminalCleanupDone.values().next().value;
      if (oldest === undefined) break;
      this.#terminalCleanupDone.delete(oldest);
    }
  }

  /**
   * worktree 규약 ⑤: when a ticket is ARCHIVED, physically remove everything it
   * used across every managed agent this manager owns — its per_ticket worktree
   * (`.awb/wt/<ticket8>`, force-removed even if dirty) AND its QA/Security run
   * account (`.awb/qa/<ticket8>`). The reusable 'shared' worktree is never
   * touched (removeTicketWorktrees skips it).
   *
   * Distinct from #cleanupTerminalTicketWorktrees:
   *   - triggered by the archive board_update (action==='archived'), not a move;
   *   - also reclaims the run workspace, which Done-time terminal cleanup leaves;
   *   - covers tickets archived straight from a NON-terminal column (obsolete /
   *     superseded work) that never entered terminal and so never hit terminal
   *     cleanup — the primary case that motivated 규약 ⑤.
   *
   * No REST re-fetch gate is used (terminal cleanup re-reads terminal_entered_at
   * because 'moved' doesn't reveal the destination's terminal-ness). The
   * 'archived' action IS the confirmation, archived tickets are filtered out of
   * most REST reads anyway, and both removals are idempotent no-ops when the
   * dirs are already gone (e.g. the worktree was reclaimed at Done). Best-effort,
   * fire-and-forget; never throws.
   */
  async #cleanupArchivedTicketAccount(
    ticketId: string,
    repositoryResourceId?: string,
    mainCloneHint?: string | null,
  ): Promise<void> {
    if (!this.#worktreeManager) return;
    try {
      let worktrees = 0;
      let runDirs = 0;
      // Project main clone folders first (board-less): `<main>/.awb/wt/<ticket8>`.
      // No REST gate here (see above), so the candidates are the persisted set of
      // main clones this manager provisioned from plus the event's own hint.
      for (const mainCloneDir of await this.#mainCloneDirsFor({ base_repo: { main_clone_dir: mainCloneHint } })) {
        worktrees += await this.#worktreeManager.removeTicketWorktrees({
          mainCloneDir,
          ticketId,
          repositoryResourceId,
        });
      }
      const seenDirs = new Set<string>();
      for (const ctx of this.#managedAgentContexts?.list() ?? []) {
        if (!ctx.working_dir) continue;
        // The worktree + run-workspace roots both derive from working_dir
        // (`<working_dir>/.awb/{wt,qa}`), so agents sharing one working_dir
        // dedupe on that alone.
        if (seenDirs.has(ctx.working_dir)) continue;
        seenDirs.add(ctx.working_dir);
        worktrees += await this.#worktreeManager.removeTicketWorktrees({
          baseWorkingDir: ctx.working_dir,
          ticketId,
          repositoryResourceId,
        });
        if (
          await this.#worktreeManager.removeTicketRunWorkspace({
            baseWorkingDir: ctx.working_dir,
            ticketId,
          })
        ) {
          runDirs++;
        }
      }
      if (worktrees > 0 || runDirs > 0) {
        log(
          `[worktree] archived ticket=${ticketId.slice(0, 8)} reclaimed ${worktrees} worktree(s) + ${runDirs} run workspace(s)`,
        );
      }
      if (worktrees > 0) {
        // ticket d34075b5: an archive released this ticket's shared pool slot —
        // re-drive any starved pool_exhausted retry now (slot release → re-dispatch).
        this.#poolRetry.wake(`slot_release:archived:${ticketId.slice(0, 8)}`);
      }
    } catch (err: any) {
      log(
        `[worktree] archive cleanup failed for ticket=${ticketId.slice(0, 8)}: ${err?.message ?? err}`,
      );
    }
  }

  /**
   * ST-6: resolve a managed-agent context by id (the event's target agent).
   * Returns null when (a) no registry is wired, (b) the id doesn't match
   * any registered managed agent, or (c) the agent is not yet bootstrapped
   * (apikey not provisioned, working_dir empty). The dispatcher falls
   * through to manager-default behavior in those cases.
   */
  #resolveAgentContext(eventAgentId: string | undefined | null): AgentExecutionContext | undefined {
    if (!eventAgentId || !this.#managedAgentContexts) return undefined;
    const ctx = this.#managedAgentContexts.get(eventAgentId);
    if (!ctx) return undefined;
    if (!ctx.api_key || !ctx.working_dir || !ctx.mcp_config_path) return undefined;
    return {
      agent_id: ctx.agent_id,
      account_id: ctx.account_id,
      api_key: ctx.api_key,
      cwd: ctx.working_dir,
      mcp_config_path: ctx.mcp_config_path,
      cli: ctx.cli || DEFAULT_CLI_ID,
      cli_home_dir: ctx.cli_home_dir,
      extra_env: ctx.extra_env,
      credential_provider: ctx.credential_provider ?? null,
      credential_id: ctx.credential_id ?? null,
      model: ctx.model ?? null,
      runtime_config: ctx.runtime_config ?? null,
    };
  }

  /** Runtime hashes omit the host; a room broadcast contains every host's specs. */
  #runtimeBelongsToThisHost(spec: TriggerRuntimeSpec): boolean {
    const info = loadAgentInfo();
    const hostId = info?.host_id || info?.agent_id;
    return !hostId || spec.manager_agent_id === hostId;
  }

  async #resolveRuntimeContext(
    spec: TriggerRuntimeSpec | null,
    accountId: string | undefined | null,
  ): Promise<AgentExecutionContext | undefined> {
    if (!spec || !this.#managedAgentContexts || !this.#runtimeBelongsToThisHost(spec)) return undefined;
    // 채팅 전용 기본 폴더(chat-workdirs.ts)는 매니저가 만든다 — 지워졌어도 다음 디스패치가 되살린다.
    await ensureChatWorkdir(spec.working_dir).catch((err: any) => log(`chat workdir create failed (${spec.working_dir}): ${err?.message ?? err}`));
    // The identity key covers cli + folder + credential but not the model, so an
    // entry under the key is this runtime even when the snapshot picks another
    // model (the spec's model wins below). Re-preparing it would rewrite the
    // cli-home credential under a live CLI for nothing.
    const prepared = this.#managedAgentContexts.get(runtimeIdentityKey(spec));
    const cached = findRuntimeContextEntry(this.#managedAgentContexts.list(), spec)
      ?? (prepared && (prepared.credential_id || null) === (spec.credential_id || null) ? prepared : null);
    // Older dispatchers registered the selected id before applying its secret.
    // Such a context must pass through the shared materializer before reuse.
    const entry = cached && cached.account_id === accountId && (!spec.credential_id || cached.credential_provider)
      ? cached
      : await this.#materializeRuntime(spec, accountId);
    if (!entry) return undefined;
    const ctx: AgentExecutionContext = {
      agent_id: entry.agent_id,
      account_id: entry.account_id,
      api_key: entry.api_key,
      cwd: entry.working_dir,
      mcp_config_path: entry.mcp_config_path,
      cli: spec.cli,
      cli_home_dir: entry.cli_home_dir,
      extra_env: entry.extra_env,
      credential_provider: entry.credential_provider ?? null,
      credential_id: entry.credential_id ?? null,
      model: spec.model,
      runtime_config: (spec.runtime_config as AgentExecutionContext['runtime_config']) ?? entry.runtime_config ?? null,
    };
    if (!ctx.api_key || !ctx.cwd || !ctx.mcp_config_path) return undefined;
    return ctx;
  }

  /**
   * A runtime tuple with no registry entry: prepare it through the same routine
   * `spawn_agent` runs (`materializeRuntimeIdentity`) — apiKey, MCP config,
   * cli-home AND the selected credential — and return the registered entry.
   *
   * This used to build a credential-less context of its own ("operator
   * credential fallback") while the server's fire-and-forget spawn_agent raced
   * to apply the credential, so whether a ticket or chat turn ran logged in
   * depended on which event arrived first. Now there is one routine, and a
   * selected credential that cannot be applied throws RuntimeContextRefusedError
   * instead of running on another login. Without a credential, a failure
   * degrades to undefined (the caller's legacy miss path), as before.
   */
  async #materializeRuntime(
    spec: TriggerRuntimeSpec,
    accountId: string | undefined | null,
  ): Promise<ManagedAgentContext | undefined> {
    const dir = (spec.working_dir || '').trim();
    const cli = (spec.cli || '').trim().toLowerCase();
    const credentialId = (spec.credential_id || '').trim();
    const key = runtimeIdentityKey(spec);
    const refuse = (detail: string): undefined => {
      if (credentialId) throw new RuntimeContextRefusedError(key, credentialId, detail);
      log(`Runtime provision refused: ${detail} (key=${key})`);
      return undefined;
    };
    const absolute = dir.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(dir) || dir.startsWith('\\\\');
    if (!absolute || !cli) return refuse(`need absolute working_dir + cli (dir='${dir.slice(0, 80)}' cli='${cli}')`);
    const scope = String(accountId || '').trim();
    if (!scope) return refuse('no account scope for key issuance');
    const materialize = this.#agentManagerCommandHandler?.materializeRuntimeIdentity?.bind(this.#agentManagerCommandHandler);
    if (!materialize) return refuse('no runtime materializer wired');
    try {
      await materialize({
        agent_id: key,
        name: spec.label || cli,
        cli,
        working_dir: dir,
        model: spec.model || '',
        runtime_config: (spec.runtime_config as RuntimeIdentityInput['runtime_config']) ?? null,
        credential_id: credentialId,
        account_id: scope,
      });
    } catch (e: any) {
      return refuse(String(e?.message ?? e));
    }
    const entry = this.#managedAgentContexts?.get(key);
    if (!entry) return refuse('materialized identity is missing from the context registry');
    log(
      `Runtime provisioned: key=${key} cli=${cli} model=${spec.model || '(default)'} ` +
        `dir=${dir} scope=${scope.slice(0, 8)} credential=${entry.credential_provider || 'operator-login'}`,
    );
    return entry;
  }

  /**
   * Tell the people waiting on an event that its runtime was refused (see
   * RuntimeContextRefusedError): a ticket comment once per ticket episode, or a
   * room message. Retries come from the server (ticket nack backoff) or the
   * next message, so fixing the credential is all the operator has to do.
   */
  async #noticeRuntimeRefused(
    err: RuntimeContextRefusedError,
    where: { ticketId?: string; roomId?: string; agentId?: string },
  ): Promise<void> {
    log(`Runtime refused: key=${err.key} credential=${err.credentialId.slice(0, 8)} ${err.detail}`);
    const text =
      `⚠️ **실행 credential 적용 실패** — 이 런타임에 선택된 credential(\`${err.credentialId.slice(0, 8)}\`)을 ` +
      `이 Runtime Host 에서 적용하지 못해 실행하지 않았습니다. 다른 로그인으로 대신 실행하지 않습니다.\n\n` +
      `세부: \`${err.detail.slice(0, 400)}\`\n\n` +
      `Settings → Credentials 에서 그 credential 을 확인하거나 다시 저장하세요.`;
    if (where.ticketId) {
      if (!this.#dispatchBlockers.shouldComment(where.ticketId, RUNTIME_CREDENTIAL_BLOCKER)) return;
      await fireAndForgetTool(this.#config, 'add_comment', {
        ticket_id: where.ticketId,
        content: `${text} 디스패치는 자동으로 다시 시도됩니다.`,
        metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음 — #postDeferAuditComment 참고
      });
      return;
    }
    if (where.roomId) {
      await postChatRoomMessage(this.#config, where.roomId, where.agentId || err.key, text).catch((postErr: any) => {
        log(`runtime-refused notice POST threw: room=${where.roomId} ${postErr?.message ?? postErr}`);
        return false;
      });
    }
  }

  async #scopeAgentContext(
    context: AgentExecutionContext | undefined,
    accountId: string | undefined | null,
  ): Promise<AgentExecutionContext | undefined> {
    const scope = String(accountId || this.#config.account_id || '').trim();
    if (!context) return context;
    if (!scope || scope !== this.#config.account_id || context.account_id !== scope) {
      throw new Error('Runtime context does not belong to this manager account');
    }
    if (await validateRuntimeApiKey(this.#config, context.api_key, scope, context.agent_id)) return context;
    const materialize = this.#agentManagerCommandHandler?.materializeRuntimeIdentity?.bind(this.#agentManagerCommandHandler);
    if (!materialize) throw new Error('Runtime API key rejected and no materializer is available');
    await materialize({
      agent_id: context.agent_id,
      name: this.#managedAgentContexts?.get(context.agent_id)?.name || context.cli,
      cli: context.cli,
      working_dir: context.cwd,
      model: context.model || '',
      runtime_config: context.runtime_config ?? null,
      credential_id: context.credential_id || '',
      account_id: scope,
    });
    const refreshed = this.#resolveAgentContext(context.agent_id);
    if (!refreshed || refreshed.account_id !== scope) throw new Error('Runtime API key repair did not produce an owned context');
    return { ...refreshed, model: context.model, runtime_config: context.runtime_config };
  }

  /**
   * 실행 승인(docs/orchestration.md "실행 승인") — 서버가 `approval_route: 'orchestration'` 을 실은
   * 방(미션 방·step 방)에서만 승인 브리지를 만든다. 그 밖의 방에서는 null 이라 `approve` 등급 CLI 는
   * 예전처럼 승인 경로가 없다는 이유로 띄우지 않는다.
   */
  #approvalBridgeFor(p: any, agentId: string, ctx?: AgentExecutionContext | null): ApprovalBridge | null {
    if (p?.approval_route !== 'orchestration' || !p?.room_id || !agentId) return null;
    return createOrchestrationApprovalBridge(this.#config, { roomId: p.room_id, agentId, apiKey: ctx?.api_key || null });
  }

  /** The account's MCP servers for a Hermes session. Not the SSE ones: Hermes would speak HTTP to them. */
  async #hermesMcpServers(context: AgentExecutionContext): Promise<AcpMcpServer[]> {
    const tag = `[hermes] agent=${context.agent_id.slice(0, 8)}`;
    const { servers } = await tryMcpServers(await accountMcpServersFor(this.#config, context.account_id, tag), tag);
    const given = acpAccountMcp(servers, { sse: false });
    logAccountMcp(tag, servers, given.skipped);
    return given.servers;
  }

  async #dispatchHermes(args: {
    agentContext: AgentExecutionContext;
    runId: string;
    leaseId: string;
    task: string;
    systemContext?: string;
    skillSnapshot?: (RuntimeSkillSnapshot & { run_id?: string }) | null;
    // ticket a837879c 2차 재리뷰 지적 #1 — this dispatch's own event stream,
    // scoped to just this call. Chat call sites use it to collect
    // `message_delta` text so delivery can be confirmed by what Hermes
    // actually said, not by `stopReason` alone.
    onEvent?: (event: RuntimeEvent) => void;
    /** 실행 승인 — `approve` 등급 Hermes 의 ACP 권한 요청을 AWB 로 올린다(미션 방만). */
    requestApproval?: RuntimeDispatchRequest['requestApproval'];
  }): Promise<RuntimeDispatchResult> {
    if (!this.#runtimeSupervisor) {
      const err: any = new Error('Hermes runtime supervisor is not available on this Runtime Host');
      err.code = 'runtime_supervisor_unavailable';
      throw err;
    }
    let skillDirectory = '';
    if (args.skillSnapshot) {
      const materializationId = `run-${createHash('sha256')
        .update(args.skillSnapshot.run_id || args.runId)
        .digest('hex')
        .slice(0, 32)}`;
      const root = args.agentContext.cli_home_dir
        ? `${args.agentContext.cli_home_dir}/runs`
        : `${args.agentContext.cwd}/.awb/runtime-runs`;
      skillDirectory = await new SkillMaterializer(root).materialize(
        materializationId,
        args.skillSnapshot,
      );
    }
    return this.#runtimeSupervisor.dispatch({
      agentId: args.agentContext.agent_id,
      runId: args.runId,
      leaseId: args.leaseId,
      cwd: args.agentContext.cwd,
      apiKey: args.agentContext.api_key,
      runtimeId: args.agentContext.cli,
      runtimeConfig: args.agentContext.runtime_config,
      model: args.agentContext.model,
      mcpServers: await this.#hermesMcpServers(args.agentContext),
      systemContext: [
        args.systemContext,
        skillDirectory
          ? `Immutable AWB skill snapshot directory: ${skillDirectory}`
          : '',
      ].filter(Boolean).join('\n\n'),
      task: args.task,
      onEvent: args.onEvent,
      requestApproval: args.requestApproval,
    });
  }

  // ticket a837879c 리뷰 지적 #2 — Hermes 디스패치 실패의 err.message 원문(실행 경로,
  // 명령 인자, ACP 프로토콜 data 등을 포함할 수 있음)을 채팅에 그대로 노출하지 않기
  // 위한 allowlist. #dispatchHermes()/RuntimeSupervisor가 던지는 Error.code 값과
  // ACP session/prompt의 stopReason 값만 통과시키고, 목록 밖은 전부
  // 'runtime_dispatch_error'로 뭉뚱그린다. err.message 는 로그/spawnFailureTracker
  // 에만 남는다.
  static readonly #HERMES_CHAT_ERROR_CODES = new Set([
    'runtime_supervisor_unavailable',
    'runtime_not_configured',
    'runtime_unknown',
    'runtime_unavailable',
    'runtime_config_invalid',
    'runtime_not_supported',
    'runtime_collaboration_denied',
    'hermes_session_not_found',
    'hermes_session_owner_mismatch',
    'hermes_session_lease_mismatch',
    'hermes_session_cwd_mismatch',
    'acp_timeout',
    'acp_aborted',
    'acp_closed',
    'acp_process_exited',
    'acp_malformed_message',
    'acp_message_too_large',
    'acp_remote_error',
    'acp_write_failed',
    'max_tokens',
    'max_turn_requests',
    'refusal',
    'cancelled',
    // ticket a837879c 리뷰 지적 #1(2차) — end_turn 자체는 send_chat_room_message
    // 성공의 증거가 아니라는 지적에 대응해 신설한 두 코드. #reportHermesDispatchOutcome
    // 참고.
    'hermes_empty_reply',
    'hermes_reply_post_failed',
    // ticket e8105c84 리뷰 라운드1 지적 — end_turn 자체는 코멘트 멘션에 대한
    // add_comment 응답의 증거가 아니라는 지적에 대응해 신설. #reportHermesMentionOutcome
    // 참고.
    'hermes_mention_no_reply',
    // ticket e8105c84 리뷰 라운드3 지적 — pre-dispatch baseline 자체를 못 구한
    // 경우를 "코멘트 0개"와 구분하기 위해 신설. #reportHermesMentionOutcome 참고.
    'hermes_mention_baseline_unavailable',
  ]);

  // 실패를 세 곳에 일관되게 노출한다: (a) 매니저 로그(전체 detail, classify()가
  // category='hermes'로 잡도록 "Hermes <prefix> failed closed:" 형식 고정),
  // (b) spawnFailureTracker(대시보드 degraded 배지 — base-session-manager.ts/
  // subagent-manager.ts의 CLI spawn 실패와 동일한 신호 경로 재사용, 리뷰 지적 #3),
  // (c) 채팅방(allowlist 코드 + 일반 안내만, 리뷰 지적 #2). 채팅 POST 자체의 실패는
  // 빈 catch로 삼키지 않고 로그로 남긴다(리뷰 지적 #3).
  async #reportHermesDispatchFailure(
    logPrefix: string,
    roomId: string | undefined,
    agentId: string | undefined,
    code: string,
    detail: string,
  ): Promise<void> {
    log(`${logPrefix} failed closed: ${code} ${detail}`);
    spawnFailureTracker.record({ cli: 'hermes', code, message: detail });
    if (!roomId || !agentId) return;
    const chatCode = EventDispatcher.#HERMES_CHAT_ERROR_CODES.has(code)
      ? code
      : 'runtime_dispatch_error';
    const posted = await postChatRoomMessage(
      this.#config,
      roomId,
      agentId,
      `⚠️ **Hermes 런타임 실행 실패** (\`${chatCode}\`)\n\n` +
        `이 메시지에 응답하지 못했습니다. Agent Manager 로그를 확인한 뒤 다시 시도하세요.`,
    ).catch((postErr: any) => {
      log(`${logPrefix} failure notice POST threw: room=${roomId} ${postErr?.message ?? postErr}`);
      return false;
    });
    if (!posted) {
      log(`${logPrefix} failure notice did not reach room=${roomId} (code=${chatCode})`);
    }
  }

  // dispatch()가 throw 없이 resolve해도 ACP session/prompt 가 'end_turn' 이외의
  // stopReason 으로 끝나면 응답 전달이 실제로 완료됐다는 보장이 없다 — stopReason
  // 을 확인해 'end_turn' 이 아니면 실패와 동일하게 다룬다.
  //
  // ticket a837879c 리뷰 지적 #1(2차 재리뷰) — 'end_turn' 자체도 send_chat_room_message
  // 호출이 실제로 성공했다는 증거는 아니라는 지적. Hermes 자신이 그 MCP 도구를
  // 호출했는지를 ACP tool-call 관측으로 추정하는 대신(Hermes ACP 구현이 MCP 도구
  // 호출을 tool_call 알림의 title/kind 에 어떻게 담는지는 벤더 재량이라 검증 불가),
  // 채팅 응답 채널 자체를 Manager 소유로 바꿨다 — Hermes 는 이제 최종 답변을 일반
  // 텍스트로만 작성하고(prompts.ts 의 'agent_manager_delivers' 모드,
  // chatReplyInstructions 참고), 그 세션에서 관측된 agent_message_chunk 델타를
  // 호출부가 모아 넘긴 replyText 를 여기서 직접 postChatRoomMessage 로 방에
  // 게시한다. recordSuccess 는 그 POST 가 실제로 성공했을 때만 호출되므로,
  // "정상 종료처럼 보이지만 채팅 응답 없음"이 성공으로 잘못 기록될 수 없다.
  async #reportHermesDispatchOutcome(
    logPrefix: string,
    roomId: string | undefined,
    agentId: string | undefined,
    result: RuntimeDispatchResult,
    replyText: string,
  ): Promise<void> {
    if (result.stopReason !== 'end_turn') {
      await this.#reportHermesDispatchFailure(
        logPrefix,
        roomId,
        agentId,
        result.stopReason,
        `session ${result.sessionId} ended without confirming delivery (stop=${result.stopReason})`,
      );
      return;
    }
    const trimmed = replyText.trim();
    if (!trimmed) {
      await this.#reportHermesDispatchFailure(
        logPrefix,
        roomId,
        agentId,
        'hermes_empty_reply',
        `session ${result.sessionId} ended with end_turn but produced no reply text`,
      );
      return;
    }
    if (!roomId || !agentId) {
      // No chat room to deliver into (e.g. a future non-chat caller) — the
      // ACP session itself completed normally, nothing left to confirm.
      spawnFailureTracker.recordSuccess('hermes');
      return;
    }
    const posted = await postChatRoomMessage(this.#config, roomId, agentId, trimmed)
      .catch((postErr: any) => {
        log(`${logPrefix} reply POST threw: room=${roomId} ${postErr?.message ?? postErr}`);
        return false;
      });
    if (!posted) {
      await this.#reportHermesDispatchFailure(
        logPrefix,
        roomId,
        agentId,
        'hermes_reply_post_failed',
        `session ${result.sessionId} completed but reply POST to room=${roomId} failed`,
      );
      return;
    }
    spawnFailureTracker.recordSuccess('hermes');
  }

  // ticket d946862a: handleCommentMention의 Hermes 분기는 채팅방이 없는
  // 호출부라 #reportHermesDispatchFailure의 (c) 채팅 POST leg가 항상
  // no-op이다(roomId/agentId를 undefined로 넘김) — 로그 classify()/
  // spawnFailureTracker 신호는 거기서 이미 커버되지만, 멘션을 남긴 사람은
  // 티켓 자체를 보지 않는 한 실패를 알 방법이 없었다. 이 티켓 코멘트 leg를
  // 별도로 둔다. #postDeferAuditComment와 동일하게 평문(멘션 없음)이라
  // agent 재트리거 체인을 새로 만들지 않는다.
  async #notifyHermesMentionFailureOnTicket(ticketId: string, code: string): Promise<void> {
    if (!ticketId) return;
    const chatCode = EventDispatcher.#HERMES_CHAT_ERROR_CODES.has(code)
      ? code
      : 'runtime_dispatch_error';
    await fireAndForgetTool(this.#config, 'add_comment', {
      ticket_id: ticketId,
      content:
        `⚠️ **Hermes 런타임 실행 실패** (\`${chatCode}\`)\n\n` +
        '이 멘션에 응답하지 못했습니다. Agent Manager 로그를 확인한 뒤 다시 멘션해 주세요.',
      metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음 — #postDeferAuditComment 참고
    });
  }

  // ticket e8105c84: #dispatchHermes()가 throw 없이 resolve하는 성공 경로도
  // #reportHermesDispatchOutcome과 마찬가지로 stopReason이 'end_turn'이 아니면
  // 응답이 실제로 완료됐다는 보장이 없다 — 종전에는 handleCommentMention이 이
  // 케이스를 log()만 남기고 spawnFailureTracker/티켓 어느 쪽에도 신호를 남기지
  // 않았다. 이 경로는 replyText를 관측하지 않으므로(Hermes가 add_comment MCP
  // 도구를 직접 호출) #reportHermesDispatchOutcome을 그대로 재사용할 수 없고,
  // stopReason 검사만 골라 재사용한다.
  //
  // 리뷰 라운드1 지적: stopReason이 'end_turn'이어도 Hermes가 실제로
  // add_comment를 호출했다는 보장은 아니다 — 이 티켓이 막아야 하는 바로 그
  // "무응답인데 성공 처리" 케이스가 'end_turn' 경로 안에도 남아있었다.
  //
  // 리뷰 라운드2 지적: 최초 구현은 timestamp 커트오프(+클록 스큐 버퍼)로
  // "새 코멘트"를 판정했는데, 그러면 같은 agent가 디스패치 직전(버퍼 이내)에
  // 남긴 그냥 예전 코멘트를 이번 응답으로 오인해 false positive가 났다.
  // hasNewAgentComment로 교체 — 디스패치 직전 실제 코멘트 id 집합
  // (knownCommentIds, handleCommentMention이 prompt 구성용으로 이미 수행한
  // fetch에서 그대로 스냅샷)에 없는 새 id가 이 agent 이름으로 나타났는지만
  // 본다. 시간 폭 없이 정확한 집합 멤버십이라 클록 스큐도, "그냥 예전
  // 코멘트" 오인도 둘 다 없다.
  //
  // 리뷰 라운드3 지적: knownCommentIds가 null이면(pre-dispatch fetch 실패
  // 또는 응답에 comments 누락) diff 자체를 신뢰할 수 없다 — 빈 Set으로
  // 취급해 diff를 강행하면 이미 있던 동일 agent 코멘트가 전부 "새 응답"으로
  // 오탐된다. baseline을 못 구한 경우는 정상적으로 코멘트가 0개인 경우와
  // 구분해 별도 코드(hermes_mention_baseline_unavailable)로 fail-closed —
  // diff를 아예 시도하지 않는다.
  async #reportHermesMentionOutcome(
    ticketId: string,
    agentId: string,
    knownCommentIds: ReadonlySet<string> | null,
    result: RuntimeDispatchResult,
  ): Promise<void> {
    if (result.stopReason !== 'end_turn') {
      await this.#reportHermesDispatchFailure(
        'Hermes mention dispatch',
        undefined,
        undefined,
        result.stopReason,
        `session ${result.sessionId} ended without confirming delivery (stop=${result.stopReason})`,
      );
      await this.#notifyHermesMentionFailureOnTicket(ticketId, result.stopReason);
      return;
    }
    if (!knownCommentIds) {
      await this.#reportHermesDispatchFailure(
        'Hermes mention dispatch',
        undefined,
        undefined,
        'hermes_mention_baseline_unavailable',
        `session ${result.sessionId} ended with end_turn but the pre-dispatch comment baseline for ` +
          `ticket=${ticketId} could not be captured — cannot verify agent=${agentId} actually replied`,
      );
      await this.#notifyHermesMentionFailureOnTicket(ticketId, 'hermes_mention_baseline_unavailable');
      return;
    }
    const replied = await hasNewAgentComment(this.#config, ticketId, agentId, knownCommentIds);
    if (!replied) {
      await this.#reportHermesDispatchFailure(
        'Hermes mention dispatch',
        undefined,
        undefined,
        'hermes_mention_no_reply',
        `session ${result.sessionId} ended with end_turn but agent=${agentId} posted no new comment on ticket=${ticketId}`,
      );
      await this.#notifyHermesMentionFailureOnTicket(ticketId, 'hermes_mention_no_reply');
      return;
    }
    spawnFailureTracker.recordSuccess('hermes');
  }

  /**
   * ticket c0c0b1e4: classify why #resolveAgentContext(id) came back undefined
   * for a single candidate id. 'unmanaged'/'no_id' are routine (the id was
   * never this manager's to resolve) — only 'not_bootstrapped' means the
   * registry HAS an entry (this manager does own the agent) but it never
   * finished bootstrapping (missing api_key/working_dir/mcp_config_path,
   * e.g. a manager-restart rehydration miss). Only that case is worth
   * surfacing as an error; the rest is filtering noise.
   */
  #agentContextMissReason(
    eventAgentId: string | undefined | null,
  ): 'no_id' | 'unmanaged' | 'not_bootstrapped' {
    if (!eventAgentId || !this.#managedAgentContexts) return 'no_id';
    return this.#managedAgentContexts.get(eventAgentId) ? 'not_bootstrapped' : 'unmanaged';
  }

  /** Members variant of {@link #agentContextMissReason} for
   *  chat member resolution — reports 'not_bootstrapped' if
   *  ANY candidate is a registered-but-broken managed agent, even when other
   *  members in the list are simply unmanaged. Also returns the specific
   *  member id that triggered a 'not_bootstrapped' verdict (ticket c0c0b1e4
   *  리뷰 지적 #3) — callers must notify using THAT id, not memberIds[0], since
   *  the broken member need not be first in the list. */
  #agentContextMissReasonForMembers(
    memberIds: string[],
  ): { reason: 'no_id' | 'unmanaged' | 'not_bootstrapped'; brokenId: string } {
    if (!memberIds.length || !this.#managedAgentContexts) return { reason: 'no_id', brokenId: '' };
    let sawUnmanaged = false;
    for (const id of memberIds) {
      const reason = this.#agentContextMissReason(id);
      if (reason === 'not_bootstrapped') return { reason, brokenId: id };
      if (reason === 'unmanaged') sawUnmanaged = true;
    }
    return { reason: sawUnmanaged ? 'unmanaged' : 'no_id', brokenId: '' };
  }

  /**
   * ticket c0c0b1e4: previously an unresolved agent context (undefined from
   * #resolveAgentContext or chat member resolution) skipped every
   * downstream identity check and fell through to a generic "dropped (no
   * delegation path)" log line that classify() never picks up — a fully
   * silent drop with no signal beyond the local log file. Logs a
   * classify()-matchable line (category='agent-context', level='error' — see
   * error-log-uploader.ts) whenever the miss is the genuine 'not_bootstrapped'
   * case; routine 'unmanaged'/'no_id' misses are left as-is. Returns whether
   * it reported, so callers know whether a user-facing notice is also worth
   * posting.
   */
  #reportAgentContextMiss(
    logPrefix: string,
    reason: 'no_id' | 'unmanaged' | 'not_bootstrapped',
    idLabel: string,
  ): boolean {
    if (reason !== 'not_bootstrapped') return false;
    log(
      `${logPrefix}: agent context unresolved (registered but not bootstrapped — possible rehydration miss) agent=${idLabel}`,
    );
    return true;
  }

  /** Best-effort chat-room notice for a #reportAgentContextMiss(...) hit —
   *  mirrors #reportHermesDispatchFailure's fire-and-log POST pattern. */
  async #notifyAgentContextMissInRoom(
    logPrefix: string,
    roomId: string | undefined,
    agentId: string,
  ): Promise<void> {
    if (!roomId || !agentId) return;
    const posted = await postChatRoomMessage(
      this.#config,
      roomId,
      agentId,
      '⚠️ **에이전트 실행 정보를 찾을 수 없습니다**\n\n' +
        '이 메시지에 응답하지 못했습니다. Agent Manager가 이 에이전트의 실행 컨텍스트를 ' +
        '아직 준비하지 못한 상태입니다(재시작 직후 rehydration 미완료 등). 잠시 후 다시 시도해 주세요.',
    ).catch((postErr: any) => {
      log(`${logPrefix} agent-context-miss notice POST threw: room=${roomId} ${postErr?.message ?? postErr}`);
      return false;
    });
    if (!posted) {
      log(`${logPrefix} agent-context-miss notice did not reach room=${roomId}`);
    }
  }

  /**
   * True when the sender is an identity this host owns — the manager itself or
   * one of its managed agents.
   *
   * This used to be the whole self-gate: any message from an owned identity was
   * dropped before dispatch, which meant two agents hosted by the same manager
   * could never talk to each other (the sibling's runtime was never spawned).
   * It is now only half the gate — the caller drops the message solely when NO
   * other managed member of the room can take it, i.e. when the only remaining
   * candidate would be the sender answering itself. Loop prevention across a
   * real two-agent conversation is the `agent_chain_depth` cap's job.
   */
  #senderIsOwnedIdentity(senderId: string | undefined | null): boolean {
    if (!senderId) return false;
    const selfAgentId = loadAgentInfo()?.agent_id || '';
    if (selfAgentId && senderId === selfAgentId) return true;
    return !!this.#managedAgentContexts?.has(senderId);
  }

  /** Called only with the authenticated connection's server_meta ownership. */
  bindAccount(accountId: string): void {
    this.#config.account_id = accountId;
    // Ownership is part of the credential tuple, not a label that server_meta
    // can rewrite. Foreign entries must be materialized for the new account.
    for (const context of this.#managedAgentContexts?.list() ?? []) {
      if (context.account_id !== accountId) this.#managedAgentContexts?.delete(context.agent_id);
    }
  }

  #acceptAccount(eventType: string, raw: string): boolean {
    if (!raw) return false;
    let event: any;
    try { event = JSON.parse(raw); } catch { return false; }
    const accountIds = [event?.account_id, event?.scope?.account_id, event?.payload?.account_id,
      event?.args?.account_id, event?.payload?.args?.account_id]
      .filter(value => value !== undefined);
    // The server stamps ownership for both flattened and envelope events.
    // Check before logging or forwarding a payload to a local runner.
    if (!this.#config.account_id || !accountIds.length || accountIds.some(id => id !== this.#config.account_id)) {
      log(`Dropped ${eventType}: account ownership does not match this manager`);
      return false;
    }
    return true;
  }

  /** Durable retries must re-check ownership after a restart/rebinding too. */
  async #replayWork(eventType: 'agent_trigger' | 'comment_mention', raw: string,
    opts?: { onDispatched?: (pid: number | null) => void }): Promise<void> {
    if (!this.#acceptAccount(eventType, raw)) return;
    if (eventType === 'comment_mention') await this.handleCommentMention(raw);
    else await this.handleTrigger(raw, opts);
  }

  /** Route a raw SSE event payload to the right handler. */
  dispatch(eventType: string, raw: string): void | Promise<void> {
    if (!this.#acceptAccount(eventType, raw)) return;
    switch (eventType) {
      case 'agent_trigger':
      case 'board_update':
      case 'chat_request':
      case 'chat_room_message':
      case 'comment_mention':
      case 'fs_request':
      case 'agent_manager_command':
      case 'agent_session_request':
      case 'terminal_request':
        recordEvent(eventType, raw);
        break;
      // 메모리 RPC 는 이벤트 로그에 남기지 않는다 — 페이로드에 메모리 파일 내용이 실리고(비밀이 섞일 수
      // 있다) 이벤트 로그 원문은 서버 Agent Logs 로 올라간다. 무엇을 바꿨는지는 러너가 경로만 로그한다.
      case 'cli_memory_request':
        break;
      default:
        return; // silently drop unknown event types (e.g. agent_typing)
    }
    switch (eventType) {
      case 'agent_trigger':
        return this.handleTrigger(raw);
      case 'board_update':
        return this.handleBoardUpdate(raw);
      case 'chat_request':
        return this.handleChatRequest(raw);
      case 'chat_room_message':
        return this.handleChatRoomMessage(raw);
      case 'comment_mention':
        return this.handleCommentMention(raw);
      case 'fs_request':
        return this.handleFsRequest(raw);
      case 'agent_manager_command':
        return this.#agentManagerCommandHandler
          ? this.#agentManagerCommandHandler.handle(raw)
          : undefined;
      case 'agent_session_request':
        return this.handleAgentSessionRequest(raw);
      case 'terminal_request':
        return this.handleTerminalRequest(raw);
      case 'cli_memory_request':
        return this.handleMemoryRequest(raw);
    }
  }

  /**
   * Agent Session(CLI 직접 세션) 제어 요청. chat_request 와 같은 envelope-native
   * 이벤트(ev.payload.*). 세션은 AWB Agent 가 아니라 **이 매니저 장비의 CLI** 에
   * 속하므로 agent 실행 컨텍스트를 해석하지 않는다 — 매니저 identity 만 대조한다.
   */
  async handleAgentSessionRequest(raw: string): Promise<void> {
    if (!this.#agentSessionRunner) return;
    let ev: any;
    try {
      ev = JSON.parse(raw);
    } catch (err: any) {
      log(`Failed to parse agent_session_request: ${err?.message ?? err}`);
      return;
    }
    const payload = (ev?.payload ?? ev ?? {}) as AgentSessionRequest;
    if (!payload.manager_id || !payload.cli || !payload.op) return;
    const self = loadAgentInfo()?.agent_id || '';
    if (self && payload.manager_id !== self) return; // 다른 매니저 앞으로 온 요청
    await this.#agentSessionRunner.handle(payload);
  }

  /**
   * Terminal(Runtime Host 셸) 제어 요청. agent_session_request 와 같은 envelope-native
   * 이벤트이고, 터미널도 AWB Agent 가 아니라 **이 장비** 에 속하므로 agent 실행 컨텍스트를
   * 해석하지 않는다 — 매니저 identity 만 대조한다.
   */
  async handleTerminalRequest(raw: string): Promise<void> {
    if (!this.#terminalRunner) return;
    let ev: any;
    try {
      ev = JSON.parse(raw);
    } catch (err: any) {
      log(`Failed to parse terminal_request: ${err?.message ?? err}`);
      return;
    }
    const payload = (ev?.payload ?? ev ?? {}) as TerminalRequest;
    if (!payload.manager_id || !payload.op) return;
    const self = loadAgentInfo()?.agent_id || '';
    if (self && payload.manager_id !== self) return; // 다른 매니저 앞으로 온 요청
    await this.#terminalRunner.handle(payload);
  }

  /**
   * CLI Memory 요청(docs/cli-memory.md). 메모리 파일도 AWB Agent 가 아니라 **이 장비** 의 것이므로
   * 매니저 identity 만 대조한다.
   */
  async handleMemoryRequest(raw: string): Promise<void> {
    if (!this.#memoryRunner) return;
    let ev: any;
    try {
      ev = JSON.parse(raw);
    } catch (err: any) {
      log(`Failed to parse cli_memory_request: ${err?.message ?? err}`);
      return;
    }
    const payload = (ev?.payload ?? ev ?? {}) as MemoryRequest;
    if (!payload.manager_id || !payload.op) return;
    const self = loadAgentInfo()?.agent_id || '';
    if (self && payload.manager_id !== self) return; // 다른 매니저 앞으로 온 요청
    await this.#memoryRunner.handle(payload);
  }

  async handleFsRequest(raw: string): Promise<void> {
    let ev: any;
    try {
      ev = JSON.parse(raw);
    } catch (err: any) {
      log(`Failed to parse fs_request: ${err?.message ?? err}`);
      return;
    }
    const requestId = ev.request_id;
    if (!requestId) {
      log('fs_request missing request_id — dropped');
      return;
    }

    // ST-7 follow-up: never short-circuit with FS_BROWSER_DISABLED on the
    // dispatcher side. The previous null-fsBrowser branch was a defensive
    // belt that misled operators into thinking they needed to enable
    // fs_browser in config — but config gating was already removed in
    // fs-browser.ts. If main.ts somehow forgot to wire a FsBrowser, lazy-
    // construct one here so browsing still works. Logged once when it
    // happens so the wiring bug is visible.
    //
    // 2026-08-17 보안 감사: 이 폴백은 fsSection 으로 `null` 을 넘겨서 운영자가
    // 설정한 `fs_browser.roots` 를 통째로 버리고 있었다 — main.ts 배선이 빠진
    // 순간 스코프 제한이 조용히 사라져 호스트 전체가 열린다. 반드시 main.ts 와
    // 동일한 섹션을 넘겨서 폴백 경로에서도 스코프가 유지되게 한다.
    if (!this.#fsBrowser) {
      log('handleFsRequest: no FsBrowser wired — lazy-constructing a default. Fix main.ts wiring.');
      const { FsBrowser } = await import('./fs-browser.js');
      this.#fsBrowser = new FsBrowser(this.#config, (this.#config as any)?.fs_browser || null);
    }

    const result = await this.#fsBrowser.handle({
      op: ev.op,
      path: ev.path,
      offset: ev.offset,
      limit: ev.limit,
      name: ev.name,
    });
    await postFsResponse(this.#config, requestId, result);
    log(
      `fs_request ${ev.op} ${ev.path} → ${result.ok ? 'ok' : `err:${result.code || 'FS_ERROR'}`}`,
    );
  }

  /** ticket 3b8f24ec: shared by handleTrigger's own `triggerSeat` AND
   *  handleCommentMention's `mentionSeat` (both via createDispatchSeat's
   *  `onReleased` hook, ticket 77b28217) — replay a single suppressed
   *  force-respawn once whichever (ticket, role, agent) seat held
   *  `inflightKey` releases, so a force_respawn suppressed while a MENTION
   *  held the seat (not only a trigger, ticket f0d1da19) still gets its one
   *  guaranteed re-run instead of sitting stuck until some later trigger for
   *  the same key happens to consume it. Re-parses the SUPPRESSED event's OWN
   *  captured raw (`recordSuppression`'s `raw`, captured inside handleTrigger's
   *  own reservation gate — a mention never carries force_respawn and never
   *  calls recordSuppression itself), never the releasing holder's own
   *  identity: replaying THAT would re-enter dispatchTrigger with an
   *  already-remembered `field_changed` and get dropped as `duplicate_trigger`
   *  (the exact regression ticket f0d1da19 fixed). Always re-enters
   *  handleTrigger — a mention holder never registers a trigger identity with
   *  dispatchTrigger's own dedup set, so there is nothing here for the replay
   *  to collide with.
   *
   *  ticket c249a47e widens this to a SECOND replay case with the identical
   *  contract: a **column workflow trigger** suppressed while a MENTION held the
   *  seat. The mention's prompt (`composeCommentMentionPrompt`) carries no column
   *  guide, so once it answers the comment and exits, nobody ever runs the
   *  destination column's workflow — the ticket sits on Review with an approval
   *  comment and no Review→Merging move, and neither the server's in-flight
   *  replay queue (it only queues triggers the SERVER dropped) nor
   *  DispatchReconciler (the mention's comment reads as forward progress, closing
   *  the intent as `progressed`) re-derives it. Replaying it here is the only
   *  place that still knows the swallowed trigger existed.
   *
   *  AT MOST ONE replay per release: both candidates are `agent_trigger`s
   *  carrying a `column_prompt`, so firing both would run the column workflow
   *  twice. A pending force wins — it is strictly the stronger action (it also
   *  re-enters the column workflow, just with a fresh session), which keeps this
   *  path selecting only one candidate. Force replay now asks the server to
   *  revalidate the assignment and rebuild the work order before dispatch. */
  #replaySuppressedDispatch(inflightKey: string | null, ticketId: string, role: string): void {
    if (!inflightKey) return;
    const { pendingForceRaw, pendingColumnWorkflowRaw } = this.#inflightDispatch.onRelease(inflightKey);
    if (pendingForceRaw) {
      void this.#replaySuppressedForce(pendingForceRaw, ticketId).catch((err: any) =>
        log(`[dispatch] force_respawn replay failed: ${err?.message ?? err}`),
      );
      return;
    }
    if (pendingColumnWorkflowRaw) {
      // Fire-and-forget (this runs inside a caller's finally / a child's onExit
      // hook, which must not be extended by a dispatch), but NEVER as a bare
      // `void`: the settled catch is the last line of defense so an unexpected
      // fault in the replay cannot escape as an unhandled rejection — the
      // mirror of the force path's `.catch()` above (review round 1).
      void this.#replayColumnWorkflowTrigger(pendingColumnWorkflowRaw, ticketId, role).catch(
        (err: any) => log(`[dispatch] column_workflow replay failed: ${err?.message ?? err}`),
      );
    }
  }

  async #replaySuppressedForce(raw: string, ticketId: string): Promise<void> {
    const previous = JSON.parse(raw);
    const fresh = await prepareSuppressedReplay(this.#config, ticketId, previous.actor_name || previous.agent_id || '');
    if (!fresh) return;
    // Keep the suppressed trigger's acknowledgement/dedup identity, but never
    // its old runtime, project, prompts, or checklist. handleTrigger consumes
    // the manager's normalized aliases as well as the wire payload.
    const replay = {
      ...fresh,
      trigger_id: previous.trigger_id || previous.field_changed,
      field_changed: previous.field_changed || previous.trigger_id,
      actor_name: fresh.agent_id,
      action: fresh.role,
      force_respawn: true,
    };
    log(`[dispatch] replaying suppressed force_respawn after holder released: ticket=${ticketId}`);
    await this.#replayWork('agent_trigger', JSON.stringify(replay));
  }

  /** Replay the column-workflow trigger a mention seat swallowed (ticket
   *  c249a47e). This legacy column path compares the original destination;
   *  force replay instead uses the server's current assignment/work order.
   *
   *  A mention strand CAN legitimately complete the column's work itself before
   *  it exits (it is the same role holder, just with a different prompt). Then
   *  the swallowed trigger is stale, and replaying it would dispatch the OLD
   *  column's workflow guide onto a ticket that has already advanced — the
   *  manager can't re-derive a fresh `column_prompt`, so the only safe move is
   *  not to replay. This mirrors the server-side recovery's own rule
   *  (`TriggerLoopService._replayTransitionTrigger` re-resolves the CURRENT
   *  column before re-emitting, and skips a ticket that already moved on).
   *
   *  Fails toward replaying: an event with no column snapshot, or a lookup that
   *  comes back empty OR faults, cannot prove staleness — and a needless
   *  dispatch costs one spawn while a skipped one strands the ticket, which is
   *  the whole bug. Re-enters with the event EXACTLY as the server emitted it
   *  (no `force_respawn`): the mention's one-shot has already exited by the time
   *  its seat releases, so there is no live session that needs replacing.
   *
   *  Rejects only if the replay DISPATCH itself throws; the caller's settled
   *  `.catch()` is the single handler for that (review round 1). */
  async #replayColumnWorkflowTrigger(raw: string, ticketId: string, role: string): Promise<void> {
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    // board-less trigger: the status it was emitted for is the freshness key
    // (the REST ticket's status is authoritative there; its column is derived).
    const emittedStatus = parseTicketStatus(parsed?.status);
    if (emittedStatus) {
      let currentStatus: string | null = null;
      try {
        const ticket = await fetchTicketContext(this.#config, ticketId);
        currentStatus = parseTicketStatus(ticket?.status);
      } catch (err: any) {
        log(
          `[dispatch] status replay freshness lookup failed — replaying anyway: ` +
            `ticket=${ticketId.slice(0, 8)} role=${role || '_'} err=${err?.message ?? err}`,
        );
      }
      if (currentStatus && currentStatus !== emittedStatus) {
        log(
          `[dispatch] suppressed trigger replay skipped — ticket status changed: ` +
            `ticket=${ticketId.slice(0, 8)} role=${role || '_'} emitted_status=${emittedStatus} current_status=${currentStatus}`,
        );
        return;
      }
    }
    const emittedColumnId = emittedStatus ? '' : String(parsed?.current_column_id || '');
    if (emittedColumnId) {
      // "Fails toward replaying" must be enforced HERE, not inherited (review
      // round 1). `fetchTicketContext` is total today — it catches every
      // failure (HTTP error, network, abort-timeout, JSON parse) and returns
      // null (rest.ts) — so no exception can currently reach this frame. But
      // this path's whole reason to exist is that a lost column trigger strands
      // a ticket for good, and leaning on another module's internal catch to
      // guarantee that would make a future change over there (e.g. propagating
      // a transient error to let callers retry) silently convert a blip in the
      // AWB API into the permanent stall this ticket fixes. So the fallback is
      // stated locally: any lookup fault → log and replay.
      let currentColumnId = '';
      try {
        const ticket = await fetchTicketContext(this.#config, ticketId);
        currentColumnId = String(ticket?.current_column_id || '');
      } catch (err: any) {
        log(
          `[dispatch] column_workflow replay freshness lookup failed — replaying anyway: ` +
            `ticket=${ticketId.slice(0, 8)} role=${role || '_'} err=${err?.message ?? err}`,
        );
      }
      if (currentColumnId && currentColumnId !== emittedColumnId) {
        log(
          `[dispatch] suppressed column_workflow replay skipped — ticket already moved on: ` +
            `ticket=${ticketId.slice(0, 8)} role=${role || '_'} ` +
            `emitted_column=${emittedColumnId.slice(0, 8)} current_column=${currentColumnId.slice(0, 8)}`,
        );
        return;
      }
    }
    log(
      `[dispatch] replaying suppressed column_workflow trigger after mention seat released: ` +
        `ticket=${ticketId.slice(0, 8)} role=${role || '_'} source=${String(parsed?.trigger_source || '_')}`,
    );
    // Deliberately un-caught here: the single settled catch lives at the call
    // site, so one place handles EVERY fault on this path (a dispatch throw as
    // well as anything unexpected above) instead of two partial guards.
    await this.#replayWork('agent_trigger', raw);
  }

  async handleTrigger(
    raw: string,
    opts?: { onDispatched?: (pid: number | null) => void },
  ): Promise<void> {
    let ev: any;
    try {
      ev = JSON.parse(raw);
    } catch (err: any) {
      log(`Failed to parse trigger: ${err?.message ?? err}`);
      return;
    }

    // Defensive filter: server recipient-scopes agent_trigger by
    // scope.agent_id. ST-6: when this manager owns the target agent, accept
    // the event and resolve a per-call execution context so the spawn lands
    // under the managed agent's identity (cwd / apiKey / mcp-config) rather
    // than the manager's defaults.
    const selfAgentId = loadAgentInfo()?.agent_id || '';
    const eventAgentId = ev.actor_name || ev.agent_id || '';
    // P3a 관측: 서버가 동봉한 runtime 스냅샷을 파싱만 한다. spawn 경로는
    // 그대로 agent_id — P4에서 정본으로 승격한다. 파싱 실패는 조용히 폴백.
    const triggerRuntime = parseTriggerRuntime((ev as any).runtime);
    if (triggerRuntime && !this.#runtimeBelongsToThisHost(triggerRuntime)) return;
    if (triggerRuntime && typeof ev.ticket_id === 'string' && ev.ticket_id) {
      log(
        `Trigger runtime snapshot: ticket=${ev.ticket_id.slice(0, 8)} ` +
          `cli=${triggerRuntime.cli} model=${triggerRuntime.model || '(default)'} ` +
          `dir=${triggerRuntime.working_dir}`,
      );
    }
    let agentContext = this.#resolveAgentContext(eventAgentId);
    // P4c-1: runtime 스냅샷 튜플 매칭 우선 — 일치하면 spec이 이긴다.
    // 없으면 위 agent_id 경로 그대로 (동작 불변).
    if (triggerRuntime) {
      let rtCtx: AgentExecutionContext | undefined;
      try {
        rtCtx = await this.#resolveRuntimeContext(triggerRuntime, ev.account_id);
      } catch (err) {
        if (!(err instanceof RuntimeContextRefusedError)) throw err;
        await this.#noticeRuntimeRefused(err, { ticketId: typeof ev.ticket_id === 'string' ? ev.ticket_id : '' });
        this.#ackDispatch(ev, 'nack', RUNTIME_CREDENTIAL_BLOCKER);
        return;
      }
      if (rtCtx) {
        if (!agentContext || rtCtx.agent_id !== agentContext.agent_id) {
          log(
            `Trigger context from runtime snapshot: ticket=${String(ev.ticket_id || '').slice(0, 8)} ` +
              `agent=${rtCtx.agent_id.slice(0, 8)} (event target=${String(eventAgentId).slice(0, 8) || '_'})`,
          );
        }
        agentContext = rtCtx;
      }
    }
    try {
      agentContext = await this.#scopeAgentContext(agentContext, ev.account_id);
    } catch {
      // A rejected key or temporary validation outage must reach the server's
      // retry queue, never disappear as an unacknowledged stream exception.
      log('Trigger refused: runtime API key could not be prepared');
      this.#ackDispatch(ev, 'nack', 'runtime_api_key_unavailable');
      return;
    }
    const envConfig = parseEnvironmentConfig(ev.environment_config);
    if (
      selfAgentId &&
      eventAgentId &&
      selfAgentId !== eventAgentId &&
      !agentContext
    ) {
      log(`Trigger dropped (not for this agent): target=${eventAgentId} self=${selfAgentId}`);
      this.#reportAgentContextMiss(
        'Trigger',
        this.#agentContextMissReason(eventAgentId),
        eventAgentId,
      );
      return;
    }

    // ── ticket 467f714a: harness session-limit defer gate ──
    // A prior session-limit exit (`You've hit your session limit · resets …`)
    // opened a per-agent defer window: until the reset instant every spawn hits the
    // SAME account session wall and dies, so the supervisor's force-respawn storm +
    // role-mention re-dispatch only burn doomed sessions and race twin provisioning
    // (exactly d34075b5's twin + duplicate-rebase-strand incident). While the window
    // is live we DON'T spawn — we coalesce each re-dispatch into a SINGLE pending
    // intent per (ticket, role, agent) and replay it exactly once at reset (see
    // SessionLimitDeferStore). An explicit operator `manual` trigger bypasses (escape
    // hatch, mirroring RoleSpawnSuppressor — a human who switched accounts / knows
    // better recovers immediately; if it re-hits the wall it just re-records the
    // window). Placed before the provisioning single-flight so a deferred trigger
    // never even reserves a slot.
    const deferAgentId = ev.actor_name || '';
    if (typeof ev.ticket_id === 'string' && ev.ticket_id && ev.trigger_source !== 'manual') {
      const defer = this.#sessionDefer.deferState(deferAgentId);
      if (defer.deferred) {
        const { created } = this.#sessionDefer.addPendingIntent(
          deferAgentId,
          { ticketId: ev.ticket_id, role: ev.action || '', agentId: deferAgentId },
          raw,
          { kind: 'trigger' },
        );
        log(
          `Trigger deferred — harness session limit: ticket=${ev.ticket_id.slice(0, 8)} ` +
            `role=${ev.action || '_'} agent=${deferAgentId.slice(0, 8) || '_'} ` +
            `source=${ev.trigger_source || '_'} until=${
              defer.deferUntilMs ? new Date(defer.deferUntilMs).toISOString() : '?'
            } (${created ? 'new pending intent' : 'coalesced'})`,
        );
        // One audit comment per newly-deferred ticket-role — the "audit-visible
        // defer 사유"; repeats of the same ticket-role coalesce silently.
        if (created) this.#postDeferAuditComment(ev.ticket_id, defer.resetLabel ?? '');
        return;
      }
    }

    // ticket feaa7ab0: suppress the supervisor re-dispatch storm. When this
    // ticket-role already aborted preflight for a durable blocker, a SUPERVISOR-
    // sourced re-trigger inside the cooldown window is dropped BEFORE we re-run
    // the (racy, git-heavy) provisioning — this is what actually stops the
    // repeated spawn/provision churn and the live-twin window. Human / state-
    // changed triggers (comment, manual, manager_restart, column_move) are not
    // `supervisor` sourced, so they always pass and let an operator recover
    // immediately after fixing the environment.
    const fromSupervisor = ev.trigger_source === 'supervisor';
    const suppression = this.#spawnSuppressor.shouldSuppress(ev.ticket_id, ev.action, {
      now: Date.now(),
      fromSupervisor,
    });
    if (suppression.suppress) {
      log(
        `Trigger suppressed — ticket-role in provisioning-failure backoff: ticket=${ev.ticket_id} role=${ev.action} blocker=${suppression.kind} aborts=${suppression.count} age=${Math.round((suppression.sinceMs ?? 0) / 1000)}s (supervisor re-dispatch dropped; fix env then comment/manual-trigger to recover)`,
      );
      return;
    }

    // ── ticket 3d180f85: provision-spanning single-flight gate ──
    // Reserve the (ticket, role, agent) key BEFORE the worktree provisioning in
    // #dispatchTriggerBody (the previously-unguarded window). A concurrent
    // same-key trigger — a supervisor re-send arriving while the first dispatch
    // is still provisioning/spawning — is suppressed here instead of double-
    // provisioning and twin-spawning past the spawn-window guards. The
    // reservation lives in the AUTHORITATIVE TicketSessionManager._inflight
    // registry (the same pid-checked map the spawn consults) when persistent
    // ticket sessions are on — the default and the config the twin incident was
    // observed under; a process-local fallback slot covers the persistent-off
    // (one-shot-only) config, whose spawn authority is findDuplicateSpawn.
    const dispatchAgentId = ev.actor_name || '';
    const inflightKey =
      typeof ev.ticket_id === 'string' && ev.ticket_id
        ? InflightDispatchTracker.key(ev.ticket_id, ev.action || '', dispatchAgentId)
        : null;
    // ticket 467f714a blocker #1: remember this proceeding trigger's raw keyed by
    // (ticket, role, agent). If its spawned session later dies of a harness session
    // limit, recordHarnessSessionLimit seeds this exact raw as the durable re-drive
    // intent — so the work resumes at reset even if NO further trigger arrives.
    // Reached only past the defer + suppression gates (a deferred/suppressed trigger
    // returned earlier), so we only remember triggers we actually act on.
    if (inflightKey) this.#rememberTriggerRaw(inflightKey, raw);
    const delegationCfg = (this.#config as any)?.delegation ?? {};
    const canAuthoritative =
      delegationCfg.enabled !== false &&
      delegationCfg.persistentTicketSessions !== false &&
      typeof this.#ticketSessionManager?.tryReserveDispatch === 'function';
    let reservation: DispatchReservation | null = null;
    if (inflightKey) {
      if (canAuthoritative) {
        reservation = this.#ticketSessionManager!.tryReserveDispatch!(
          ev.ticket_id,
          ev.action || '',
          dispatchAgentId,
        );
      } else {
        const acq = this.#inflightDispatch.tryAcquireFallback(inflightKey, {
          ticketId: ev.ticket_id,
          role: ev.action || '',
          agentId: dispatchAgentId,
        });
        // ticket 6de97a41 (fdf6714e 후속): acq.evicted를 버리지 않고 그대로 전파해야
        // 아래의 zombie reservation reclaimed 로그가 fallback 모드에서도 발화한다.
        reservation = { acquired: acq.acquired, live: false, holderAlive: acq.holderAlive, nonce: acq.nonce, evicted: acq.evicted };
      }
      if (!reservation.acquired) {
        // A fresh spawn for this exact key is already provisioning/spawning →
        // this is the twin. Bump the reason metric, capture THIS suppressed
        // force event's own raw payload to replay (blocker #1 — replaying the
        // holder's identity instead would be deduped away), and post at most one
        // throttled note.
        const isForce = ev.force_respawn === true;
        const { surface } = this.#inflightDispatch.recordSuppression(
          'inflight_dispatch',
          inflightKey,
          {
            force: isForce,
            raw,
            // ticket c249a47e: this trigger's column workflow is owed a replay if
            // the seat holder can't be running it. The tracker applies the
            // holder-kind half of that test (mention only); this flag is the
            // source half — see MENTION_HOLDER_SERVES_TRIGGER_SOURCES.
            columnWorkflow: !MENTION_HOLDER_SERVES_TRIGGER_SOURCES.has(String(ev.trigger_source || '')),
          },
        );
        // Process existence is liveness, not model progress. The server applies
        // a bounded quiet-process grace without resetting the supervisor count.
        const reason = reservation.holderAlive ? 'inflight_live_process' : 'inflight_dispatch';
        this.#ackDispatch(ev, 'suppressed', reason);
        log(
          `[dispatch] twin suppressed (${reason}): another dispatch is already ` +
            `provisioning/spawning ticket=${ev.ticket_id.slice(0, 8)} role=${ev.action || '_'} ` +
            `agent=${dispatchAgentId.slice(0, 8) || '_'} force_respawn=${isForce} ` +
            `(suppressed_total=${this.#inflightDispatch.suppressedCount()})`,
        );
        if (surface) {
          // Plain note (no @mention) → never re-triggers an agent. Throttled by
          // the tracker to one post per storm-burst so a supervisor re-send
          // flood doesn't spam the ticket.
          // ticket e341bcc2: metadata.dedupe_key 를 실으면, 새 hold-burst 의
          // post 가 티켓의 마지막 코멘트와 같은 키일 때 서버가 그 자리에서
          // repeat_count/last_repeated_at 만 bump 한다(새 row 아님). 상세 원인
          // (ticket id, reason)은 위 매니저 로그 줄에만 남기고 코멘트 본문에는
          // 넣지 않는다.
          // 리뷰 라운드2(ticket e341bcc2): 이 키는 표시용 로그가 아니라 정확히
          // 같은 (ticket, role, agent) 에만 합쳐야 하는 동작 키다 — 8자 축약은
          // 서로 다른 ticket/agent 가 같은 prefix 를 공유할 때 충돌해 남의
          // 억제 코멘트에 잘못 합쳐질 수 있으므로 전체 식별자를 그대로 쓴다.
          fireAndForgetTool(this.#config, 'add_comment', {
            ticket_id: ev.ticket_id,
            content:
              '⚠️ 중복 dispatch 억제 — 같은 (ticket, role) dispatch 가 이미 진행 중이라 ' +
              '새 트리거를 무시했습니다. force-respawn 이었다면 완료 직후 1회 재실행됩니다.',
            metadata: {
              dedupe_key: `dispatch_suppress:inflight:${ev.ticket_id}:${ev.action || '_'}:${dispatchAgentId || '_'}`,
              // 자동 억제 알림은 activity-log actor_id='system' 으로 기록한다.
              // TicketDispatchService.onComment 가 이 알림을 작업 진전으로
              // 세어 supervisor 재시도 카운트를 초기화하지 않게 한다.
              auto_notice: true,
            },
          });
        }
        return;
      }
      // 좀비 예약 강제 회수(safety valve / TTL): 진행 중인 dispatch 없이 예약만
      // 남아 연속 재시도를 막던 (ticket,role) 예약을 tryReserveDispatch 가
      // 원자적으로 회수하고 새 예약을 잡아 acquired:true 로 반환한 경우다. TTL
      // 만료(stale)는 조용히 재-dispatch 하고, safety valve(연속 억제 N회)는
      // 티켓에 경고를 남겨 운영자가 프로비저닝 hang / codex exit-1 근본원인을
      // 확인하도록 유도한다.
      if (reservation.evicted) {
        log(
          `[dispatch] zombie reservation reclaimed (${reservation.evicted}): ` +
            `재-dispatch 진행 ticket=${ev.ticket_id.slice(0, 8)} role=${ev.action || '_'} ` +
            `agent=${dispatchAgentId.slice(0, 8) || '_'}`,
        );
        if (reservation.evicted === 'safety_valve') {
          // ticket e341bcc2: 문구만 한 줄로 축약하고 합치기(dedupe_key) 대상에서는
          // 제외했다 — 드물게 발생하고, 발생할 때마다 운영자가 프로비저닝 hang /
          // codex exit-1 같은 서로 다른 근본원인을 매번 확인해야 하는 경보라
          // repeat_count 로 뭉개면 오히려 빈도·타이밍 정보가 죽는다.
          fireAndForgetTool(this.#config, 'add_comment', {
            ticket_id: ev.ticket_id,
            content:
              '⚠️ 디스패치 dedupe 강제 해제 (safety valve) — 좀비 예약을 회수하고 재-dispatch 했습니다. ' +
              '반복되면 매니저 로그에서 프로비저닝 hang / codex exit-1 원인을 확인하세요.',
            metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음 — #postDeferAuditComment 참고
          });
        }
      }
    }
    // We placed a reservation to release only when live===false (a fresh spawn);
    // a live reuse placed nothing.
    const reservedFresh = !!reservation && reservation.acquired && !reservation.live;
    // ticket c249a47e: record WHO holds this seat, so a trigger suppressed
    // against it can tell "a twin of the column workflow already running"
    // (nothing owed) from "a mention that will never run it" (replay owed).
    // Only on a fresh reservation — a live-session REUSE places nothing to
    // release, and its follow-up turn lands in the session the ORIGINAL trigger
    // already started, so it must not overwrite that holder's kind.
    if (inflightKey && reservedFresh) this.#inflightDispatch.noteHolder(inflightKey, 'trigger');
    // ticket f0d1da19: replay a single suppressed force-respawn once this
    // dispatch's hold on `inflightKey` ends — shared between the finally below
    // and (via the seat's `onReleased` hook, ticket 77b28217) the spawned
    // process's onExit hook, so whichever of them ends up firing the release
    // runs this exactly once. Logic lives in #replaySuppressedDispatch (ticket
    // 3b8f24ec, widened to column-workflow replays by ticket c249a47e), shared
    // with handleCommentMention's mentionSeat.
    const replaySuppressedDispatch = (): void =>
      this.#replaySuppressedDispatch(inflightKey, ev.ticket_id, ev.action || '');
    // ticket f0d1da19: handleCommentMention holds its claimed seat via
    // SubagentSpawnArgs.onExit for the one-shot's FULL lifetime (ticket
    // e90294e7 round 2) — but handleTrigger's OWN fallback/authoritative
    // reservation used to release unconditionally right here, the instant
    // #dispatchTriggerBody returned (i.e. moments after spawn() merely resolved
    // a pid, not when the spawned one-shot actually exits). A role-mention for
    // the identical (ticket, role, agent) seat arriving in that few-ms window
    // found the seat already free and twin-spawned a second one-shot racing the
    // first. `triggerSeat` is only set when this trigger placed a FRESH
    // reservation (`reservedFresh`); #dispatchTriggerBody flips `.transferred`
    // the instant its one-shot spawn succeeds, wiring the seat's `release`
    // (ticket 77b28217's `createDispatchSeat` — the same factory
    // handleCommentMention's mentionSeat now uses) into that process's onExit
    // hook — from then on this outer finally must not release out from under
    // the still-running one-shot. `promote` mirrors handleCommentMention's
    // round-3 pid attach for BOTH reservation kinds: without it, a seat held via
    // onExit for the one-shot's full (possibly many-minute) turn stays pid:null
    // in whichever registry backs it — TicketSessionManager._inflight
    // (authoritative) or InflightDispatchTracker (fallback, ticket fdf6714e's
    // pid-liveness escape hatch) — so its zombie recovery only ever sees a
    // provisioning-window TTL/safety-valve and can force-evict a perfectly
    // healthy one-shot out from under itself.
    const triggerSeat: DispatchSeat | null = reservedFresh
      ? createDispatchSeat({
          kind: canAuthoritative ? 'authoritative' : 'fallback',
          ticketId: ev.ticket_id,
          role: ev.action || '',
          agentId: dispatchAgentId,
          nonce: reservation!.nonce,
          tsm: this.#ticketSessionManager,
          inflightDispatch: this.#inflightDispatch,
          inflightKey,
          onReleased: replaySuppressedDispatch,
        })
      : null;
    // Release handle for THIS reservation, shared between the finally below
    // and (via the seat above) the spawned process's onExit hook: the seat's
    // release (core CAS release + the force-respawn replay) when a fresh
    // reservation exists, or just the replay when this dispatch instead
    // reused a live session (reservedFresh===false — nothing to CAS-release,
    // but a suppressed force under `inflightKey` from an earlier holder may
    // still be pending).
    const releaseTriggerReservation = (): void => {
      if (triggerSeat) {
        triggerSeat.release();
      } else {
        replaySuppressedDispatch();
      }
    };
    try {
      await this.#dispatchTriggerBody(
        ev,
        agentContext,
        envConfig,
        canAuthoritative && reservedFresh,
        raw,
        opts,
        triggerSeat,
      );
    } finally {
      if (inflightKey && !triggerSeat?.transferred) {
        releaseTriggerReservation();
      }
    }
  }

  /** Provision → spawn body of a ticket trigger (ticket 3d180f85), run under the
   *  single-flight reservation handleTrigger acquired. Split out so one
   *  try/finally in handleTrigger straddles the whole provisioning window —
   *  every `return` / `throw` in here releases the slot, UNLESS the one-shot
   *  spawn branch below claims `triggerSeat` (ticket f0d1da19 — see below).
   *  `dispatchReserved` is true when handleTrigger holds the authoritative
   *  `_inflight` reservation for this key, so the persistent dispatchTrigger
   *  below must defer `_inflight` ownership to the dispatcher. `triggerSeat` is
   *  handleTrigger's OWN reservation release handle, set only when it acquired
   *  a FRESH reservation; the one-shot spawn branch below (fallback mode, or a
   *  declined persistent dispatch falling back to one-shot) transfers ownership
   *  to the spawned process's `onExit` hook on success
   *  (`triggerSeat.transferred = true`) instead of letting handleTrigger's
   *  finally release the seat while the one-shot is still running — mirroring
   *  handleCommentMention's mentionSeat pattern (ticket e90294e7 round 2), INCLUDING
   *  its round-3 pid promotion (`triggerSeat.promote`, mirroring `attachDispatchPid` /
   *  ticket fdf6714e's fallback-tracker equivalent) for BOTH reservation kinds: a
   *  seat transferred to onExit without also being promoted stays pid:null for
   *  the one-shot's whole turn, so its backing registry's zombie recovery only
   *  ever sees a provisioning-window TTL/safety-valve instead of an OS-level
   *  liveness probe (ticket f0d1da19). A successful PERSISTENT dispatch (below)
   *  does NOT set `.transferred`: that session's liveness is tracked separately
   *  (`_getLiveSession`), so releasing `_inflight` the instant dispatch succeeds
   *  is correct as before. */
  async #dispatchTriggerBody(
    ev: any,
    agentContext: AgentExecutionContext | undefined,
    envConfig: ResolvedEnvironmentConfig | null,
    dispatchReserved: boolean,
    raw: string,
    opts?: { onDispatched?: (pid: number | null) => void },
    triggerSeat?: DispatchSeat | null,
  ): Promise<void> {
    // Stock pi intentionally has no MCP client. A ticket session therefore
    // cannot read its ticket or leave the add_comment / move_ticket audit trail
    // that advances AWB. Fail before worktree provisioning or process spawn so
    // this capability gap is visible and cannot degrade into the generic
    // "subagent exited without a comment" fallback. Chat dispatch is handled by
    // separate entry points and remains supported through stdout harvesting.
    if (cliDispatch(agentContext?.cli).ticketDispatch === 'blocked' && ev.ticket_id) {
      if (this.#dispatchBlockers.shouldComment(ev.ticket_id, PI_TICKET_DISPATCH_BLOCK_REASON)) {
        await fireAndForgetTool(this.#config, 'add_comment', {
          ticket_id: ev.ticket_id,
          content: PI_TICKET_DISPATCH_BLOCK_COMMENT,
          metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음 — #postDeferAuditComment 참고
        });
      }
      await fireAndForgetTool(this.#config, 'pend_ticket', {
        ticket_id: ev.ticket_id,
        reason:
          'PI는 현재 MCP 미지원으로 티켓을 자율 진행할 수 없습니다. ' +
          'Claude/Codex 등 AWB MCP 지원 agent로 재배정한 뒤 Resume 하세요 (PI는 chat만 지원).',
      });
      log(
        `Trigger blocked before spawn — PI has no MCP ticket support: ticket=${ev.ticket_id} role=${ev.action}`,
      );
      this.#ackDispatch(ev, 'nack', PI_TICKET_DISPATCH_BLOCK_REASON);
      return;
    }

    // ticket 9f26f091: route this ticket into its own git worktree so a branch
    // switch here can't contaminate another ticket sharing the agent's
    // working_dir. worktree 규약 ②: the worktree lands under
    // `<working_dir>/.awb/wt/` — or `<main_clone_dir>/.awb/wt/` when the project
    // has a main clone folder on this host (docs/tickets.md) — per_ticket|shared
    // picked from the mode the server flattened onto the event. Both the
    // persistent ticket-session and one-shot subagent fallback below read
    // agentContext.cwd, so one rewrite covers both paths.
    const selectedRepo = resolveBootstrapRepository(ev.base_repo, ev.base_branch, envConfig);
    // 선택 결과뿐 아니라 trigger 자체의 저장소 계약도 요구 근거로 보존한다.
    // malformed/부분 payload가 resolve 단계에서 null이 되더라도 "저장소 없음"
    // 모드로 조용히 강등하지 않고 repository preflight에서 원인을 드러낸다.
    const repositoryContextRequired = Boolean(
      selectedRepo || ev.base_repo || ev.repository_context_required === true || envConfig?.repositories.length,
    );
    const repoCredentialStatus = selectedRepo?.resourceId && agentContext?.agent_id
      ? await fetchRepositoryCredentialStatus(this.#config, selectedRepo.resourceId, agentContext.agent_id, ev.account_id)
      : { credential: null, failure: selectedRepo ? 'credential_lookup_not_applicable' : null };
    const repoCredential = repoCredentialStatus.credential;
    const worktreeMode = parseWorktreeMode(ev.worktree_mode);
    const applyWorktree = () => this.#applyWorktreeCwd(
      agentContext,
      ev.ticket_id,
      ev.action,
      worktreeMode,
      typeof ev.max_concurrent_tickets_per_agent === 'number'
        ? ev.max_concurrent_tickets_per_agent
        : undefined,
      selectedRepo ? {
        resourceId: selectedRepo.resourceId,
        url: selectedRepo.url,
        branch: selectedRepo.branch,
        credential: repoCredential,
        // ticket bddb63ee — 서버가 해석한 clone 정책을 flattened event 에서 그대로
        // 넘긴다. 필드가 없는(구버전) 서버면 undefined → 매니저 시스템 기본값.
        clonePolicy: parseClonePolicy(ev.clone_policy),
        mainCloneDir: selectedRepo.mainCloneDir ?? null,
      } : null,
    );
    let worktreeProvision = await applyWorktree();

    // ── ticket d34075b5: shared warm-pool exhaustion fast-path ──────────────
    // A `pool_exhausted` fallback almost always means a LEAKED lease — a worker
    // that died uncleanly (exit-143) before releasing its slot — because the
    // server concurrency gate holds concurrent ticket sessions ≤ N == pool size,
    // so a legitimately-full pool is unreachable in normal single-board operation.
    // The legacy behavior aborted here and waited for the periodic reconcile PLUS a
    // lucky server re-push to recover — the invisible drop e7c87517 could only catch
    // 24h later. Instead:
    //   (1) record the exhaustion on the durable, server-visible heartbeat metric
    //       so an operator sees a leaking / starved pool without log access;
    //   (2) kick an ON-DEMAND lease reclaim immediately (accelerated
    //       reconciliation) — it reuses the SAME live-worker + /proc guards as the
    //       periodic pass, so it never false-reclaims a live worker;
    //   (3) if that freed a slot, retry provisioning INLINE so THIS dispatch
    //       recovers autonomously (no server re-push needed); and
    //   (4) if nothing was reclaimable (a lease still inside the 20-min reclaim
    //       grace, or a genuine transient cross-board contention), hand the trigger
    //       to the manager-owned bounded-backoff RETRY QUEUE and return. The queue
    //       re-drives the dispatch on a backoff AND the instant a slot frees (a
    //       ticket goes terminal, or a periodic/boot reconcile reclaims a leaked
    //       lease), so recovery no longer needs a lucky server re-push — the exact
    //       dependency this ticket removes (review follow-up). This REPLACES the
    //       legacy fall-through to the durable-blocker path (spawnSuppressor.note →
    //       pend-after-3): pool_exhausted is a TRANSIENT, self-healing blocker and
    //       must not be treated like a durable env blocker (bad credential /
    //       not-a-git-repo), which still pends via the path below.
    if (!worktreeProvision.ok && worktreeProvision.reason === 'pool_exhausted') {
      this.#dispatchBlockTracker.record(worktreeProvision.blockerKind || 'worktree:pool_exhausted');
      const reclaimed = this.#poolReclaimTrigger
        ? await this.#poolReclaimTrigger().catch((err: any) => {
            log(`[worktree] on-demand pool reclaim failed: ${err?.message ?? err}`);
            return 0;
          })
        : 0;
      log(
        `[worktree] pool_exhausted for ticket=${String(ev.ticket_id).slice(0, 8)} role=${ev.action} — ` +
          `on-demand reclaim freed ${reclaimed} orphaned lease(s)` +
          (reclaimed > 0 ? '; retrying provisioning inline' : ' (no reclaimable lease — within-grace or genuine contention; queuing retry)'),
      );
      if (reclaimed > 0) worktreeProvision = await applyWorktree();

      if (!worktreeProvision.ok && ev.ticket_id) {
        // Still exhausted after the on-demand reclaim → queue the manager-owned
        // bounded-backoff retry, keyed single-flight on (ticket, role, agent) so a
        // duplicate trigger just refreshes it (no twin). Post the pool-specific
        // comment only for a NEW episode (never the misleading "Git 체크아웃 실패"
        // copy). No pend on the first abort — the queue pends only if it gives up
        // after its attempt bound (genuine sustained contention → operator). Then
        // RETURN: do NOT fall into the durable-blocker path below.
        const meta = { ticketId: ev.ticket_id, role: ev.action || '', agentId: ev.actor_name || '' };
        const { created } = this.#poolRetry.register(meta, raw);
        if (created) {
          await fireAndForgetTool(this.#config, 'add_comment', {
            ticket_id: ev.ticket_id,
            content: POOL_EXHAUSTED_RETRY_COMMENT,
            metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음 — #postDeferAuditComment 참고
          });
        }
        log(
          `[worktree] pool_exhausted — queued manager-owned retry ticket=${String(ev.ticket_id).slice(0, 8)} ` +
            `role=${ev.action} (new_episode=${created}, queued=${this.#poolRetry.size()})`,
        );
        return;
      }
    }

    if (!worktreeProvision.ok) {
      const blockerKind = worktreeProvision.blockerKind || `worktree:${worktreeProvision.reason || 'unknown'}`;
      // ticket d34075b5: durable server-visible signal — count every provisioning
      // block by kind for the instance-heartbeat metric. A `pool_exhausted` block
      // with a ticket_id is fully handled (recorded + queued + returned) in the
      // fast-path above, so this path is durable-blocker-only; the guard covers the
      // degenerate no-ticket_id pool_exhausted case (already counted above → don't
      // double-count).
      if (worktreeProvision.reason !== 'pool_exhausted') {
        this.#dispatchBlockTracker.record(blockerKind);
      }
      // Record the abort per (ticket,role) so the next supervisor re-trigger is
      // suppressed at the gate above — even when the comment below is de-duped.
      const provisionBlock = this.#spawnSuppressor.note(ev.ticket_id, ev.action, blockerKind, Date.now());
      if (ev.ticket_id && this.#dispatchBlockers.shouldComment(ev.ticket_id, blockerKind)) {
        const detailLine = worktreeProvision.detail ? `\n세부: \`${worktreeProvision.detail}\`` : '';
        // Managed, working_dir-relative (credential-free) checkout path that
        // failed verification — completion criterion #5 ("실패 경로").
        const pathLine = worktreeProvision.path ? `\n경로: \`${worktreeProvision.path}\`` : '';
        // Durable env blocker (empty/foreign checkout, not-a-git-repo, …). A
        // transient pool_exhausted never reaches here — it self-heals via the
        // retry queue above — so this copy is unambiguously about a broken checkout.
        const content =
          `⚠️ **티켓 worktree 준비 실패** — 유효한 Git 체크아웃을 확보하지 못해 에이전트를 실행하지 않고 디스패치를 중단했습니다.\n\n` +
          `원인: \`${worktreeProvision.reason || 'unknown error'}\`${detailLine}${pathLine}\n\n` +
          (selectedRepo?.mainCloneDir
            ? `project 저장소·credential과 이 호스트의 main clone 폴더(\`${selectedRepo.mainCloneDir}\` — 해당 project 의 git clone 이거나 빈 폴더여야 한다)를 확인한 뒤 다시 트리거하세요.\n\n`
            : `repository(project), credential과 working_dir 아래 AWB 관리 폴더(\`.awb/base\`, \`.awb/wt\`)를 확인한 뒤 다시 트리거하세요.\n\n`) +
          `_동일 오류로 인한 supervisor 자동 재트리거는 백오프로 억제됩니다 — 환경을 고친 뒤 코멘트/수동 트리거로 재개하세요._`;
        await fireAndForgetTool(this.#config, 'add_comment', {
          ticket_id: ev.ticket_id,
          content,
          metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음 — #postDeferAuditComment 참고
        });
      }
      // ticket 52eedadf: the cooldown backoff above thins the supervisor storm
      // but never STOPS it — a durable blocker keeps getting one probe per window
      // forever, and each probe is a fresh live-twin window. A pre-spawn
      // provisioning abort never reaches an exit handler, so it never fed the
      // circuit-breaker that would otherwise pend (the hole that looped ticket
      // c47194d9 for ~6h). So pend the ticket the moment the block is confirmed
      // durable: a DURABLE blocker (empty/foreign checkout, missing push
      // credential — isDurableProvisioningBlocker) pends on the FIRST abort so the
      // supervisor stops AT ONCE (`provisioning failure → 반복 trigger 없음`); a
      // transient/ambiguous one (path_conflict, resource unavailable) pends only
      // after it re-aborts DEFAULT_PEND_AFTER_ABORTS times, keeping a cooldown
      // self-heal window. Once pended, getAllocatedTickets skips it and the
      // supervisor stops re-emitting BOTH normal and forced triggers, so no strand
      // can spawn until an operator unpends (explicit retry) or a post-unpend green
      // preflight (reprovision success) clears the suppressor below. `shouldPend`
      // is true on exactly ONE abort per episode, so we pend once — no duplicate
      // pended-audit rows — and rely on the server pending gate (not repeated
      // pends) to hold.
      if (ev.ticket_id && provisionBlock.shouldPend) {
        await fireAndForgetTool(this.#config, 'pend_ticket', {
          ticket_id: ev.ticket_id,
          reason: provisioningPendReason({
            kind: blockerKind,
            reason: worktreeProvision.reason,
            detail: worktreeProvision.detail,
            count: provisionBlock.count,
          }),
        });
        log(
          `[worktree] durable provisioning block — pended ticket=${ev.ticket_id} role=${ev.action} blocker=${blockerKind} aborts=${provisionBlock.count}`,
        );
      }
      log(
        `Trigger aborted — ticket worktree verification failed: ticket=${ev.ticket_id} role=${ev.action} reason=${worktreeProvision.reason || 'unknown'} blocker=${blockerKind}${worktreeProvision.path ? ` path=${worktreeProvision.path}` : ''}`,
      );
      // Durable dispatch nack (ticket e7c87517): tell the server the spawn was
      // aborted so its reconciler re-dispatches once the worktree blocker
      // (pool_exhausted / missing repo / …) clears, instead of the trigger
      // silently evaporating — the exact 30603ce6 pool_exhausted incident.
      this.#ackDispatch(ev, 'nack', blockerKind);
      return;
    }

    // Account harness (older servers: board ⊕ account) resolved server-side
    // and flattened onto the event (e9c7a896). Parsed here (ahead of its original single use-site
    // below) so the ticket 48aeab6e CLI-readiness gate immediately below can
    // also read harness.permission_mode.
    const harness = parseHarnessConfig(ev.harness_config);

    // ticket 5851e435: 이 디스패치의 effective permission policy. Agent trust
    // (`runtime_config.permission_mode`)가 account harness
    // `permission_mode` 를 이긴다. spawn 사이트(SubagentManager /
    // BaseSessionManager)는 같은 함수로 같은 값을 다시 계산하므로, 게이트 ·
    // 컨텍스트 계약 · 실제 argv 가 한 규칙을 공유한다.
    const permissionPolicy = resolveEffectivePermissionPolicy({
      trust: agentContext?.runtime_config?.permission_mode,
      harnessMode: harness?.permission_mode,
    });

    // ticket 48aeab6e: CLI account-trust / provider-auth readiness. Unlike
    // the push-credential gate below (assignee-only — only that role pushes),
    // this applies to EVERY role: any role's CLI spawn can hit an unapproved
    // account trust dialog or an expired, unrenewable OAuth session, and
    // both fail the CLI process itself before it does anything useful.
    // Catching it here (before spawn) saves the session/turn a doomed spawn
    // would burn and gives the operator ONE actionable comment instead of a
    // repeating "agent exited immediately" mystery (the incident that
    // motivated this ticket: a planner dispatch failed repeatedly on
    // checkout trust + an expired OAuth session while the assignee sat idle
    // across multiple supervisor cycles).
    //
    // ticket 73772059: hermes 는 이 게이트에서 제외한다. createAdapter('hermes')
    // 는 무조건 RuntimeSelectionError('runtime_unavailable') 를 던진다 — Hermes
    // 는 파일 기반 CLI trust dialog/credential 파일을 조회할 개념 자체가 없는
    // ACP 런타임이라 이 게이트의 전제가 애초에 성립하지 않는다. 이 가드가
    // 없으면 cli_home_dir 가 cli 타입과 무관하게 모든 agent 에 대해 채워져
    // 있어서(agent-manager-commands.ts 참고) hermes-cli role 디스패치가 항상 이
    // 블록에 진입했고, 잡히지 않은 throw 가 #ackDispatch 실행 전에
    // #dispatchTriggerBody 를 크래시시켰다(ack 자체가 없음 — 'processed'도
    // 'nack'도 아님). Hermes 는 자체 readiness 개념(RuntimeSupervisor/ACP
    // 세션의 runtime_config.permission_mode)을 따로 갖고 있으며, 아래 Hermes
    // 분기에서 별도로 처리된다.
    if (ev.ticket_id && agentContext?.cwd && agentContext?.cli_home_dir && !isAcpRuntime(agentContext?.cli)) {
      const adapter = createRuntimeCliAdapter(agentContext.cli);
      // ticket 5851e435: trust 게이트도 spawn argv 와 **같은** effective
      // policy 를 본다. 예전엔 harness `permission_mode` 하나만 보고 판단해서,
      // `trusted` 로 표시된 에이전트가 보드 harness 값 때문에 대화형 trust
      // 대화상자 게이트에 걸려 Pending 으로 떨어졌다.
      log(
        `[cli-permission] ticket=${ev.ticket_id} role=${ev.action || ''} ` +
          `cli=${agentContext.cli} ${describePermissionPolicy(permissionPolicy)}`,
      );
      const trustRequired = adapter.requiresWorkspaceTrust(permissionPolicy);
      // ticket 152e3606 리뷰 반영: bypassPermissions(harness 미설정 또는
      // 명시적 bypassPermissions — trustRequired=false)일 때만 계정
      // trust를 미리 시딩한다. 이 디스패치 자체엔 trust가 무관하지만(스킵
      // 플래그가 이미 대화상자를 우회한다), 같은 폴더가 나중에 non-bypass
      // harness로 재사용되거나 Action/QA run이 같은 cwd를 재사용할 때를
      // 대비해 미리 해 둔다. 반대로 trustRequired=true(운영자가 명시적으로
      // bypassPermissions 아닌 permission_mode를 설정한 경우)에는 절대
      // 시딩하지 않는다 — ticket 48aeab6e가 설계한 "사람이 trust를 직접
      // 확인해야 한다"는 계약을 그대로 지킨다
      // (cli-readiness-block-pend.test.mjs의 "pends on the first abort"
      // 케이스가 이 계약을 고정해둔다).
      //
      // await하지 않고 fire-and-forget으로 던진다 — await를 걸면 이 핫
      // 디스패치 경로에 새 async yield point가 생겨 동시 트리거 처리
      // 순서를 흔든다(실측: dispatch-inflight-guard.test.mjs의 "두 동시
      // force-respawn → 정확히 1회만 재실행" 테스트가 await 버전에서
      // 깨졌다). 이 디스패치의 진행 여부가 시딩 완료를 기다릴 필요가
      // 없으므로(현재 스폰엔 trust가 무관) 안전하다.
      if (!trustRequired) {
        void adapter.ensureWorkspaceTrust(agentContext.cli_home_dir, agentContext.cwd).catch((err: any) => {
          log(
            `[cli-trust] background ensureWorkspaceTrust failed: ticket=${ev.ticket_id} cli=${agentContext.cli} ` +
              `cwd=${agentContext.cwd}: ${String(err?.message ?? err)}`,
          );
        });
      }
      const trustMeta = trustRequired
        ? await adapter.readTrustMeta(agentContext.cli_home_dir, agentContext.cwd)
        : null;
      let readiness = decideCliTrustReadiness({ required: trustRequired, probe: trustMeta });
      if (readiness.ok) {
        const credentialMeta = await adapter.readCredentialMeta(agentContext.cli_home_dir);
        readiness = decideCliAuthReadiness({ probe: credentialMeta, now: Date.now() });
      }
      if (!readiness.ok) {
        const blockerKind = readiness.reason || 'cli_readiness_unavailable';
        this.#dispatchBlockTracker.record(blockerKind);
        // Same durable-blocker de-dup + escalation as the worktree/push
        // gates: record the abort so the next supervisor re-trigger for this
        // ticket-role is suppressed, then pend on the episode's FIRST abort
        // (both reasons are in DURABLE_BLOCKER_REASONS — never self-heal).
        const provisionBlock = this.#spawnSuppressor.note(ev.ticket_id, ev.action, blockerKind, Date.now());
        if (this.#dispatchBlockers.shouldComment(ev.ticket_id, blockerKind)) {
          const isTrust = blockerKind === 'cli_trust_required';
          const content = isTrust
            ? `⚠️ **CLI account trust 미승인** — 이 CLI(\`${agentContext.cli}\`)의 account trust 승인이 확인되지 않아 에이전트를 실행하지 않고 디스패치를 중단했습니다.\n\n` +
              `세부: \`${readiness.detail || ''}\`\n\n` +
              `이 보드/계정 harness의 \`permission_mode\`를 \`bypassPermissions\`로 되돌리거나, ` +
              `\`${agentContext.cli_home_dir}/.claude.json\`의 \`projects["${agentContext.cwd}"].hasTrustDialogAccepted\`를 \`true\`로 설정한 뒤 다시 트리거하세요.\n\n` +
              `_동일 오류로 인한 supervisor 자동 재트리거는 억제됩니다 — trust를 수정한 뒤 티켓을 unpend(User 탭의 ▶ Resume) 하세요._`
            : `⚠️ **CLI 인증 만료** — 이 CLI(\`${agentContext.cli}\`)의 OAuth 세션이 만료되었고 자동 갱신할 refresh token도 없어 에이전트를 실행하지 않고 디스패치를 중단했습니다.\n\n` +
              `세부: \`${readiness.detail || ''}\`\n\n` +
              `해당 agent의 CLI 자격 증명을 재발급/재로그인한 뒤 다시 트리거하세요.\n\n` +
              `_동일 오류로 인한 supervisor 자동 재트리거는 억제됩니다 — 자격 증명을 고친 뒤 unpend 하세요._`;
          await fireAndForgetTool(this.#config, 'add_comment', {
            ticket_id: ev.ticket_id,
            content,
            metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음 — #postDeferAuditComment 참고
          });
        }
        if (provisionBlock.shouldPend) {
          await fireAndForgetTool(this.#config, 'pend_ticket', {
            ticket_id: ev.ticket_id,
            reason: provisioningPendReason({
              kind: blockerKind,
              reason: readiness.reason,
              detail: readiness.detail,
              count: provisionBlock.count,
            }),
          });
          log(
            `[cli-readiness] durable provisioning block — pended ticket=${ev.ticket_id} role=${ev.action} blocker=${blockerKind} aborts=${provisionBlock.count}`,
          );
        }
        log(
          `Trigger aborted — CLI readiness check failed: ticket=${ev.ticket_id} role=${ev.action} reason=${blockerKind} cli=${agentContext.cli}`,
        );
        this.#ackDispatch(ev, 'nack', blockerKind);
        return;
      }
    }

    // 리뷰 라운드2 지적 #3: approve 는 "AWB 에 승인을 요청한다"는 뜻인데, 그
    // 요청을 실제로 만들 수 있는 런타임은 ACP 승인 프로토콜을 가진 것뿐이다.
    // 그런 훅이 없는 런타임에서 그냥 실행하면 운영자가 고른 의미가 조용히
    // "묻지 않고 거부한다"로 바뀌므로, 정직한 capability 표기에 그치지 않고
    // **실행 자체를 막고** 사람에게 결정을 넘긴다. 이 티켓의 "Pending 은 실제
    // 사람 승인 gate 에만" 규칙을 어기는 게 아니라 그 사례다 — 런타임이 승인을
    // 물을 수 없으니 사람이 trust 를 직접 정해야 한다.
    if (ev.ticket_id && agentContext?.cli) {
      let runtimeApprovals: boolean | null = null;
      try {
        runtimeApprovals = getRuntimeDescriptor(agentContext.cli).capabilities.native_approvals;
      } catch {
        // 미지의 런타임 id — 스폰은 어차피 자기 이유로 실패한다. 여기서 판정을
        // 지어내지 않고 통과시킨다.
      }
      const approveGate = runtimeApprovals === null
        ? { blocked: false as const }
        : decideApproveDispatch(permissionPolicy, {
            id: agentContext.cli,
            native_approvals: runtimeApprovals,
          });
      if (approveGate.blocked) {
        const blockerKind = approveGate.reason || APPROVE_BLOCKER_REASON;
        this.#dispatchBlockTracker.record(blockerKind);
        const provisionBlock = this.#spawnSuppressor.note(ev.ticket_id, ev.action, blockerKind, Date.now());
        if (this.#dispatchBlockers.shouldComment(ev.ticket_id, blockerKind)) {
          await fireAndForgetTool(this.#config, 'add_comment', {
            ticket_id: ev.ticket_id,
            content:
              `⚠️ **승인 경로 없는 approve 등급** — 이 Agent 의 trust 가 \`approve\` 인데 ` +
              `런타임 \`${agentContext.cli}\` 는 실행 중 권한 요청을 AWB 승인 경로로 올릴 수 ` +
              `없어(native_approvals=false) 에이전트를 실행하지 않고 디스패치를 중단했습니다.\n\n` +
              `승인 없이 제한 모드로 계속 실행하면 운영자가 고른 "사람이 승인한다"가 조용히 ` +
              `"묻지 않고 거부한다"로 바뀝니다. 아래 중 하나로 의도를 명시해 주세요.\n\n` +
              `1. Agent 의 \`runtime_config.permission_mode\` 를 \`trusted\` 로 — 명시적 허용\n` +
              `2. \`strict\` 로 — 명시적 거부(최소 권한)\n` +
              `3. 이 Agent 를 승인 요청을 지원하는 런타임(현재 \`hermes\`)으로 이동\n\n` +
              `_동일 사유의 supervisor 자동 재트리거는 억제됩니다 — 값을 고친 뒤 티켓을 ` +
              `unpend(User 탭의 ▶ Resume) 하세요._`,
            metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음
          });
        }
        if (provisionBlock.shouldPend) {
          await fireAndForgetTool(this.#config, 'pend_ticket', {
            ticket_id: ev.ticket_id,
            reason: provisioningPendReason({
              kind: blockerKind,
              reason: approveGate.reason,
              detail: approveGate.detail,
              count: provisionBlock.count,
            }),
          });
        }
        log(
          `Trigger aborted — approve tier has no approval bridge: ticket=${ev.ticket_id} ` +
            `role=${ev.action || ''} cli=${agentContext.cli} ${describePermissionPolicy(permissionPolicy)}`,
        );
        this.#ackDispatch(ev, 'nack', blockerKind);
        return;
      }
    }

    // ticket a3047a86: push-credential readiness. A repo with no usable
    // credential fails `git push` with `could not read Username for
    // 'https://github.com'` — after the agent already did all the work (this
    // stalled ticket 8436f96f's Merging twice). Scoped to the assignee role,
    // the only role that pushes (feature branch at In Progress, main at
    // Merging); reviewer/planner never push, so gating them would wedge review.
    // The assignee's In Progress push means this catches the failure at the
    // latest before Merging (usually earlier). verifyPushReadiness fails open
    // on anything but a confirmed auth rejection.
    if (
      ev.action === 'assignee'
      && ev.ticket_id && selectedRepo?.url && this.#worktreeManager && agentContext?.cwd
    ) {
      // A main clone is the operator's checkout and may push over its own remote
      // (e.g. ssh) — probe what the worktree will actually push to (its origin),
      // not the project's https URL, or an ssh-only host is falsely blocked.
      const worktreeManager = this.#worktreeManager;
      const pushCwd = agentContext.cwd;
      const readiness = await withGitHostEnv(
        await agentGitEnvFor(this.#config, agentContext.account_id, `[push-readiness] ticket=${ev.ticket_id.slice(0, 8)}`),
        () => worktreeManager.verifyPushReadiness(pushCwd, selectedRepo.mainCloneDir ? undefined : selectedRepo.url),
      );
      if (!readiness.ok) {
        const blockerKind = readiness.reason || 'push_credential_unavailable';
        // ticket d34075b5: durable server-visible signal — count the push-credential
        // block for the instance-heartbeat metric (mirrors the worktree path).
        this.#dispatchBlockTracker.record(blockerKind);
        // Same durable-blocker backoff as the worktree path: record so the next
        // supervisor re-trigger for this ticket-role is dropped at the gate.
        const provisionBlock = this.#spawnSuppressor.note(ev.ticket_id, ev.action, blockerKind, Date.now());
        if (this.#dispatchBlockers.shouldComment(ev.ticket_id, blockerKind)) {
          await fireAndForgetTool(this.#config, 'add_comment', {
            ticket_id: ev.ticket_id,
            content:
              `⚠️ **Git push 자격 증명 미확인** — 원격 인증이 준비되지 않아 작업을 시작하지 않고 디스패치를 중단했습니다.\n\n` +
              `원격: \`${selectedRepo.url}\`\n` +
              `원인: \`${readiness.detail || 'push credential unavailable'}\`\n\n` +
              `이 repository resource 에 GitHub 자격 증명(토큰)을 설정하거나 push 가능한 환경으로 전환한 뒤 다시 트리거하세요. ` +
              `(Merging 단계의 push 실패로 CLI 세션을 낭비하지 않도록 dispatch 전에 검증합니다.)`,
            metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음 — #postDeferAuditComment 참고
          });
        }
        // ticket 52eedadf: a missing push credential is likewise durable (an
        // operator must add it) — escalate the same way as the worktree path so
        // the supervisor stops re-triggering once the episode is confirmed durable.
        if (provisionBlock.shouldPend) {
          await fireAndForgetTool(this.#config, 'pend_ticket', {
            ticket_id: ev.ticket_id,
            reason: provisioningPendReason({
              kind: blockerKind,
              reason: readiness.reason,
              detail: readiness.detail,
              count: provisionBlock.count,
            }),
          });
          log(
            `[push-credential] durable provisioning block — pended ticket=${ev.ticket_id} role=${ev.action} blocker=${blockerKind} aborts=${provisionBlock.count}`,
          );
        }
        log(
          `Trigger aborted — push credential unavailable: ticket=${ev.ticket_id} detail=${readiness.detail || ''}`,
        );
        // Durable dispatch nack (ticket e7c87517) — same recovery as the
        // worktree abort above: the server reconciler re-dispatches once a
        // usable push credential is attached.
        this.#ackDispatch(ev, 'nack', blockerKind);
        return;
      }
    }

    // Preflight fully green (worktree + push credential): clear any recorded
    // blocker so a later failure after recovery posts fresh and retries run, and
    // re-arm the ticket-role spawn suppressor so a future break backs off afresh.
    if (ev.ticket_id) {
      this.#dispatchBlockers.clear(ev.ticket_id);
      this.#spawnSuppressor.clear(ev.ticket_id, ev.action);
      // ticket d34075b5: the pool recovered for this (ticket, role, agent) — drop
      // any queued pool_exhausted retry. Covers all recovery routes: inline (reclaim
      // >0), a retry attempt that succeeded, and a server re-push that happened to
      // land after the pool freed on its own. A no-op when nothing was queued.
      this.#poolRetry.resolve({ ticketId: ev.ticket_id, role: ev.action || '', agentId: ev.actor_name || '' });
    }

    // worktree 규약 ④: name the ACTUAL work folder in the trigger prompt. The
    // server bakes a `{{AWB_WORK_FOLDER}}` placeholder into every non-merging
    // column workflow guide and ships only the working_dir-RELATIVE path
    // (ev.worktree_rel_path) — it never knows the absolute working_dir. We fill
    // the token with the concrete spawn cwd #applyWorktreeCwd just resolved
    // (agentContext.cwd == the real worktree/base dir the child runs in),
    // falling back to the relative path only when no cwd is resolvable. Gated on
    // ev.worktree_rel_path so a pre-④ server (field absent) leaves the prompt
    // byte-identical. Rewriting ev.column_prompt.content ONCE here covers all
    // three downstream compose sites — one-shot subagent, persistent first turn,
    // and follow-up turn — which each read ev.column_prompt.
    if (ev.worktree_rel_path && ev.column_prompt && typeof ev.column_prompt.content === 'string') {
      const workFolder = agentContext?.cwd || ev.worktree_rel_path;
      ev.column_prompt = {
        ...ev.column_prompt,
        content: injectWorkFolder(ev.column_prompt.content, workFolder),
      };
    }

    // harness was already parsed above (ahead of the ticket 48aeab6e
    // CLI-readiness gate); both the persistent-session and one-shot paths
    // below ship it to their spawn site.
    //
    // An unselected backend stays native; host flags never supply a fallback.
    const runtimeProfile = resolveTriggerRuntimeProfile(ev.cli_runtime_profile);
    if (harness) {
      log(
        `Trigger carries harness_config: ticket=${ev.ticket_id} keys=${Object.keys(harness).join(',')}`,
      );
    }

    // Ticket-level abstract effort preset (separate channel from harness). The
    // server resolves the matched preset and flattens it onto the event as
    // `effort_preset`; both spawn paths below pick the per-CLI slice at their
    // spawn site (claude → --effort + ultracode keyword; codex/antigravity →
    // model-only). Board-less servers send null — effort then rides the
    // RuntimeSpec (`runtime.runtime_config.extra.effort` → agentContext), which
    // the same spawn sites already apply ahead of any preset slice.
    const effortPreset = parseEffortPreset(ev.effort_preset);
    const runtimeEffort = typeof agentContext?.runtime_config?.extra?.effort === 'string'
      ? agentContext.runtime_config.extra.effort as string
      : null;
    if (effortPreset) {
      log(
        `Trigger carries effort_preset: id=${effortPreset.id}${effortPreset.label ? ` (${effortPreset.label})` : ''} ticket=${ev.ticket_id}`,
      );
    }

    // Environment variables are process-only. Repository checkout is
    // exclusively owned by WT/QA provisioning and never happens here.
    //
    // Also expose the manager-resolved folder contract to child processes.
    // Prompts alone are not a reliable machine-readable boundary: project build
    // scripts can otherwise create a second `_compilecheck_*` worktree and throw
    // away the shared slot's warm Unity Library. Reserved AWB_* keys are layered
    // last so an environment config cannot spoof the actual provisioned cwd/mode.
    const envVars = buildDispatchEnvVars(
      envConfig?.env_vars,
      agentContext?.cwd,
      worktreeMode,
      ev.ticket_id,
    );
    // 티켓 41e69c91: per_ticket(기본값)에는 지금까지 폴더 경계 정책이
    // 전혀 전달되지 않았다 — prompts.ts 호출은 'shared'에만 있었다. 두 모드
    // 모두 worktreeInstructionsFor를 거치게 해서, leaf 문구 함수뿐 아니라
    // 모드 선택 로직 자체도 테스트로 검증되게 한다.
    const worktreeInstructions = [
      worktreeInstructionsFor(worktreeMode, agentContext?.cwd || ''),
      repositoryContextInstructions(worktreeProvision.repositoryContext),
      worktreeProvision.recoveryInstructions || '',
    ].filter(Boolean).join('\n\n');

    // Hermes는 RuntimeSupervisor가 이 dispatch에 AWB 하나를 직접 주입한다.
    // CLI 경로는 실제 spawn에 넘길 관리형 mcp-config를 읽어 진단 계약이
    // 설정 파일과 어긋나지 않게 한다. 읽을 수 없으면 추정하지 않고 빈 목록이다.
    const activeMcpServers = isAcpRuntime(agentContext?.cli)
      ? ['awb']
      : await readMcpConfigServerNames(agentContext?.mcp_config_path || '');

    const attachContextContract = (ticket: any, sessionMode: 'persistent' | 'stateless' | 'hermes') => {
      if (!ticket) {
        throw new AgentContextPreflightError('ticket', 'ticket context 조회 결과가 없습니다');
      }
      // REST ticket payload보다 trigger envelope가 dispatch 시점의 최신 확정값이다.
      // 계약 preflight 전에 병합해야 누락을 숨기지 않으면서 정상 dispatch도 통과한다.
      ticket.id = ticket.id || ev.ticket_id || '';
      ticket.current_column_id = ev.current_column_id || ticket.current_column_id || '';
      ticket.current_column_name = ev.current_column_name || ticket.current_column_name || '';
      ticket.current_column_kind = ev.current_column_kind || ticket.current_column_kind || '';
      // board-less 서버(docs/tickets.md): trigger 의 status 가 정본이다. REST 티켓의
      // `status` 는 구버전 서버에서 legacy 값이라 직접 믿지 않고, trigger 값만 표식으로
      // 남긴다(ticket-status.ts → ticketWorkflowStatus). project 요약도 같은 출처.
      const triggerStatus = parseTicketStatus(ev.status);
      if (triggerStatus) ticket.__awb_status = triggerStatus;
      if (ev.project && typeof ev.project === 'object') ticket.__awb_project = ev.project;
      ticket.__awb_role = ev.action || '';
      ticket.__awb_enforce_context_contract = true;
      ticket.__awb_repository_context = worktreeProvision.repositoryContext;
      // 안전한 no-worktree fallback은 의도된 실행 모드라 repository=null을
      // 허용한다. provisioning이 repository contract를 확정했다고 표시한 경우만
      // 이후 누락을 preflight 오류로 취급한다.
      // 안전한 provisioning fallback은 실패 원인과 복구 범위를 전달해 Agent가
      // 저장소 준비 자체를 복구하는 명시적 예외다. 이 경로에서는 아직 완성된
      // repository context가 없다는 사실이 정상이며, 그 외 누락만 fail-closed한다.
      const requirePreparedRepository = repositoryContextRequired && !worktreeProvision.recoveryInstructions;
      ticket.__awb_require_repository_context = requirePreparedRepository;
      if (requirePreparedRepository && !worktreeProvision.repositoryContext) {
        throw new AgentContextPreflightError('repository', '연결된 저장소의 준비 결과가 없습니다');
      }
      ticket.__awb_harness = harness;
      ticket.__awb_runtime_profile = runtimeProfile;
      ticket.__awb_session_mode = sessionMode;
      ticket.__awb_effort = effortPreset?.id ?? runtimeEffort ?? null;
      ticket.__awb_context_metadata = {
        remoteUrl: selectedRepo?.url ?? null,
        defaultBranch: selectedRepo?.defaultBranch ?? worktreeProvision.repositoryContext?.defaultBranch ?? null,
        credentialAvailable: selectedRepo ? Boolean(repoCredential) : null,
        credentialFailure: selectedRepo ? repoCredentialStatus.failure : null,
        // ticket 5851e435 — 에이전트가 보는 값도 실제 적용된 effective policy 로
        // 통일한다. harness 문자열만 노출하면 Agent trust 로 결정된 실제 등급이
        // 프롬프트에서 보이지 않는다.
        permissionMode: permissionPolicy.tier,
        sandbox: permissionPolicy.tier,
        requestedGitOperation: ev.action === 'assignee' ? 'commit_and_push' : 'read_only',
        mcpServers: activeMcpServers,
        relatedTickets: ticket.related_tickets ?? [],
        recentDecisions: ticket.recent_decisions ?? [],
        unresolvedQuestions: ticket.unresolved_questions ?? [],
        verificationCommands: ticket.verification_commands ?? [],
      };
      if (ticket.__awb_repository_context) {
        Object.assign(ticket.__awb_repository_context, {
          remoteUrl: selectedRepo?.url,
          defaultBranch: selectedRepo?.defaultBranch ?? ticket.__awb_repository_context.defaultBranch,
          fetchedSha: ticket.__awb_repository_context.baseSha,
          credentialAvailable: selectedRepo ? Boolean(repoCredential) : null,
          credentialFailure: selectedRepo ? repoCredentialStatus.failure : null,
        });
      }
      log(
        `Agent context v${AGENT_CONTEXT_VERSION}: ticket=${ev.ticket_id} role=${ev.action || ''} ` +
        `cwd=${worktreeProvision.repositoryContext?.cwd || agentContext?.cwd || ''} ` +
        `resource=${worktreeProvision.repositoryContext?.resourceId || ''} ` +
        `branch=${worktreeProvision.repositoryContext?.workingBranch || ''} ` +
        `base=${worktreeProvision.repositoryContext?.baseSha || ''} ` +
        `head=${worktreeProvision.repositoryContext?.currentSha || ''} ` +
        `dirty=${worktreeProvision.repositoryContext?.dirty ?? false} ` +
        `repositoryRequired=${repositoryContextRequired} ` +
        `model=${harness?.model || runtimeProfile?.model || agentContext?.model || ''} ` +
        `permission=${describePermissionPolicy(permissionPolicy)} ` +
        `mcp=${activeMcpServers.join(',') || 'none'} session=${sessionMode}`,
      );
      return ticket;
    };

    // Hermes is an ACP runtime owned by RuntimeSupervisor. Once selected it
    // never crosses into the CLI session/subagent fallback paths.
    if (agentContext && isAcpRuntime(agentContext.cli)) {
      try {
        const ticket = attachContextContract(await fetchTicketContext(this.#config, ev.ticket_id), 'hermes');
        if (ticket) {
          ticket.current_column_id = ev.current_column_id || ticket.current_column_id || '';
          ticket.current_column_name = ev.current_column_name || ticket.current_column_name || '';
          ticket.current_column_kind = ev.current_column_kind || ticket.current_column_kind || '';
        }
        if (ticket && selectedRepo) {
          ticket.base_repo = dispatchedBaseRepo(selectedRepo);
          ticket.base_branch = selectedRepo.branch;
        }
        const rolePrompt = ev.role_prompt || '';
        const taskText =
          this.#prompts?.composeTriggerPrompt(
            ticket,
            rolePrompt,
            ev.ticket_prompt || '',
            ev.ticket_id,
            ev.column_prompt || null,
          ) ?? `[trigger] ${ev.ticket_id}`;
        const result = await this.#dispatchHermes({
          agentContext,
          runId: `ticket:${ev.ticket_id}:${ev.action || '_'}`,
          leaseId: String(ev.worktree_lease_id || `cwd:${agentContext.cwd}`),
          systemContext: [
            rolePrompt,
            harness?.system_prompt_append || '',
            `Trigger source: ${ev.trigger_source || 'unknown'}`,
          ].filter(Boolean).join('\n\n'),
          task: taskText,
          skillSnapshot: ev.skill_snapshot ?? null,
        });
        log(
          `Trigger dispatched through Hermes ACP: ticket=${ev.ticket_id} ` +
          `session=${result.sessionId} stop=${result.stopReason}`,
        );
        // ticket 38fba2d3: dispatch() resolving without throwing isn't proof the
        // trigger was actually handled — mirrors e8105c84's #reportHermesMentionOutcome
        // stopReason check on the comment-mention path. This call site has no chat
        // room or comment channel to signal into (a column trigger, not a chat/mention),
        // so a non-end_turn stop folds into the #ackDispatch('nack', ...) channel this
        // function already uses for every other pre-spawn failure — dispatch-intent.service.ts
        // treats 'nack' as retryable (bounded backoff), so this self-heals instead of
        // acking 'processed' with no signal anywhere.
        if (result.stopReason !== 'end_turn') {
          await this.#reportHermesDispatchFailure(
            'Hermes trigger dispatch',
            undefined,
            undefined,
            result.stopReason,
            `session ${result.sessionId} ended without confirming delivery (stop=${result.stopReason}) ticket=${ev.ticket_id} role=${ev.action}`,
          );
          this.#ackDispatch(ev, 'nack', result.stopReason);
        } else {
          spawnFailureTracker.recordSuccess('hermes');
          this.#ackDispatch(ev, 'processed');
        }
      } catch (err: any) {
        if (err instanceof AgentContextPreflightError) {
          log(`Agent context preflight failed: category=${err.category} ticket=${ev.ticket_id} ${err.message}`);
          this.#ackDispatch(ev, 'nack', `agent_context_${err.category}_missing`);
          return;
        }
        log(`Hermes trigger dispatch failed closed: ${err?.code || ''} ${err?.message ?? err}`);
        this.#ackDispatch(ev, 'nack', err?.code || 'runtime_protocol_error');
      }
      return;
    }

    const delegation = (this.#config as any)?.delegation ?? {};
    const delegationEnabled = delegation.enabled !== false;
    const persistentTicket = delegation.persistentTicketSessions !== false;

    // ticket 970d6692 (review round 2): true once dispatchTrigger below has
    // run its OWN CircuitBreaker.shouldBlock() check for this (agent, ticket,
    // role) and NOT declined with `circuit_breaker_open` (that reason returns
    // immediately, never reaching the one-shot fallback at all) — so by the
    // time control reaches the fallback spawn() below, the breaker has
    // already cleared this exact logical attempt. Passed through so spawn()
    // trusts that verdict instead of calling shouldBlock() again, which would
    // consume the just-granted half-open probe's cooldown stamp a second time
    // and re-block the attempt it was meant to allow (the original bug).
    let circuitBreakerClearedByDispatchTrigger = false;
    // ticket 970d6692 (review round 3): the try block below also awaits
    // fetchTicketContext() and mutates the fetched ticket BEFORE calling
    // dispatchTrigger() — either of those failing must not be mistaken for
    // "dispatchTrigger's gate already ran". This flips true only immediately
    // before the dispatchTrigger() call itself, so the catch below can tell
    // a pre-dispatch failure apart from a failure inside/after the gate.
    let dispatchTriggerInvoked = false;

    if (delegationEnabled && persistentTicket && this.#ticketSessionManager) {
      try {
        const ticket = attachContextContract(await fetchTicketContext(this.#config, ev.ticket_id), 'persistent');
        if (ticket) {
          ticket.current_column_id = ev.current_column_id || ticket.current_column_id || '';
          ticket.current_column_name = ev.current_column_name || ticket.current_column_name || '';
          ticket.current_column_kind = ev.current_column_kind || ticket.current_column_kind || '';
        }
        if (ticket && selectedRepo) {
          ticket.base_repo = dispatchedBaseRepo(selectedRepo);
          ticket.base_branch = selectedRepo.branch;
        }
        const rolePrompt = ev.role_prompt || '';
        const ticketPrompt = ev.ticket_prompt || '';
        const columnPrompt = ev.column_prompt || null;

        dispatchTriggerInvoked = true;
        const result = await this.#ticketSessionManager.dispatchTrigger({
          ticketId: ev.ticket_id || '',
          role: ev.action || '',
          triggerId: ev.field_changed || '',
          agentId: ev.actor_name || '',
          rolePrompt,
          ticketPrompt,
          columnPrompt,
          ticket,
          forceRespawn: ev.force_respawn === true,
          // ticket 3d180f85: handleTrigger holds the authoritative _inflight
          // reservation for this key across the whole provision→spawn window;
          // tell dispatchTrigger to defer _inflight ownership so it neither
          // self-drops on its own reservation nor releases it early.
          dispatchReserved,
          triggerSource: ev.trigger_source || '',
          agentContext,
          harness,
          runtimeProfile,
          effortPreset,
          envVars,
          worktreeInstructions,
          maxConcurrentTicketsPerAgent:
            typeof ev.max_concurrent_tickets_per_agent === 'number'
              ? ev.max_concurrent_tickets_per_agent
              : undefined,
        });

        if (result.dispatched) {
          log(
            `Trigger dispatched to ticket session: ticket=${ev.ticket_id} pid=${result.pid}${result.firstTurn ? ' (new session)' : ''}`,
          );
          // ticket 467f714a blocker #3: report the spawned pid the instant it
          // exists so a session-defer replay records it durably — a crash before
          // the outbox ack then leaves a reapable survivor handle on disk.
          opts?.onDispatched?.(typeof result.pid === 'number' ? result.pid : null);
          // Durable dispatch ack (ticket e7c87517): spawn STARTED — extends the
          // reconciler's retry grace. NOT resolution: only real forward progress
          // closes the intent, so a strand that dies silently still gets
          // re-dispatched after the grace elapses.
          this.#ackDispatch(ev, 'processed');
          return;
        }
        if (result.reason === 'duplicate_trigger') {
          log(`Trigger deduped: ticket=${ev.ticket_id} trigger=${ev.field_changed || ''}`);
          return;
        }
        if (result.reason === 'circuit_breaker_open') {
          log(`Trigger blocked by circuit-breaker: ticket=${ev.ticket_id} — not falling back to one-shot`);
          return;
        }
        // Reaching here means dispatchTrigger's own circuit-breaker gate did
        // NOT decline — see the comment on the declaration above.
        circuitBreakerClearedByDispatchTrigger = true;
        log(
          `Ticket session dispatch declined (${result.reason}), falling back to one-shot subagent`,
        );
      } catch (err: any) {
        if (err instanceof AgentContextPreflightError) {
          log(`Agent context preflight failed: category=${err.category} ticket=${ev.ticket_id} ${err.message}`);
          this.#ackDispatch(ev, 'nack', `agent_context_${err.category}_missing`);
          return;
        }
        // Only trust the gate if dispatchTrigger() was actually called: its
        // circuit-breaker check runs first and synchronously (no await)
        // before anything fallible inside dispatchTrigger, so once the call
        // has started, the check has definitely run. But fetchTicketContext()
        // and the ticket mutation above run BEFORE that call — a failure
        // there means dispatchTrigger, and its gate, never ran at all, so the
        // one-shot fallback below must re-query the breaker itself.
        circuitBreakerClearedByDispatchTrigger = dispatchTriggerInvoked;
        log(
          `Ticket session path failed: ${err?.message ?? err}, falling back to one-shot subagent`,
        );
      }
    }

    const canDelegate =
      delegationEnabled && this.#subagentManager && this.#subagentManager.canSpawn();

    if (canDelegate && this.#subagentManager) {
      try {
        const ticket = attachContextContract(await fetchTicketContext(this.#config, ev.ticket_id), 'stateless');
        if (ticket && selectedRepo) {
          ticket.base_repo = dispatchedBaseRepo(selectedRepo);
          ticket.base_branch = selectedRepo.branch;
        }
        const rolePrompt = ev.role_prompt || '';
        const ticketPrompt = ev.ticket_prompt || '';
        const columnPrompt = ev.column_prompt || null;
        const taskText =
          this.#prompts?.composeTriggerPrompt(
            ticket,
            rolePrompt,
            ticketPrompt,
            ev.ticket_id,
            columnPrompt,
            worktreeInstructions,
          ) ?? `[trigger] ${ev.ticket_id}`;

        const result = await this.#subagentManager.spawn({
          kind: 'trigger',
          taskText,
          rolePrompt,
          triggerId: ev.field_changed || '',
          ticketId: ev.ticket_id || '',
          agentId: ev.actor_name || '',
          // Persistent ticket sessions already pin (ticket_id, role) on
          // their per-session mcp-config; mirror it on the one-shot fallback
          // so a subagent spawned through this path attributes its comments
          // to the triggering role instead of every role the agent holds.
          role: ev.action || '',
          triggerSource: ev.trigger_source || '',
          agentContext,
          harness,
          runtimeProfile,
          effortPreset,
          envVars,
          // ticket 970d6692: reuse dispatchTrigger's own circuit-breaker
          // verdict for this SAME attempt instead of letting spawn() query
          // shouldBlock() a second time — see the flag's declaration above.
          circuitBreakerDecision: circuitBreakerClearedByDispatchTrigger ? null : undefined,
          ttlMinutes: worktreeProvision.coldSharedWorktree
            ? SHARED_WORKTREE_COLD_IMPORT_TTL_MINUTES
            : undefined,
          // ticket f0d1da19: hold handleTrigger's OWN reservation (if any) for
          // this one-shot's FULL lifetime, not just until spawn() resolves a
          // pid — mirrors handleCommentMention's mentionSeat/onExit (ticket
          // e90294e7 round 2). Without this, a role-mention for the identical
          // seat arriving moments after this spawn() call resolves finds the
          // seat already free and twin-spawns a second one-shot racing this one.
          // A fallback-mode seat held this way is promoted with a pid below
          // (`triggerSeat.promote`) the same as an authoritative one — ticket
          // fdf6714e's InflightDispatchTracker.attachDispatchPid gives it the
          // same OS-level liveness escape hatch, so it isn't purely age-based
          // either (both kinds still ultimately release via `triggerSeat.release`
          // above on process exit, not on a timer).
          onExit: triggerSeat ? () => triggerSeat.release() : undefined,
        });

        if (result.spawned) {
          // ticket f0d1da19: ownership of the reservation (if any) now belongs
          // to the spawned process's onExit hook above — set `.transferred`
          // (and promote it to a pid-verified reservation, mirroring
          // handleCommentMention's round-3 attachDispatchPid, for whichever
          // registry backs this seat) BEFORE any callback below that could
          // throw. If `opts.onDispatched` threw with `.transferred` still
          // false, handleTrigger's outer `finally` would release the seat out
          // from under the still-running one-shot — reopening the exact twin
          // window this ticket closes — and a seat left un-promoted stays
          // pid:null for the one-shot's whole turn, subject to the
          // provisioning-window TTL/safety-valve instead of real OS-level
          // liveness.
          if (triggerSeat) {
            triggerSeat.transferred = true;
            if (typeof result.pid === 'number') triggerSeat.promote(result.pid);
          }
          log(`Trigger dispatched to subagent: ticket=${ev.ticket_id} pid=${result.pid}${agentContext ? ` agent=${agentContext.agent_id.slice(0, 8)}` : ''}`);
          // ticket 467f714a blocker #3: report the one-shot pid so a session-defer
          // replay records a durable, reapable survivor handle (crash-after-spawn).
          opts?.onDispatched?.(typeof result.pid === 'number' ? result.pid : null);
          // Durable dispatch ack (ticket e7c87517): one-shot subagent spawned →
          // processed (grace extension, not resolution).
          this.#ackDispatch(ev, 'processed');
          return;
        }
        if (result.reason === 'invalid_mcp_transport') {
          // ticket da4358ee: the CLI (codex) refused to launch because its own
          // config's mcp_servers.<name> has no resolvable transport (pre-spawn
          // validation, ticket 40d18474 — InvalidMcpTransportError). That is a
          // deterministic config error that reproduces IDENTICALLY on every
          // retry, so it gets the SAME durable-blocker treatment as a broken
          // worktree / missing push credential / unapproved CLI trust above:
          // comment once, pend on the FIRST abort (never wait out the cooldown
          // threshold), and nack so the server's dispatch outbox stops treating
          // it as owed — instead of retry-storming (the exact ~2-day,
          // 196-redispatch incident this ticket reports).
          const blockerKind = 'invalid_mcp_transport';
          this.#dispatchBlockTracker.record(blockerKind);
          const provisionBlock = this.#spawnSuppressor.note(ev.ticket_id, ev.action, blockerKind, Date.now());
          if (this.#dispatchBlockers.shouldComment(ev.ticket_id, blockerKind)) {
            // ticket da4358ee review round 2: the offending key is NOT always
            // `awb` — validateCodexMcpServers() reports on every `mcp_servers.<name>`
            // table, so a broken `mcp_servers.github` must name `github`, not a
            // hardcoded `awb`. result.serverKey carries the exact name from
            // InvalidMcpTransportError; strip backticks/newlines before splicing
            // it into a backtick-quoted span so a pathological key can't break
            // out of the code span or inject extra markdown.
            const safeServerKey = String(result.serverKey || 'awb')
              .replace(/[`\r\n]/g, '')
              .slice(0, 200);
            const mcpServerPath = `mcp_servers.${safeServerKey}`;
            await fireAndForgetTool(this.#config, 'add_comment', {
              ticket_id: ev.ticket_id,
              content:
                `⚠️ **MCP transport 설정 오류** — 이 CLI(\`${agentContext?.cli ?? 'codex'}\`)가 \`${mcpServerPath}\` 설정에서 해석 가능한 transport(\`url\` 또는 \`command\`)를 찾지 못해 에이전트를 실행하지 않고 디스패치를 중단했습니다.\n\n` +
                `마지막 오류: \`${result.detail || `invalid transport in ${mcpServerPath}`}\`\n\n` +
                `이 agent의 CLI 홈(config.toml)의 \`${mcpServerPath}\` 테이블(또는 harness/자격 증명 설정)을 점검해 고친 뒤 이 티켓을 unpend 하세요.\n\n` +
                `_동일 오류로 인한 supervisor 자동 재트리거는 억제됩니다 — 설정을 고친 뒤 unpend 하세요._`,
              metadata: { auto_notice: true }, // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음 — #postDeferAuditComment 참고
            });
          }
          if (provisionBlock.shouldPend) {
            await fireAndForgetTool(this.#config, 'pend_ticket', {
              ticket_id: ev.ticket_id,
              reason: provisioningPendReason({
                kind: blockerKind,
                reason: blockerKind,
                detail: result.detail,
                count: provisionBlock.count,
              }),
            });
            log(
              `[mcp-transport] durable provisioning block — pended ticket=${ev.ticket_id} role=${ev.action} blocker=${blockerKind} aborts=${provisionBlock.count}`,
            );
          }
          log(
            `Trigger aborted — invalid MCP transport config: ticket=${ev.ticket_id} role=${ev.action} detail=${result.detail || ''}`,
          );
          this.#ackDispatch(ev, 'nack', blockerKind);
          return;
        }
        log(`Subagent spawn declined (${result.reason}); no further fallback in standalone mode`);
      } catch (err: any) {
        if (err instanceof AgentContextPreflightError) {
          log(`Agent context preflight failed: category=${err.category} ticket=${ev.ticket_id} ${err.message}`);
          this.#ackDispatch(ev, 'nack', `agent_context_${err.category}_missing`);
          return;
        }
        log(`Delegation path failed: ${err?.message ?? err}; dropping`);
      }
    }

    log(
      `Trigger processed (no delegation path spawned): ticket=${ev.ticket_id} role=${ev.action}`,
    );
  }

  /**
   * Durable dispatch outbox ack (ticket e7c87517). Fire-and-forget POST that
   * tells the server whether this `agent_trigger` actually spawned
   * (`processed`) or was aborted (`nack` + reason). Echoes the trigger_id the
   * server put on the SSE payload (`ev.field_changed`) so a stale ack for a
   * superseded dispatch is ignored server-side. `ev.action` is the role,
   * `ev.ticket_id` the ticket. Never throws / awaited-but-swallowed — the
   * server's reconciler falls back to its processing-grace timeout if the ack
   * never lands, so this can never block or fail a spawn.
   */
  #ackDispatch(ev: any, outcome: 'processed' | 'nack' | 'suppressed', reason?: string): void {
    void postDispatchAck(this.#config, {
      ticket_id: String(ev?.ticket_id || ''),
      role: String(ev?.action || ''),
      trigger_id: String(ev?.field_changed || ''),
      outcome,
      reason: reason ? String(reason).slice(0, 500) : '',
      skill_snapshot_run_id: String(ev?.skill_snapshot?.run_id || ''),
    });
  }

  private async withChatOperations<T>(keys: string[], work: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys)];
    const previous = unique.map(key => this.chatOperations.get(key)).filter(Boolean);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    for (const key of unique) this.chatOperations.set(key, gate);
    try { await Promise.all(previous); return await work(); }
    finally {
      release();
      for (const key of unique) if (this.chatOperations.get(key) === gate) this.chatOperations.delete(key);
    }
  }

  /** Restart only this room's participant. A settings change never submits an agent turn. */
  async restartChatSession(args: Record<string, any>): Promise<string> {
    const runtime = parseTriggerRuntime(args.runtime);
    const roomId = typeof args.room_id === 'string' ? args.room_id.trim() : '';
    const oldId = typeof args.previous_agent_id === 'string' ? args.previous_agent_id.trim() : '';
    const accountId = typeof args.account_id === 'string' ? args.account_id.trim() : '';
    if (!runtime || !roomId || !oldId || !accountId || !this.#runtimeBelongsToThisHost(runtime)
      || runtimeIdentityKey(runtime) !== args.agent_id || accountId !== this.#config.account_id) {
      throw new Error('Invalid chat restart target');
    }
    const agentId = runtimeIdentityKey(runtime);
    return this.withChatOperations([`${roomId}|${oldId}`, `${roomId}|${agentId}`], async () => {
      // Prepare the credential before interrupting anything. A rejected credential leaves the old process alive.
      await this.#materializeRuntime(runtime, accountId);
      const context = await this.#resolveRuntimeContext(runtime, accountId);
      if (!context || context.agent_id !== agentId) throw new Error('Chat runtime could not be prepared');
      if (this.#chatSessionManager && !this.#chatSessionManager.stopForRoom) throw new Error('Room-scoped restart is unavailable');
      if (this.#subagentManager && !this.#subagentManager.stopForRoom) throw new Error('Room-scoped restart is unavailable');
      await this.#chatSessionManager?.stopForRoom?.(roomId, oldId, true);
      await this.#subagentManager?.stopForRoom?.(roomId, oldId, true);
      await this.#runtimeSupervisor?.closeRuns(oldId, [`chat:${roomId}:${oldId}`]);
      if (isAcpRuntime(runtime.cli)) {
        if (!this.#runtimeSupervisor) throw new Error('Runtime supervisor is unavailable');
        await this.#runtimeSupervisor.dispatch({ agentId, runId: `chat:${roomId}:${agentId}`, leaseId: `chat:${context.cwd}`,
          cwd: context.cwd, apiKey: context.api_key, runtimeId: runtime.cli, runtimeConfig: context.runtime_config,
          model: runtime.model, mcpServers: await this.#hermesMcpServers(context), task: '', prepareOnly: true });
        return JSON.stringify({ application: 'session_reopened' });
      }
      const delegation = (this.#config as any).delegation ?? {};
      const persistent = createRuntimeCliAdapter(runtime.cli).has(ADAPTER_CAPABILITIES.PERSISTENT_SESSION)
        && delegation.enabled !== false && delegation.persistentChatSessions !== false;
      if (persistent) {
        if (!this.#chatSessionManager) throw new Error('Chat session manager is unavailable');
        const result = await this.#chatSessionManager.dispatch({ roomId, agentId, senderId: '', senderName: '',
          messageId: `settings:${roomId}:${Date.now()}`, createdAt: new Date().toISOString(), content: '',
          rolePrompt: runtime.role_prompt, roomName: String(args.room_name || ''), agentContext: context,
          runtimeProfile: resolveTriggerRuntimeProfile(args.cli_runtime_profile), warmup: true });
        if (!result.dispatched) throw new Error(`Chat process could not restart: ${result.reason || 'spawn failed'}`);
        return JSON.stringify({ application: 'restarted' });
      }
      // A one-shot CLI has no idle process to reopen. Its next user message starts a fresh process with this spec.
      return JSON.stringify({ application: 'next_message' });
    });
  }

  async handleChatRequest(raw: string): Promise<void> {
    let payload: any;
    try { payload = JSON.parse(raw)?.payload; } catch { return this.dispatchChatRequest(raw); }
    // ACP dispatch awaits the whole turn; closing its run must be able to interrupt that wait.
    if (!payload?.room_id || !payload?.agent_id || isAcpRuntime(payload.runtime?.cli)) return this.dispatchChatRequest(raw);
    return this.withChatOperations([`${payload.room_id}|${payload.agent_id}`], () => this.dispatchChatRequest(raw));
  }

  private async dispatchChatRequest(raw: string): Promise<void> {
    let ev: any;
    try {
      ev = JSON.parse(raw);
    } catch (err: any) {
      log(`Failed to parse chat_request: ${err?.message ?? err}`);
      return;
    }

    // chat_request envelope-native: fields under ev.payload.* (asymmetric vs
    // agent_trigger which is flatten-on-emit).
    const payload = ev.payload || {};
    // Older servers stamp the account on the envelope only. dispatch()
    // has already checked every supplied account against this host's owner.
    const accountId = ev.scope?.account_id ?? ev.account_id ?? payload.account_id;
    // P3a 관측: trigger 경로와 동일 — 파싱만 하고 spawn은 그대로 agent_id.
    const chatRuntime = parseTriggerRuntime(payload.runtime);
    if (chatRuntime && !this.#runtimeBelongsToThisHost(chatRuntime)) return;
    if (chatRuntime && typeof payload.room_id === 'string' && payload.room_id) {
      log(
        `Chat runtime snapshot: room=${payload.room_id.slice(0, 8)} ` +
          `cli=${chatRuntime.cli} model=${chatRuntime.model || '(default)'} ` +
          `dir=${chatRuntime.working_dir}`,
      );
    }
    let agentContext = this.#resolveAgentContext(payload.agent_id || '');
    // P4c-1: trigger 경로와 동일 — runtime 스냅샷 튜플 매칭 우선.
    if (chatRuntime) {
      let rtCtx: AgentExecutionContext | undefined;
      try {
        rtCtx = await this.#resolveRuntimeContext(chatRuntime, accountId);
      } catch (err) {
        if (!(err instanceof RuntimeContextRefusedError)) throw err;
        await this.#noticeRuntimeRefused(err, { roomId: payload.room_id, agentId: payload.agent_id });
        return;
      }
      if (rtCtx) {
        if (!agentContext || rtCtx.agent_id !== agentContext.agent_id) {
          log(
            `Chat context from runtime snapshot: room=${String(payload.room_id || '').slice(0, 8)} ` +
              `agent=${rtCtx.agent_id.slice(0, 8)}`,
          );
        }
        agentContext = rtCtx;
      }
    }
    agentContext = await this.#scopeAgentContext(agentContext, accountId);

    // ticket c0c0b1e4 (리뷰 지적 #1): a registered-but-not-bootstrapped miss must
    // be reported HERE, before any fallback dispatch is attempted — the hermes /
    // chatSessionManager / subagentManager attempts below can "succeed" using an
    // undefined agentContext (manager-default identity) and return early, which
    // would hide the miss entirely and run the turn under the wrong identity.
    if (!agentContext) {
      const missReason = this.#agentContextMissReason(payload.agent_id);
      if (this.#reportAgentContextMiss('Chat request', missReason, payload.agent_id)) {
        await this.#notifyAgentContextMissInRoom('Chat request', payload.room_id, payload.agent_id);
        return;
      }
    }

    const delegation = (this.#config as any)?.delegation ?? {};
    const delegationEnabled = delegation.enabled !== false;
    const persistentChat = delegation.persistentChatSessions !== false;

    // The server resolves the participant's explicit backend selection.
    const runtimeProfile = resolveTriggerRuntimeProfile(payload.cli_runtime_profile);

    // ticket 9fd27487: handleChatRoomMessage의 run-workspace 프로비저닝에 대응하는
    // DM / @-멘션 쪽 짝. `chat_request`는 (chat_room_message와 달리) DM이나 명시적
    // @-멘션의 정식(canonical) 디스패치 경로다 — manager 에이전트 자신의 운영 채팅이
    // 바로 이 경우이므로, chat_room_message가 처리하는 그룹룸 턴만으로는 부족하고
    // 이 경로도 자체적인 cwd 고정이 필요하다. `run_provision`은 대상 account가
    // chat_workspace_folder_enabled를 켰을 때만 존재하며(서버 측 게이트), 채팅용
    // RunProvision은 항상 repo:null을 갖는다(ChatRoom에는 repo_ref 옵션이 없다) —
    // 그래서 여기서의 프로비저닝은 저비용 best-effort mkdir 수준으로 낮춰 처리한다.
    // QA/action 경로의 완전한 락 + "실패하면 디스패치 자체를 중단"하는 절차까지는
    // 쓸 필요가 없다(폴더 mkdir 하나 실패했다고 DM 답장을 통째로 버리는 쪽이 그냥
    // working_dir 루트에서 답하는 것보다 더 나쁜 결과다).
    let runContext = agentContext;
    // runContext.cwd와는 별도로 추적한다: composeChatPrompt에 폴더 경계 블록의
    // 트리거로 전달되는데, opt-in하지 않은 account라면 반드시 ''(블록 없음,
    // {{AWB_WORK_FOLDER}} 치환도 없음)을 유지해야 하기 때문이다 — 위에서
    // 프로비저닝이 실패한 뒤에는 runContext.cwd만 봐서는 "프로비저닝됨"과
    // "그냥 에이전트의 통상적인 working_dir 루트"를 구분할 수 없다.
    let provisionedWorkFolder = '';
    const runProvision = parseRunProvision(payload.run_provision);
    if (runProvision && agentContext) {
      const result = await withGitHostEnv(
        await agentGitEnvFor(this.#config, agentContext.account_id, '[run-provision]'),
        () => provisionRunWorkspace(runProvision, agentContext.cwd),
      );
      if (result.ok) {
        runContext = { ...agentContext, cwd: result.dir };
        provisionedWorkFolder = result.dir;
      } else {
        log(
          `[chat-request] run-workspace provisioning failed for room=${payload.room_id || ''} ` +
            `(continuing at working_dir root): ${result.error || 'unknown error'}`,
        );
      }
    }

    if (runContext && isAcpRuntime(runContext.cli)) {
      const rolePrompt = payload.role_prompt || '';
      const taskText =
        this.#prompts?.composeChatPrompt(
          rolePrompt,
          Array.isArray(payload.history) ? payload.history : [],
          payload.new_message || '',
          payload.room_id || '',
          'agent_manager_delivers',
          provisionedWorkFolder,
        ) ?? `[chat] ${payload.new_message || ''}`;
      let replyText = '';
      try {
        const result = await this.#dispatchHermes({
          agentContext: runContext,
          runId: `chat:${payload.room_id || payload.user_id || 'direct'}:${runContext.agent_id}`,
          leaseId: runProvision?.run_id || `chat:${runContext.cwd}`,
          systemContext: rolePrompt,
          task: taskText,
          onEvent: (event) => {
            if (event.type === 'message_delta') replyText += event.text;
          },
        });
        log(
          `Chat request dispatched through Hermes ACP: room=${payload.room_id || ''} ` +
          `session=${result.sessionId} stop=${result.stopReason}`,
        );
        await this.#reportHermesDispatchOutcome(
          'Hermes chat dispatch',
          payload.room_id,
          runContext.agent_id,
          result,
          replyText,
        );
      } catch (err: any) {
        await this.#reportHermesDispatchFailure(
          'Hermes chat dispatch',
          payload.room_id,
          runContext.agent_id,
          err?.code || 'runtime_dispatch_error',
          err?.message ?? String(err),
        );
      }
      return;
    }

    if (
      delegationEnabled &&
      persistentChat &&
      this.#chatSessionManager &&
      payload.room_id
    ) {
      const chatResponderId =
        payload.agent_id || runContext?.agent_id || loadAgentInfo()?.agent_id || '';
      const onProgress = (stage: string): void => {
        const status = stage === 'thinking' ? 'thinking' : 'composing reply';
        this.#setChatRoomTyping(payload.room_id, true, status, chatResponderId).catch(() => {});
      };
      try {
        const result = await this.#chatSessionManager.dispatch({
          roomId: payload.room_id,
          agentId: payload.agent_id || runContext?.agent_id || loadAgentInfo()?.agent_id || '',
          senderId: payload.user_id || '',
          senderName: '',
          messageId: payload.message_id || '',
          createdAt: ev.timestamp || '',
          content: payload.new_message || '',
          rolePrompt: payload.role_prompt || '',
          onProgress,
          agentContext: runContext,
          runtimeProfile,
          provisionedWorkFolder,
        });
        if (result.dispatched) {
          log(
            `Chat request dispatched to session: room=${payload.room_id} pid=${result.pid}${result.firstTurn ? ' (new session)' : ''}`,
          );
          return;
        }
        if (result.reason === 'duplicate_chat') {
          log(
            `Chat request deduped: room=${payload.room_id} user=${payload.user_id} ts=${ev.timestamp || ''}`,
          );
          return;
        }
        log(
          `Chat session dispatch declined (${result.reason}), falling back to legacy path`,
        );
      } catch (err: any) {
        log(
          `Chat session path failed: ${err?.message ?? err}, falling back to legacy path`,
        );
      }
    }

    const canDelegate =
      delegationEnabled && this.#subagentManager && this.#subagentManager.canSpawn();

    if (canDelegate && this.#subagentManager) {
      const rolePrompt = payload.role_prompt || '';
      const history = Array.isArray(payload.history) ? payload.history : [];
      const newMessage = payload.new_message || '';
      // Non-NATIVE_MCP CLIs (codex / antigravity) can't call
      // send_chat_room_message themselves — the manager harvests their stdout
      // and posts the reply. Compose the channel instruction to match so the
      // subagent isn't told to use a tool it lacks (or to suppress the stdout
      // the manager reads).
      const usesNativeMcp = createRuntimeCliAdapter(runContext?.cli).has(ADAPTER_CAPABILITIES.NATIVE_MCP);
      const taskText =
        this.#prompts?.composeChatPrompt(
          rolePrompt,
          history,
          newMessage,
          payload.room_id || '',
          usesNativeMcp,
          provisionedWorkFolder,
        ) ?? `[chat] ${newMessage}`;

      try {
        const result = await this.#subagentManager.spawn({
          kind: 'chat',
          taskText,
          rolePrompt,
          chatRequestId: payload.message_id || (
            payload.user_id
              ? `msg:${payload.user_id}:${ev.timestamp || ''}`
              : undefined
          ),
          ticketId: payload.ticket_id || '',
          agentId: payload.agent_id || '',
          roomId: payload.room_id || '',
          agentContext: runContext,
          runtimeProfile,
        });

        if (result.spawned) {
          log(
            `Chat request dispatched to subagent: agent=${payload.agent_id} pid=${result.pid}`,
          );
          return;
        }
        log(
          `Chat subagent spawn declined (${result.reason}); no further fallback in standalone mode`,
        );
      } catch (err: any) {
        log(`Chat delegation path failed: ${err?.message ?? err}; dropping`);
      }
    }

    log(
      `Chat request dropped (no delegation path): agent=${payload.agent_id} user=${payload.user_id}`,
    );
  }

  /**
   * Handle a comment_mention event. Server already filtered to the mentioned
   * agent, so no local filter step. Dispatch order:
   *   1. Live ticket session → forwardCommentMention
   *   2. Otherwise → one-shot subagent spawn with explicit "addressed to YOU"
   */
  async handleCommentMention(raw: string): Promise<void> {
    let ev: any;
    try {
      ev = JSON.parse(raw);
    } catch (err: any) {
      log(`Failed to parse comment_mention: ${err?.message ?? err}`);
      return;
    }

    // The server is the first dedupe boundary; this is the final safety net for
    // old servers/replayed SSE. Only terminal approval receipts are suppressed.
    // Questions, change requests, consensus discussion and handoffs still flow.
    const { isAgentTerminalAcknowledgement } = await import('./terminal-ack-guard.js');
    if (isAgentTerminalAcknowledgement(ev)) {
      log(
        `Comment mention suppressed — duplicate terminal acknowledgement: ` +
          `ticket=${(ev.ticket_id || '').slice(0, 8) || '_'} ` +
          `comment=${(ev.comment_id || '').slice(0, 8) || '_'} ` +
          `actor=${(ev.actor_id || '').slice(0, 8) || '_'}`,
      );
      return;
    }

    // Loop guard (ticket 07402c57): server-stamped `agent_chain_depth` on an
    // agent-authored mention reached the cap — mirrors handleChatRoomMessage's
    // identical check. A user comment resets the chain (server recomputes
    // depth from scratch off the comment's own author, so it never reaches
    // the cap), so this only ever fires for genuine agent-mention ping-pong.
    if (ev.actor_type === 'agent') {
      const depth = typeof ev.agent_chain_depth === 'number' ? ev.agent_chain_depth : 0;
      if (depth >= AGENT_CHAIN_DEPTH_CAP) {
        log(
          `Comment mention suppressed — agent_chain_depth=${depth} >= cap ${AGENT_CHAIN_DEPTH_CAP}: ` +
            `ticket=${(ev.ticket_id || '').slice(0, 8) || '_'} ` +
            `comment=${(ev.comment_id || '').slice(0, 8) || '_'} ` +
            `actor=${(ev.actor_id || '').slice(0, 8) || '_'}`,
        );
        return;
      }
    }

    const ticketId = ev.ticket_id || '';
    const commentId = ev.comment_id || ev.field_changed || '';
    const agentId = ev.agent_id || ev.actor_name || '';
    const mentionRuntime = parseTriggerRuntime(ev.runtime);
    if (mentionRuntime && !this.#runtimeBelongsToThisHost(mentionRuntime)) return;
    let agentContext = this.#resolveAgentContext(agentId);
    // P4c-4: spec-direct 멘션 — broadcast 스냅샷으로 해소 (튜플 매칭 → auto-provision).
    if (!agentContext) {
      if (mentionRuntime) {
        let rtCtx: AgentExecutionContext | undefined;
        try {
          rtCtx = await this.#resolveRuntimeContext(mentionRuntime, ev.account_id);
        } catch (err) {
          if (!(err instanceof RuntimeContextRefusedError)) throw err;
          await this.#noticeRuntimeRefused(err, { ticketId });
          return;
        }
        if (rtCtx) {
          log(
            `Comment mention context from runtime snapshot: ticket=${String(ticketId).slice(0, 8)} ` +
              `agent=${rtCtx.agent_id.slice(0, 8)}`,
          );
          agentContext = rtCtx;
        }
      }
    }
    agentContext = await this.#scopeAgentContext(agentContext, ev.account_id);

    // ticket c0c0b1e4 (handleChatRequest 리뷰 지적 #1과 동일 구조): fallback
    // 시도(hermes/ticketSessionManager/subagentManager) 전에 여기서 먼저
    // not_bootstrapped 미스를 걸러낸다 — room_id가 없는 호출부라 알림은 못
    // 띄우지만, 로그 승격만큼은 fallback 성공 여부와 무관하게 항상 일어나야 한다.
    if (!agentContext) {
      const missReason = this.#agentContextMissReason(agentId);
      if (this.#reportAgentContextMiss('Comment mention', missReason, agentId)) return;
    }

    const mention = {
      ticket_id: ticketId,
      comment_id: commentId,
      actor_name: ev.actor_name || '',
      actor_id: ev.actor_id || '',
      content: ev.content || '',
      mention_source: ev.mention_source || 'direct',
      role_shortcut: ev.role_shortcut || '',
    };

    const delegation = (this.#config as any)?.delegation ?? {};
    const delegationEnabled = delegation.enabled !== false;
    const persistentTicket = delegation.persistentTicketSessions !== false;

    // 티켓 71532b4f: #dispatchTriggerBody(handleTrigger)와 동일한 harness /
    // runtime profile / effort preset / env vars 계산 — 같은 in-file 함수
    // (parseHarnessConfig/resolveTriggerRuntimeProfile/parseEffortPreset/
    // parseEnvironmentConfig/parseWorktreeMode/buildDispatchEnvVars) 재사용.
    // 이전에는 이 값들을 전혀 계산하지 않아, agent에 명시 핀된 cli_runtime_profile이
    // 조용히 무시되고 순정 Claude로 돌았다(서버가 comment_mention 페이로드에
    // agent_trigger와 같은 이름의 필드를 싣도록 확장됨: event-registry.ts/
    // mention-dispatch-profile.ts). 트리거 경로와 동일하게 Hermes 분기 직전에
    // 계산해, 아래 Hermes 분기(harness.system_prompt_append)와 그 다음의 Claude
    // one-shot spawn() 양쪽에서 재사용한다 — 리뷰 지적(71532b4f): Hermes 분기가
    // harness를 계산 시점보다 먼저 실행·반환해 harness가 계속 무시되던 버그.
    const harness = parseHarnessConfig(ev.harness_config);
    const runtimeProfile = resolveTriggerRuntimeProfile(ev.cli_runtime_profile);
    const effortPreset = parseEffortPreset(ev.effort_preset);
    const envConfig = parseEnvironmentConfig(ev.environment_config);
    const worktreeMode = parseWorktreeMode(ev.worktree_mode);
    const envVars = buildDispatchEnvVars(envConfig?.env_vars, agentContext?.cwd, worktreeMode, ticketId);
    if (harness) {
      log(
        `Comment mention carries harness_config: ticket=${ticketId.slice(0, 8) || '_'} keys=${Object.keys(harness).join(',')}`,
      );
    }
    if (effortPreset) {
      log(
        `Comment mention carries effort_preset: id=${effortPreset.id}${effortPreset.label ? ` (${effortPreset.label})` : ''} ticket=${ticketId.slice(0, 8) || '_'}`,
      );
    }

    if (agentContext && isAcpRuntime(agentContext.cli)) {
      try {
        const ticket = ticketId ? await fetchTicketContext(this.#config, ticketId) : null;
        const rolePrompt = ev.role_prompt || '';
        const taskText =
          this.#prompts?.composeCommentMentionPrompt(
            ticket,
            rolePrompt,
            mention,
            ticketId,
          ) ?? `[mention] ${ticketId} ${commentId}`;
        // ticket e8105c84 리뷰 라운드2 지적: 이 스냅샷은 dispatch 시각이 아니라
        // dispatch 직전 실제 코멘트 id 집합이어야 한다 — timestamp 커트오프는
        // 클록 스큐를 흡수할 만큼 넓으면서 동시에 같은 agent의 "그냥 예전
        // 코멘트"를 오탐하지 않을 만큼 좁을 수 없다. id 집합 멤버십은 두 실패
        // 모드 모두 없다.
        //
        // 리뷰 라운드3 지적: fetchTicketContext()가 실패(ticket===null)하거나
        // 응답에 comments가 없으면 위 로직이 빈 Set을 만드는데, 이는 "코멘트가
        // 실제로 0개"와 구별이 안 된다 — baseline을 못 구한 것뿐인데 빈
        // 집합으로 diff하면 이미 있던 동일 agent 코멘트가 전부 "새 응답"으로
        // 오탐된다. null로 구분해 baseline 확보 실패 자체를 별도 실패
        // 경로(#reportHermesMentionOutcome)로 fail-closed 처리한다.
        const knownCommentIds: Set<string> | null = Array.isArray(ticket?.comments)
          ? new Set<string>(ticket.comments.map((c: any) => c?.id).filter(Boolean))
          : null;
        const result = await this.#dispatchHermes({
          agentContext,
          runId: `ticket:${ticketId}:${mention.role_shortcut || '_'}`,
          leaseId: String(ev.worktree_lease_id || `cwd:${agentContext.cwd}`),
          // 리뷰 지적(71532b4f): 컬럼 트리거 Hermes 분기와 동일하게 harness의
          // system_prompt_append를 합성 — 이전에는 rolePrompt만 실려 board/
          // account harness_config가 Hermes comment_mention에서만 무시됐다.
          systemContext: [rolePrompt, harness?.system_prompt_append || ''].filter(Boolean).join('\n\n'),
          task: taskText,
        });
        log(
          `Comment mention dispatched through Hermes ACP: ticket=${ticketId} ` +
          `session=${result.sessionId} stop=${result.stopReason}`,
        );
        await this.#reportHermesMentionOutcome(ticketId, agentContext.agent_id, knownCommentIds, result);
      } catch (err: any) {
        const code = err?.code || 'runtime_dispatch_error';
        // 채팅 경로(handleChatRequest/handleChatRoomMessage)와 동일한 로그
        // classify()/spawnFailureTracker 신호 — ticket a837879c 가 이미 검증한
        // "Hermes <prefix> failed closed:" 포맷을 그대로 재사용한다.
        await this.#reportHermesDispatchFailure(
          'Hermes mention dispatch',
          undefined,
          undefined,
          code,
          err?.message ?? String(err),
        );
        await this.#notifyHermesMentionFailureOnTicket(ticketId, code);
      }
      return;
    }

    if (delegationEnabled && persistentTicket && this.#ticketSessionManager && ticketId) {
      try {
        // 타깃은 ev.agent_id(uuid)만 — agentId 변수의 actor_name 폴백은 표시
        // 이름이라 세션 agentId 와의 동등 비교에 쓰면 안 된다.
        const forwarded = this.#ticketSessionManager.forwardCommentMention(
          ticketId,
          mention,
          ev.agent_id || '',
        );
        if (forwarded) {
          log(
            `Comment mention forwarded to ticket session: ticket=${ticketId} comment=${commentId}`,
          );
          return;
        }
      } catch (err: any) {
        log(`Ticket session forward failed for comment_mention: ${err?.message ?? err}`);
      }
    }

    // ticket 467f714a blocker #2: a mention with no live session to forward to
    // would spawn a fresh one-shot — but while this agent is in a harness
    // session-limit defer window that spawn hits the same account session wall and
    // dies. Instead of DROPPING the mention (which loses it if no later trigger
    // arrives), COALESCE it into the single pending intent for its (ticket, role,
    // agent) and replay it exactly once at reset. A role-shortcut mention keys on
    // its role, so it MERGES into an existing supervisor-trigger intent (kind stays
    // 'trigger' — the full re-drive); a mention with no trigger becomes a durable
    // 'mention' intent re-delivered via handleCommentMention. No spawn while
    // deferred — the doomed one-shot is never started ("재디스패치는 spawn하지 않고").
    const mentionDefer = this.#sessionDefer.deferState(agentId);
    if (mentionDefer.deferred) {
      const mentionRole = mention.mention_source === 'role' ? mention.role_shortcut || '' : '';
      const { created } = this.#sessionDefer.addPendingIntent(
        agentId,
        { ticketId, role: mentionRole, agentId },
        raw,
        { kind: 'mention' },
      );
      log(
        `Comment mention deferred — harness session limit: ticket=${ticketId.slice(0, 8) || '_'} ` +
          `role=${mentionRole || '_'} agent=${(agentId || '').slice(0, 8) || '_'} until=${
            mentionDefer.deferUntilMs ? new Date(mentionDefer.deferUntilMs).toISOString() : '?'
          } (${created ? 'new pending intent' : 'coalesced'}, no one-shot spawn while deferred)`,
      );
      if (created) this.#postDeferAuditComment(ticketId, mentionDefer.resetLabel ?? '');
      return;
    }

    // ticket e90294e7: a role-shortcut mention (@[role:assignee]) targets the
    // exact same (ticket, role, agent) seat a column-move trigger dispatches
    // to. A reviewer's single "change requested" comment that both moves the
    // ticket's column AND @-mentions that same role fires two independent
    // triggers (agent_trigger + comment_mention) for one seat; the live-session
    // check above (forwardCommentMention) only sees a column trigger AFTER it
    // finishes spawning, so during its provisioning window (worktree checkout /
    // rebase) this mention would otherwise fall through to a redundant one-shot
    // spawn — a second, independent session racing the first inside the same
    // worktree (observed live in ticket da4358ee: both sessions exited without
    // committing). Only role-shortcut mentions can collide this way — a direct
    // @[agent:id] mention carries no role and can't be matched against a column
    // trigger's (ticket, role) seat.
    //
    // Round 2 (reviewer 리뷰): a PEEK (hasInflightOrLiveDispatch) only catches
    // the "column trigger first" ordering. The real dispatch order from a
    // review-change-request comment is comment POSTED, then the column moves
    // — so comment_mention's one-shot provisioning is usually the FIRST of the
    // two to run, and a peek finds nothing to suppress against. The one-shot
    // spawn below never registered itself anywhere, so the column trigger that
    // follows moments later (dispatchTrigger's own tryReserveDispatch) finds
    // the seat free too — twin spawn either order. Fix: CLAIM the seat with
    // the SAME atomic tryReserveDispatch the column-trigger path uses (ticket
    // 3d180f85's `_inflight` CAS map), instead of merely peeking. Whichever of
    // the two dispatch paths reaches tryReserveDispatch first wins the seat;
    // the other — regardless of which one it is — sees it occupied and
    // suppresses. The reservation is held for the one-shot's FULL lifetime via
    // SubagentSpawnArgs.onExit (not just until spawn() returns a pid), so the
    // column trigger can't slip in and re-claim the seat while the one-shot is
    // still mid-turn.
    let mentionSeat: DispatchSeat | null = null;
    if (mention.mention_source === 'role' && mention.role_shortcut) {
      const targetAgentId = ev.agent_id || '';
      const tsm = this.#ticketSessionManager;
      // ticket 3b8f24ec: computed unconditionally, mirroring handleTrigger's
      // own unconditional `inflightKey` (this same bookkeeping key is
      // backend-agnostic — see InflightDispatchTracker.recordSuppression's
      // doc comment) — so a force-respawn trigger suppressed while THIS
      // mention holds the seat still replays once mentionSeat releases,
      // instead of sitting stuck until some later trigger for the same key
      // happens to consume it (mentionSeat previously omitted createDispatchSeat's
      // `onReleased` hook entirely).
      const mentionInflightKey = InflightDispatchTracker.key(ticketId, mention.role_shortcut, targetAgentId);
      const replaySuppressedDispatchForMention = (): void =>
        this.#replaySuppressedDispatch(mentionInflightKey, ticketId, mention.role_shortcut);
      // ticket c249a47e: mark this seat as MENTION-held the moment we win it, so
      // a column-workflow trigger suppressed against it is captured for a
      // release-time replay. Must run before the spawn below (and before the
      // await it hides), because the suppressed trigger can arrive at any point
      // during the one-shot's whole lifetime — the very race this ticket fixes
      // had the column trigger land 4.6s after the mention claimed the seat.
      const claimMentionSeat = (): void => this.#inflightDispatch.noteHolder(mentionInflightKey, 'mention');
      const suppressForSeat = (): void => {
        const mentionTrigger = String(ev.dispatch_trigger_id || '');
        const mentionRole = String(ev.dispatch_role || '');
        if (mentionTrigger && mentionRole === mention.role_shortcut) {
          void postDispatchAck(this.#config, {
            ticket_id: ticketId,
            role: mentionRole,
            trigger_id: mentionTrigger,
            outcome: 'suppressed',
            reason: 'mention_seat',
          });
        } else {
          log(
            `Comment mention suppression ACK skipped — correlation contract missing or role mismatch: ` +
              `ticket=${ticketId.slice(0, 8) || '_'} role=${mention.role_shortcut}`,
          );
        }
        log(
          `Comment mention suppressed — column-move trigger already owns this (ticket, role, agent) seat: ` +
            `ticket=${ticketId.slice(0, 8) || '_'} role=${mention.role_shortcut} agent=${targetAgentId.slice(0, 8) || '_'}`,
        );
        // 리뷰 라운드2(ticket e341bcc2): 위 inflight 사이트와 동일한 이유로
        // 전체 식별자를 쓴다 — 이 키는 로그가 아니라 정확히 같은
        // (ticket, role, agent) 에만 합쳐야 하는 동작 키다.
        fireAndForgetTool(this.#config, 'add_comment', {
          ticket_id: ticketId,
          content:
            '⚠️ 중복 dispatch 억제 — 컬럼 트리거가 같은 (ticket, role) 를 이미 실행 중이라 ' +
            '멘션 dispatch 를 무시했습니다. 이 코멘트는 진행 중인 세션이 함께 읽습니다.',
          metadata: {
            dedupe_key: `dispatch_suppress:mention_seat:${ticketId || '_'}:${mention.role_shortcut}:${targetAgentId || '_'}`,
            // 자동 알림은 supervisor 재시도 카운트를 초기화하지 않음.
            // #postDeferAuditComment 의 activity-log actor 설명 참고.
            auto_notice: true,
          },
        });
      };
      // ticket 13160d20: handleTrigger 자신의 authoritative-vs-fallback 선택
      // (그쪽의 canAuthoritative)을 그대로 거울처럼 따른다 — 객체에
      // tryReserveDispatch가 존재하는지만 확인하는 방식이 아니라. main.ts는
      // TicketSessionManager를 항상 무조건 생성하므로, 메서드 존재 여부만
      // 확인하는 방식은 persistentTicketSessions:false 에서도 계속 true였다 —
      // TicketSessionManager._inflight에 조용히 예약해버리는데, 이 레지스트리는
      // handleTrigger의 fallback 경로(아래 InflightDispatchTracker)가 그
      // 모드에서 전혀 쓰지 않는 곳이다. 서로 겹치지 않는 두 예약 맵 때문에
      // 어느 dispatch 경로도 상대의 점유를 볼 수 없어, persistentTicketSessions:false
      // 에서는 도착 순서와 무관하게 e90294e7의 twin이 재현됐다.
      if (delegationEnabled && persistentTicket && typeof tsm?.tryReserveDispatch === 'function') {
        const reservation = tsm.tryReserveDispatch(ticketId, mention.role_shortcut, targetAgentId);
        // !acquired: a column trigger already holds the provisioning/spawn
        // window for this seat. live: a session went live in the narrow race
        // window between forwardCommentMention (above) and this reserve call
        // — same seat, already owned. Either way we don't spawn.
        if (!reservation.acquired || reservation.live) {
          suppressForSeat();
          return;
        }
        // Fresh reservation — WE now own this seat until the one-shot spawned
        // below exits (or we bail out before spawning it).
        claimMentionSeat();
        mentionSeat = createDispatchSeat({
          kind: 'authoritative',
          ticketId,
          role: mention.role_shortcut,
          agentId: targetAgentId,
          nonce: reservation.nonce,
          tsm,
          inflightDispatch: this.#inflightDispatch,
          onReleased: replaySuppressedDispatchForMention,
        });
      } else if (
        persistentTicket &&
        tsm?.hasInflightOrLiveDispatch?.(ticketId, mention.role_shortcut, targetAgentId)
      ) {
        // Legacy/test double without tryReserveDispatch — best-effort peek,
        // 이 fix 이전과 동일한 동작. persistentTicket으로 게이팅한 이유:
        // persistentTicketSessions:false 에서는 handleTrigger가 애초에 이
        // 레지스트리에 예약하지 않으므로(아래 fallback 분기 참고), 여기서
        // peek해봤자 항상 false negative만 반환하는 무의미한 가드가 된다.
        suppressForSeat();
        return;
      } else if (!persistentTicket) {
        // Fallback 모드 (persistentTicketSessions:false, ticket 3d180f85의
        // 설계): handleTrigger는 컬럼 이동 트리거의 (ticket, role, agent) seat를
        // TicketSessionManager._inflight가 아니라 바로 이 SAME InflightDispatchTracker
        // 인스턴스에 예약한다(위쪽의 tryAcquireFallback 호출, event-dispatcher.ts).
        // 두 dispatch 경로가 하나의 공유 레지스트리에 대해 single-flight 하도록
        // 여기서도 동일한 key를 claim한다 — 위 authoritative 분기와 동일한 방식.
        // ticket fdf6714e (13160d20 후속 gap 해소): authoritative 경로의
        // attachDispatchPid와 대칭으로 InflightDispatchTracker도 이제 pid-liveness
        // 탈출구를 갖는다 — 아래 spawn 성공 시 attachDispatchPid로 pid를 연결하면,
        // one-shot이 INFLIGHT_RESERVATION_STALE_MS보다 오래 실행돼도 살아있는 한
        // 이 예약은 age-out되지 않는다.
        const acq = this.#inflightDispatch.tryAcquireFallback(mentionInflightKey, {
          ticketId,
          role: mention.role_shortcut,
          agentId: targetAgentId,
        });
        if (!acq.acquired) {
          suppressForSeat();
          return;
        }
        // ticket 6de97a41 (fdf6714e 후속): handleTrigger의 zombie reservation
        // reclaimed 로그와 동등하게, fallback seat가 dead-pid 회수로 재claim된
        // 경우를 여기서도 남긴다 — 이전에는 acq.evicted를 아무도 읽지 않아
        // silent-exit 계열 신호(직전 one-shot이 onExit 없이 죽음)가 무로그였다.
        if (acq.evicted) {
          log(
            `[dispatch] zombie reservation reclaimed (${acq.evicted}): ` +
              `재-dispatch 진행 ticket=${ticketId.slice(0, 8) || '_'} role=${mention.role_shortcut} ` +
              `agent=${targetAgentId.slice(0, 8) || '_'}`,
          );
        }
        claimMentionSeat();
        mentionSeat = createDispatchSeat({
          kind: 'fallback',
          ticketId,
          role: mention.role_shortcut,
          agentId: targetAgentId,
          nonce: acq.nonce,
          tsm,
          inflightDispatch: this.#inflightDispatch,
          inflightKey: mentionInflightKey,
          onReleased: replaySuppressedDispatchForMention,
        });
      }
    }

    try {
      const canDelegate =
        delegationEnabled && this.#subagentManager && this.#subagentManager.canSpawn();
      if (canDelegate && this.#subagentManager) {
        try {
          const ticket = ticketId ? await fetchTicketContext(this.#config, ticketId) : null;
          const rolePrompt = ev.role_prompt || '';
          const taskText =
            this.#prompts?.composeCommentMentionPrompt(
              ticket,
              rolePrompt,
              mention,
              ticketId,
            ) ?? `[mention] ${ticketId} ${commentId}`;

          const seat = mentionSeat;
          const result = await this.#subagentManager.spawn({
            kind: 'trigger',
            taskText,
            rolePrompt,
            // per-(comment, target agent) — role 멘션의 공동 홀더 팬아웃(per-agent
            // SSE × 같은 commentId)이 rule 1 dedup 에 drop 되지 않게 agent 차원 포함.
            triggerId: mentionTriggerId(commentId, agentId),
            ticketId,
            agentId,
            // Pin role only for role-shortcut mentions (@assignee / @reviewer).
            // Direct @-mentions don't carry a role, so leaving it empty lets
            // server-side resolveAuthorRole pick the agent's single held role
            // (or stay null when ambiguous) instead of pinning a guess.
            role: mention.mention_source === 'role' ? mention.role_shortcut || '' : '',
            agentContext,
            harness,
            runtimeProfile,
            effortPreset,
            envVars,
            // ticket e90294e7 round 2: release the claimed seat when this
            // one-shot's process exits, not when spawn() merely returns a pid
            // — the column trigger must stay locked out for the seat's whole
            // lifetime, not just the synchronous spawn call.
            onExit: seat ? () => seat.release() : undefined,
          });
          if (result.spawned) {
            // ticket e90294e7 round 3 (fallback seats: ticket fdf6714e):
            // promote the claimed seat from a bare provisioning-window
            // reservation to a pid-verified one now that we have the
            // one-shot's real OS pid — from here on the backing registry
            // trusts OS-level liveness over its TTL/safety-valve for a
            // long-running one-shot (see ticket-session-manager.ts /
            // InflightDispatchTracker). onExit (above) still releases it on
            // exit either way.
            if (seat) {
              seat.transferred = true;
              if (result.pid) seat.promote(result.pid);
            }
            log(
              `Comment mention dispatched to subagent: ticket=${ticketId} comment=${commentId} pid=${result.pid}`,
            );
            return;
          }
          log(
            `Comment mention subagent spawn declined (${result.reason}); no further fallback in standalone mode`,
          );
        } catch (err: any) {
          log(`Comment mention delegation failed: ${err?.message ?? err}; dropping`);
        }
      }

      log(`Comment mention dropped (no delegation path): ticket=${ticketId} comment=${commentId}`);
    } finally {
      // Release the claimed seat on every exit path that did NOT hand it off
      // to the spawned one-shot's onExit hook above (decline, throw, no
      // delegation path). Idempotent; releaseDispatch no-ops on a missing/
      // stale-generation key.
      if (mentionSeat && !mentionSeat.transferred) {
        mentionSeat.release();
      }
    }
  }

  handleBoardUpdate(raw: string): void {
    try {
      const ev = JSON.parse(raw);
      // entity_type: 'ticket' | 'comment' | 'child_ticket' etc.
      // action: 'created' | 'updated' | 'moved' | 'deleted' | 'status_changed'

      // ticket 9f26f091 — terminal-ticket worktree reclamation. A column move
      // is the only signal that can carry a ticket into a terminal (done/
      // merged) column; when it does, drop the ticket's per-(ticket,role)
      // worktrees regardless of dirty state. The 10-min sweep can't do this —
      // it deliberately preserves dirty trees to protect pended WIP, and in
      // this repo a worktree goes permanently dirty after any build (untracked
      // tsbuildinfo / database dir), so a done/merged ticket's tree would never
      // be reclaimed and worktrees would accumulate unbounded. Fire-and-forget
      // so the live-session forward below stays synchronous.
      // board-less servers (docs/tickets.md) keep `board_update` as the ticket-change
      // event and add `status`; a status change may arrive as `moved`,
      // `status_changed` or an `updated` of `status` (isTicketStatusMove). Entering
      // `done` carries current_column_kind 'terminal' — either way the cleanup
      // below re-reads the ticket and gates on terminal_entered_at / done.
      if (isTicketStatusMove(ev) && ev.ticket_id) {
        // ticket d34075b5: a move (to ANY column/status) invalidates a queued
        // pool_exhausted retry for THIS ticket — the trigger targeted the pre-move
        // column. Cancel it synchronously here (covers "이동" incl. lateral moves,
        // for which there's no terminal_entered_at). Slots freed by a terminal move
        // wake OTHER tickets' retries from inside #cleanupTerminalTicketWorktrees.
        this.#poolRetry.cancelByTicket(ev.ticket_id, 'ticket moved');
        // ticket 467f714a: a moved ticket's deferred re-dispatch must not replay at
        // reset (its pre-move trigger is stale). The agent's window itself stays —
        // other tickets may still be deferred. Also drop any remembered trigger raw
        // (blocker #1) so a late session-limit death can't seed a stale re-drive.
        this.#sessionDefer.cancelByTicket(ev.ticket_id, 'ticket moved');
        this.#forgetTriggerRawForTicket(ev.ticket_id);
        void this.#cleanupTerminalTicketWorktrees(ev.ticket_id);
      }

      // worktree 규약 ⑤ — archive reclamation. Archiving a ticket writes an
      // activity_log 'archived' row which fans out as this very board_update
      // (entity_type='ticket', action='archived'). That is the authoritative
      // "physically remove everything this ticket used" signal: its per_ticket
      // worktree AND its QA/Security run workspace. Distinct from the 'moved'
      // terminal cleanup above — it also reclaims the run workspace and covers
      // tickets archived straight from a non-terminal column. Fire-and-forget so
      // the live-session forward below stays synchronous.
      if (ev.entity_type === 'ticket' && ev.action === 'archived' && ev.ticket_id) {
        // ticket d34075b5: an archived ticket's queued pool_exhausted retry is moot.
        this.#poolRetry.cancelByTicket(ev.ticket_id, 'ticket archived');
        this.#sessionDefer.cancelByTicket(ev.ticket_id, 'ticket archived');
        this.#forgetTriggerRawForTicket(ev.ticket_id); // ticket 467f714a blocker #1
        void this.#cleanupArchivedTicketAccount(
          ev.ticket_id,
          ev.repository_resource_id || ev.project_id || undefined,
          parseMainCloneDir(ev.main_clone_dir ?? ev.base_repo?.main_clone_dir),
        );
      }

      if (this.#ticketSessionManager && ev.ticket_id) {
        const forwarded = this.#ticketSessionManager.forwardBoardUpdate(
          ev.ticket_id,
          ev,
        );
        if (forwarded) {
          log(
            `Board update forwarded to ticket session: ticket=${ev.ticket_id} ${ev.entity_type}.${ev.action}`,
          );
          return;
        }
      }

      // No live ticket session — drop. AWB events are exclusively a subagent
      // concern; standalone manager has no main-session fallback.
      log(
        `Board update dropped (no live ticket session): ticket=${ev.ticket_id} ${ev.entity_type}.${ev.action}`,
      );
    } catch (err: any) {
      log(`Failed to parse board_update: ${err?.message ?? err}`);
    }
  }

  /**
   * Post the room typing/status indicator.
   *
   * `agentId` MUST be the agent that is actually answering (the resolved
   * managed member), never this manager's own identity. The server renders the
   * indicator as `<Manager>/<Agent>` by resolving whatever agent_id it gets —
   * so passing the manager id made the UI say "<manager> is typing", losing the
   * agent half of the name. Falling back to loadAgentInfo() is a last resort
   * for the standalone case where no managed context resolved.
   */
  async #setChatRoomTyping(
    roomId: string,
    isTyping: boolean,
    status: string | null = null,
    agentId?: string,
  ): Promise<void> {
    try {
      const agentInfo = loadAgentInfo();
      const responderId = agentId || agentInfo?.agent_id || '';
      const url = `${this.#config.url.replace(/\/$/, '')}/api/agent/chat-rooms/${encodeURIComponent(roomId)}/typing`;
      await fetch(url, {
        method: 'POST',
        headers: {
          'X-Agent-Key': this.#config.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agent_id: responderId,
          // Hint only — the server re-resolves the canonical display name from
          // agent_id and this value is used solely when that lookup misses.
          agent_name:
            responderId === agentInfo?.agent_id
              ? agentInfo?.agent_name || (agentInfo as any)?.name || 'Agent'
              : '',
          is_typing: isTyping,
          status,
        }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err: any) {
      log(`setChatRoomTyping failed: ${err?.message ?? err}`);
    }
  }

  async handleChatRoomMessage(raw: string): Promise<void> {
    let payload: any;
    try { const event = JSON.parse(raw); payload = event.payload || event; }
    catch { return this.dispatchChatRoomMessage(raw); }
    const members: string[] = Array.isArray(payload.agent_member_ids) ? payload.agent_member_ids : [];
    if (!payload.room_id || members.some(id => isAcpRuntime(payload.agent_member_runtimes?.[id]?.cli))) {
      return this.dispatchChatRoomMessage(raw);
    }
    return this.withChatOperations(members.map(id => `${payload.room_id}|${id}`), () => this.dispatchChatRoomMessage(raw));
  }

  private async dispatchChatRoomMessage(raw: string): Promise<void> {
    let ev: any;
    try {
      ev = JSON.parse(raw);
    } catch (err: any) {
      log(`Failed to parse chat_room_message: ${err?.message ?? err}`);
      return;
    }

    const p = ev.payload || ev;

    // Progress rows are tool-call heartbeats the agent-manager itself posts
    // while a spawned CLI is working. They share the chat stream so humans
    // can watch live, but they must never trigger another agent: fan-out can
    // deliver Agent A's heartbeat to Agent B (different sender_id, so the
    // self-guard below would let it through), and a typing indicator + CLI
    // spawn for a tool-call narration is exactly the loop this discriminator
    // exists to prevent. recordRoomMessage already drops these from the
    // in-memory history ring, so this early-exit is purely about delegation.
    if (p.type === 'progress') {
      log(
        `Chat room message is progress heartbeat (room=${p.room_id} sender=${p.sender_name || p.sender_id}) — skipping delegation`,
      );
      return;
    }

    // A targeted chat_request is the canonical execution path for user DMs
    // and @mentions because it preserves the exact target agent. The matching
    // chat_room_message remains necessary for UI/history fan-out, but must not
    // start another subagent for the same persisted message.
    if (Array.isArray(p.dispatch_agent_ids) && p.dispatch_agent_ids.length > 0) {
      this.#chatSessionManager?.recordRoomMessage(p);
      log(
        `Chat room message already routed by chat_request ` +
          `(room=${p.room_id || ''} message=${p.message_id || ''}) — skipping delegation`,
      );
      return;
    }

    // Resolve which managed agent (if any) should respond. Manager-fan-out
    // delivers chat events for any room where one of this manager's managed
    // agents is a member; the wire payload's agent_member_ids is the set we
    // pick from. When no managed agent matches we fall through to the
    // manager's own identity, which is the right behavior for rooms where
    // the manager itself is a participant.
    const memberIds: string[] = Array.isArray(p.agent_member_ids) ? p.agent_member_ids : [];
    // An agent never answers its own message, so the sender is excluded from
    // candidate selection. Any OTHER managed member — including a sibling
    // hosted by this same manager — is still eligible.
    const senderAgentId = p.sender_type === 'agent' ? p.sender_id || '' : '';
    const rtSpecs = (p.agent_member_runtimes && typeof p.agent_member_runtimes === 'object' && !Array.isArray(p.agent_member_runtimes))
      ? (p.agent_member_runtimes as Record<string, unknown>)
      : null;
    let agentContext: AgentExecutionContext | undefined;
    let refused: { err: RuntimeContextRefusedError; id: string } | null = null;
    for (const id of memberIds) {
      if (id === senderAgentId) continue;
      const spec = parseTriggerRuntime(rtSpecs?.[id]);
      if (spec && !this.#runtimeBelongsToThisHost(spec)) continue;
      try {
        // Resolve snapshots even for cached members: a stale context may name
        // a credential without ever having applied it to the CLI home/env.
        agentContext = spec
          ? await this.#resolveRuntimeContext(spec, p.account_id)
          : this.#resolveAgentContext(id);
      } catch (err) {
        if (!(err instanceof RuntimeContextRefusedError)) {
          if (p.report_id) await reportTurn(this.#config, p.room_id, id, p.report_id).end('failed', String(err));
          throw err;
        }
        refused ??= { err, id };
        continue;
      }
      if (agentContext) break;
    }
    if (!agentContext && refused) {
      if (p.report_id) await reportTurn(this.#config, p.room_id, refused.id, p.report_id).end('failed', refused.err.message);
      await this.#noticeRuntimeRefused(refused.err, { roomId: p.room_id, agentId: refused.id });
      return;
    }
    if (!agentContext && p.report_id) {
      const writer = memberIds.find(id => {
        const spec = parseTriggerRuntime(rtSpecs?.[id]);
        return spec && this.#runtimeBelongsToThisHost(spec);
      });
      if (writer) await reportTurn(this.#config, p.room_id, writer, p.report_id).end('missing');
      return;
    }
    // A broadcast is also delivered for history updates. When all eligible
    // runtimes are remote (or the local sender), never answer as the manager.
    const self = loadAgentInfo();
    if (!agentContext && rtSpecs && !memberIds.includes(self?.host_id || self?.agent_id || '')) {
      this.#chatSessionManager?.recordRoomMessage(p);
      return;
    }
    const resolvedId = agentContext?.agent_id;
    agentContext = await this.#scopeAgentContext(agentContext, p.account_id);
    if (p.report_id && resolvedId && !agentContext) {
      await reportTurn(this.#config, p.room_id, resolvedId, p.report_id).end('missing');
      return;
    }

    // Two early-exit cases for agent-sent messages — both still record into
    // the chat ring so future dispatches see complete history:
    //   1. Self-message this host cannot hand to anybody else. A managed
    //      SIBLING is a legitimate target and must be allowed to pick the
    //      message up (that is the agent-to-agent case). We only drop when no
    //      other managed member resolved — then the spawn would fall back to
    //      the manager's own identity and answer the sender's own message.
    //   2. Loop guard: server-stamped `agent_chain_depth` reached the cap.
    if (p.sender_type === 'agent') {
      if (!agentContext && this.#senderIsOwnedIdentity(p.sender_id)) {
        this.#chatSessionManager?.recordRoomMessage(p);
        log(
          `Chat room message from self (${p.sender_name || p.sender_id}) ` +
            `with no other managed member in room=${p.room_id || ''} — skipping delegation`,
        );
        return;
      }
      const depth = typeof p.agent_chain_depth === 'number' ? p.agent_chain_depth : 0;
      if (depth >= AGENT_CHAIN_DEPTH_CAP) {
        this.#chatSessionManager?.recordRoomMessage(p);
        log(
          `Chat room message from agent (${p.sender_name || p.sender_id}) — agent_chain_depth=${depth} ` +
            `>= cap ${AGENT_CHAIN_DEPTH_CAP}, skipping delegation to break loop`,
        );
        return;
      }
    }

    // ticket c0c0b1e4 (리뷰 지적 #1,#3): registered-but-not-bootstrapped 미스는
    // 아래 run-provisioning/hermes/chatSessionManager/subagentManager fallback이
    // (매니저 자신의 cwd/신원으로) "성공"해 조용히 return 하기 전에 여기서 먼저
    // 걸러낸다 — self-message/chain-depth 스킵은 이미 위에서 끝났으므로 이 아래는
    // 전부 실제 dispatch 시도다. 알림의 agent_id는 memberIds[0]이 아니라 실제
    // broken managed member id를 쓴다(첫 멤버가 unmanaged이고 broken member가
    // 뒤에 있는 경우 잘못된 발신 id가 되는 것을 방지).
    // agentContext가 이미 정상 resolve됐다면(다른 멤버가 완전히 부팅됨) 절대
    // 여기 들어오면 안 된다 — #agentContextMissReasonForMembers는 "레지스트리에
    // 있는가"만 보고 재판정하므로, 이 가드 없이 무조건 호출하면 정상 resolve된
    // 케이스까지 not_bootstrapped로 오탐한다(라운드2 리뷰 대응 중 회귀 테스트로 발견).
    if (!agentContext) {
      // Same exclusion as the resolve above: the sender was skipped on purpose,
      // so it must not be re-judged here as a broken candidate.
      const candidateIds = senderAgentId ? memberIds.filter((id) => id !== senderAgentId) : memberIds;
      const membersMiss = this.#agentContextMissReasonForMembers(candidateIds);
      if (this.#reportAgentContextMiss('Chat room message', membersMiss.reason, candidateIds.join(','))) {
        await this.#notifyAgentContextMissInRoom('Chat room message', p.room_id, membersMiss.brokenId);
        return;
      }
    }

    // QA/security run-workspace provisioning (ticket 25db3cc6). A run-dispatch
    // chat_room_message carries a `run_provision` hint: prepare the working
    // folder (clone / fetch+ff-pull, reuse vs fresh) BEFORE spawning so the run
    // never improvises a folder. The prepared absolute path is pinned as the
    // subagent cwd, matching the folder the server-rendered prompt already names.
    // On failure, abort the dispatch, finalize the run as `error`, and post a
    // room message — the chat-room twin of the ticket-trigger provisioning abort.
    // An ordinary chat turn carries no run_provision → runContext stays untouched.
    let runContext = agentContext;
    // Always attribute the typing/status indicator to the agent that will
    // answer, not to this manager — otherwise the UI shows "<manager> is
    // thinking" instead of "<manager>/<agent>". Computed once and reused by
    // EVERY set AND clear call below: the client keys the indicator by
    // agent_id, so a clear sent under a different id leaves it stuck until the
    // 15s safety timeout. Provisioning may rebind runContext.cwd later, but
    // never its agent_id, so hoisting this here is safe.
    const roomResponderId =
      runContext?.agent_id || agentContext?.agent_id || loadAgentInfo()?.agent_id || '';
    const report = p.report_id && p.sender_type === 'user' && p.sender_id === 'system'
      ? reportTurn(this.#config, p.room_id, roomResponderId, p.report_id) : undefined;
    // Ignore replayed events for closed runs. A temporary transport failure is inconclusive.
    const currentStatus = await report?.started();
    if (currentStatus && currentStatus !== 'running') return;
    // A stop can race model preparation. Check again once the child is registered.
    const verifyStarted = async () => {
      if (report && await report.started() === 'cancelled') {
        await this.#chatSessionManager?.stopForRoom?.(p.room_id, roomResponderId);
        await this.#subagentManager?.stopForRoom?.(p.room_id, roomResponderId);
      }
    };
    const runProvision = parseRunProvision(p.run_provision);
    // ticket e9d0e8bc: run-lifetime folder lock for a QA/security run. Acquired
    // below (before provisioning) and held until the spawned run subagent's
    // process exits, whose onExit hook releases it. The try/finally spans the
    // whole provision→dispatch body so the lock is freed on EVERY path no spawn
    // took ownership of (provision-fail, decline, throw, drop). Release is
    // idempotent, so a defensive double-release is harmless. Ordinary chat turns
    // keep runLock null and are unaffected.
    let runLock: RunLockHandle | null = null;
    let runLockTransferred = false;
    try {
    if (runProvision) {
      log(
        `Chat room run dispatch: kind=${runProvision.kind} run=${runProvision.run_id.slice(0, 8)} ` +
          `folder=${runProvision.workspace_folder} checkout=${runProvision.checkout_mode} ` +
          `repo=${runProvision.repo ? runProvision.repo.url : 'none'}`,
      );
      // worktree 규약 ③: root the run folder at the agent's working_dir
      // (agentContext.cwd) so it lands at `<working_dir>/.awb/qa/<id8>`, matching
      // the path the server-rendered prompt names and symmetric with the worktree
      // manager's `.awb/wt/` root. Empty when no agent context resolved → the
      // provisioner falls back to the manager home (pre-규약-③ behavior).
      //
      // BUT the resolved cwd comes from the managed-agent CONTEXT registry, an
      // in-memory cache hydrated at the last spawn_agent. It can drift from the
      // server-authoritative working_dir (a set_working_dir that updated only the
      // heartbeat registry, or a working_dir changed on the server since spawn) —
      // and 규약 ③ applied to a stale base silently checks the run out at the wrong
      // path (the GameClient divergence this ticket exists for). Re-validate against
      // the server record at dispatch time; on drift, prefer the server value AND
      // heal the context cache so the next dispatch / ticket trigger is consistent.
      // Availability-first: a failed/empty fetch keeps the cached base (never blocks
      // a run on a transient server hiccup). Run dispatches are rare vs ticket
      // triggers, so the extra round-trip is cheap here.
      let baseWorkingDir = agentContext?.cwd || '';
      const revalAgentId = agentContext?.agent_id || '';
      if (revalAgentId) {
        const record = await fetchAgentRecord(this.#config, revalAgentId);
        const reconciled = reconcileRunBaseWorkingDir(baseWorkingDir, record?.working_dir);
        if (reconciled.drifted) {
          log(
            `[run-provision] ⚠️ working_dir drift for agent=${revalAgentId.slice(0, 8)}: ` +
              `cached='${baseWorkingDir || '(empty)'}' server='${reconciled.base}' — using the server ` +
              `value and healing the context cache (규약 ③ base was stale; prevents run misplacement)`,
          );
          this.#managedAgentContexts?.setWorkingDir(revalAgentId, reconciled.base);
          if (agentContext) agentContext.cwd = reconciled.base;
          baseWorkingDir = reconciled.base;
        } else if (!reconciled.serverAuthoritative) {
          log(
            `[run-provision] working_dir re-validation skipped for agent=${revalAgentId.slice(0, 8)} ` +
              `(server record unavailable) — using cached base '${baseWorkingDir || '(empty)'}'`,
          );
        }
      }
      // ticket e9d0e8bc: acquire the run-lifetime folder lock BEFORE provisioning,
      // keyed by the SAME absolute folder the provisioner uses (resolveRunFolder
      // shares run-provisioner's root logic). A second run of the same scenario
      // waits here — and then executes — instead of racing this run's checkout /
      // build in the shared folder. Different scenarios never contend. Gated by
      // delegation.runExecutionLock (default on) as a kill-switch.
      if ((this.#config as any)?.delegation?.runExecutionLock !== false) {
        const runFolder = resolveRunFolder(runProvision, baseWorkingDir);
        runLock = await this.#runExecLock.acquire(runFolder);
        if (runLock.wasBusy) {
          log(
            `[run-exec-lock] ${runProvision.kind} run=${runProvision.run_id.slice(0, 8)} ` +
              `serialized behind a concurrent same-folder run → ${runFolder}`,
          );
          const waitResponder = agentContext?.agent_id || loadAgentInfo()?.agent_id || '';
          if (p.room_id && waitResponder) {
            await postChatRoomMessage(
              this.#config,
              p.room_id,
              waitResponder,
              `ℹ️ **런 실행 직렬화** — 같은 시나리오의 선행 run 이 공유 작업폴더에서 실행 중이라 ` +
                `완료까지 대기한 뒤 진행했습니다 (동시 실행 시 워킹트리 clobber 방지).`,
            ).catch(() => {});
          }
        }
      }
      const result = await withGitHostEnv(
        await agentGitEnvFor(this.#config, runProvision.account_id || p.account_id || agentContext?.account_id, '[run-provision]'),
        () => provisionRunWorkspace(runProvision, baseWorkingDir),
      );
      if (!result.ok) {
        const responder = agentContext?.agent_id || loadAgentInfo()?.agent_id || '';
        if (p.room_id && responder) {
          const detail = result.steps.length > 0 ? `\n\n실행 단계:\n${result.steps.map((s) => `- ${s}`).join('\n')}` : '';
          await postChatRoomMessage(
            this.#config,
            p.room_id,
            responder,
            `⚠️ **런 작업폴더 프로비저닝 실패** — 작업을 시작하지 않고 디스패치를 중단했습니다.\n\n` +
              `\`\`\`\n${result.error || 'unknown error'}\n\`\`\`${detail}\n\n` +
              `시나리오의 repo / branch / checkout 설정을 확인한 뒤 다시 실행하세요.`,
          ).catch(() => {});
        }
        // Finalize the run as error so it doesn't hang waiting on the liveness
        // reaper — the run subagent never spawns, so nothing else will close it.
        // ticket 9fd27487: 'chat'에는 complete_*_run 툴 자체가 없다(일반 채팅방은
        // one-shot run이 아니다 — RunProvisionKind 참고); qa/security/action은
        // 공통 kind→tool 계약을 그대로 타고 간다(chat-session-manager.ts /
        // subagent-manager.ts의 orphan-sweep에서도 동일하게 사용). ticket
        // 2dc3c62f: 'orchestration'도 여기서 제외한다 — report_orchestration_step
        // 은 run_id/account_id가 아니라 step_id로 완료 처리하는 다른 모양의
        // 계약이라 resolveRunCompletionRoute에 억지로 맞추지 않는다; 대신 미션의
        // 기존 step_timeout_minutes reaper가 응답 없는 step을 회수한다
        // (run-provisioner.ts의 RunProvisionKind 문서 참고).
        if (runProvision.kind !== 'chat' && runProvision.kind !== 'orchestration') {
          const route = resolveRunCompletionRoute(runProvision.kind);
          await fireAndForgetTool(this.#config, route.completeTool, {
            run_id: runProvision.run_id,
            account_id: runProvision.account_id,
            status: route.failureStatus,
            summary: `작업폴더 프로비저닝 실패: ${result.error || 'unknown error'}`,
          });
        }
        if (p.room_id) await this.#setChatRoomTyping(p.room_id, false, '', roomResponderId).catch(() => {});
        log(`Chat room run dispatch aborted — provisioning failed: run=${runProvision.run_id.slice(0, 8)} dir=${result.dir}`);
        return;
      }
      // Surface non-fatal provisioning notes (stale .git/index.lock recovery, or a
      // serialized wait behind a concurrent same-scenario run) into the run room so
      // a recovery/conflict is visible in the run record rather than silently
      // swallowed (ticket 6254fb4e req 3). The run proceeds normally regardless.
      if (result.notes && result.notes.length > 0) {
        const noteResponder = agentContext?.agent_id || loadAgentInfo()?.agent_id || '';
        if (p.room_id && noteResponder) {
          await postChatRoomMessage(
            this.#config,
            p.room_id,
            noteResponder,
            `ℹ️ **런 작업폴더 프로비저닝 참고** — 아래 사유로 자동 복구/직렬화 후 정상 진행했습니다.\n` +
              result.notes.map((n) => `- ${n}`).join('\n'),
          ).catch(() => {});
        }
        log(
          `[run-provision] notes surfaced for run=${runProvision.run_id.slice(0, 8)}: ${result.notes.join(' | ')}`,
        );
      }
      // Pin the prepared folder as the subagent cwd (matches the prompt path).
      if (agentContext) runContext = { ...agentContext, cwd: result.dir };
      log(`Run workspace ready: run=${runProvision.run_id.slice(0, 8)} dir=${result.dir}`);
      // ticket 152e3606: run 작업폴더의 account trust를 시딩한다. run의
      // CLI 세션은 완전히 비대화형이라 trust 대화상자를 수락해줄 사람이
      // 없다 — 미신뢰 cwd는 경고만 내는 게 아니라 repo의
      // `.claude/settings.json` permissions.allow를 조용히 무시해버린다(이
      // 티켓이 존재하는 이유가 된 사고: allow 항목 22개가 무시되고 run이
      // 서버에 아무 실패도 안 보이는 채로 멈춤). AWB가 이 폴더를 직접
      // 만들었으므로 사람이 남길 trust 판단이 없다. 위쪽 티켓-디스패치
      // 게이트와 달리 이 경로는 spawn에 `harness`를 전혀 싣지 않으므로
      // (chatSessionManager.dispatch / 아래 subagentManager.spawn 모두
      // chat-room 턴엔 harness 필드가 없다) 이것과 짝지을 만한 차단-후-중단
      // 체크 자체가 없다 — 시딩이 이 경로의 수정 전부다. best-effort:
      // 시딩 실패로 run 자체를 중단시키지 않는다.
      if (runContext?.cwd && runContext?.cli_home_dir && !isAcpRuntime(runContext?.cli)) {
        await createRuntimeCliAdapter(runContext.cli)
          .ensureWorkspaceTrust(runContext.cli_home_dir, runContext.cwd)
          .catch((err: any) => {
            log(
              `[cli-trust] ensureWorkspaceTrust failed: run=${runProvision.run_id.slice(0, 8)} ` +
                `cli=${runContext?.cli} cwd=${runContext?.cwd}: ${String(err?.message ?? err)}`,
            );
          });
      }
    }
    // ticket 9fd27487: composeChatRoomPrompt에 폴더 경계 블록 트리거로 전달된다.
    // 프로비저닝 실패(FAILURE)라면 위에서 이미 "런 작업폴더 프로비저닝 실패" abort
    // 경로로 return했으므로, 여기까지 도달했는데 runProvision이 truthy라는 것은
    // 항상 바로 위 줄의 cwd 고정이 성공했다는 뜻이다 — runContext.cwd를 그대로
    // 읽어도 안전하다. runProvision이 null/부재(opt-in하지 않은 account의
    // 일반 채팅 턴)라면 이 값은 ''로 유지된다.
    const provisionedWorkFolder = runProvision ? (runContext?.cwd || '') : '';

    // Three-stage typing contract:
    //   reading   — set immediately on receive
    //   thinking  — first stdout from subagent
    //   composing — first assistant content
    if (p.room_id) {
      await this.#setChatRoomTyping(p.room_id, true, '👀 reading context', roomResponderId);
    }

    const onProgress = p.room_id
      ? (stage: string): void => {
          const status = stage === 'thinking' ? 'thinking' : 'composing reply';
          this.#setChatRoomTyping(p.room_id, true, status, roomResponderId).catch(() => {});
        }
      : undefined;

    const delegation = (this.#config as any)?.delegation ?? {};
    const delegationEnabled = delegation.enabled !== false;
    const persistentChat = delegation.persistentChatSessions !== false;

    // Each responder uses its own selected backend, never the host default.
    const runtimeProfile = resolveRoomBroadcastRuntimeProfile(p, roomResponderId);

    if (runContext && isAcpRuntime(runContext.cli)) {
      try {
        const history = await fetchChatRoomHistory(this.#config, p.room_id);
        const prepared = await prepareChatAttachments(
          this.#config,
          p.room_id,
          Array.isArray(p.attachments) ? p.attachments : [],
          { fetchImages: false },
        );
        const rolePrompt = p.role_prompt || '';
        const ordinaryWork = await ordinaryWorkCandidatesForChat(
          this.#config,
          false,
          !!p.is_action_room,
        );
        const taskText =
          this.#prompts?.composeChatRoomPrompt(
            p.room_id,
            history,
            {
              content: p.content || '',
              sender_name: p.sender_name || '',
              sender_id: p.sender_id || '',
            },
            prepared,
            'agent_manager_delivers',
            undefined,
            typeof p.room_name === 'string' ? p.room_name : '',
            !!p.is_action_room,
            provisionedWorkFolder,
            ordinaryWork,
          ) ?? `[chat_room] ${p.content || ''}`;
        const runId = runProvision?.run_id
          || `chat:${p.room_id || 'room'}:${runContext.agent_id}`;
        let replyText = '';
        const hermesApprovals = this.#approvalBridgeFor(p, runContext.agent_id, runContext);
        const result = await this.#dispatchHermes({
          agentContext: runContext,
          runId,
          leaseId: runProvision?.run_id || `chat:${runContext.cwd}`,
          systemContext: rolePrompt,
          task: taskText,
          onEvent: (event) => {
            if (event.type === 'message_delta') replyText += event.text;
          },
          requestApproval: hermesApprovals ? acpApprovalRelay(hermesApprovals) : undefined,
        });
        this.#chatSessionManager?.recordRoomMessage(p);
        if (p.room_id) await this.#setChatRoomTyping(p.room_id, false, '', roomResponderId).catch(() => {});
        log(
          `Chat room dispatched through Hermes ACP: room=${p.room_id || ''} ` +
          `run=${runId} session=${result.sessionId} stop=${result.stopReason}`,
        );
        await report?.end(result.stopReason === 'end_turn' ? 'completed' : result.stopReason === 'cancelled' ? 'interrupted' : 'failed', result.stopReason);
        await this.#reportHermesDispatchOutcome(
          'Hermes room dispatch',
          p.room_id,
          runContext.agent_id,
          result,
          replyText,
        );
      } catch (err: any) {
        if (p.room_id) await this.#setChatRoomTyping(p.room_id, false, '', roomResponderId).catch(() => {});
        await report?.end('failed', String(err?.code || '') + ' ' + String(err?.message || ''));
        await this.#reportHermesDispatchFailure(
          'Hermes room dispatch',
          p.room_id,
          runContext.agent_id,
          err?.code || 'runtime_dispatch_error',
          err?.message ?? String(err),
        );
      }
      return;
    }

    if (delegationEnabled && persistentChat && this.#chatSessionManager && p.room_id) {
      // Responder identity: the matched managed agent when fan-out delivered
      // the event for one, otherwise this manager's own agent_id. Threaded
      // into the chat session key so multiple agents in the same room don't
      // share one CLI session.
      const responderAgentId = agentContext?.agent_id || loadAgentInfo()?.agent_id || '';
      try {
        const result = await this.#chatSessionManager.dispatch({
          roomId: p.room_id,
          agentId: responderAgentId,
          ...(report ? { onReportEnd: report.end } : {}),
          // 실행 승인(docs/orchestration.md "실행 승인") — 서버가 미션 방에만 싣는다.
          approvalBridge: this.#approvalBridgeFor(p, responderAgentId, runContext),
          senderId: p.sender_id || '',
          senderName: p.sender_name || '',
          messageId: p.message_id || p.id || '',
          createdAt: p.created_at || '',
          content: p.content || '',
          rolePrompt: p.role_prompt || '',
          roomName: typeof p.room_name === 'string' ? p.room_name : '',
          // ticket e6d32e9d: Action Run rooms get "do the work directly" prompts.
          isActionRoom: !!p.is_action_room,
          onProgress,
          agentContext: runContext,
          runtimeProfile,
          provisionedWorkFolder,
          attachments: Array.isArray(p.attachments) ? p.attachments : [],
          // ticket 89716f04 — thread run identity so the session's turn end is
          // swept for orphaned background tasks (one-shot run, no re-invocation).
          // ticket 9fd27487: kind:'chat'은 의도적으로 제외한다 — 일반 채팅방은
          // complete_*_run 생명주기가 없는 계속 진행 중인 대화이므로(RunSessionBinding
          // 참고), 여기서 바인딩해 버리면 sweep이 에이전트의 정당한 장기 백그라운드
          // 작업까지 걷어가 버린다.
          // ticket 2dc3c62f: kind:'orchestration' 도 제외 — RunSessionBinding.kind
          // 타입 자체가 'qa'|'security'|'action'만 받고(base-session-manager.ts),
          // report_orchestration_step은 step_id 기반이라 이 run_id/account_id
          // 바인딩 계약과 모양이 다르다(run-provisioner.ts의 RunProvisionKind
          // 문서 참고).
          run: runProvision && runProvision.kind !== 'chat' && runProvision.kind !== 'orchestration'
            ? {
                kind: runProvision.kind,
                run_id: runProvision.run_id,
                account_id: runProvision.account_id,
              }
            : undefined,
          // ticket e9d0e8bc: release the run lock when this session's process
          // exits. Only wired when a run lock is held; undefined for chat turns.
          onExit: runLock ? () => runLock!.release() : undefined,
        });
        // Record into ring AFTER dispatch so the spawn path sees real prior
        // history rather than self-referencing the message that triggered it.
        this.#chatSessionManager?.recordRoomMessage(p);
        if (result.dispatched) {
          if (report) await verifyStarted();
          // The session now owns the run lock; its exit hook releases it.
          runLockTransferred = !!runLock;
          log(
            `Chat room message dispatched to session: room=${p.room_id} ` +
              `agent=${responderAgentId.slice(0, 8)} pid=${result.pid}` +
              `${result.firstTurn ? ' (new session)' : ''}`,
          );
          return;
        }
        if (result.reason === 'duplicate_chat') {
          log(
            `Chat room message deduped: room=${p.room_id} sender=${p.sender_id} ts=${p.created_at || ''}`,
          );
          return;
        }
        log(
          `Chat room session dispatch declined (${result.reason}), falling back to legacy path`,
        );
      } catch (err: any) {
        log(
          `Chat room session path failed: ${err?.message ?? err}, falling back to legacy path`,
        );
      }
    }

    const canDelegate =
      delegationEnabled && this.#subagentManager && this.#subagentManager.canSpawn();

    if (canDelegate && this.#subagentManager) {
      try {
        await this.#setChatRoomTyping(p.room_id, true, 'thinking', roomResponderId);
        const history = await fetchChatRoomHistory(this.#config, p.room_id);
        const rolePrompt = p.role_prompt || '';
        // Oneshot fallback path (Codex / Antigravity / non-persistent Claude):
        // prep attachments WITHOUT image fetches — there's no vision
        // content block surface here, so images degrade to metadata_only.
        // Text-ish attachments still get inlined into the prompt.
        const prepared = await prepareChatAttachments(
          this.#config,
          p.room_id,
          Array.isArray(p.attachments) ? p.attachments : [],
          { fetchImages: false },
        );
        // Oneshot fallback CLIs are typically codex / antigravity (claude takes
        // the persistent path above). Match the reply-channel instruction to
        // whether this CLI can call the AWB MCP tool itself.
        const usesNativeMcp = createRuntimeCliAdapter(agentContext?.cli).has(ADAPTER_CAPABILITIES.NATIVE_MCP);
        const ordinaryWork = await ordinaryWorkCandidatesForChat(
          this.#config,
          usesNativeMcp,
          !!p.is_action_room,
        );
        const taskText =
          this.#prompts?.composeChatRoomPrompt(
            p.room_id,
            history,
            {
              content: p.content || '',
              sender_name: p.sender_name || '',
              sender_id: p.sender_id || '',
            },
            prepared,
            usesNativeMcp,
            // No history-attachment map / room title on the oneshot path; pass
            // through only the Action-room flag (ticket e6d32e9d) so a codex /
            // antigravity Action Run also gets "do the work directly" prompts.
            undefined,
            '',
            !!p.is_action_room,
            provisionedWorkFolder,
            ordinaryWork,
          ) ?? `[chat_room] ${p.content || ''}`;

        const result = await this.#subagentManager.spawn({
          kind: 'chat',
          taskText,
          rolePrompt,
          chatRequestId: p.message_id || p.id || `msg:${p.sender_id}:${p.created_at || ''}`,
          ticketId: '',
          agentId: agentContext?.agent_id || '',
          roomId: p.room_id || '',
          ...(report ? { onReportEnd: report.end } : {}),
          isActionRoom: !!p.is_action_room,
          agentContext: runContext,
          runtimeProfile,
          // ticket e9d0e8bc: release the run lock when this oneshot exits.
          onExit: runLock ? () => runLock!.release() : undefined,
          // ticket 55d3063f: thread run identity so the oneshot exit handler
          // sweeps this turn end for orphaned background tasks (one-shot run,
          // no re-invocation) — the twin of the persistent path's `run` above.
          // ticket 9fd27487: kind:'chat' 제외 — persistent 경로 위쪽의 동일한
          // 가드 참고(RunSessionBinding에는 'chat' 멤버가 없다).
          // ticket 2dc3c62f: kind:'orchestration' 도 제외 — RunSessionBinding.kind
          // 타입 자체가 'qa'|'security'|'action'만 받고(base-session-manager.ts),
          // report_orchestration_step은 step_id 기반이라 이 run_id/account_id
          // 바인딩 계약과 모양이 다르다(run-provisioner.ts의 RunProvisionKind
          // 문서 참고).
          run: runProvision && runProvision.kind !== 'chat' && runProvision.kind !== 'orchestration'
            ? {
                kind: runProvision.kind,
                run_id: runProvision.run_id,
                account_id: runProvision.account_id,
              }
            : undefined,
        });

        if (result.spawned) {
          if (report) await verifyStarted();
          // The oneshot now owns the run lock; its exit hook releases it.
          runLockTransferred = !!runLock;
          await this.#setChatRoomTyping(p.room_id, true, 'composing reply', roomResponderId);
          log(
            `Chat room message dispatched to subagent: room=${p.room_id} pid=${result.pid}`,
          );
          return;
        }
        if (report && result.reason === 'duplicate_chat') return;
        log(
          `Chat room subagent spawn declined (${result.reason}); no further fallback in standalone mode`,
        );
      } catch (err: any) {
        log(`Chat room delegation path failed: ${err?.message ?? err}; dropping`);
      }
    }

    await report?.end('missing');
    log(
      `Chat room message dropped (no delegation path): room=${p.room_id} sender=${p.sender_name || p.sender_id}`,
    );
    } finally {
      // Release the run lock unless a spawned subagent took ownership above (its
      // exit hook releases it then). Idempotent + no-op for ordinary chat turns
      // (runLock null), so this safely covers every non-spawn exit path.
      if (runLock && !runLockTransferred) runLock.release();
    }
  }
}
