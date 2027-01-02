import { SessionCleanup, type CleanupRequest } from './session-cleanup.js';
import { sessionDatabases } from './session-cleanup-db.js';
import { resolveClaudeSessionId } from './cli-adapters/claude.js';
import { SESSION_LAUNCH_KEYS, SESSION_PERMISSION_KEY, SESSION_WORKFLOW_KEY, validateSessionLaunchOptions } from './session-launch-options.js';
import { SessionWorkspaces, sessionWorkflowInstruction, type SessionWorkspace } from './session-workspace.js';
import { DIRECT_WORK_POLICY, isDirectWorkPolicyTitle } from './ticket-creation-policy.js';
import {
  composeOperatorInstructionsBlock,
  operatorInstructionsEventPayload,
  parseOperatorInstructions,
  splitOperatorInstructionsBlock,
  type OperatorInstructionsNotice,
} from './operator-instructions.js';
import { HOST_AWB_MCP_INSTRUCTION } from './awb-mcp-preference.js';
// Agent Session (CLI 직접 세션) 러너 — docs/agent-sessions.md.
//
// 세션의 단위는 **(이 Runtime Host, CLI, CLI 네이티브 세션 id)** 다. AWB 서버는
// `agent_session_request` SSE 로 (1) list / history / open 을 RPC 로 묻고, (2) prompt /
// permission / cancel / set_mode / close 를 fire-and-forget 으로 보낸다. 러너는
//   - 목록·기록은 AgentSessionStore(CLI 홈의 세션 파일)에서 읽어 RPC 로 응답하고,
//   - 세션당 하나의 ACP 어댑터 프로세스(claude-agent-acp / codex-acp / hermes-acp /
//     사용자 지정)를 띄워 **운영자의 CLI 홈 그대로** session/load 또는 session/new 로 연 뒤,
//   - 스트림(text · reasoning · tool call · permission · usage)을 가공 없이 서버로 중계한다.
//
// AWB Agent identity·히스토리 재조립 없이 CLI 기록을 사용한다. 새 세션의 Git workflow
// 지침은 prompt에 전달한다. 답변은 MCP 툴 호출이 아니라 agent_message_chunk 스트림이다.

import { access, constants as fsConstants, lstat, mkdir, open, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

import { AgentSessionStore, refitHistory, shrinkHistoryPage, type HistoryEvent, type HistoryPage, type HistoryResult, type SessionSummary } from './agent-session-store.js';
import { AgentSessionDelivery } from './agent-session-delivery.js';
import { withManagerRow } from './agent-session-history.js';
import { normalizeSessionUsage, usageEventPayload } from './session-usage.js';
import { describeSessionFailure } from './session-failure.js';
import { cliModulesWith, cliSessions, findCliModule } from './clis/index.js';
import { watchClaudeSessionBinding } from './clis/claude/session-binding.js';
import type { CliAsyncQuestion, CliNativeWatcher, CliSessionWatcher } from './clis/cli-module.js';
import { findOnPath } from './find-on-path.js';
import { describeHolders, findLockHolders, killHolder, selectKillTargets, type LockHolder } from './file-lock-holders.js';
import { AGENT_MANAGER_HOME } from './constants.js';
import { hostMcpArgs, resolveSelfCommand } from './self-path.js';
import { acceptRuntimeCredential } from './runtime-credential.js';
import type { InterruptedAgentSession } from './restart-resume.js';
import { log } from './logging.js';
import { terminateDetachedProcessTree } from './process-tree.js';
import { checkSessionProgress, type ProgressCheckResult } from './session-progress.js';
import { LOCAL_IMAGE_MAX_BYTES, PROMPT_IMAGES_TOTAL_BYTES, STORED_IMAGE_CHUNK_BYTES, LocalImageError, readLocalImage, readLocalModelChunk, readLocalVideoChunk, readReportMedia } from './session-local-image.js';
import { FsBrowser, type FsBrowserSection } from './fs-browser.js';
import { workspaceFiles, type WorkspaceFileRequest } from './session-workspace-files.js';
import {
  fetchSessionCredential,
  patchAgentSessionState,
  postAgentSessionEvents,
  postAgentSessionRpcResponse,
  type AgentSessionAuthPatch,
  type AgentSessionRpcBody,
  type AgentSessionConfigOptionPatch,
  type AgentSessionEventInput,
  type AgentSessionRef,
  type AgentSessionStatePatch,
  type AwbConfig,
} from './rest.js';
import { createRuntimeCliAdapter } from './runtime/runtime-registry.js';
import { acpAccountMcp, logAccountMcp, mcpProblemText } from './account-mcp-servers.js';
import { agentCredentialEnvFor, agentCredentials, stripPersonalLoginEnv } from './agent-env-credentials.js';
import {
  runtimeCredentialEnv,
  startRuntimeProfile,
  validateRuntimeProfile,
  type RuntimeLease,
} from './runtime-profiles.js';
import type { RuntimeProfileSpec } from './cli-adapters/base.js';
import { AcpClient } from './runtime/acp/acp-client.js';
import type {
  AcpAuthStatus,
  AcpContentBlock,
  AcpElicitationOutcome,
  AcpElicitationRequest,
  AcpMcpServer,
  AcpPermissionOutcome,
  AcpPermissionRequest,
} from './runtime/acp/acp-types.js';
import type { RuntimeEvent } from './runtime/runtime-events.js';
import { readLocalWebPage, type LocalWebRequest } from './local-web-preview.js';
import { checkAccountMcpServers, tryMcpServers } from './mcp-check.js';
import { rememberProjectFolders, runProjectCheck, type ProjectCheckFolderInput, type ProjectCheckSessionInput } from './project-check.js';

/** 서버 payload (apps/server/src/common/types/stream-events.ts AgentSessionRequestPayload). */
export interface AgentSessionRequest extends WorkspaceFileRequest {
  manager_id: string;
  account_id?: string;
  cli: string;
  /** 서버의 `AGENT_SESSION_REQUEST_OPS`(apps/server/src/common/types/agent-sessions.ts)를
   *  그대로 비춘다. agent-manager 는 별도 패키지라 그 타입을 import 할 수 없어 사본이
   *  불가피하다 — op 를 추가할 때는 **양쪽을 같은 PR 로** 고칠 것. */
  op: 'list' | 'history' | 'info' | 'usage_limits' | 'session_options' | 'open' | 'new_conversation' | 'prompt' | 'permission' | 'elicitation' | 'cancel' | 'set_mode' | 'set_config_option' | 'close' | 'restart' | 'image' | 'local_image' | 'local_video' | 'local_model' | 'report_media' | 'web_preview' | 'workspace_list' | 'workspace_upload' | 'project_check' | 'mcp_check' | 'session_cleanup';
  session_cleanup?: CleanupRequest;
  web_preview?: LocalWebRequest;
  /** project_check — the host's registered project folders, and whether to ask remotes for their branch tips (project-check.ts). */
  project_check?: { folders?: ProjectCheckFolderInput[]; remote?: boolean; session_days?: number };
  /** mcp_check — which of the account's MCP servers to connect to from here (mcp-check.ts). */
  mcp_check?: { server_ids?: string[] };
  request_id?: string;
  session_id?: string | null;
  cwd?: string;
  title?: string;
  turn_id?: string;
  text?: string;
  /**
   * prompt — 사용자가 함께 보내는 이미지. base64 바이트를 그대로 싣는다.
   * ACP `session/prompt` 의 Image 블록으로 변환된다 — opencode 가 `promptCapabilities.image`
   * 를 광고하는(1.18.34 실측) 네이티브 경로라 MCP 같은 우회가 필요 없다. vision 을 모르는
   * 모델은 어댑터·모델이 직접 거절/무시한다(실측: "this model doesn't support image input").
   */
  images?: PromptImageInput[];
  permission_request_id?: string;
  option_id?: string | null;
  mode_id?: string;
  /** image — 보관된 이미지 참조(이벤트 payload 의 `image_ref`). */
  image_ref?: string;
  /** history — bounded pages, newest first; absent keeps the legacy response. */
  history_before?: string;
  history_page_bytes?: number;
  /** local_image · local_video · local_model — 에이전트가 답에 적은 미리보기 파일 경로(`![alt](path)` 이미지·html·md·영상·3D 모델). 상대 경로는 세션 cwd 기준. */
  image_path?: string;
  report_path?: string;
  /** image · local_video · local_model — 읽을 조각의 시작 바이트와 최대 길이(매니저가 조각 상한으로 다시 자른다). */
  offset?: number;
  length?: number;
  /** set_config_option */
  config_id?: string;
  config_value?: string | boolean;
  /** open/prompt — 세션이 열린 직후 다시 걸 설정(`{ [configId]: value }`, `__mode` 는 레거시 set_mode, `__permission_mode` / `__git_workflow` / `__claude_artifacts` 는 실행 옵션). */
  config_defaults?: Record<string, string | boolean>;
  /** CLI 설정에서 고른 Claude backend profile — 그 엔드포인트·모델로 세션을 띄운다. */
  runtime_profile?: RuntimeProfileSpec | null;
  /** elicitation — 에이전트 질문/폼에 대한 답 */
  elicitation_id?: string;
  elicitation_action?: 'accept' | 'decline' | 'cancel';
  elicitation_content?: Record<string, unknown> | null;
  /** CLI 설정에 묶인 계정 Credential(open/prompt). 없으면 운영자 로그인 그대로. */
  credential_id?: string | null;
  /**
   * 세션을 (다시) 띄울 수 있는 op 에 실리는 operator 지침(operator-instructions.ts). 등록된 operator 세션이면
   * `{ version, text }`, 아니면 `null`. 없으면(다른 op · 구버전 서버) 아무것도 바꾸지 않는다.
   */
  operator_instructions?: { version: string; text: string } | null;
  /** open — 세션 잠금을 쥔 **외부** 프로세스까지 종료하고 연다.
   *
   *  기본(false)에서도 AWB 가 띄운 유령 ACP 어댑터는 알아서 정리한다. 이 플래그가 여는
   *  것은 그 너머, 운영자의 Codex 앱이나 터미널처럼 AWB 것이 아닌 프로세스를 죽이는
   *  경우다 — 그쪽은 이 세션 하나가 아니라 그 앱의 다른 대화까지 함께 내려가므로,
   *  화면이 주인의 이름·PID 를 보여 주고 확인을 받은 뒤에만 켜서 보낸다. */
  force?: boolean;
  /**
   * open/prompt — 계정의 로그인(agent-env)을 받지 못하면 프로세스를 띄우지 않고 실패로 답한다. 지켜보는 사람이 없는
   * 자동 실행이 싣는다(docs/agent-sessions.md "로그인을 받지 못한 세션"). 없으면 그대로 열고 그 사실을 보인다.
   */
  require_logins?: boolean;
  driver_user_id: string;
  issued_at: string;
}

export interface ResolvedAcpCommand {
  command: string;
  args: string[];
  /** 어댑터 프로세스에 더할 env — 이미 있는 키는 덮지 않는다(`CliAcpCommand.env`). */
  env?: Record<string, string>;
}

export interface AgentSessionRunnerOptions {
  /** 매니저 자신의 agent identity — 서버 라우팅/응답 소유 검증에 쓴다. */
  getManagerId: () => string;
  store?: AgentSessionStore;
  /** 30분 유휴 시 프로세스 회수(세션은 CLI 홈에 남아 있으므로 다음 prompt 가 다시 연다). */
  idleMinutes?: number;
  permissionTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** 턴이 이만큼 **진행 증거 없이** 지나면 취소한다(턴 길이 상한이 아니다 — `#checkTurnProgress`). */
  turnStallMs?: number;
  /** 세션을 닫을 때, 취소한 턴이 끝나기를 기다리는 시간(`CLOSE_TURN_GRACE_MS`). */
  closeTurnGraceMs?: number;
  /** 사용자가 멈춘 턴이 끝나기를 기다리는 시간(`STOP_TURN_GRACE_MS`). */
  stopTurnGraceMs?: number;
  /** 턴이 아무 이벤트도 못 내보낸 채 이만큼 지나면 트랜스크립트에 한 줄 알린다. */
  silenceWarnMs?: number;
  flushIntervalMs?: number;
  /** 테스트용 명령 해석 override. */
  commandResolver?: (cli: string) => Promise<ResolvedAcpCommand>;
  baseEnv?: NodeJS.ProcessEnv;
  clientVersion?: string;
  /** 세션 프로세스에 주입할 AWB MCP 서버 — 기본은 매니저 키로 인증하는 http 서버. */
  mcpServers?: (sessionId: string) => AcpMcpServer[];
  /** credential 이 묶인 세션의 전용 cli-home 루트. 기본 `$AWB_AGENT_MANAGER_HOME/session-homes`. */
  sessionHomesDir?: string;
  activeWorkSessions?: () => string[];
  /** 테스트용 credential 조회 override. */
  credentialFetcher?: (credentialId: string, accountId: string) => Promise<SessionCredential | null>;
  /** stdout 한 줄 상한 override — 테스트가 64MiB 를 쓰지 않고 초과 경로를 돌기 위한 주입점. */
  maxLineBytes?: number;
  /** Ticket worktree slugs an AWB-managed run is working in now — project check treats their repository as in use. */
  activeWorktreeSlugs?: () => string[];
}

export interface SessionCredential {
  credential_id: string;
  provider: string;
  fields: Record<string, string>;
}

/** `config_defaults` 의 예약 키 — 레거시 `session/set_mode`(config option 이 아닌 modes). 서버와 같은 값. */
const MODE_DEFAULT_KEY = '__mode';

/** 세션에 AWB credential 을 묶을 수 있는 CLI 의 provider 접두어(서버 SESSION_CLI_CREDENTIAL_PREFIX
 *  와 같은 규약) — 세션 슬라이스와 credential 슬라이스를 **둘 다** 가진 모듈만. */
export function sessionCredentialPrefix(cli: string): string | null {
  const module = findCliModule(cli);
  if (!module?.sessions || !module.credentials) return null;
  return module.credentials.prefix;
}

/** 위 함수의 표 형태 — 테스트·로그용. */
export const SESSION_CLI_CREDENTIAL_PREFIX: Record<string, string> = Object.fromEntries(
  cliModulesWith('sessions')
    .filter((m) => m.credentials)
    .map((m) => [m.id, m.credentials!.prefix]),
);

/**
 * 오류 문구에서 bearer 토큰/API 키를 가린다. CLI/SDK 오류가 헤더 값을 그대로 인용하는
 * 경우가 있어(예: 잘못된 헤더 값 오류에 토큰 전체가 실린다) 그대로 중계하면 트랜스크립트와
 * 로그에 비밀이 남는다.
 */
export function redactSecrets(text: string): string {
  return String(text ?? '')
    .replace(/Bearer\s+[^\s"'`]+/gi, 'Bearer <redacted>')
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-<redacted>')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, 'sk-<redacted>')
    .replace(/(api[_-]?key|oauth[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1$2<redacted>');
}

interface SessionAuth {
  label: string;
  /** backend profile 이 걸렸으면 그 lease — 세션이 닫힐 때 반납한다(어댑터 사이드카가 있으면 함께 정리). */
  runtimeLease?: RuntimeLease | null;
  /** 자격증명의 출처 — 계정 Credential 인지, 그 장비 운영자의 CLI 로그인인지. */
  source: 'credential' | 'operator';
  env: Record<string, string>;
  stripEnvKeys: string[];
  cliHome: string | null;
}

/** 서버로 이미 보낸(seq/id 가 찍힌) 이벤트 행. */
type StampedEvent = AgentSessionEventInput & { seq: number; id: string; created_at: string };

interface PendingPermission {
  resolve: (outcome: AcpPermissionOutcome) => void;
  timer: NodeJS.Timeout;
  /** 중계했던 permission_request 행 — history RPC 가 미결 요청을 다시 실어 보낸다(같은 id 라 UI 가 중복을 거른다). */
  event: StampedEvent;
}

/** 어댑터의 `elicitation/create`(질문/폼) — 사용자가 답할 때까지 JSON-RPC 요청을 열어 둔다. */
interface PendingElicitation {
  resolve: (outcome: AcpElicitationOutcome) => void;
  timer: NodeJS.Timeout;
  event: StampedEvent;
  /** 이 폼의 답을 기다리는 어댑터 요청의 수 — 같은 질문을 다시 보낸 요청은 폼 하나를 함께 기다린다. */
  waiting: number;
}

/** 결정 행의 `decided_by` — `agent` 는 어댑터가 요청을 거둔 것, `stop` 은 사용자가 턴을 멈춘 것이다. */
type DecidedBy = 'user' | 'timeout' | 'agent' | 'stop' | 'system';

type CommandPatch = { name: string; description: string; input_hint?: string };

type PromptImageInput = { base64?: string; mime_type?: string };

interface QueuedPrompt {
  turnId: string;
  text: string;
  images?: PromptImageInput[];
  request?: AgentSessionRequest;
  /** 열린 권한 요청·질문 때문에 들고 있다 — 결정이 나면 도는 턴에 넣는다(`#releasePrompts`). */
  awaitsDecision?: true;
}

interface LiveSession {
  workspace: SessionWorkspace | null;
  cli: string;
  sessionId: string;
  /** ACP may allocate a different ID for a Codex thread replaced before its first prompt. */
  acpSessionId: string;
  /** 이 프로세스의 MCP 연결이 `X-AWB-Session-Id` 로 보내는 값 — 불러온 세션은 세션 id, 새 세션은 `pending-<uuid>`. */
  mcpSessionRef: string;
  hasHostAwbMcp: boolean;
  cwd: string;
  title: string;
  /** Only a newly created session may derive its initial title from a prompt. */
  allowPromptTitle: boolean;
  client: AcpClient;
  claudeSessionChanged: (() => Promise<boolean>) | null;
  loadSupported: boolean;
  /** 어댑터가 `_session/steering` 을 광고했는가 — 그러면 턴 중에 온 프롬프트를 그 턴에 바로 넣는다. */
  steeringSupported: boolean;
  /** session/load 가 기록을 재생하는 동안 true — 재생 이벤트는 UI 가 이미 history 로 가졌으므로 버린다. */
  loading: boolean;
  pendingPermissions: Map<string, PendingPermission>;
  pendingElicitations: Map<string, PendingElicitation>;
  /** A retried ACP request shares the original answer instead of opening another form. */
  elicitationResults: Map<string, { elicitationId: string; result: Promise<AcpElicitationOutcome> }>;
  asyncQuestions: Map<string, { question: CliAsyncQuestion; event: StampedEvent; timer: NodeJS.Timeout }>;
  nativeWatcher: CliNativeWatcher | null;
  usageLimitsWatcher: CliSessionWatcher | null;
  /** 지금 턴이 끝나면 새 턴으로 보낼 프롬프트 — 비동기 질문의 답, 그리고 steering 을 못 하는 어댑터에 턴 중 온 프롬프트. */
  queuedPrompts: QueuedPrompt[];
  /** 세션 id 를 알기 전(session/new 응답 전)에 어댑터가 보낸 행 — 열리는 즉시 순서대로 흘려보낸다. */
  preSessionEvents: AgentSessionEventInput[];
  /** 어댑터가 준 세션 설정(모델·reasoning …)·slash command·모드 — history RPC 의 `live` 로 서버가 다시 받는다. */
  configOptions: AgentSessionConfigOptionPatch[];
  availableCommands: CommandPatch[];
  currentMode: string | null;
  availableModes: Array<{ id: string; name: string; description?: string }>;
  /** `sawUsage` — 이 턴에 어댑터가 사용량을 보고했는가(안 했으면 기록에서 메꾼다).
   *  `settled` — 어댑터가 `session/prompt` 에 답했다(남은 출력만 흘려보내는 중). 이때부터는 끼워 넣을 턴이 없다.
   *  `finished` — 끝난 행과 그 상태가 보낼 줄에 섰다. 전송을 기다리느라 턴이 남아 있어도 더는 일하는 중이 아니다.
   *  `stopping` — 사용자가 멈췄다(`#stopTurn`).
   *  `stalled` — 진행 증거 없이 창이 지나 매니저가 취소했다(`#stopStalledTurn`).
   *  `ended` — 이 턴의 끝(finished 행)이 보낼 줄에 섰다.
   *  `request` — 이 턴을 연 요청. 멈춤에 답하지 않아 프로세스를 내리면 들고 있던 입력을 이것으로 다시 연다. */
  turn: {
    turnId: string; startedAt: number; ended: Promise<void>; request?: AgentSessionRequest;
    sawUsage?: boolean; settled?: boolean; finished?: boolean; stopping?: boolean; stalled?: boolean;
  } | null;
  textBuffer: string;
  reasoningBuffer: string;
  flushTimer: NodeJS.Timeout | null;
  /** 턴이 조용한 동안 도는 감시 타이머 — 이벤트가 하나라도 나오면 꺼진다. */
  silenceTimer: NodeJS.Timeout | null;
  /** 턴 진행 확인 타이머(`#armTurnWatch`) — 멎은 턴을 취소하거나 사용자가 턴을 멈춘 뒤에는 취소 유예 타이머가 된다. */
  turnWatchTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  postChain: Promise<void>;
  delivery?: AgentSessionDelivery;
  seq: number;
  /** 프로세스마다 다른 id 접두어 — 라이브 seq 는 프로세스마다 1 부터라 id 만으로 중복을 걸러야 한다. */
  nonce: string;
  stateSeq: number;
  publishedState?: AgentSessionStatePatch;
  queuedStatus?: string;
  /**
   * 이 프로세스가 받은 operator 지침의 판 — 시스템 지침으로 넣었거나 턴 앞에 전문을 붙였을 때 찍는다. 요청의 판과
   * 다르면 다음 새 턴 앞에 새 전문을 한 번 붙인다. `null` = 받은 적 없다(operator 가 아니거나, 아직 첫 턴 전).
   */
  operatorInstructionsVersion: string | null;
  /** 시스템 지침으로 넣고 떴다 — 첫 턴 앞에 한 줄 "시스템 지침 적용" 표시를 붙여야 한다(대화에 남은 예전 판 대신). */
  operatorInstructionsApplied: boolean;
  /** 이 프로세스에 적용된 CLI 설정 credential('' = 운영자 로그인). 바인딩이 바뀌면 재오픈한다. */
  credentialId: string;
  /** 자격증명의 출처 — 매니저가 아는 사실. 어댑터가 알려 주는 신원과 합쳐 `auth` 로 보고한다. */
  authSource: 'credential' | 'operator';
  /** 어댑터가 `_auth/status_update` 로 알려 준 신원. 안 알려 주면 null("모른다"). */
  authStatus: AgentSessionAuthPatch | null;
  /** 이 프로세스가 계정의 로그인(agent-env) 없이 떴으면 그 까닭. 로그인은 프로세스의 env 라 다시 띄워야 채워진다. */
  loginsMissing: string | null;
  /** The account's MCP servers that did not connect when this process started — the session already says so. */
  missingMcp: ReadonlySet<string>;
  /** The row that says so. No CLI has it in its own history, so the history answer adds it. */
  mcpNote: StampedEvent | null;
  /** backend profile lease — 프로세스를 회수할 때 같이 반납한다. */
  runtimeLease: RuntimeLease | null;
  /** 이미 발행한 이미지(`<tool_call_id>:<ref>`) — 같은 tool 결과가 업데이트로 다시 와도 한 번만. */
  emittedImages: Set<string>;
  imageViewIds: Set<string>;
  /** 이 프로세스의 cli-home(세션 전용 홈, 운영자 로그인이면 null). 진행 신호 3
   *  (cli-home 서브트리 mtime)의 스캔 루트다 — 없으면 그 신호만 건너뛴다. */
  cliHome: string | null;
  /** 어댑터가 **무엇이든** 내보낸 마지막 시각(epoch ms). 진행 신호 1.
   *  `#enqueue` 한 곳에서만 찍는다 — 모든 이벤트가 그 깔때기를 지난다. */
  lastOutputAtMs: number | null;
  /** **어댑터가** 마지막으로 무언가를 알린 시각 — 턴 진행 확인의 신호 1. `lastOutputAtMs` 는 매니저가
   *  스스로 찍는 행(턴 시작·system 안내)도 세므로, 그것을 쓰면 멎은 턴이 자기 경고로 살아 있는 척한다. */
  lastAdapterOutputAtMs: number | null;
  closing: boolean;
  exited: boolean;
}

/**
 * Agent Session 의 유휴 회수 창 — 기본 3시간.
 *
 * 예전에는 30분이었고, 판정이 `live.turn` 과 대기 중 권한/질문만 봤다. 그래서 세션이 들고
 * 있는 자식들(서브에이전트 · 백그라운드 셸 · 긴 빌드)을 보지 못해 **일하고 있는 세션을
 * 죽였다**. 그 기본값을 한 번 0(끔)으로 내렸다가, 이제 chat/ticket 세션이 이미 쓰고 있는
 * 3-신호 진행 gate(`session-progress.ts`, 티켓 6ff827cb)를 붙이고 다시 켠다.
 *
 * 지배 원칙은 그 모듈이 정한 그대로다: **타이머 만료는 CHECK 이고 KILL 이 아니다.** 시계가
 * 흘렀다는 것은 증거가 아니고, 죽이는 근거는 진행 증거의 *부재* 뿐이다(`#reapIfIdle`).
 * 게다가 이 타이머는 턴이 도는 동안에는 아예 걸리지 않으므로, 회수 후보는 "턴도 없고,
 * 출력도 없고, 자손 프로세스도 없고, cli-home 에 쓰기도 없는" 세션뿐이다.
 *
 * 창을 30분이 아니라 3시간으로 둔 이유: 회수가 공짜가 아니다. 전사는 디스크에 남아
 * `--resume` 으로 복원되지만 CLI 의 따뜻한 컨텍스트는 사라진다. 자원 회수의 이득이
 * 그 비용을 넘는 지점은 "잠깐 자리를 비웠다" 가 아니라 "사실상 버려졌다" 쪽이다.
 *
 * `agent_sessions.idle_minutes` 로 조절하고, **0 이하면 타이머를 아예 걸지 않는다**(완전 끔).
 */
const DEFAULT_IDLE_MINUTES = 180;
const DEFAULT_PERMISSION_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/** `session/options` 한 번의 상한 — 서버 RPC(60초)보다 짧게, 실패를 서버가 이유와 함께 받게. */
const SESSION_OPTIONS_TIMEOUT_MS = 45_000;
/** 어댑터가 실제로 띄우는 CLI 코어를 가리키는 env — 목록이 어느 실행 파일의 것인지 화면에 보이려고 싣는다. */
const SESSION_CORE_ENV: Record<string, string> = { codex: 'CODEX_PATH', claude: 'CLAUDE_CODE_EXECUTABLE' };

/** `session_options` RPC 의 답(server agent-sessions.service.ts probeSessionOptions). */
export interface SessionOptionsResult {
  config_options: AgentSessionConfigOptionPatch[];
  current_mode: string | null;
  available_modes: Array<{ id: string; name: string; description?: string }>;
  adapter: { core: string | null };
}
/**
 * 턴의 "멎음" 판정 창. **턴 길이의 상한이 아니다** — 예전엔 `session/prompt` 의 JSON-RPC 기한이었는데,
 * 기한이 지나면 매니저만 기다리기를 그만두고(턴 실패·오류 상태·operator 에 "타임아웃으로 종료" 보고)
 * 어댑터에는 아무것도 알리지 않아, CLI 는 그 턴을 계속 돌렸다(실측 2026-10-19 ralf: 6시간 넘게 커밋·
 * push 하던 claude 턴이 "종료됐다" 고 보고된 뒤에도 몇 분 더 일했다). 턴은 steering·백그라운드
 * 서브에이전트로 얼마든지 길어질 수 있다. 그래서 이제 기한 없이 기다리고, 이 창마다 idle 회수와 같은
 * 3-신호 gate(session-progress.ts)로 **확인**한다 — 창 내내 증거가 하나도 없을 때만 실제로 취소하고,
 * 취소에도 답하지 않으면 프로세스를 내린다. 어느 쪽이든 AWB 가 "끝났다" 고 말하는 턴은 실제로 끝난 턴이다.
 */
const DEFAULT_TURN_STALL_MS = 6 * 60 * 60_000;
/** 진행 확인 주기 — 창보다 길지 않게. 마지막 진행 뒤 `창 + 이 주기` 안에 멎음을 알아챈다. */
const TURN_CHECK_EVERY_MS = 30 * 60_000;
/** 멎은 턴에 `session/cancel` 을 보낸 뒤 어댑터의 답을 기다리는 시간. */
const TURN_CANCEL_GRACE_MS = 60_000;
/**
 * 세션을 닫을 때 방금 취소한 턴이 끝나기를 기다리는 시간. `session/close` 의 답은 턴이 끝났다는 뜻이 아니다 — codex 는 턴을
 * 끝낸 뒤에 답하지만, opencode 는 곧바로 답하고 턴은 그 뒤에 끝나며, hermes 는 그런 메서드가 없다고 곧바로 답한다. 매니저가
 * 내려갈 때도 거치므로 짧아야 한다 — 25초가 지나면 강제로 끝난다(self-update.ts `shutdownForNpmGlobalUpdate`).
 */
const CLOSE_TURN_GRACE_MS = 5_000;
/**
 * 사용자가 멈춘 턴이 끝나기를 기다리는 시간. 보통은 1초 안에 끝난다. claude 어댑터는 CLI 가 답하지 않으면 30초 뒤에 스스로 턴을
 * 끝내므로(`DEFAULT_FORCE_CANCEL_GRACE_MS`) 그보다 짧으면 살릴 수 있는 프로세스를 죽인다. 15초는 그 답이 오는 여유다.
 * 그래도 끝나지 않으면 프로세스를 내린다 — 사용자가 이미 버린 턴이라 진행 증거(6시간 감시)는 묻지 않는다.
 */
const STOP_TURN_GRACE_MS = 45_000;

function formatSpan(ms: number): string {
  if (ms >= 3_600_000) return `${Math.round((ms / 3_600_000) * 10) / 10}h`;
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round(ms / 1000)}s`;
}
/**
 * 턴이 **아무것도** 내보내지 않은 채 이만큼 지나면 화면에 한 줄 알린다.
 *
 * 건강한 긴 턴은 조용하지 않다 — 생각이든 도구 호출이든 계속 흘린다. 반대로 CLI 가
 * 업스트림 오류(무료 한도 429 등)를 **조용히 재시도**하면 ACP 응답도, stderr 도, 이벤트도
 * 없이 프롬프트 타임아웃(기본 6시간)까지 멎는다(실측: opencode 1.18.32 + `opencode/big-pickle`
 * 무료 모델 — "Working" 인 채로 영원히). 그때 사용자에게 보이는 것이 아무것도 없으면
 * 세션이 고장 난 것과 구분되지 않으므로, 턴은 그대로 두고 사실만 알린다(Stop 은 사용자 몫).
 */
const SILENT_TURN_WARN_MS = 90_000;
const DEFAULT_FLUSH_INTERVAL_MS = 150;
const MAX_TOOL_TEXT_CHARS = 16_000;
/**
 * 세션 어댑터의 stdout 한 줄 상한. 기본값(4MiB)은 세션에는 작다 — 큰 파일 읽기나 긴 명령
 * 출력이 한 줄짜리 알림으로 오면 그 줄 하나가 프로세스를 통째로 죽였다("ACP stdout line
 * exceeds the configured byte limit" → SIGTERM). 넉넉히 올리되 무한 버퍼는 만들지 않고,
 * 넘치면 그 줄만 버리고 스트림은 이어 간다(skipOversizedLines).
 */
const SESSION_MAX_LINE_BYTES = 64 * 1024 * 1024;
const MAX_PAYLOAD_CHARS = 200_000;
/** 이미지 참조 = base64 의 sha256 앞 32자. 라이브와 기록이 같은 이미지에 같은 참조를 쓴다. */
function imageRefOf(base64: string): string {
  return createHash('sha256').update(base64).digest('hex').slice(0, 32);
}

/**
 * history 응답이 413 으로 거절됐을 때 차례로 다시 접어 보낼 바이트 상한(최근 것을 지킨다). 처음 상한(6MiB)은
 * AWB 서버의 상한 안이지만, 서버 앞의 프록시는 더 작을 수 있다(nginx 기본 1MB). 실측: 89MB 세션이 한 시간 동안
 * 413 을 56번 받는 동안 화면은 매번 40초 타임아웃만 봤다.
 */
const HISTORY_RETRY_BYTES = [2 * 1024 * 1024, 512 * 1024, 128 * 1024] as const;
/** Agent Session 을 열 수 있는 CLI(세션 슬라이스를 선언한 모듈). */
export const ACP_SESSION_CLIS: readonly string[] = cliModulesWith('sessions').map((m) => m.id);

function truncateText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}\n…[truncated ${value.length - max} chars]` : value;
}

function boundedValue(value: unknown, depth = 0): unknown {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return truncateText(value, MAX_TOOL_TEXT_CHARS);
  if (typeof value !== 'object' || value === null) return value;
  if (depth > 6) return '[nested]';
  if (Array.isArray(value)) return value.slice(0, 200).map((entry) => boundedValue(entry, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
    out[key] = boundedValue(entry, depth + 1);
  }
  return out;
}

function boundedPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const bounded = boundedValue(payload) as Record<string, unknown>;
  const serialized = JSON.stringify(bounded);
  if (serialized.length <= MAX_PAYLOAD_CHARS) return bounded;
  return { truncated: true, preview: serialized.slice(0, 4_000) };
}

/** 한 모델이 받는 effort 단계 수의 상한 — 어댑터가 이상한 값을 보내도 패치가 커지지 않게. */
const MODEL_EFFORTS_MAX = 32;

/**
 * ACP `model` 선택지의 `_meta.jetbrains.air.reasoningEfforts.values` — 그 모델로 연 세션이 받는 effort 단계
 * (어댑터 순서 그대로, 낮은 것부터). claude-agent-acp 와 codex-acp 는 AIR 클라이언트에게만 싣는다 —
 * 그래서 `#probeSessionOptions` 가 AIR 클라이언트로 묻는다. 모르는 모양이면 undefined.
 */
export function modelEffortsFromMeta(meta: unknown): string[] | undefined {
  const jetbrains = meta && typeof meta === 'object' ? (meta as Record<string, any>).jetbrains : null;
  const values = jetbrains && typeof jetbrains === 'object' ? jetbrains.air?.reasoningEfforts?.values : undefined;
  if (!Array.isArray(values)) return undefined;
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim() || value.length > 64 || out.includes(value)) continue;
    out.push(value);
    if (out.length >= MODEL_EFFORTS_MAX) break;
  }
  return out;
}

/** ACP SessionConfigOption[] → 서버 패치 모양. 그룹(`{group, name, options}`)은 평탄화하고 group 라벨을 남긴다. */
export function parseConfigOptions(raw: unknown): AgentSessionConfigOptionPatch[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentSessionConfigOptionPatch[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const o = entry as Record<string, unknown>;
    // 실제 어댑터(codex-acp 1.12, claude-agent-acp 0.79)는 SDK 1.x 스키마의 `id` 로 보낸다. v2 초안은 `configId`.
    const configId = typeof o.configId === 'string' ? o.configId : typeof o.id === 'string' ? o.id : typeof o.config_id === 'string' ? o.config_id : '';
    if (!configId) continue;
    const type = typeof o.type === 'string' ? o.type : (typeof o.currentValue === 'boolean' ? 'boolean' : 'select');
    const options: AgentSessionConfigOptionPatch['options'] = [];
    const pushOption = (v: unknown, group?: string) => {
      if (!v || typeof v !== 'object') return;
      const opt = v as Record<string, unknown>;
      const value = typeof opt.value === 'string' ? opt.value : typeof opt.id === 'string' ? opt.id : '';
      if (!value) return;
      const efforts = modelEffortsFromMeta(opt._meta);
      options.push({
        value,
        name: typeof opt.name === 'string' && opt.name ? opt.name : value,
        ...(typeof opt.description === 'string' && opt.description ? { description: opt.description } : {}),
        ...(group ? { group } : {}),
        ...(efforts ? { efforts } : {}),
      });
    };
    if (Array.isArray(o.options)) {
      for (const v of o.options) {
        const g = v as Record<string, unknown> | null;
        if (g && typeof g === 'object' && Array.isArray(g.options)) {
          const label = typeof g.name === 'string' ? g.name : typeof g.group === 'string' ? g.group : '';
          for (const inner of g.options) pushOption(inner, label || undefined);
        } else {
          pushOption(v);
        }
      }
    }
    const current = o.currentValue ?? o.current_value;
    out.push({
      config_id: configId,
      name: typeof o.name === 'string' && o.name ? o.name : configId,
      ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}),
      category: typeof o.category === 'string' && o.category ? o.category : 'unknown',
      type,
      current_value: typeof current === 'boolean' ? current : typeof current === 'string' ? current : null,
      options,
    });
  }
  return out;
}

/** ACP AvailableCommand[] → `{ name, description, input_hint? }`. */
export function parseCommands(raw: unknown): CommandPatch[] {
  if (!Array.isArray(raw)) return [];
  const out: CommandPatch[] = [];
  const names = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const c = entry as Record<string, unknown>;
    const name = typeof c.name === 'string' ? c.name.trim().replace(/^\//, '') : '';
    if (!name || /\s/.test(name) || names.has(name)) continue;
    names.add(name);
    const input = c.input && typeof c.input === 'object' ? (c.input as Record<string, unknown>) : null;
    const hint = input && typeof input.hint === 'string' ? input.hint : typeof c.input_hint === 'string' ? c.input_hint : '';
    out.push({ name, description: typeof c.description === 'string' ? c.description : '', ...(hint ? { input_hint: hint } : {}) });
  }
  return out;
}

/** ACP Plan / PlanUpdate(items) entries → `{ content, priority, status }[]`. 항목이 없으면 null. */
export function parsePlanEntries(raw: unknown): Array<{ content: string; priority: string; status: string }> | null {
  if (!Array.isArray(raw)) return null;
  const entries = raw
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
    .map((e) => ({
      content: typeof e.content === 'string' ? e.content.slice(0, 2_000) : '',
      priority: typeof e.priority === 'string' ? e.priority : 'medium',
      status: typeof e.status === 'string' ? e.status : 'pending',
    }))
    .filter((e) => e.content);
  return entries;
}

/** `mcp_startup.<server>` 또는 `mcp_startup.<server>.<uuid>` (codex-acp 의 MCP 연결 알림) 이면 서버 이름, 아니면 null. */
export function mcpStartupServerOf(toolCallId: string): string | null {
  const m = /^mcp_startup\.(.+?)(?:\.[0-9a-f-]{36})?$/.exec(String(toolCallId || ''));
  return m ? m[1] : null;
}

export { findOnPath };

function parseCommandLine(line: string): ResolvedAcpCommand {
  const parts = line.trim().split(/\s+/).filter(Boolean);
  return { command: parts[0] || '', args: parts.slice(1) };
}

/**
 * CLI 별 ACP 어댑터 명령. 우선순위:
 *   1. env AWB_ACP_COMMAND_<CLI> (예: AWB_ACP_COMMAND_CLAUDE="node /opt/acp.js")
 *   2. 모듈의 `sessions.resolveAcpCommand` (PATH 의 어댑터 바이너리 → npx 패키지 등)
 */
export async function resolveAcpCommandForCli(cli: string): Promise<ResolvedAcpCommand> {
  const envOverride = process.env[`AWB_ACP_COMMAND_${cli.toUpperCase()}`]?.trim();
  if (envOverride) return parseCommandLine(envOverride);
  const sessions = cliSessions(cli);
  if (!sessions) throw new Error(`No ACP adapter is known for CLI "${cli}".`);
  const resolved = await sessions.resolveAcpCommand(findOnPath);
  return { command: resolved.command, args: [...resolved.args], ...(resolved.env ? { env: { ...resolved.env } } : {}) };
}

/** 이 장비에서 세션을 열 수 있는 CLI — 하트비트 `acp_session_clis`. PATH 만 본다(spawn 없음).
 *  `env` 는 override 변수(`AWB_ACP_COMMAND_<CLI>`, `HERMES_ACP_COMMAND`)를 읽는 곳이고,
 *  실행 파일 탐색은 언제나 프로세스의 PATH 를 쓴다(예전 동작 그대로). */
export async function detectAcpSessionClis(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const out: string[] = [];
  for (const module of cliModulesWith('sessions')) {
    if (env[`AWB_ACP_COMMAND_${module.id.toUpperCase()}`] || (await module.sessions.detect(env, (name) => findOnPath(name)))) {
      out.push(module.id);
    }
  }
  return out;
}


export class AgentSessionRunner {
  readonly #config: AwbConfig;
  /** 진행 중인 이미지 파일 쓰기 — 이벤트를 먼저 보내므로 읽기가 이걸 기다린다. */
  readonly #imageWrites = new Map<string, Promise<void>>();
  readonly #options: Required<Pick<AgentSessionRunnerOptions, 'idleMinutes' | 'permissionTimeoutMs' | 'requestTimeoutMs' | 'turnStallMs' | 'closeTurnGraceMs' | 'stopTurnGraceMs' | 'flushIntervalMs' | 'sessionHomesDir' | 'silenceWarnMs'>>
    & Pick<AgentSessionRunnerOptions, 'commandResolver' | 'baseEnv' | 'clientVersion' | 'mcpServers' | 'getManagerId' | 'credentialFetcher' | 'maxLineBytes' | 'activeWorktreeSlugs'>;
  readonly #store: AgentSessionStore;
  readonly #cleanup: SessionCleanup;
  readonly #workspaces: SessionWorkspaces;
  #workspaceBrowser?: FsBrowser;
  readonly #live = new Map<string, LiveSession>();
  readonly #opening = new Map<string, Promise<LiveSession>>();
  /** 내려가는 중인 프로세스 — 그 사이 온 프롬프트는 다 내려간 뒤에 연다(같은 기록을 두 프로세스가 쓰지 않게). */
  readonly #closing = new Map<string, Promise<void>>();
  /** 프로세스가 먼저 죽어 #live 에서 빠진 세션 — stopAll 이 마지막 상태 전송까지 기다린다. */
  readonly #exited: LiveSession[] = [];
  /** 매니저가 내려가는 중이면 그 이유 — `noteShutdown`. */
  #shutdownReason: string | null = null;

  constructor(config: AwbConfig, options: AgentSessionRunnerOptions) {
    this.#config = config;
    this.#workspaces = new SessionWorkspaces(join(options.sessionHomesDir ?? join(AGENT_MANAGER_HOME, 'session-homes'), '..', 'session-workspaces'));
    this.#store = options.store ?? new AgentSessionStore();
    this.#cleanup = new SessionCleanup({
      store: this.#store, manager: options.sessionHomesDir ? dirname(options.sessionHomesDir) : AGENT_MANAGER_HOME,
      databases: sessionDatabases(options.baseEnv ?? process.env),
    }, (cli, id) => this.#live.has(this.#key(cli, id)) || this.#opening.has(this.#key(cli, id))
      || !!options.activeWorkSessions?.().some(key => key === id || (cli === 'claude' && resolveClaudeSessionId(key) === id)));
    // 기록에서 다시 읽은 이미지도 라이브와 같은 scratch·같은 참조 규칙으로 보관한다.
    this.#store.setImageSink?.((cli, sessionId, base64, from) => this.storeHistoryImage(cli, sessionId, base64, from));
    this.#options = {
      getManagerId: options.getManagerId,
      idleMinutes: options.idleMinutes ?? DEFAULT_IDLE_MINUTES,
      permissionTimeoutMs: options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      turnStallMs: options.turnStallMs ?? DEFAULT_TURN_STALL_MS,
      closeTurnGraceMs: options.closeTurnGraceMs ?? CLOSE_TURN_GRACE_MS,
      stopTurnGraceMs: options.stopTurnGraceMs ?? STOP_TURN_GRACE_MS,
      silenceWarnMs: options.silenceWarnMs ?? SILENT_TURN_WARN_MS,
      flushIntervalMs: options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS,
      commandResolver: options.commandResolver,
      baseEnv: options.baseEnv,
      clientVersion: options.clientVersion,
      mcpServers: options.mcpServers,
      sessionHomesDir: options.sessionHomesDir ?? join(AGENT_MANAGER_HOME, 'session-homes'),
      credentialFetcher: options.credentialFetcher,
      maxLineBytes: options.maxLineBytes,
      activeWorktreeSlugs: options.activeWorktreeSlugs,
    };
  }

  get store(): AgentSessionStore {
    return this.#store;
  }

  _snapshot(): Array<{ cli: string; session_id: string; busy: boolean; pid: number | null }> {
    return Array.from(this.#live.values()).map((live) => ({
      cli: live.cli,
      session_id: live.sessionId,
      busy: live.turn !== null || live.pendingPermissions.size > 0 || live.pendingElicitations.size > 0,
      pid: live.client.process.pid ?? null,
    }));
  }

  countInFlight(): number {
    return this._snapshot().filter((s) => s.busy).length;
  }

  /**
   * Sessions a project check looks at: every session recorded on this host (their working folders
   * name the repositories to check) with the ones mid-turn marked busy — a repository in use is not
   * fetched and is left out of the operator's report.
   */
  async projectCheckSessions(): Promise<ProjectCheckSessionInput[]> {
    const byKey = new Map<string, ProjectCheckSessionInput>();
    for (const module of cliModulesWith('sessions')) {
      const sessions = await this.#store.listSessions(module.id).catch(() => [] as SessionSummary[]);
      for (const s of sessions) {
        if (s.cwd) byKey.set(this.#key(module.id, s.session_id), { cli: module.id, session_id: s.session_id, cwd: s.cwd, title: s.title, updated_at: s.updated_at });
      }
    }
    for (const live of this.#live.values()) {
      if (live.exited || live.closing || !live.sessionId || !live.cwd) continue;
      const busy = live.turn !== null || live.pendingPermissions.size > 0 || live.pendingElicitations.size > 0;
      const key = this.#key(live.cli, live.sessionId);
      const known = byKey.get(key);
      byKey.set(key, {
        cli: live.cli, session_id: live.sessionId, cwd: live.cwd, title: live.title || known?.title || '',
        // A running process is in use now, whatever its record says.
        updated_at: busy ? new Date().toISOString() : known?.updated_at ?? new Date().toISOString(),
        busy,
      });
    }
    return [...byKey.values()];
  }

  /**
   * Sessions a restart would cut off mid-turn (or mid-decision inside one) —
   * saved before a planned restart so the operator can have them continue
   * (restart-resume.ts). An open session with no turn is left out: there is
   * nothing to continue, its next prompt reopens it.
   */
  interruptedTurns(): InterruptedAgentSession[] {
    return Array.from(this.#live.values())
      .filter((live) => !live.exited && !live.closing && !!live.sessionId)
      .filter((live) => live.turn !== null || live.pendingPermissions.size > 0 || live.pendingElicitations.size > 0)
      .map((live) => ({
        cli: live.cli,
        session_id: live.sessionId,
        cwd: live.cwd,
        title: live.title,
        state: live.pendingPermissions.size > 0
          ? 'awaiting_permission'
          : live.pendingElicitations.size > 0 || live.asyncQuestions.size > 0 ? 'awaiting_input' : 'turn',
        turn_started_at: live.turn ? new Date(live.turn.startedAt).toISOString() : null,
      }));
  }

  /**
   * 하트비트용 — 살아 있는 세션 전체와 서버 contract 의 status. 닫히는 중/죽은 것은 뺀다. MCP 연결이 세션 id 가
   * 아닌 참조값으로 붙은 세션(새로 만든 세션)은 그 참조도 싣는다 — 서버가 그 연결이 어느 세션인지 안다.
   */
  liveStates(): Array<{ cli: string; session_id: string; status: string; state_id: string; state_seq: number; turn_id?: string; mcp_session_ref?: string }> {
    return Array.from(this.#live.values())
      .filter((live) => !live.exited && !live.closing && !!live.sessionId)
      .map((live) => ({
        cli: live.cli,
        session_id: live.sessionId,
        ...this.#reportedState(live),
        ...(live.mcpSessionRef && live.mcpSessionRef !== live.sessionId ? { mcp_session_ref: live.mcpSessionRef } : {}),
      }));
  }

  #ref(cli: string, sessionId: string): AgentSessionRef {
    return { manager_id: this.#options.getManagerId(), cli, session_id: sessionId };
  }

  #key(cli: string, sessionId: string): string {
    return `${cli}:${sessionId}`;
  }

  // ─── 디스패처 진입점 ──────────────────────────────────────────────────

  async handle(request: AgentSessionRequest): Promise<void> {
    const cli = String(request.cli || '').toLowerCase();
    const sessionId = request.session_id || '';
    const tag = `[agent-session ${cli}${sessionId ? ` ${sessionId.slice(0, 8)}` : ''}]`;
    if (request.request_id) {
      await this.#handleRpc(request, cli, sessionId, tag);
      return;
    }
    const liveBefore = sessionId ? this.#live.get(this.#key(cli, sessionId)) : undefined;
    try {
      switch (request.op) {
        case 'prompt': {
          if (!sessionId) return;
          const live = await this.#ensureLive(cli, sessionId, request.cwd || '', request.title || '', request);
          await this.#runPrompt(live, { turnId: request.turn_id || randomUUID(), text: request.text || '', images: request.images, request });
          return;
        }
        case 'permission':
          this.#resolvePermission(cli, sessionId, request.permission_request_id || '', request.option_id ?? null);
          return;
        case 'elicitation':
          this.#resolveElicitation(cli, sessionId, request.elicitation_id || '', request.elicitation_action || 'cancel', request.elicitation_content ?? null);
          return;
        case 'set_config_option': {
          if (!sessionId || !request.config_id || request.config_value === undefined) return;
          // 살아 있지 않으면 먼저 연다 — 목록에서 들어온 기존 세션도 프롬프트 전에 모델을 바꿀 수 있다.
          const live = await this.#ensureLive(cli, sessionId, request.cwd || '', request.title || '', request);
          await this.#setConfigOption(live, request.config_id, request.config_value);
          return;
        }
        case 'cancel': {
          const live = this.#live.get(this.#key(cli, sessionId));
          if (live) this.#stopTurn(live);
          return;
        }
        case 'set_mode': {
          const modeId = request.mode_id || '';
          if (!sessionId || !modeId) return;
          // 살아 있지 않으면 먼저 연다(prompt 와 같다) — 첫 프롬프트 전에 approval 모드를 고를 수 있어야 한다.
          const live = await this.#ensureLive(cli, sessionId, request.cwd || '', request.title || '', request);
          await live.client.request('session/set_mode', { sessionId: live.acpSessionId, modeId }, { timeoutMs: this.#options.requestTimeoutMs });
          live.currentMode = modeId;
          const modeName = live.availableModes.find((m) => m.id === modeId)?.name || modeId;
          this.#enqueue(live, [{ type: 'system', payload: { text: `Mode set to ${modeName}.` } }], { current_mode: modeId, reason: 'mode' });
          return;
        }
        case 'close':
          await this.#closeLive(cli, sessionId, 'closed');
          return;
        case 'restart': {
          // 프로세스만 죽이고 **같은 세션 id 로** 다시 연다. 기록은 CLI 홈에 있으므로
          // 대화는 이어지고, 새 프로세스는 지금 디스크에 있는 바이너리를 쓴다 —
          // 그래서 CLI 를 올린 뒤 모델 목록·기능이 비로소 갱신된다(살아 있는
          // 프로세스는 기동 시점의 CLI 상태를 계속 물고 있다).
          if (!sessionId) throw new Error('restart requires an existing session id');
          // 재시작 전체를 "여는 중" 으로 건다 — 그 사이 온 프롬프트는(턴 중 입력도 화면이 붙잡지 않고 바로
          // 보낸다) 닫히는 옛 프로세스 옆에 새 프로세스를 하나 더 띄우지 않고 재시작된 프로세스를 기다린다.
          const key = this.#key(cli, sessionId);
          const previous = this.#opening.get(key);
          const restarting = (async () => {
            if (previous) await previous.catch(() => undefined);
            await this.#closeLive(cli, sessionId, 'idle', 'restart');
            return this.#open(cli, sessionId, request.cwd || '', request.title || '', request);
          })();
          this.#opening.set(key, restarting);
          restarting.finally(() => { if (this.#opening.get(key) === restarting) this.#opening.delete(key); }).catch(() => undefined);
          const restarted = await restarting;
          this.#enqueue(
            restarted,
            [{ type: 'system', payload: { text: 'Session process restarted — it now runs the CLI currently on disk.' } }],
            { reason: 'restart' },
          );
          return;
        }
        default:
          log(`${tag} unknown op ${String(request.op)}`);
      }
      const settled = this.#live.get(this.#key(cli, sessionId)) ?? liveBefore;
      if (settled) await settled.postChain;
    } catch (err: any) {
      const message = redactSecrets(err?.message ?? String(err));
      log(`${tag} ${request.op} failed: ${message}`);
      const live = this.#live.get(this.#key(cli, sessionId));
      const failure: AgentSessionEventInput = { type: 'error', payload: { message, code: err?.code ?? undefined }, turn_id: request.turn_id };
      const state: AgentSessionStatePatch = { status: live?.turn && !live.turn.finished ? this.#statusOf(live) : 'error', last_error: message, reason: `${request.op}_failed`, turn_id: request.turn_id };
      if (live) {
        this.#enqueue(live, [failure], state);
        await live.postChain;
      } else if (sessionId) {
        await postAgentSessionEvents(this.#config, this.#ref(cli, sessionId), [{ ...failure, seq: 0, id: `${sessionId}:err:${Date.now()}`, created_at: new Date().toISOString() }], state);
      }
    }
  }

  async #handleRpc(request: AgentSessionRequest, cli: string, sessionId: string, tag: string): Promise<void> {
    const requestId = request.request_id!;
    const op = String(request.op);
    try {
      switch (request.op) {
        case 'list': {
          const sessions = await this.#store.listSessions(cli);
          const withLive = sessions.map((s) => {
            const live = this.#live.get(this.#key(cli, s.session_id));
            const state = live ? this.#reportedState(live) : null;
            return { ...s, ...(state ?? {}), live_status: state?.status };
          });
          await this.#reply(requestId, op, { ok: true, result: { sessions: withLive } });
          return;
        }
        case 'info': {
          // 세션을 고를 때 묻는 가벼운 조회 — 기록의 머리·꼬리만 읽고 프로세스를 띄우지 않는다.
          if (!sessionId) throw Object.assign(new Error('session_id is required'), { code: 'not_found' });
          const info = await this.#store.readSessionInfo(cli, sessionId);
          const live = this.#live.get(this.#key(cli, sessionId));
          if (!info.session && !live) {
            await this.#reply(requestId, op, { ok: false, error: 'Session not found on this Runtime Host.', code: 'not_found' });
            return;
          }
          const session = info.session ?? (live ? this.#summaryOf(live) : null);
          // 지금 컨텍스트 크기 — 실행 중이어도 기록에서 읽는다(usage 를 보고하지 않는 어댑터가 있다). 모르면 칸을 싣지 않는다.
          const contextTokens = await this.#store.readContextTokens(cli, sessionId);
          await this.#reply(requestId, op, {
            ok: true,
            result: {
              session: session && contextTokens !== undefined ? { ...session, context_tokens: contextTokens } : session,
              settings: info.settings,
              live: live ? this.#stateOf(live) : null,
            },
          });
          return;
        }
        case 'usage_limits': {
          if (!sessionId) throw Object.assign(new Error('session_id is required'), { code: 'not_found' });
          const limits = await this.#store.readLatestUsageLimits(cli, sessionId);
          const events = limits.map((limit, i) => ({
            id: `${sessionId}:limits:${limit.limit_id}:${limit.observed_at}`, seq: i + 1, turn_id: '',
            type: 'usage_limits', payload: { ...limit }, created_at: limit.observed_at,
          }));
          await this.#reply(requestId, op, { ok: true, result: { events } });
          return;
        }
        case 'image': {
          // 보관된 이미지 한 장의 바이트. 세션이 살아 있지 않아도 답한다 — 화면을 다시
          // 열면 전사의 이미지도 다시 그려져야 하고, 바이트는 프로세스가 아니라 디스크에 있다.
          if (!sessionId) throw Object.assign(new Error('session_id is required'), { code: 'not_found' });
          const stored = await this.readStoredImage(cli, sessionId, String(request.image_ref || ''), request.offset);
          if (!stored) {
            await this.#reply(requestId, op, { ok: false, error: 'Image not found on this Runtime Host.', code: 'not_found' });
            return;
          }
          await this.#reply(requestId, op, { ok: true, result: stored });
          return;
        }
        case 'web_preview': {
          if (!request.account_id || request.account_id !== this.#config.account_id
              || request.manager_id !== this.#options.getManagerId()) {
            throw Object.assign(new Error('Web preview owner mismatch.'), { code: 'account_access_denied' });
          }
          const result = await readLocalWebPage(request.web_preview, this.#config.web_preview_ports);
          await this.#reply(requestId, op, { ok: true, result });
          return;
        }
        case 'session_cleanup': {
          if (!request.account_id || request.account_id !== this.#config.account_id || !request.manager_id
              || request.manager_id !== this.#options.getManagerId()) {
            throw Object.assign(new Error('Cleanup owner mismatch.'), { code: 'account_access_denied' });
          }
          const result = await this.#cleanup.execute(request.account_id + '/' + request.manager_id, request.session_cleanup);
          await this.#reply(requestId, op, { ok: true, result });
          return;
        }
        case 'project_check': {
          // What is left unfinished in this host's project repositories — read-only (project-check.ts).
          if (!request.account_id || request.account_id !== this.#config.account_id
              || request.manager_id !== this.#options.getManagerId()) {
            throw Object.assign(new Error('Project check owner mismatch.'), { code: 'account_access_denied' });
          }
          const folders = Array.isArray(request.project_check?.folders) ? request.project_check!.folders! : [];
          await rememberProjectFolders(folders).catch(() => undefined);
          const result = await runProjectCheck({
            folders,
            sessions: await this.projectCheckSessions(),
            remote: request.project_check?.remote !== false,
            sessionDays: Number(request.project_check?.session_days) || undefined,
            activeWorktreeSlugs: this.#options.activeWorktreeSlugs?.() ?? [],
          });
          log(`${tag} project check: ${result.repositories.length} repositories in ${result.duration_ms}ms (${result.repositories.filter((r) => r.leftovers.length).length} with leftovers)`);
          await this.#reply(requestId, op, { ok: true, result });
          return;
        }
        case 'mcp_check': {
          if (!request.account_id || request.account_id !== this.#config.account_id
              || request.manager_id !== this.#options.getManagerId()) {
            throw Object.assign(new Error('MCP check owner mismatch.'), { code: 'account_access_denied' });
          }
          const ids = Array.isArray(request.mcp_check?.server_ids) ? request.mcp_check!.server_ids!.map(String) : [];
          const servers = await checkAccountMcpServers(this.#config, request.account_id, ids);
          log(`${tag} MCP check: ${servers.filter((s) => s.ok).length} of ${ids.length} connected`);
          await this.#reply(requestId, op, { ok: true, result: { servers } });
          return;
        }
        case 'report_media':
        case 'workspace_list':
        case 'workspace_upload': {
          if (!request.account_id || request.account_id !== this.#config.account_id
              || request.manager_id !== this.#options.getManagerId()) {
            throw Object.assign(new Error('Workspace owner mismatch.'), { code: 'account_access_denied' });
          }
          if (!sessionId) throw Object.assign(new Error('Existing session required.'), { code: 'not_found' });
          const live = this.#live.get(this.#key(cli, sessionId));
          const cwd = live?.cwd || (await this.#store.readSessionInfo(cli, sessionId)).session?.cwd;
          if (!cwd) throw Object.assign(new Error('Session working directory unavailable.'), { code: 'not_found' });
          if (request.op === 'report_media') {
            const result = await readReportMedia(request.report_path || '', request.image_path || '', cwd, request.offset, request.length);
            await this.#reply(requestId, op, { ok: true, result });
            return;
          }
          this.#workspaceBrowser ??= new FsBrowser(this.#config, this.#config.fs_browser as FsBrowserSection | undefined);
          const result = await workspaceFiles(cwd, this.#workspaceBrowser, request.op, request);
          await this.#reply(requestId, op, { ok: true, result });
          return;
        }
        case 'local_image': {
          // 에이전트가 답에 적은 경로의 미리보기 파일(Codex 앱이 `![alt](E:/…png)` 를 그리는 것과 같은 일).
          // 이미지뿐 아니라 html/md 도 같은 통으로 읽는다 — 상대 경로의 기준은 살아 있는 세션의 cwd,
          // 없으면 화면이 아는 cwd 다.
          const live = sessionId ? this.#live.get(this.#key(cli, sessionId)) : undefined;
          try {
            const image = await readLocalImage(String(request.image_path || ''), live?.cwd || request.cwd || '');
            await this.#reply(requestId, op, {
              ok: true,
              result: { base64: image.bytes.toString('base64'), mime_type: image.mimeType, path: image.path },
            });
          } catch (err: any) {
            if (!(err instanceof LocalImageError)) throw err;
            await this.#reply(requestId, op, { ok: false, error: err.message, code: err.code });
          }
          return;
        }
        case 'local_video':
        case 'local_model': {
          // 답에 적은 영상 · 3D 모델 파일의 한 조각 — 경로 규칙은 local_image 와 같다. 파일 하나가 RPC 응답 하나의
          // 상한을 넘기 쉬우므로 화면이 offset 을 옮겨 가며 조각을 모은다(크기·mtime 으로 섞임을 막는다).
          const live = sessionId ? this.#live.get(this.#key(cli, sessionId)) : undefined;
          const read = op === 'local_model' ? readLocalModelChunk : readLocalVideoChunk;
          try {
            const chunk = await read(
              String(request.image_path || ''),
              live?.cwd || request.cwd || '',
              Number(request.offset ?? 0),
              Number(request.length ?? 0),
            );
            await this.#reply(requestId, op, {
              ok: true,
              result: {
                base64: chunk.bytes.toString('base64'),
                mime_type: chunk.mimeType,
                size: chunk.size,
                offset: chunk.offset,
                mtime_ms: chunk.mtimeMs,
                path: chunk.path,
              },
            });
          } catch (err: any) {
            if (!(err instanceof LocalImageError)) throw err;
            await this.#reply(requestId, op, { ok: false, error: err.message, code: err.code });
          }
          return;
        }
        case 'history': {
          if (!sessionId) throw Object.assign(new Error('session_id is required'), { code: 'not_found' });
          // 페이지 요청은 그 구간만 읽는다. 페이지 크기를 모르는 옛 서버에는 창 하나를 통째로 준다.
          const paged = request.history_page_bytes !== undefined || !!request.history_before;
          const page: HistoryPage | null = paged
            ? await this.#store.readHistoryPage(cli, sessionId, { before: request.history_before, maxBytes: request.history_page_bytes })
            : null;
          const history: HistoryResult = page ?? await this.#store.readHistory(cli, sessionId);
          const live = this.#live.get(this.#key(cli, sessionId));
          if (!history.session && !live) {
            await this.#reply(requestId, op, { ok: false, error: 'Session not found on this Runtime Host.', code: 'not_found' });
            return;
          }
          // 아직 결정되지 않은 permission 요청은 CLI 홈 파일에 없다(SSE 로만 흘렀다). 화면을
          // 다시 열거나 새로고침한 사용자가 "Needs your approval" 만 보고 카드는 못 보는 일이
          // 없도록 기록 끝에 다시 실어 보낸다 — id 가 같아 라이브로 이미 받은 행과 겹치지 않는다.
          const pending = live && !request.history_before
            ? [...live.pendingPermissions.values(), ...live.pendingElicitations.values(), ...live.asyncQuestions.values()].map((p) => p.event)
            : [];
          const mcpNote = live?.mcpNote ? { ...live.mcpNote, turn_id: '' } : null;
          const state = live ? this.#stateOf(live) : null;
          const reply = (h: HistoryResult & { next_before?: string | null }): AgentSessionRpcBody => {
            const events = withManagerRow(h.events, mcpNote, !!h.next_before);
            return {
              ok: true,
              result: {
                session: h.session ?? (live ? this.#summaryOf(live) : null),
                events: pending.length ? [...events, ...pending.map((e, i) => ({ ...e, seq: events.length + i + 1 }))] : events,
                truncated: h.truncated,
                ...(h.next_before !== undefined ? { next_before: h.next_before } : {}),
                live: state,
              },
            };
          };
          // 거절되면 창을 줄여 다시 보낸다 — 최근 대화만이라도 열리는 것이 40초 뒤 에러보다 낫다.
          if (page) {
            await this.#reply(requestId, op, reply(page), ...[64 * 1024, 16 * 1024].map((max) => () => reply(shrinkHistoryPage(page, max))));
          } else {
            await this.#reply(requestId, op, reply(history), ...HISTORY_RETRY_BYTES.map((max) => () => reply(refitHistory(history, max))));
          }
          return;
        }
        case 'new_conversation': {
          if (!sessionId) throw Object.assign(new Error('A source session is required.'), { code: 'not_found' });
          const source = this.#live.get(this.#key(cli, sessionId));
          if (source?.turn) throw Object.assign(new Error('Finish or cancel the current turn before starting a new conversation.'), { code: 'session_busy' });
          const cwd = source?.cwd || (await this.#store.readSessionInfo(cli, sessionId)).session?.cwd;
          if (!cwd) throw Object.assign(new Error('Source session not found on this Runtime Host.'), { code: 'not_found' });
          const live = await this.#open(cli, '', cwd, request.title || '', request, sessionId);
          await this.#reply(requestId, op, { ok: true, result: this.#stateOf(live) });
          return;
        }
        case 'open': {
          const live = await this.#ensureLive(cli, sessionId, request.cwd || '', request.title || '', request);
          await this.#reply(requestId, op, { ok: true, result: this.#stateOf(live) });
          return;
        }
        case 'session_options': {
          // 이 실행 설정으로 새 세션을 열면 어댑터가 내놓을 선택지 — 서버의 호스트 모델 목록이 이것이다.
          await this.#reply(requestId, op, { ok: true, result: await this.#sessionOptions(cli, request) });
          return;
        }
        default:
          await this.#reply(requestId, op, { ok: false, error: `Unknown RPC op ${op}`, code: 'bad_request' });
      }
    } catch (err: any) {
      const message = redactSecrets(err?.message ?? String(err));
      log(`${tag} ${request.op} rpc failed: ${message}`);
      await this.#reply(requestId, op, { ok: false, error: message, code: err?.code ?? 'manager_error' });
    }
  }

  /**
   * RPC 응답을 보낸다. 본문이 AWB 서버나 그 앞의 프록시의 크기 상한에 걸리면(413) 서버는 응답을 받지 못해
   * 화면이 타임아웃(history 는 40초)만 본다. 그래서 413 이면 다음 후보(`smaller` — 더 작게 접은 응답)를 차례로
   * 보내고, 모두 거절되면 이유를 담은 짧은 실패로 바꿔 보낸다.
   */
  async #reply(requestId: string, op: string, body: AgentSessionRpcBody, ...smaller: Array<() => AgentSessionRpcBody>): Promise<void> {
    const managerId = this.#options.getManagerId();
    // Retry only delivery of the same result/request id, never the operation (especially session/new).
    // A 30s failed upload used to consume the history RPC's entire 40s deadline.
    const short = ['list', 'info', 'usage_limits', 'workspace_list', 'workspace_upload'].includes(op);
    const retryTransport = short || op === 'history' || op === 'open' || op === 'new_conversation' || op === 'session_options' || op === 'project_check' || op === 'mcp_check' || op === 'session_cleanup';
    const budget = short ? 12_000 : 24_000;
    const deadline = performance.now() + budget;
    let failures = 0;
    let status = 0;
    while (true) {
      const remaining = Math.floor(deadline - performance.now());
      if (retryTransport && remaining <= 0) break;
      const sent = await postAgentSessionRpcResponse(this.#config, managerId, requestId, body, op,
        retryTransport ? Math.max(1, Math.min(short ? 4_000 : 8_000, remaining)) : undefined);
      status = sent.status;
      if (sent.ok) return;
      const next = smaller.shift();
      if (status === 413 && next) {
        log(`[agent-session] ${op} response rejected as too large (HTTP 413) — retrying with a smaller one`);
        body = next();
        continue;
      }
      const transient = status === 0 || status === 408 || status === 429 || status >= 500;
      if (!retryTransport || !transient || ++failures >= 3) break;
      if (next) body = next();
      log(`[agent-session] ${op} response delivery failed (HTTP ${status}); retrying request ${requestId.slice(0, 8)}`);
      await new Promise((resolve) => setTimeout(resolve, failures * 200));
    }
    if (status !== 413 && !(retryTransport && (status === 0 || status === 408 || status === 429 || status >= 500))) return;
    await postAgentSessionRpcResponse(this.#config, managerId, requestId, {
      ok: false,
      code: status === 413 ? 'too_large' : 'response_delivery_failed',
      error: status === 413
        ? `The Runtime Host's ${op} response was rejected as too large (HTTP 413) by the AWB server or a proxy in front of it.`
        : `The Runtime Host could not transfer its ${op} response. Please retry.`,
    }, op, 1_000);
  }

  /**
   * 매니저가 내려가기 시작했다. 세션을 닫는 차례(`stopAll`)는 다른 정리 뒤에 오는데, systemd 는 종료 신호를 서비스의 모든
   * 프로세스에 한꺼번에 보내므로 어댑터가 먼저 죽을 수 있다 — 이때부터 죽은 어댑터는 고장이 아니라 함께 내려간 것이다.
   */
  noteShutdown(reason: string): void {
    this.#shutdownReason = reason;
  }

  async stopAll(reason = 'manager_shutdown'): Promise<void> {
    const keys = Array.from(this.#live.values()).map((l) => [l.cli, l.sessionId] as const);
    await Promise.all(keys.map(([cli, id]) => this.#closeLive(cli, id, 'idle', reason).catch(() => undefined)));
    // systemd 는 SIGTERM 을 cgroup 전체에 보내므로 세션 프로세스가 매니저보다 먼저 죽는 일이
    // 흔하다. 그 세션은 #onProcessExit 로 이미 #live 에서 빠졌지만 마지막 상태(idle) 전송이
    // 아직 날아가는 중일 수 있다 — 매니저가 그걸 끊고 종료하면 서버에는 busy/awaiting_permission
    // 유령이 남는다. 잠깐(최대 3s) 기다려 준다.
    const drains = this.#exited.splice(0).map((l) => l.postChain);
    if (drains.length) {
      await Promise.race([Promise.all(drains), new Promise<void>((resolve) => setTimeout(resolve, 3_000).unref?.())]);
    }
  }

  // ─── 프로세스/세션 열기 ───────────────────────────────────────────────

  async #ensureLive(cli: string, sessionId: string, cwd: string, title: string, request: AgentSessionRequest): Promise<LiveSession> {
    if (!sessionId) return this.#open(cli, sessionId, cwd, title, request);
    const key = this.#key(cli, sessionId);
    const inFlight = this.#opening.get(key);
    const credentialId = request.credential_id || '';
    if (inFlight) {
      const live = await inFlight;
      if (live.turn || live.credentialId === credentialId) return live;
      return this.#ensureLive(cli, sessionId, cwd, title, request);
    }
    const opening = (async () => {
      const closing = this.#closing.get(key);
      if (closing) await closing.catch(() => undefined);
      const existing = this.#live.get(key);
      if (existing && !existing.exited && !existing.closing) {
        if (existing.turn) return existing;
        const credentialChanged = existing.credentialId !== credentialId;
        if (!credentialChanged && !(await existing.claudeSessionChanged?.())) return existing;
        const reason = credentialChanged ? 'credential_changed' : 'native_session_changed';
        log(`[agent-session ${cli} ${sessionId.slice(0, 8)}] reopening: ${reason}`);
        await this.#closeLive(cli, sessionId, 'idle', reason);
      }
      return this.#open(cli, sessionId, cwd, title, request);
    })();
    this.#opening.set(key, opening);
    opening.finally(() => { if (this.#opening.get(key) === opening) this.#opening.delete(key); }).catch(() => undefined);
    return opening;
  }

  async #open(cli: string, requestedSessionId: string, requestedCwd: string, title: string, request: AgentSessionRequest, sourceId?: string): Promise<LiveSession> {
    if (this.#cleanup.isLocked(cli, requestedSessionId)) throw Object.assign(new Error('Session cleanup in progress'), { code: 'session_busy' });
    let cwd = requestedCwd.trim();
    if (requestedSessionId) {
      // Restore metadata even when the caller already supplied a working directory.
      const info = await this.#store.readSessionInfo(cli, requestedSessionId).catch(() => null);
      cwd ||= info?.session?.cwd || '';
      title = info?.session?.title || title;
    }
    validateSessionLaunchOptions(cli, request.config_defaults);
    const workspace = await this.#workspaces.prepare(cli, sourceId ?? requestedSessionId, cwd, String(request.config_defaults?.[SESSION_WORKFLOW_KEY] ?? 'main'));
    const lock = await this.#workspaces.lock(workspace);
    let opened: LiveSession | null = null;
    try {
      const live = await this.#openAdapter(cli, requestedSessionId, workspace?.cwd ?? cwd, title, request, workspace);
      opened = live;
      if (workspace) await this.#workspaces.bind(cli, live.sessionId, workspace, sourceId);
      return live;
    } catch (error) {
      if (opened) await this.#closeLive(cli, opened.sessionId, 'idle', 'workspace_binding_failed');
      if (!requestedSessionId && !sourceId && workspace) await this.#workspaces.discard(cli, '', workspace);
      throw error;
    } finally { lock?.release(); }
  }

  async #openAdapter(cli: string, requestedSessionId: string, cwd: string, title: string, request: AgentSessionRequest, workspace: SessionWorkspace | null): Promise<LiveSession> {
    const tag = `[agent-session ${cli}${requestedSessionId ? ` ${requestedSessionId.slice(0, 8)}` : ' new'}]`;
    if (!cwd) throw new Error('No working directory: pass cwd for a new session.');
    try {
      await access(cwd, fsConstants.R_OK);
    } catch {
      throw new Error(`Working directory does not exist on this Runtime Host: ${cwd}`);
    }
    const resolver = this.#options.commandResolver ?? resolveAcpCommandForCli;
    const { command, args, env: commandEnv } = await resolver(cli);
    const nativeId = requestedSessionId && cli === 'codex'
      ? await this.#store.nativeSessionId(cli, requestedSessionId) : requestedSessionId;
    const logins = await agentCredentials(this.#config, request.account_id, this.#authEnvKeys(cli), tag);
    if (logins.failure && request.require_logins) {
      throw Object.assign(new Error(`AWB could not get this account's logins for the session (${logins.failure}), so it was not started.`), { code: 'logins_unavailable' });
    }
    // Goes on while the CLI starts, so servers that answer cost no time.
    const triedMcp = tryMcpServers(logins.mcpServers, tag);
    const auth = await this.#prepareAuth(cli, cwd, request);
    log(`${tag} spawning ACP adapter cmd=${command} ${args.join(' ')} cwd=${cwd} auth=${auth.label}`);

    let live: LiveSession | null = null;
    // initialize's response and auth push can share a stdout chunk: notifications
    // run before the awaiting continuation creates live. Keep the latest identity.
    let pendingAuthStatus: AcpAuthStatus | null = null;
    const env = this.#buildEnv(cli, requestedSessionId || 'new', auth, logins.env, request.config_defaults);
    // 명령이 정한 env(claude 의 `CLAUDE_CODE_EXECUTABLE`)는 운영자 env 아래에 깐다 — 이미 있는 키는 그대로.
    for (const [key, value] of Object.entries(commandEnv ?? {})) {
      if (env[key] === undefined) env[key] = value;
    }
    stripPersonalLoginEnv(env);
    const client = await AcpClient.spawn({
      command,
      args,
      cwd,
      env,
      requestTimeoutMs: this.#options.requestTimeoutMs,
      onEvent: (event) => { if (live) this.#onEvent(live, event); },
      onPermissionRequest: (permission, withdrawn) => (live ? this.#onPermission(live, permission, withdrawn) : Promise.resolve({ outcome: 'cancelled' as const })),
      onElicitation: (elicitation, withdrawn) => (live ? this.#onElicitation(live, elicitation, withdrawn) : Promise.resolve({ action: 'cancel' as const })),
      onAuthStatus: (status) => {
        if (live) this.#onAuthStatus(live, status);
        else pendingAuthStatus = status;
      },
      // 한 줄이 상한을 넘으면 그 메시지만 버리고 세션은 살려 둔다 — 잃는 것은 그 출력 하나다.
      maxLineBytes: this.#options.maxLineBytes ?? SESSION_MAX_LINE_BYTES,
      maxMessageBytes: this.#options.maxLineBytes ?? SESSION_MAX_LINE_BYTES,
      skipOversizedLines: true,
      onOversizedLine: (bytes) => {
        const mib = Math.round(bytes / (1024 * 1024));
        log(`${tag} dropped an oversized ACP message (${mib} MiB) — the session continues`);
        if (live) {
          this.#enqueue(live, [{
            type: 'system',
            payload: { text: `The agent sent a ${mib} MiB message, larger than this session can relay. That one message was dropped; the session is still running.` },
            turn_id: live.turn?.turnId,
          }]);
        }
      },
      onStderr: (line) => log(`${tag} stderr: ${redactSecrets(line)}`),
      spawnOptions: { detached: process.platform !== 'win32' },
    });

    try {
      const initialized = await client.initialize({
        clientInfo: { name: 'awb-agent-session', version: this.#options.clientVersion || '1' },
        // elicitation(form/url): 에이전트의 질문·폼(claude AskUserQuestion 등)을 카드로 받는다.
        // session.configOptions.boolean / plan: 어댑터가 boolean 설정과 plan 업데이트를 보내도 된다는 뜻.
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {}, url: {} },
          session: { configOptions: { boolean: {} } },
          plan: {},
        },
      });
      const caps = (initialized?.agentCapabilities ?? {}) as Record<string, unknown>;
      const loadSupported = caps.loadSession === true;
      const authMethods = Array.isArray(initialized?.authMethods) ? initialized.authMethods : [];
      // MCP 헤더(`X-AWB-Session-Id`)는 프로세스를 띄울 때 고정되는데, 새 세션의 id 는 session/new 가 끝나야 나온다.
      // 그래서 새 세션은 고유한 참조값으로 연결하고, 하트비트(`agent_sessions[].mcp_session_ref`)로 서버에 "이 참조는
      // 이 세션" 을 알린다 — 서버가 operator 세션의 연결을 알아보는 근거다(server `operator-config.ts`). 예전에는
      // 글자 그대로 'new' 를 보내서, AWB 에서 새로 연 세션은 다시 띄우기 전까지 어느 세션의 연결인지 알 수 없었다.
      const sessionIdForMcp = requestedSessionId || `pending-${randomUUID()}`;
      const { servers, problems } = await triedMcp;
      const accountMcp = acpAccountMcp(servers, caps.mcpCapabilities);
      logAccountMcp(tag, servers, accountMcp.skipped);
      const mcpProblems = [...problems, ...accountMcp.skipped];
      const mcpServers = [
        ...(this.#options.mcpServers ? this.#options.mcpServers(sessionIdForMcp) : this.#defaultMcpServers(sessionIdForMcp)),
        ...accountMcp.servers,
      ];
      // operator 세션이면 지침을 시스템 지침으로 넣는다(그 CLI 에 통로가 있을 때). 통로가 없으면 받은 판을 비워 두어
      // 첫 턴 앞에 전문이 붙게 한다(#operatorInstructionsBlock).
      const operatorInstructions = parseOperatorInstructions(request.operator_instructions) ?? null;
      const systemChannel = cliSessions(cli)?.systemInstructions;
      const systemText = [systemChannel?.own?.(env), operatorInstructions?.text].filter(Boolean).join('\n\n');
      const systemMeta = systemText ? systemChannel?.sessionMeta(systemText) : undefined;
      const operatorInSystem = !!operatorInstructions && !!systemMeta;
      if (operatorInstructions) {
        log(`${tag} operator instructions v${operatorInstructions.version}: ${operatorInSystem ? 'system prompt' : 'first turn (no system channel for this CLI)'}`);
      }

      live = {
        workspace,
        cli,
        sessionId: requestedSessionId,
        acpSessionId: nativeId,
        mcpSessionRef: sessionIdForMcp,
        hasHostAwbMcp: mcpServers.some(server => server.name === 'awb'),
        cwd,
        title,
        allowPromptTitle: !requestedSessionId,
        client,
        claudeSessionChanged: null,
        loadSupported,
        steeringSupported: (initialized?._meta?.steering as { supported?: unknown } | undefined)?.supported === true,
        loading: false,
        pendingPermissions: new Map(),
        pendingElicitations: new Map(),
        elicitationResults: new Map(),
        asyncQuestions: new Map(),
        nativeWatcher: null,
        usageLimitsWatcher: null,
        queuedPrompts: [],
        preSessionEvents: [],
        configOptions: [],
        availableCommands: [],
        currentMode: null,
        availableModes: [],
        turn: null,
        textBuffer: '',
        reasoningBuffer: '',
        flushTimer: null,
        silenceTimer: null,
        turnWatchTimer: null,
        idleTimer: null,
        postChain: Promise.resolve(),
        seq: 0,
        stateSeq: 0,
        nonce: randomUUID().slice(0, 8),
        operatorInstructionsVersion: operatorInSystem ? operatorInstructions.version : null,
        operatorInstructionsApplied: operatorInSystem,
        credentialId: request.credential_id || '',
        authSource: auth.source,
        authStatus: null,
        loginsMissing: logins.failure,
        missingMcp: new Set(mcpProblems.map((problem) => problem.name)),
        mcpNote: null,
        runtimeLease: auth.runtimeLease ?? null,
        cliHome: auth.cliHome,
        lastOutputAtMs: null,
        lastAdapterOutputAtMs: null,
        emittedImages: new Set(),
        imageViewIds: new Set(),
        closing: false,
        exited: false,
      };
      if (pendingAuthStatus) {
        this.#onAuthStatus(live, pendingAuthStatus);
        pendingAuthStatus = null;
      }

      let modes: unknown;
      let configOptions: unknown;
      let resumed = false;
      const create = () => this.#withAuthRetry(client, cli, authMethods, env, auth, () => client.newSession({
        cwd, mcpServers, ...(systemMeta ? { _meta: systemMeta } : {}),
      }));
      if (requestedSessionId) {
        if (!loadSupported) {
          throw Object.assign(new Error(`The ${cli} ACP adapter cannot resume existing sessions (no loadSession capability).`), { code: 'resume_unsupported' });
        }
        const attemptLoad = () => this.#withAuthRetry(client, cli, authMethods, env, auth, () => client.loadSession({
          sessionId: nativeId, cwd, mcpServers, ...(systemMeta ? { _meta: systemMeta } : {}),
        }));
        live.loading = true;
        try {
          let loaded: unknown;
          try {
            loaded = await attemptLoad();
            resumed = true;
          } catch (err: any) {
            const detail = String(err?.data?.details || err?.message || '');
            const missing = /no rollout found for thread id ([a-z0-9_-]+)/i.exec(detail);
            if (cli === 'codex' && err?.code !== 'auth_required' && missing?.[1] === nativeId
                && await this.#store.canReplaceCodexThread(requestedSessionId, nativeId)) {
              // Codex persists nothing until the first prompt. A new thread is safe only
              // for that case. Keep the public address, operator headers and workspace.
              live.loading = false;
              const created = await create();
              await this.#store.replaceCodexThread(requestedSessionId, nativeId, created.sessionId);
              live.acpSessionId = created.sessionId;
              live.allowPromptTitle = !live.title;
              loaded = created;
            } else {
              loaded = await this.#recoverFailedResume(err, {
                cli, sessionId: nativeId, cliHome: auth.cliHome, force: request.force === true, tag, retry: attemptLoad,
              });
              resumed = true;
            }
          }
          modes = (loaded as any)?.modes;
          configOptions = (loaded as any)?.configOptions;
        } finally {
          live.loading = false;
        }
      } else {
        const created = await create();
        if (request.op === 'new_conversation' && (created.sessionId === request.session_id || this.#live.has(this.#key(cli, created.sessionId)))) {
          throw new Error('The adapter returned an existing session instead of a new conversation.');
        }
        live.sessionId = live.acpSessionId = created.sessionId;
        modes = created.modes;
        configOptions = created.configOptions;
        await this.#store.recordAwbSession({ cli, session_id: live.sessionId, cwd, title: live.title }).catch(() => undefined);
      }
      if (!live.sessionId) throw new Error('ACP adapter returned no session id.');
      if (cli === 'claude' && client.process.pid) {
        live.claudeSessionChanged = await watchClaudeSessionBinding(env.CLAUDE_CONFIG_DIR || this.#store.claudeHome, client.process.pid, live.sessionId);
      }
      if (resumed && live.title) {
        await this.#store.touchAwbSession(cli, live.sessionId, { title: live.title }).catch(() => undefined);
      }
      const key = this.#key(cli, live.sessionId);
      this.#live.set(key, live);
      live.nativeWatcher = await this.#store.watchNativeEvents(cli, live.sessionId, (question) => {
        if (live && !live.closing && !live.exited) this.#onAsyncQuestion(live, question);
      }, (event) => {
        if (!live || live.closing || live.exited) return;
        if (event.type === 'image_view') {
          this.#onEvent(live, {
            type: 'tool_started', sessionId: live.sessionId, toolCallId: event.toolCallId,
            title: 'View Image ' + event.path, kind: 'read', input: { path: event.path }, status: 'completed',
          });
        } else {
          this.#emitImage(live, { data: event.base64, mimeType: event.mime, uri: '' }, live.turn?.turnId, event.toolCallId);
        }
      }).catch(() => null);
      live.usageLimitsWatcher = await this.#store.watchUsageLimits(cli, live.sessionId, (limits) => {
        if (live && !live.closing && !live.exited) {
          this.#enqueue(live, [{ type: 'usage_limits', payload: { ...limits } }]);
        }
      }).catch(() => null);
      const opened = live;
      client.process.once('exit', (code, signal) => this.#onProcessExit(key, opened, code, signal));
      if (live.preSessionEvents.length) {
        const buffered = live.preSessionEvents.splice(0);
        this.#enqueue(live, buffered);
      }
      const modeInfo = this.#parseModes(modes);
      live.currentMode = modeInfo.current;
      live.availableModes = modeInfo.available;
      live.configOptions = parseConfigOptions(configOptions);
      const opening = this.#enqueue(live, [{
        type: 'system',
        payload: {
          text: resumed ? `Session resumed (${cli}, ${cwd}).` : `Session opened (${cli}, ${cwd}).`,
          cli, cwd, resumed, command: `${command} ${args.join(' ')}`.trim(),
        },
      }, ...(live.loginsMissing ? [{
        type: 'system',
        payload: {
          text: `AWB could not get this account's logins (${live.loginsMissing}), so this session runs without them: `
            + 'git hosts, npm, MCP servers and other logins AWB adds are missing. Restart the session to fetch them again.',
          code: 'logins_missing',
        },
      }] : []), ...(mcpProblems.length ? [{
        type: 'system',
        payload: {
          text: `MCP servers that did not connect when this session started: ${mcpProblems.map(mcpProblemText).join(', ')}.`,
          code: 'mcp_servers_missing',
          servers: mcpProblems,
        },
      }] : [])], {
        status: 'ready',
        cwd,
        ...(live.title ? { title: live.title } : {}),
        current_mode: modeInfo.current,
        available_modes: modeInfo.available,
        config_options: live.configOptions,
        available_commands: live.availableCommands,
        // 어댑터가 initialize 직후 신원을 밀어 주면 여기 이미 차 있다 — 없으면 나중 push 가 채운다.
        ...(live.authStatus ? { auth: live.authStatus } : {}),
        logins_missing: live.loginsMissing,
        resume_supported: loadSupported,
        last_error: null,
        reason: resumed ? 'resumed' : 'opened',
      });
      live.mcpNote = opening.find((row) => row.payload.code === 'mcp_servers_missing') ?? null;
      // 기억된 설정(approval 모드·모델 …)을 다시 건다 — 어댑터는 프로세스마다 기본값으로 시작하므로
      // 이걸 하지 않으면 유휴 회수·재접속 때마다 사용자의 선택이 사라진다. 실패해도 세션은 연다.
      await this.#applyConfigDefaults(live, request.config_defaults);
      const permissionMode = request.config_defaults?.[SESSION_PERMISSION_KEY];
      if (typeof permissionMode === 'string') {
        const option = live.configOptions.find((o) => o.category === 'mode' && o.options.some((v) => v.value === permissionMode));
        if (option) {
          await this.#setConfigOption(live, option.config_id, permissionMode);
          if (live.configOptions.find((o) => o.config_id === option.config_id)?.current_value !== permissionMode) {
            throw new Error(`The ${cli} ACP adapter did not apply permission mode ${permissionMode}.`);
          }
        }
        else if (live.availableModes.some((m) => m.id === permissionMode)) {
          await live.client.request('session/set_mode', { sessionId: live.acpSessionId, modeId: permissionMode }, { timeoutMs: this.#options.requestTimeoutMs });
          live.currentMode = permissionMode;
          this.#enqueue(live, [], { current_mode: permissionMode, reason: 'launch_permissions' });
        } else throw new Error(`The ${cli} ACP adapter does not offer permission mode ${permissionMode}. Update the adapter or choose a supported mode.`);
      }
      this.#touch(live);
      return live;
    } catch (err) {
      if (live) {
        if (this.#live.get(this.#key(cli, live.sessionId)) === live) this.#live.delete(this.#key(cli, live.sessionId));
        this.#closeAsyncQuestions(live);
      }
      const child = client.process;
      client.close();
      if (child?.pid) await terminateDetachedProcessTree(child.pid, 250, { child }).catch(() => undefined);
      await auth.runtimeLease?.close().catch(() => undefined);
      throw err;
    }
  }

  #buildEnv(cli: string, sessionId: string, auth: SessionAuth, agentEnv: Record<string, string> = {}, configDefaults?: Record<string, string | boolean>): NodeJS.ProcessEnv {
    // 기본은 운영자의 CLI 홈 그대로 — 장비에 이미 있는 세션을 그 CLI 로 이어 쓰는 것이
    // 목적이다. CLI 설정에 credential 이 묶여 있으면 세션 전용 cli-home(기록 디렉터리만
    // 운영자 홈으로 링크)과 credential env 로 바꿔 끼운다.
    const env: NodeJS.ProcessEnv = { ...(this.#options.baseEnv ?? process.env) };
    for (const key of auth.stripEnvKeys) delete env[key];
    // 계정이 에이전트에게 노출한 credential env(agent-env-credentials.ts) — CLI 인증과
    // AWB_* 변수 아래에 깔아서 그것들을 덮지 못하게 한다.
    Object.assign(env, agentEnv);
    Object.assign(env, auth.env);
    env.AWB_URL = this.#config.url;
    // 세션 홈의 `config.toml` 은 awb MCP 서버를 `bearer_token_env_var = "AWB_API_KEY"` 로 적고
    // `required = true` 로 표시한다(cli-adapters/codex.ts). 이 값이 없으면 codex 가 세션 초기화를
    // 통째로 중단한다 — 재개는 **그 대화에 기록된** MCP 설정을 다시 띄우므로 지금 config 를 고쳐도
    // 옛 대화는 계속 막힌다. 매니저 키는 이미 ACP mcpServers 의 Authorization 헤더로 같은 세션에
    // 넘어가므로 새로 노출되는 비밀은 없다(managed agent 경로도 같은 변수를 쓴다).
    env.AWB_API_KEY = this.#config.apiKey;
    env.AWB_MANAGER_ID = this.#options.getManagerId();
    env.AWB_SESSION_CLI = cli;
    env.AWB_SESSION_ID = sessionId;
    // CLI 별 env 보정(codex-acp 의 NO_BROWSER 등)은 모듈이 선언한다.
    cliSessions(cli)?.adjustEnv?.(env as Record<string, string>, configDefaults);
    return env;
  }

  /** 그 CLI 어댑터가 스스로 쓰는 인증 env 이름 — credential env 가 가로채면 안 된다. */
  #authEnvKeys(cli: string): string[] {
    try {
      return createRuntimeCliAdapter(cli).authEnvKeys();
    } catch {
      return [];
    }
  }

  /**
   * `session/new` / `session/load` 가 "authentication required"(-32000) 로 거부되면 ACP `authenticate`
   * 를 한 번 시도한다. 환경에 API 키가 있으면 api-key 계열 method, 없으면 남은 method 를 이름으로
   * 안내하는 오류를 낸다 — 장비에서 `<cli> login` 하거나 CLI 설정에 credential 을 묶으라는 뜻이다.
   */
  async #withAuthRetry<T>(client: AcpClient, cli: string, authMethods: unknown[], env: NodeJS.ProcessEnv, auth: SessionAuth, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err: any) {
      const rpcCode = err?.rpcCode ?? err?.code;
      const message = String(err?.message ?? '');
      const authRequired = rpcCode === -32000 || /auth(entication)? required|not (logged|signed) in|unauthenticated/i.test(message);
      if (!authRequired) throw err;
      const methods = authMethods
        .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
        .map((m) => ({ id: String(m.id ?? ''), name: String(m.name ?? m.id ?? ''), type: String(m.type ?? '') }))
        .filter((m) => m.id);
      const hasApiKey = !!(env.CODEX_API_KEY || env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN);
      const apiKeyMethod = methods.find((m) => /api[-_]?key|token/i.test(m.id) || /api[-_]?key|token/i.test(m.name));
      if (hasApiKey && apiKeyMethod) {
        log(`[agent-session ${cli}] authentication required — trying ACP auth method ${apiKeyMethod.id}`);
        await client.authenticate(apiKeyMethod.id, { timeoutMs: this.#options.requestTimeoutMs });
        return await run();
      }
      if (auth.source === 'credential' && auth.cliHome) {
        // The session runs on an AWB credential, so "log in on the host" is the wrong advice: the
        // login in this cli-home was refused (expired, or its refresh token was spent elsewhere).
        // Drop that copy so the next open starts from the one AWB holds now (rotating-login-sync.ts).
        const dropped = await createRuntimeCliAdapter(cli).discardRejectedLogin(auth.cliHome).catch(() => false);
        log(`[agent-session ${cli}] credential login rejected by the CLI${dropped ? ' — local copy dropped' : ''}: ${redactSecrets(message)}`);
        throw Object.assign(
          new Error(
            `The ${cli} login in the AWB credential was rejected on this Runtime Host: its token expired or a newer login replaced it. `
            + 'Open the session again to use the copy AWB holds now. If it fails again, log in once more and save the credential in Settings → Credentials.',
          ),
          { code: 'auth_required' },
        );
      }
      const listed = methods.length ? ` Available methods: ${methods.map((m) => m.name || m.id).join(', ')}.` : '';
      throw Object.assign(
        new Error(`Authentication required for ${cli} on this Runtime Host — run \`${cli} login\` there, or bind a credential in CLI settings.${listed}`),
        { code: 'auth_required' },
      );
    }
  }

  /**
   * 어댑터가 알려 준 로그인 신원(`_auth/status_update`). 연결 단위 알림이고 바뀔 때만 오므로,
   * 받은 그대로 상태에 얹어 화면이 "이 세션은 누구로 도는가" 를 보여 줄 수 있게 한다.
   * 출처(`source`)는 어댑터가 모르는 사실이라 매니저가 채운다.
   */
  #onAuthStatus(live: LiveSession, status: AcpAuthStatus): void {
    const account = status.account && typeof status.account === 'object' ? status.account : undefined;
    const next: AgentSessionAuthPatch = {
      source: live.authSource,
      kind: typeof status.kind === 'string' ? status.kind : 'unknown',
      label: typeof status.label === 'string' ? status.label : '',
      ...(typeof status.detail === 'string' && status.detail ? { detail: status.detail } : {}),
      ...(account ? {
        account: {
          ...(typeof account.email === 'string' ? { email: account.email } : {}),
          ...(typeof account.organization === 'string' ? { organization: account.organization } : {}),
          ...(typeof account.plan === 'string' ? { plan: account.plan } : {}),
        },
      } : {}),
    };
    if (JSON.stringify(live.authStatus) === JSON.stringify(next)) return;
    live.authStatus = next;
    this.#enqueue(live, [], { auth: next, reason: 'auth' });
  }

  /**
   * 서버가 기억해 둔 설정을 세션에 다시 건다. 어댑터가 이미 그 값이면 건너뛴다(불필요한 왕복·system 행 방지).
   * 목록에 없는 키는 조용히 무시한다 — 어댑터를 바꾸거나 업그레이드하면 없어진 옵션이 있을 수 있다.
   */
  async #applyConfigDefaults(live: LiveSession, defaults: Record<string, string | boolean> | undefined): Promise<void> {
    if (!defaults) return;
    for (const [key, value] of Object.entries(defaults)) {
      if (SESSION_LAUNCH_KEYS.includes(key)) continue;
      try {
        if (key === MODE_DEFAULT_KEY) {
          if (typeof value !== 'string' || !value || live.currentMode === value) continue;
          if (!live.availableModes.some((m) => m.id === value)) continue;
          await live.client.request('session/set_mode', { sessionId: live.acpSessionId, modeId: value }, { timeoutMs: this.#options.requestTimeoutMs });
          live.currentMode = value;
          continue;
        }
        const option = live.configOptions.find((o) => o.config_id === key);
        if (!option || option.current_value === value) continue;
        if (option.type === 'select' && (typeof value !== 'string' || (option.options.length > 0 && !option.options.some((o) => o.value === value)))) continue;
        if (option.type === 'boolean' && typeof value !== 'boolean') continue;
        await this.#setConfigOption(live, key, value);
      } catch (err: any) {
        log(`[agent-session ${live.cli} ${live.sessionId.slice(0, 8)}] could not restore ${key}: ${redactSecrets(err?.message ?? String(err))}`);
      }
    }
  }

  /** ACP `session/set_config_option` — 응답의 전체 목록으로 상태를 갱신하고 system 행으로 남긴다. */
  async #setConfigOption(live: LiveSession, configId: string, value: string | boolean): Promise<void> {
    const before = live.configOptions.find((o) => o.config_id === configId);
    const response = await live.client.setConfigOption(
      typeof value === 'boolean'
        ? { sessionId: live.acpSessionId, configId, type: 'boolean', value }
        : { sessionId: live.acpSessionId, configId, type: 'id', value },
      { timeoutMs: this.#options.requestTimeoutMs },
    );
    if (Array.isArray(response?.configOptions)) live.configOptions = parseConfigOptions(response.configOptions);
    else if (before) {
      before.current_value = value;
    }
    const after = live.configOptions.find((o) => o.config_id === configId);
    // codex-acp 는 approval 모드를 config option(category 'mode') 으로도 노출한다 — legacy current_mode 와 맞춘다.
    if (after?.category === 'mode' && typeof after.current_value === 'string') live.currentMode = after.current_value;
    const label = after?.name || before?.name || configId;
    const chosen = typeof value === 'boolean'
      ? (value ? 'on' : 'off')
      : (after?.options.find((o) => o.value === value)?.name || String(value));
    this.#enqueue(live, [{ type: 'system', payload: { text: `${label} set to ${chosen}.` } }], {
      config_options: live.configOptions,
      ...(after?.category === 'mode' ? { current_mode: live.currentMode } : {}),
      reason: 'config_option',
    });
  }

  // ─── 세션 잠금 회복 ────────────────────────────────────────────────────

  /**
   * 재개가 거절됐을 때의 회복 경로. 성공하면 load 결과를, 아니면 **사람이 읽을 사유가
   * 담긴** 오류를 던진다.
   *
   * 잠금이 원인이면 주인을 찾아 정책을 적용한다:
   *   - AWB 가 띄운 유령 ACP 어댑터 → 항상 정리한다. 잃는 것은 그 어댑터 프로세스뿐이다
   *     (매니저가 재시작하면 이전 어댑터가 고아로 남아 잠금을 계속 쥐고 있는다).
   *   - 그 밖의 프로세스 → `force` 없이는 손대지 않는다. 실측상 codex 의 잠금 주인은
   *     스레드 전용 프로세스가 아니라 Codex 데스크톱 앱의 공용 `app-server` 였다 —
   *     죽이면 이 세션만이 아니라 그 앱의 **다른 대화까지** 함께 끊긴다. 그래서 이름과
   *     PID 를 오류 문구에 실어 보내고, 화면의 확인을 거친 재요청(`force`)만 종료한다.
   *
   * 무언가 놓아 줬으면 **한 번만** 다시 시도한다. 재시도도 실패하면 그 실패 사유를 말한다
   * — "정리했다" 로 끝내면 사용자는 여전히 왜 안 되는지 모른다.
   */
  async #recoverFailedResume(
    err: any,
    ctx: { cli: string; sessionId: string; cliHome: string | null; force: boolean; tag: string; retry: () => Promise<unknown> },
  ): Promise<unknown> {
    if (err?.code === 'auth_required') throw err;
    // 어댑터는 `Internal error` 한 줄만 내고 진짜 이유는 `data.details` 에 담는다
    // (예: `no rollout found for thread id …`). 그것까지 사용자에게 보여 준다.
    const details = (err?.data as { details?: unknown } | undefined)?.details;
    const detail = redactSecrets(String(details || err?.message || err));
    const fail = (message: string, code: string, cause: unknown): never => {
      throw Object.assign(new Error(`${ctx.cli} could not resume this session: ${message}`), { code, cause });
    };

    // 잠금과 무관한 거절(존재하지 않는 스레드 등)은 여기서 끝난다.
    if (!/already has an active writer/i.test(detail)) {
      return fail(`${detail}. Fix that and reload, or start a new session in the same folder.`, 'resume_failed', err);
    }

    const { holders, killed } = await this.#reclaimSessionLock(ctx);
    if (killed.length) {
      try {
        return await ctx.retry();
      } catch (retryErr: any) {
        const retryDetail = redactSecrets(String(
          (retryErr?.data as { details?: unknown } | undefined)?.details || retryErr?.message || retryErr,
        ));
        return fail(
          `${retryDetail}. 잠금을 쥐고 있던 ${describeHolders(killed)} 을(를) 종료했는데도 재개가 거절됐습니다.`,
          'resume_failed',
          retryErr,
        );
      }
    }

    const remaining = holders.filter((h) => h.kind === 'external');
    if (remaining.length) {
      // 주인을 특정했다 — 화면이 이름·PID 를 보여 주고 확인을 받을 수 있다.
      return fail(
        `${detail}. 이 세션의 잠금을 ${describeHolders(remaining)} 이(가) 쥐고 있습니다.`
        + ' 거기서 닫으면 바로 열립니다. 강제로 열면 그 프로세스를 종료하는데,'
        + ' 같은 프로세스가 보고 있던 다른 작업도 함께 끊깁니다.',
        'resume_locked_external',
        err,
      );
    }
    // 주인을 못 찾았다. "아무도 안 쥐었다" 가 아니라 "모른다" 이므로 강제 열기를 권하지 않는다.
    return fail(
      `${detail}. 이 세션이 그 장비의 다른 곳(터미널 또는 Codex 앱)에서 아직 열려 있습니다.`
      + ' 거기서 닫은 뒤 다시 Connect 하세요.',
      'resume_locked',
      err,
    );
  }

  /** 이 세션의 잠금 파일 후보. 운영자 홈과(credential 을 묶었다면) 세션 전용 홈 양쪽을 본다. */
  #sessionLockPaths(cli: string, sessionId: string, cliHome: string | null): string[] {
    const spec = cliSessions(cli);
    const rel = spec?.lockRelativePath?.(sessionId);
    if (!rel) return [];
    const homes = new Set<string>();
    const operator = spec?.operatorHome(process.env);
    if (operator) homes.add(operator);
    if (cliHome) homes.add(cliHome);
    return [...homes].map((home) => join(home, rel));
  }

  async #reclaimSessionLock(
    ctx: { cli: string; sessionId: string; cliHome: string | null; force: boolean; tag: string },
  ): Promise<{ holders: LockHolder[]; killed: LockHolder[] }> {
    const paths = this.#sessionLockPaths(ctx.cli, ctx.sessionId, ctx.cliHome);
    if (!paths.length) return { holders: [], killed: [] };
    const byPid = new Map<number, LockHolder>();
    for (const path of paths) {
      for (const holder of await findLockHolders(path, { log })) byPid.set(holder.pid, holder);
    }
    const holders = [...byPid.values()].filter((h) => h.pid !== process.pid);
    if (!holders.length) return { holders, killed: [] };
    log(`${ctx.tag} session lock held by ${describeHolders(holders)}`);
    const killed = selectKillTargets(holders, { force: ctx.force }).filter((h) => killHolder(h.pid, log));
    if (killed.length) {
      log(`${ctx.tag} reclaimed the session lock from ${describeHolders(killed)}`);
      // 핸들이 실제로 닫히기까지 한 박자 준다. 바로 재시도하면 같은 잠금에 또 걸린다.
      await new Promise<void>((resolve) => { setTimeout(resolve, 500).unref?.(); });
    }
    return { holders, killed };
  }

  /**
   * CLI 설정의 credential 을 세션 프로세스에 적용한다. 운영자 홈의 로그인 파일은 절대
   * 건드리지 않는다: credential 이 있으면 `<session-homes>/<cli>/<credential_id>` 를
   * 세션 전용 cli-home 으로 만들고(어댑터 prepareCliHome 이 자격증명 파일/env 를
   * 만든다), 그 안의 기록 디렉터리(projects / sessions)만 운영자 홈으로 심볼릭 링크해
   * 기존 세션이 그대로 보이고 이어지게 한다.
   */
  /** 같은 계정·CLI·credential·backend 의 동시 `session_options` 는 어댑터 하나를 나눈다. */
  readonly #optionProbes = new Map<string, Promise<SessionOptionsResult>>();

  #sessionOptions(cli: string, request: AgentSessionRequest): Promise<SessionOptionsResult> {
    const key = JSON.stringify([cli, request.account_id || '', request.credential_id || '', request.runtime_profile ?? null]);
    const running = this.#optionProbes.get(key);
    if (running) return running;
    const probe = this.#probeSessionOptions(cli, request).finally(() => this.#optionProbes.delete(key));
    this.#optionProbes.set(key, probe);
    return probe;
  }

  /**
   * ACP `session/options` — 지금 이 실행 설정으로 **새 세션을 열면** 어댑터가 내놓을 선택지(모델·effort·모드).
   * 새 세션과 같은 경로(어댑터 해석 · credential cli-home · backend profile · CLI 별 env 보정, codex 의
   * `CODEX_PATH` 포함)로 어댑터를 띄워 묻고 바로 닫는다. 세션도 기록도 만들지 않는다. 그래서 이 답은 로그인·
   * 어댑터·코어가 바뀌면 함께 바뀌고, 오래 살아 있는 세션의 옛 목록과 섞이지 않는다.
   *
   * 어댑터가 `sessionCapabilities.options` 를 광고하지 않으면 `unsupported` — 서버는 그 CLI 만 예전처럼
   * 세션이 보고한 목록을 쓴다.
   */
  async #probeSessionOptions(cli: string, request: AgentSessionRequest): Promise<SessionOptionsResult> {
    const tag = `[agent-session ${cli} options]`;
    // 프로젝트 설정이 섞이지 않게 빈 폴더에서 묻는다(호스트 전체의 새 세션 목록이다).
    const cwd = join(this.#options.sessionHomesDir, '..', 'session-options');
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    const resolver = this.#options.commandResolver ?? resolveAcpCommandForCli;
    const { command, args, env: commandEnv } = await resolver(cli);
    const auth = await this.#prepareAuth(cli, cwd, request);
    let client: AcpClient | null = null;
    try {
      const agentEnv = await agentCredentialEnvFor(this.#config, request.account_id, this.#authEnvKeys(cli), tag);
      const env = this.#buildEnv(cli, 'new', auth, agentEnv, request.config_defaults);
      for (const [key, value] of Object.entries(commandEnv ?? {})) {
        if (env[key] === undefined) env[key] = value;
      }
      stripPersonalLoginEnv(env);
      client = await AcpClient.spawn({
        command,
        args,
        cwd,
        env,
        requestTimeoutMs: this.#options.requestTimeoutMs,
        onStderr: (line) => log(`${tag} stderr: ${redactSecrets(line)}`),
        spawnOptions: { detached: process.platform !== 'win32' },
      });
      const initialized = await client.initialize({
        clientInfo: { name: 'awb-agent-session', version: this.#options.clientVersion || '1' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {}, url: {} },
          session: { configOptions: { boolean: {} } },
          plan: {},
          // 모델마다 받는 effort 단계를 한 번에 받는다: claude-agent-acp · codex-acp 는 `model` 선택지마다
          // `_meta.jetbrains.air.reasoningEfforts` 를 AIR 클라이언트에게만 싣는다(그 밖에는 지금 모델의 effort 만
          // 알려 준다). 이 연결은 `session/options` 하나만 묻고 닫으므로 AIR 전용 모양은 여기서만 쓰이고, 실제 세션
          // (`#openSession`)은 그대로 일반 클라이언트다. capability 는 하나도 선언하지 않는다 — `recommendedValue`
          // 를 선언하면 어댑터가 `default` 모델 행을 빼므로 모델 목록이 세션과 달라진다.
          _meta: { jetbrains: { air: { version: 1, capabilities: [] } } },
        },
      });
      const caps = (initialized?.agentCapabilities ?? {}) as Record<string, unknown>;
      const sessionCaps = (caps.sessionCapabilities ?? {}) as Record<string, unknown>;
      if (!sessionCaps.options) {
        throw Object.assign(new Error(`The ${cli} ACP adapter does not answer session/options. Update the adapter to list models without a session.`), { code: 'unsupported' });
      }
      const authMethods = Array.isArray(initialized?.authMethods) ? initialized.authMethods : [];
      const opened = client;
      const answer = await this.#withAuthRetry(opened, cli, authMethods, env, auth,
        () => opened.request<Record<string, unknown>>('session/options', { cwd }, { timeoutMs: SESSION_OPTIONS_TIMEOUT_MS }));
      const modes = this.#parseModes(answer?.modes);
      const configOptions = parseConfigOptions(answer?.configOptions);
      const coreKey = SESSION_CORE_ENV[cli];
      const modelChoices = configOptions.find((o) => o.category === 'model')?.options ?? [];
      log(`${tag} ${modelChoices.length} models (${modelChoices.filter((c) => c.efforts?.length).length} with effort levels), auth=${auth.label}${coreKey && env[coreKey] ? ` core=${env[coreKey]}` : ''}`);
      return {
        config_options: configOptions,
        current_mode: modes.current,
        available_modes: modes.available,
        adapter: { core: (coreKey && env[coreKey]) || null },
      };
    } finally {
      const child = client?.process;
      client?.close();
      if (child?.pid) await terminateDetachedProcessTree(child.pid, 250, { child }).catch(() => undefined);
      await auth.runtimeLease?.close().catch(() => undefined);
    }
  }

  async #prepareAuth(cli: string, cwd: string, request: AgentSessionRequest): Promise<SessionAuth> {
    const none: SessionAuth = { label: 'operator-login', source: 'operator', env: {}, stripEnvKeys: [], cliHome: null };
    const credentialId = request.credential_id || '';
    if (!credentialId) return this.#withBackend(cli, request, none, '', undefined);
    if (!sessionCredentialPrefix(cli)) throw Object.assign(new Error(`${cli} sessions cannot use an AWB credential.`), { code: 'credential_unsupported' });
    const fetcher = this.#options.credentialFetcher
      ?? ((id: string, account: string) => fetchSessionCredential(this.#config, this.#options.getManagerId(), id, account));
    // 티켓·채팅·미션이 쓰는 runtime identity 와 같은 규칙으로 받는다(runtime-credential.ts).
    const credential: SessionCredential = acceptRuntimeCredential(
      cli,
      credentialId,
      await fetcher(credentialId, request.account_id || ''),
      `[agent-session ${cli}]`,
    );
    const adapter = createRuntimeCliAdapter(cli);
    const cliHome = join(this.#options.sessionHomesDir, cli, credential.credential_id);
    await mkdir(cliHome, { recursive: true, mode: 0o700 });
    await this.#linkSessionStore(cli, cliHome);
    const prep = await adapter.prepareCliHome(cliHome, credential, { url: this.#config.url, apiKey: this.#config.apiKey });
    const env: Record<string, string> = { ...(prep.extraEnv ?? {}) };
    const configDirEnv = adapter.configDirEnv();
    if (configDirEnv) env[configDirEnv] = cliHome;
    // 운영자 셸의 API 키(ANTHROPIC_API_KEY / OPENAI_API_KEY …)가 credential 을 덮지 않게 걷어낸다.
    const stripEnvKeys = adapter.authEnvKeys().filter((key) => !(key in env));
    await adapter.ensureWorkspaceTrust(cliHome, cwd).catch((err: any) => log(`[agent-session ${cli}] trust seed failed: ${err?.message ?? err}`));
    const auth: SessionAuth = { label: `credential:${credential.provider}`, source: 'credential', env, stripEnvKeys, cliHome };
    return this.#withBackend(cli, request, auth, credentialId, prep.extraEnv ?? {});
  }

  /**
   * CLI 설정에서 고른 Claude backend profile 을 세션에 건다. 디스패치 경로와 같은 기계를 쓴다
   * (`startRuntimeProfile` → `lease.claudeEnv()`): 엔드포인트·모델 env 를 얹고, 프로필이 어댑터
   * 사이드카를 요구하면 그 프로세스도 lease 가 관리한다. 세션이 닫힐 때 반납한다.
   *
   * 비밀은 **CLI 설정에 묶인 credential** 에서 온다 — 프로필이 특정 credential 을 가리키는데
   * 다른 것이 묶여 있으면 `runtimeCredentialEnv` 가 거부한다. 그 편이 조용히 엉뚱한 키로 붙는 것보다 낫다.
   */
  async #withBackend(
    cli: string,
    request: AgentSessionRequest,
    auth: SessionAuth,
    credentialId: string,
    credentialEnv: Record<string, string> | undefined,
  ): Promise<SessionAuth> {
    const profile = request.runtime_profile;
    if (!profile) return auth;
    if (!cliSessions(cli)?.supportsBackendProfile) {
      throw Object.assign(new Error(`A Claude backend profile cannot be applied to ${cli} sessions.`), { code: 'backend_unsupported' });
    }
    try {
      validateRuntimeProfile(profile);
    } catch (err: any) {
      throw Object.assign(new Error(`Claude backend profile "${profile.id}" is unusable: ${err?.message ?? err}`), { code: 'backend_invalid' });
    }
    const lease = await startRuntimeProfile(profile, runtimeCredentialEnv(profile, credentialId || null, credentialEnv));
    log(`[agent-session ${cli}] backend profile ${profile.id} → ${profile.base_url} (${profile.model})`);
    return {
      ...auth,
      label: `${auth.label} backend:${profile.id}`,
      runtimeLease: lease,
      // 프로필 env 가 credential env 위에 얹힌다 — 엔드포인트를 고른 쪽이 이긴다.
      env: { ...auth.env, ...lease.claudeEnv() },
    };
  }

  /**
   * 링크가 실제로 운영자의 기록을 **보여 주는가**. 존재 여부만으로는 알 수 없다 — Windows junction 은
   * 끊어져도 경로가 그대로 남아 빈 디렉터리처럼 보인다(실측: ralf 의 credential 홈에서 `sessions` 는
   * 있는데 그 아래가 통째로 비어 codex 가 `no rollout found for thread id` 로 재개를 거부했다).
   * 대상의 첫 항목이 링크를 통해 보이는지로 판정한다. 대상이 비어 있으면 판정할 수 없으므로 건드리지 않는다.
   */
  async #sessionStoreVisible(linkPath: string, target: string): Promise<boolean> {
    let entries: string[];
    try {
      entries = await readdir(target);
    } catch {
      return true;
    }
    if (!entries.length) return true;
    try {
      await stat(join(linkPath, entries[0]));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 세션 전용 cli-home 의 기록 디렉터리를 운영자 홈으로 링크한다(멱등).
   * 이미 있으면 **내용이 보이는지 확인하고**, 끊어져 있으면 다시 만든다 — 예전에는 경로가 존재하기만
   * 하면 성공으로 보고 넘어가서, 한 번 끊어진 링크가 영영 고쳐지지 않았다(그 credential 로 여는 모든
   * 세션의 재개가 실패했다). 링크가 아니라 진짜 디렉터리가 들어 있으면 지우지 않는다 — 운영자의 자료일 수 있다.
   */
  async #linkSessionStore(cli: string, cliHome: string): Promise<void> {
    const sessions = cliSessions(cli);
    const subdir = sessions?.storeSubdir;
    if (!sessions || !subdir) return;
    const env = this.#options.baseEnv ?? process.env;
    const operatorHome = sessions.operatorHome(env);
    const target = join(operatorHome, subdir);
    const linkPath = join(cliHome, subdir);
    await mkdir(target, { recursive: true });
    let existing: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      existing = await lstat(linkPath);
    } catch {
      /* 없음 → 만든다 */
    }
    if (existing) {
      if (await this.#sessionStoreVisible(linkPath, target)) return;
      // 지워도 되는 경우만 지운다: 링크이거나(끊어진 junction 포함), 내용이 없는 디렉터리.
      // 내용이 있는 진짜 디렉터리는 운영자의 자료일 수 있으므로 손대지 않는다.
      const empty = (await readdir(linkPath).catch(() => [] as string[])).length === 0;
      if (!existing.isSymbolicLink() && !empty) {
        log(`[agent-session ${cli}] ${linkPath} is a real directory that does not mirror ${target} — leaving it alone (sessions started elsewhere will not resume here)`);
        return;
      }
      log(`[agent-session ${cli}] session store link was broken (${linkPath} → ${target}); recreating`);
      await rm(linkPath, { recursive: true, force: true });
    }
    // storeSubdir 는 한 단계(claude `projects`, codex `sessions`)일 수도, 중첩(opencode
    // `.local/share/opencode`)일 수도 있다. 부모가 없으면 symlink 가 ENOENT 로 죽고 — 그
    // credential 로 여는 **모든** opencode 세션의 open/new 가 실패했다(rolf 실측).
    await mkdir(dirname(linkPath), { recursive: true });
    await symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  }

  #defaultMcpServers(sessionId: string): AcpMcpServer[] {
    return [{
      type: 'http',
      name: 'awb',
      url: `${this.#config.url.replace(/\/$/, '')}/mcp`,
      headers: [
        { name: 'Authorization', value: `Bearer ${this.#config.apiKey}` },
        { name: 'X-AWB-Client-Type', value: 'agent-session' },
        { name: 'X-AWB-Session-Id', value: sessionId },
      ],
    }, {
      // Screen tools of this host (screenshot, windows, keys, mouse), the same
      // server ticket and chat agents get: a session drives the desktop through one path.
      name: 'host',
      command: resolveSelfCommand().command,
      args: hostMcpArgs(),
      env: [],
    }];
  }

  #parseModes(modes: unknown): { current: string | null; available: Array<{ id: string; name: string; description?: string }> } {
    if (!modes || typeof modes !== 'object') return { current: null, available: [] };
    const m = modes as Record<string, unknown>;
    const current = typeof m.currentModeId === 'string' ? m.currentModeId
      : typeof m.current_mode_id === 'string' ? m.current_mode_id : null;
    const list = Array.isArray(m.availableModes) ? m.availableModes : Array.isArray(m.available_modes) ? m.available_modes : [];
    const available = list
      .filter((entry: any) => entry && typeof entry.id === 'string')
      .map((entry: any) => ({
        id: entry.id as string,
        name: typeof entry.name === 'string' ? entry.name : entry.id,
        description: typeof entry.description === 'string' ? entry.description : undefined,
      }));
    return { current, available };
  }

  #statusOf(live: LiveSession): string {
    if (live.exited || live.closing) return 'idle';
    if (live.pendingPermissions.size > 0) return 'awaiting_permission';
    if (live.pendingElicitations.size > 0) return 'awaiting_input';
    if (live.turn && !live.turn.finished) return 'busy';
    return 'ready';
  }

  /** The same observation goes over every transport. While the final HTTP response
   * is in flight, a heartbeat must not turn its published Ready back into Busy. */
  #reportedState(live: LiveSession): { status: string; state_id: string; state_seq: number; turn_id?: string } {
    return {
      status: live.publishedState?.status ?? this.#statusOf(live),
      state_id: live.nonce,
      state_seq: live.publishedState?.state_seq ?? 0,
      turn_id: live.publishedState?.turn_id,
    };
  }

  #summaryOf(live: LiveSession): SessionSummary {
    const now = new Date().toISOString();
    return { cli: live.cli, session_id: live.sessionId, cwd: live.cwd, title: live.title, created_at: now, updated_at: now, source: 'awb' };
  }

  #stateOf(live: LiveSession): Record<string, unknown> {
    return {
      session_id: live.sessionId,
      cwd: live.cwd,
      title: live.title,
      ...this.#reportedState(live),
      resume_supported: live.loadSupported,
      auth: live.authStatus,
      logins_missing: live.loginsMissing,
      current_mode: live.currentMode,
      available_modes: live.availableModes,
      config_options: live.configOptions,
      available_commands: live.availableCommands,
    };
  }

  // ─── 턴 실행 ──────────────────────────────────────────────────────────

  /**
   * prompt 첨부 이미지의 mime — 미리보기 파이프라인(`local_image`, `image` 이벤트)과 같은
   * 집합만 받는다. SVG 는 화면에 그릴 수 없어(Blob origin 스크립트 실행) 여기서도 받지 않는다.
   */
  #promptImageMime(mime: unknown): string | null {
    if (typeof mime !== 'string') return null;
    const m = mime.trim().toLowerCase();
    if (m === 'image/svg+xml') return null;
    return /^image\/(png|jpe?g|gif|webp|bmp|avif)$/.test(m) ? m : null;
  }

  /**
   * 프롬프트 블록 — 텍스트 + 첨부 이미지. 쓸 수 없는 이미지는 턴을 죽이지 않고 빠진 사실만 남기고,
   * 보낼 것이 하나도 없으면 오류 행을 남기고 null 을 준다.
   */
  #promptContent(
    live: LiveSession,
    turnId: string,
    text: string,
    images: PromptImageInput[] | null | undefined,
    instruction: string,
  ): { blocks: AcpContentBlock[]; validImages: { mimeType: string; data: string }[] } | null {
    const blocks: AcpContentBlock[] = [
      ...(instruction ? [{ type: 'text', text: instruction }] : []),
      { type: 'text', text },
    ];
    const validImages: { mimeType: string; data: string }[] = [];
    let total = 0;
    for (const image of Array.isArray(images) ? images : []) {
      const base64 = typeof image?.base64 === 'string' ? image.base64.replace(/\s+/g, '') : '';
      const mimeType = this.#promptImageMime(image?.mime_type);
      const size = Buffer.byteLength(base64, 'base64');
      const overBudget = total + size > PROMPT_IMAGES_TOTAL_BYTES;
      if (!mimeType || !size || overBudget || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
        // 한 장이 문제여도 턴 전체를 죽이지 않는다 — 무엇이 빠졌는지만 남긴다.
        this.#enqueue(live, [{
          type: 'system',
          payload: {
            text: `Skipped an attached image (${!mimeType ? 'unsupported type' : overBudget ? 'over the 100MB combined limit' : 'invalid data'}) — the text was still sent.`,
            code: 'prompt_image_skipped',
          },
          turn_id: turnId,
        }]);
        continue;
      }
      total += size;
      validImages.push({ mimeType, data: base64 });
      blocks.push({ type: 'image', data: base64, mimeType });
    }
    if (!text.trim() && validImages.length === 0) {
      this.#enqueue(live, [{ type: 'error', payload: { message: 'A prompt needs text or at least one image.', code: 'prompt_empty' }, turn_id: turnId }]);
      return null;
    }
    return { blocks, validImages };
  }

  async #runPrompt(live: LiveSession, prompt: QueuedPrompt): Promise<void> {
    if (live.turn) {
      await this.#promptDuringTurn(live, prompt);
      return;
    }
    const { turnId, text, images, request } = prompt;
    // Native slash commands must remain unwrapped for adapter command dispatch.
    const slashCommand = text.trimStart().startsWith('/');
    // operator 지침의 판이 바뀌었으면(또는 이 프로세스가 아직 받지 못했으면) 이 턴 앞에 한 번 붙인다.
    const operatorNotice = slashCommand ? null : this.#operatorInstructionsNotice(live, request);
    const instruction = slashCommand ? '' : [
      DIRECT_WORK_POLICY,
      live.hasHostAwbMcp && HOST_AWB_MCP_INSTRUCTION,
      sessionWorkflowInstruction(live.workspace),
      operatorNotice?.block,
    ].filter(Boolean).join('\n\n');
    const content = this.#promptContent(live, turnId, text, images, instruction);
    if (!content) return;
    const { blocks, validImages } = content;
    let markEnded!: () => void;
    live.turn = { turnId, startedAt: Date.now(), ended: new Promise((resolve) => { markEnded = resolve; }), request, sawUsage: false };
    const finish = (events: AgentSessionEventInput[], state: AgentSessionStatePatch) => {
      if (live.turn?.turnId === turnId) live.turn.finished = true;
      this.#enqueue(live, events, state);
    };
    this.#clearIdle(live);
    if (!live.title && live.allowPromptTitle) {
      const titleText = text.trim() || (validImages.length ? `${validImages.length} image(s)` : '');
      live.title = titleText.replace(/\s+/g, ' ').slice(0, 80);
      await this.#store.touchAwbSession(live.cli, live.sessionId, { title: live.title }).catch(() => undefined);
    }
    this.#enqueue(live, [{ type: 'turn', payload: { phase: 'started' }, turn_id: turnId }], { status: 'busy', title: live.title, reason: 'turn_started' });
    if (operatorNotice) {
      // 기록을 다시 읽을 때와 같은 모양으로 남긴다 — 화면이 접어서 보여 주고, 펼치면 붙인 글이 보인다.
      const block = splitOperatorInstructionsBlock(operatorNotice.block).block;
      if (block) this.#enqueue(live, [{ type: 'system', payload: operatorInstructionsEventPayload(block), turn_id: turnId }]);
    }
    // 보낸 이미지는 에코로 그린다 — 받은 이미지와 같은 `image` 파이프라인이라 전사·다시열기·
    // 이미지 RPC 가 그대로 동작한다(다시열기는 opencode `file` 파트에서 같은 그림을 복원한다).
    for (const valid of validImages) this.#emitImage(live, { ...valid, uri: '', from: 'user' }, turnId);
    this.#armSilenceWatch(live, turnId);
    this.#armTurnWatch(live, turnId);
    try {
      // 기한 없이 기다린다 — 턴의 끝은 어댑터의 답, 프로세스 종료, 또는 멎은 턴의 취소가 정한다.
      if (live.cli === 'codex') await this.#store.markCodexPrompted(live.sessionId, live.acpSessionId);
      const response = await live.client.prompt(
        { sessionId: live.acpSessionId, prompt: blocks },
        { timeoutMs: 0 },
      ).finally(() => {
        // 어댑터 쪽 턴은 여기서 끝났다 — 남은 출력을 흘려보내는 동안 온 프롬프트는 끼워 넣지 않고 다음 턴으로 보낸다.
        if (live.turn?.turnId === turnId) live.turn.settled = true;
      });
      // 어댑터가 이 턴을 받아 끝냈다 — 붙인 지침을 받은 것으로 찍는다. 턴이 실패했으면 찍지 않아 다음 턴에 다시 붙는다
      // (한 번 더 받는 쪽이 못 받는 쪽보다 낫다).
      operatorNotice?.commit();
      this.#flushBuffers(live, turnId);
      const events: AgentSessionEventInput[] = [];
      const responseUsage = normalizeSessionUsage({
        inputTokens: response?.usage?.inputTokens,
        outputTokens: response?.usage?.outputTokens,
        cachedReadTokens: response?.usage?.cachedReadTokens,
        cacheWriteTokens: (response?.usage as any)?.cacheWriteTokens,
        reasoningTokens: response?.usage?.thoughtTokens,
        totalTokens: response?.usage?.totalTokens,
      });
      if (responseUsage) {
        if (live.turn) live.turn.sawUsage = true;
        events.push({ type: 'usage', payload: usageEventPayload(responseUsage), turn_id: turnId });
      }
      // ACP 어댑터가 사용량을 아예 보고하지 않는 CLI 가 있다(claude-agent-acp). 그때는
      // CLI 자신의 기록에서 읽어 메꾼다 — 그 파일에는 항상 usage 가 남아 있다.
      const fallbackUsage = live.turn?.sawUsage || responseUsage
        ? null
        : await this.#store.readLatestUsage(live.cli, live.sessionId).catch(() => null);
      if (fallbackUsage) {
        events.push({ type: 'usage', payload: usageEventPayload(fallbackUsage), turn_id: turnId });
      }
      events.push({ type: 'turn', payload: { phase: 'finished', stop_reason: response?.stopReason || 'end_turn' }, turn_id: turnId });
      await live.nativeWatcher?.poll();
      await live.usageLimitsWatcher?.poll();
      finish(events, { status: 'ready', last_error: null, reason: 'turn_finished' });
      await this.#store.touchAwbSession(live.cli, live.sessionId).catch(() => undefined);
    } catch (err: any) {
      const stalled = live.turn?.turnId === turnId && live.turn.stalled;
      // 세션을 닫거나(close · restart) 매니저가 내려가며 우리가 끊은 턴이다. 어댑터가 취소로 답하지 못했어도 실패가 아니다 —
      // 오류로 알리면 끊긴 작업이 실패로 보고되고, 이어서 끝낸 결과가 맡긴 operator 에게 가지 않는다.
      const cut = !stalled && (live.closing || (this.#shutdownReason !== null && live.exited));
      await live.nativeWatcher?.poll();
      await live.usageLimitsWatcher?.poll();
      this.#flushBuffers(live, turnId);
      if (cut) {
        log(`[agent-session ${live.cli} ${live.sessionId.slice(0, 8)}] turn ${turnId.slice(0, 8)} cut by stopping the session (${err?.code ?? 'no answer to the cancel'})`);
        finish([{ type: 'turn', payload: { phase: 'finished', stop_reason: 'cancelled' }, turn_id: turnId }],
          { status: live.exited ? 'idle' : 'ready', last_error: null, reason: 'turn_finished' });
        return;
      }
      const native = err?.code === 'acp_remote_error'
        ? await this.#store.readTurnFailure(live.cli, live.sessionId, live.turn?.startedAt ?? Date.now()).catch(() => null)
        : null;
      const message = stalled
        ? `The turn made no progress for ${formatSpan(this.#options.turnStallMs)} and ${live.cli} did not stop when cancelled — `
          + 'AWB stopped the agent process. The next prompt resumes the session.'
        : redactSecrets(describeSessionFailure(err instanceof Error ? err : { message: String(err) }, native));
      finish([
        { type: 'error', payload: { message, code: stalled ? 'turn_stalled' : err?.code ?? undefined }, turn_id: turnId },
        { type: 'turn', payload: { phase: 'finished', stop_reason: 'error' }, turn_id: turnId },
      ], { status: live.exited ? 'idle' : 'error', last_error: message, reason: 'turn_failed' });
    } finally {
      markEnded();
      this.#clearSilenceWatch(live);
      this.#clearTurnWatch(live);
      // Keep the next prompt queued until the final delivery drains. Status is
      // published when that batch starts, so heartbeat/history agree with it
      // even while its HTTP acknowledgement is still in flight.
      await live.postChain;
      const rotated = !live.closing && !live.exited && await live.claudeSessionChanged?.();
      live.turn = null;
      this.#touch(live);
      if (rotated && request && !live.closing && !live.exited) {
        const queued = live.queuedPrompts.splice(0);
        // Resume the addressed transcript before releasing any queued input.
        // Other callers share #opening. A separate connection to the new ID keeps its own turn.
        if (queued.length === 0) {
          await this.#ensureLive(live.cli, live.sessionId, live.cwd, live.title, request);
        } else {
          for (const prompt of queued) {
            await this.#dispatchDeferredPrompt(live, prompt, request);
          }
        }
      } else {
        const next = live.queuedPrompts.shift();
        if (next && !live.closing && !live.exited) await this.#runPrompt(live, next);
      }
    }
  }

  /**
   * 이 턴 앞에 붙일 operator 지침 블록(operator-instructions.ts). 요청이 지침을 싣고 왔고 프로세스가 받은 판과 다르면
   * 전문을, 시스템 지침으로 넣고 뜬 뒤 첫 턴이면 한 줄 표시를, 서버가 "operator 가 아니다"(`null`)라고 했는데 받은
   * 판이 있으면 해제를 붙인다. 요청에 필드가 없으면(매니저가 스스로 만든 프롬프트 · 구버전 서버) 판을 건드리지 않는다.
   */
  #operatorInstructionsNotice(live: LiveSession, request: AgentSessionRequest | undefined): { kind: OperatorInstructionsNotice; version: string | null; block: string; commit: () => void } | null {
    const wanted = parseOperatorInstructions(request?.operator_instructions);
    if (wanted === null) {
      if (!live.operatorInstructionsVersion) return null;
      return {
        kind: 'released', version: null, block: composeOperatorInstructionsBlock('released'),
        commit: () => { live.operatorInstructionsVersion = null; live.operatorInstructionsApplied = false; },
      };
    }
    if (wanted && wanted.version !== live.operatorInstructionsVersion) {
      const kind = live.operatorInstructionsVersion ? 'changed' : 'initial';
      return {
        kind, version: wanted.version, block: composeOperatorInstructionsBlock(kind, wanted),
        commit: () => { live.operatorInstructionsVersion = wanted.version; live.operatorInstructionsApplied = false; },
      };
    }
    if (live.operatorInstructionsApplied && live.operatorInstructionsVersion) {
      const version = live.operatorInstructionsVersion;
      return {
        kind: 'applied', version, block: composeOperatorInstructionsBlock('applied', { version, text: '' }),
        commit: () => { live.operatorInstructionsApplied = false; },
      };
    }
    return null;
  }

  async #dispatchDeferredPrompt(live: LiveSession, prompt: QueuedPrompt, fallback?: AgentSessionRequest): Promise<void> {
    const request = prompt.request ?? fallback;
    if (request) {
      await this.handle({ ...request, op: 'prompt', turn_id: prompt.turnId, text: prompt.text, images: prompt.images });
    } else {
      await this.#runPrompt(live, prompt);
    }
  }

  /**
   * 턴 중에 온 프롬프트 — Claude Code/Codex 데스크탑처럼 진행 중인 턴에 바로 넣는다(`_session/steering`).
   * 에이전트는 다음 틈(도구 호출 사이, 또는 지금 생성을 끊고)에 읽고 **같은 턴 안에서** 답한다 — 그 출력은
   * 진행 중인 턴의 이벤트로 흐른다. 대기 중인 권한·질문이 있으면 그 결정 뒤에 넣는다.
   * 끼워 넣을 수 없을 때(어댑터가 steering 을 광고하지 않음, slash command, 사용자가 멈춘 턴, 어댑터의 턴이 이미 끝나
   * 남은 출력만 흘려보내는 중)는 이 매니저가 들고 있다가 턴이 끝나는 즉시 새 턴으로 보낸다 — 화면이
   * 붙잡아 두지 않으므로 무엇이 어디서 기다리는지 전사에 남긴다.
   */
  async #promptDuringTurn(live: LiveSession, prompt: QueuedPrompt): Promise<void> {
    const { turnId, text, images } = prompt;
    const turn = live.turn;
    if (!turn || turn.settled) {
      live.queuedPrompts.push(prompt);
      return;
    }
    // 멈추는 턴에 끼워 넣으면 그 턴과 함께 버려진다.
    if (turn.stopping) {
      this.#queuePrompt(live, prompt, 'The current turn is being stopped — this message goes in as soon as it ends.');
      return;
    }
    if (!live.steeringSupported) {
      this.#queuePrompt(live, prompt, `${live.cli} cannot take a message in the middle of a turn — this message goes in as soon as the current turn ends.`);
      return;
    }
    // slash command 는 어댑터가 새 프롬프트로 받을 때만 명령으로 실행한다 — 턴에 끼워 넣으면 그냥 글자다.
    if (text.trimStart().startsWith('/')) {
      this.#queuePrompt(live, prompt, 'A slash command runs as its own turn — this message goes in as soon as the current turn ends.');
      return;
    }
    // 에이전트는 결정이 날 때까지 아무것도 읽지 못한다. 어댑터에 맡기면 멈출 때 그 턴과 함께 버린다(claude 실측).
    if (this.#hasOpenRequests(live)) {
      this.#queuePrompt(live, { ...prompt, awaitsDecision: true }, 'The agent is waiting for a decision — this message goes in as soon as that is settled.');
      return;
    }
    if (live.claudeSessionChanged && await live.claudeSessionChanged()) {
      if (live.turn) this.#queuePrompt(live, prompt, 'Claude switched conversations during this turn — this message goes in as soon as the turn ends.');
      else {
        const key = this.#key(live.cli, live.sessionId);
        const current = this.#live.get(key);
        if (this.#opening.has(key) || (current && !current.closing && !current.exited)) {
          await this.#dispatchDeferredPrompt(current ?? live, prompt);
        }
      }
      return;
    }
    const content = this.#promptContent(live, turnId, text, images, '');
    if (!content) return;
    let outcome: string | undefined;
    try {
      const response = await live.client.steer(
        { sessionId: live.acpSessionId, prompt: content.blocks, _meta: { steering: { idleBehavior: 'promptRequired' } } },
        { timeoutMs: this.#options.requestTimeoutMs },
      );
      outcome = response?.outcome;
    } catch (err: any) {
      const message = redactSecrets(err?.message ?? String(err));
      this.#enqueue(live, [{ type: 'error', payload: { message: `Could not hand the message to the running turn: ${message}`, code: 'steer_failed' }, turn_id: turnId }]);
      return;
    }
    if (outcome === 'promptRequired') {
      // 보내는 사이 턴이 끝났다(claude) — 어댑터가 돌려준 것을 새 턴으로 보낸다.
      if (live.turn) live.queuedPrompts.push(prompt);
      else if (!live.closing && !live.exited) await this.#dispatchDeferredPrompt(live, prompt);
      return;
    }
    if (outcome !== 'injected' && outcome !== 'startedNewTurn') {
      this.#enqueue(live, [{
        type: 'error',
        payload: { message: `${live.cli} did not take the message into the running turn (${outcome || 'no outcome'}). Send it again once the turn ends.`, code: 'steer_failed' },
        turn_id: turnId,
      }]);
      return;
    }
    for (const valid of content.validImages) this.#emitImage(live, { ...valid, uri: '', from: 'user' }, turnId);
    if (outcome === 'startedNewTurn') {
      // codex 는 promptRequired 를 모른다 — 턴이 끝난 바로 그 틈이면 어댑터가 따로 새 턴을 연다.
      this.#enqueue(live, [{
        type: 'system',
        payload: {
          text: `The running turn ended just as this message arrived, so ${live.cli} started a separate turn for it. `
            + 'Its output still streams here, but AWB cannot tell when that turn finishes.',
          code: 'steer_new_turn',
        },
        turn_id: turnId,
      }]);
    }
  }

  #queuePrompt(live: LiveSession, prompt: QueuedPrompt, text: string): void {
    live.queuedPrompts.push(prompt);
    this.#enqueue(live, [{ type: 'system', payload: { text, code: 'prompt_queued' }, turn_id: prompt.turnId }]);
  }

  #hasOpenRequests(live: LiveSession): boolean {
    return live.pendingPermissions.size > 0 || live.pendingElicitations.size > 0;
  }

  /** 결정을 기다리던 입력을 도는 턴에 넣는다. 그 턴이 끝났거나 멈추는 중이면 줄에 그대로 두어 새 턴으로 가게 한다. */
  #releasePrompts(live: LiveSession): void {
    if (!live.turn || live.turn.settled || live.turn.stopping || this.#hasOpenRequests(live)) return;
    const released = live.queuedPrompts.filter((prompt) => prompt.awaitsDecision);
    if (!released.length) return;
    live.queuedPrompts = live.queuedPrompts.filter((prompt) => !prompt.awaitsDecision);
    void (async () => {
      for (const prompt of released) await this.#promptDuringTurn(live, { ...prompt, awaitsDecision: undefined });
    })().catch((err) => log(`[agent-session ${live.cli} ${live.sessionId.slice(0, 8)}] held message failed: ${redactSecrets(err?.message ?? String(err))}`));
  }

  /**
   * 조용한 턴 감시. 턴이 시작될 때 걸고, 이벤트가 하나라도 나오면(#onEvent) 끈다 —
   * 즉 경고는 "이 턴은 처음부터 끝까지 아무 말이 없었다" 일 때만 한 번 나간다.
   * 턴을 죽이지는 않는다: 느린 것과 멎은 것을 여기서 구분할 수 없고, 멀쩡한 턴을
   * 끊는 쪽이 더 나쁘다. 사용자가 Stop 을 누를 수 있게 사실만 알린다.
   */
  #armSilenceWatch(live: LiveSession, turnId: string): void {
    this.#clearSilenceWatch(live);
    const waitMs = this.#options.silenceWarnMs;
    if (waitMs <= 0) return;
    live.silenceTimer = setTimeout(() => {
      live.silenceTimer = null;
      if (live.turn?.turnId !== turnId) return;
      const seconds = Math.round(waitMs / 1000);
      this.#enqueue(live, [{
        type: 'system',
        payload: {
          text: `${live.cli} has sent nothing for ${seconds}s — no output, no tool call, no error. `
            + 'It is most likely retrying an upstream failure in silence (a rate limit or an unusable model '
            + `does this). AWB cancels a turn only after ${formatSpan(this.#options.turnStallMs)} without any sign of progress, `
            + 'so stop it and try another model if nothing follows.',
          code: 'turn_silent',
        },
        turn_id: turnId,
      }]);
    }, waitMs);
    live.silenceTimer.unref?.();
  }

  #clearSilenceWatch(live: LiveSession): void {
    if (live.silenceTimer) {
      clearTimeout(live.silenceTimer);
      live.silenceTimer = null;
    }
  }

  /**
   * 턴 진행 확인. **타이머 만료는 CHECK 이고 KILL 이 아니다**(session-progress.ts) — 오래 걸린다는 것은
   * 증거가 아니다. 확인할 때마다 idle 회수와 같은 3-신호 gate 를 돌리고(신호 1 은 어댑터 출력만),
   * 하나라도 신선하면 다시 건다. 사용자 결정을 기다리는 동안(권한·질문 — 자기 기한이 따로 있다)과
   * 판정을 못 한 경우에도 멈추지 않는다.
   */
  #armTurnWatch(live: LiveSession, turnId: string): void {
    this.#clearTurnWatch(live);
    const windowMs = this.#options.turnStallMs;
    if (windowMs <= 0) return;
    live.turnWatchTimer = setTimeout(() => {
      live.turnWatchTimer = null;
      void this.#checkTurnProgress(live, turnId);
    }, Math.min(windowMs, TURN_CHECK_EVERY_MS));
    live.turnWatchTimer.unref?.();
  }

  #clearTurnWatch(live: LiveSession): void {
    if (live.turnWatchTimer) {
      clearTimeout(live.turnWatchTimer);
      live.turnWatchTimer = null;
    }
  }

  async #checkTurnProgress(live: LiveSession, turnId: string): Promise<void> {
    const current = () => live.turn?.turnId === turnId && !live.turn.settled && !live.turn.stopping && !live.closing && !live.exited;
    if (!current()) return;
    const turn = live.turn!;
    const windowMs = this.#options.turnStallMs;
    if (this.#hasOpenRequests(live)) {
      this.#armTurnWatch(live, turnId);
      return;
    }
    const pid = live.client.process?.pid ?? null;
    let progress: ProgressCheckResult | null = null;
    if (pid) {
      try {
        progress = await checkSessionProgress(
          { pid, cliHomeDir: live.cliHome, cwd: live.cwd, freshMs: windowMs },
          Math.max(live.lastAdapterOutputAtMs ?? 0, turn.startedAt),
        );
      } catch (err: any) {
        log(`[agent-session] turn progress check failed ${live.cli}/${live.sessionId.slice(0, 8)}: ${err?.message ?? err} — keeping the turn`);
      }
    }
    if (!current()) return;
    if (!progress || progress.alive) {
      const age = Date.now() - turn.startedAt;
      if (progress && age >= windowMs) {
        log(`[agent-session] turn ${turnId.slice(0, 8)} of ${live.cli}/${live.sessionId.slice(0, 8)} has run ${formatSpan(age)} and is still progressing (${progress.reasons.join('; ')})`);
      }
      this.#armTurnWatch(live, turnId);
      return;
    }
    this.#stopStalledTurn(live, turnId, windowMs);
  }

  /**
   * 창 내내 진행 증거가 없었다 — 기다리기만 그만두지 않고 **실제로 턴을 멈춘다**. 먼저 `session/cancel`
   * (어댑터가 답하면 평범한 cancelled 턴으로 끝난다), 유예 안에 답이 없으면 어댑터가 멎은 것이므로 프로세스를
   * 내린다(다음 프롬프트가 `--resume` 으로 다시 연다). 매니저가 끝났다고 말하는데 CLI 는 계속 도는 상태를
   * 남기지 않기 위해서다.
   */
  #stopStalledTurn(live: LiveSession, turnId: string, windowMs: number): void {
    if (!live.turn || live.turn.turnId !== turnId) return;
    live.turn.stalled = true;
    log(`[agent-session ${live.cli} ${live.sessionId.slice(0, 8)}] turn ${turnId.slice(0, 8)} made no progress for ${formatSpan(windowMs)} — cancelling`);
    this.#enqueue(live, [{
      type: 'system',
      payload: {
        text: `No progress for ${formatSpan(windowMs)} — no output from ${live.cli}, no background task, no cli-home activity. Cancelling the turn.`,
        code: 'turn_stalled',
      },
      turn_id: turnId,
    }]);
    void live.client.cancel(live.acpSessionId).catch(() => undefined);
    live.turnWatchTimer = setTimeout(() => {
      live.turnWatchTimer = null;
      if (live.turn?.turnId !== turnId || live.turn.settled || live.closing || live.exited) return;
      void this.#closeLive(live.cli, live.sessionId, 'idle', 'stalled');
    }, Math.min(TURN_CANCEL_GRACE_MS, windowMs));
    live.turnWatchTimer.unref?.();
  }

  /**
   * 사용자가 멈춤을 눌렀다. 취소를 알리고 열려 있는 권한 요청과 질문에 모두 취소로 답한다 — ACP 가 취소한 쪽에 정한 일이고,
   * 그대로 두면 카드가 끝난 턴의 답을 계속 기다린다. 도는 턴의 끝은 어댑터의 답이 정하고(곧 `ready`), 유예 안에 답이
   * 없으면 프로세스를 내린다.
   *
   * 비동기 질문(`asyncQuestions`)은 남긴다. 턴을 막지 않고, 답하면 새 턴으로 간다.
   */
  #stopTurn(live: LiveSession): void {
    const turn = live.turn;
    void live.client.cancel(live.acpSessionId).catch(() => undefined);
    // 다시 눌러도 유예를 늘리지 않는다.
    if (turn && !turn.settled && !turn.stopping) {
      turn.stopping = true;
      this.#clearTurnWatch(live);
      live.turnWatchTimer = setTimeout(() => {
        live.turnWatchTimer = null;
        if (live.turn !== turn || turn.settled || live.closing || live.exited) return;
        void this.#closeUnstoppedTurn(live, turn.request);
      }, this.#options.stopTurnGraceMs);
      live.turnWatchTimer.unref?.();
    }
    this.#cancelOpenRequests(live, 'stop', 'stop');
  }

  /** 어댑터가 멈춤에 답하지 않았다 — 프로세스를 내리고, 턴이 끝나기를 기다리던 입력은 다시 연 세션으로 보낸다. */
  async #closeUnstoppedTurn(live: LiveSession, request: AgentSessionRequest | undefined): Promise<void> {
    log(`[agent-session ${live.cli} ${live.sessionId.slice(0, 8)}] the turn did not end within ${formatSpan(this.#options.stopTurnGraceMs)} of Stop — stopping the process`);
    // 세션을 다시 열 요청이 없는 것(비동기 질문의 답)은 줄에 남겨, 프로세스와 함께 사라졌다고 알린다.
    const held = live.queuedPrompts.filter((prompt) => prompt.request ?? request);
    live.queuedPrompts = live.queuedPrompts.filter((prompt) => !held.includes(prompt));
    await this.#closeLive(live.cli, live.sessionId, 'idle', 'stop_unanswered');
    for (const prompt of held) await this.#dispatchDeferredPrompt(live, prompt, request);
  }

  // ─── ACP 스트림 → 서버 ───────────────────────────────────────────────

  #onEvent(live: LiveSession, event: RuntimeEvent): void {
    live.lastAdapterOutputAtMs = Date.now();
    // Metadata is live control state even during session/load replay, or before
    // session/new has returned an id. Publish it with the opening snapshot.
    if (event.type === 'diagnostic' && event.method === 'session/update') {
      const data = (event.data ?? {}) as Record<string, unknown>;
      const update = data.sessionUpdate ?? data.session_update;
      if (update === 'session_info_update') {
        const title = typeof data.title === 'string' ? data.title.trim().slice(0, 200) : '';
        if (title && !isDirectWorkPolicyTitle(title) && title !== live.title) {
          live.title = title;
          if (!live.loading && live.sessionId) {
            this.#enqueue(live, [], { title, reason: 'title' });
            void this.#store.touchAwbSession(live.cli, live.sessionId, { title }).catch(() => undefined);
          }
        }
        return;
      }
      if (update === 'available_commands_update') {
        live.availableCommands = parseCommands(data.availableCommands ?? data.available_commands);
        if (!live.loading) this.#enqueue(live, [], { available_commands: live.availableCommands, reason: 'commands' });
        return;
      }
    }
    if (live.loading) return; // session/load 재생분 — history 가 이미 UI 에 있다
    // 무엇이든 하나 왔으면 이 턴은 조용하지 않다.
    this.#clearSilenceWatch(live);
    const turnId = live.turn?.turnId;
    switch (event.type) {
      case 'message_delta':
        // codex-acp sends asynchronous notices and question echoes as text
        // with the native call ID. Don't concatenate them with nearby replies.
        if (live.cli === 'codex' && event.messageId?.startsWith('call_')) {
          this.#flushBuffers(live, turnId);
          this.#enqueue(live, [{ type: 'text', payload: { text: event.text, message_id: event.messageId }, turn_id: turnId }]);
          return;
        }
        live.textBuffer += event.text;
        this.#scheduleFlush(live);
        return;
      case 'image_block': {
        // 바이트는 이벤트에 싣지 않는다 — base64 는 1.33배로 불어나 스크린샷 한 장이
        // payload 상한을 넘기고, 그러면 `{truncated:true}` 가 되어 이미지가 조용히
        // 사라진다. 디스크에 두고 작은 참조만 보낸다(`image` RPC 로 바이트를 받는다).
        //
        // 텍스트 버퍼를 먼저 비운다 — 이미지는 대화 흐름의 한 자리를 차지하므로,
        // 앞서 흐르던 문장 뒤에 와야 순서가 맞는다.
        this.#flushBuffers(live, turnId);
        this.#emitImage(live, event, turnId);
        return;
      }
      case 'reasoning_delta':
        live.reasoningBuffer += event.text;
        this.#scheduleFlush(live);
        return;
      case 'tool_started':
      case 'child_started': {
        // Codex delivers the completed read both via ACP and in its rollout.
        const imageView = live.cli === 'codex' && event.type === 'tool_started' && /^view[ _]image(?: |$)/i.test(event.title);
        if (imageView && event.toolCallId) {
          if (live.imageViewIds.has(event.toolCallId)) return;
          live.imageViewIds.add(event.toolCallId);
          if (live.imageViewIds.size > 4096) live.imageViewIds.delete(live.imageViewIds.values().next().value!);
        }
        const startupServer = event.type === 'tool_started' ? mcpStartupServerOf(event.toolCallId) : null;
        if (startupServer !== null) {
          // codex-acp 는 MCP 서버 연결을 `mcp_startup.<server>` 라는 한 번짜리 tool_call 로 알린다
          // (update 가 따라오지 않는다). 에이전트가 한 일이 아니라 세션이 열리는 과정이므로 카드로
          // 띄우지 않는다 — 성공은 조용히 버리고, 실패만 "툴을 못 쓴다" 는 사실이라 system 으로 남긴다.
          if (event.type === 'tool_started' && event.status === 'failed' && !live.missingMcp.has(startupServer)) {
            this.#flushBuffers(live, turnId);
            this.#enqueue(live, [{
              type: 'system',
              payload: { text: `MCP server "${startupServer}" did not connect — its tools are unavailable in this session.` },
              turn_id: turnId,
            }]);
          }
          return;
        }
        this.#flushBuffers(live, turnId);
        const id = event.type === 'tool_started' ? event.toolCallId : event.childRunId;
        // 초기 status 를 그대로 싣는다 — codex-acp 의 `mcp_startup.<server>` 처럼 update 없이 한 번에
        // failed/completed 로 오는 호출이 있어, 없으면 화면이 영원히 "running" 으로 남는다.
        const status = event.type === 'tool_started' && event.status ? event.status : undefined;
        this.#enqueue(live, [{
          type: 'tool_call',
          payload: { tool_call_id: id, title: event.title, kind: event.kind, input: boundedValue(event.input),
            ...(imageView ? { image_source: 'rollout' } : {}),
            delegated: event.type === 'child_started' || undefined, ...(status ? { status } : {}) },
          turn_id: turnId,
        }]);
        return;
      }
      case 'tool_updated':
      case 'tool_completed':
        this.#flushBuffers(live, turnId);
        this.#enqueue(live, [{
          type: 'tool_update',
          payload: { tool_call_id: event.toolCallId, status: event.status ?? (event.type === 'tool_completed' ? 'completed' : 'in_progress'), output: boundedValue(event.output) },
          turn_id: turnId,
        }]);
        // tool 결과 이미지(PNG 를 Read 한 경우 등)는 그 tool 카드 바로 뒤에 그린다. 예전에는 버려지고
        // 모델용 주석(`[Image: original …]`)만 남았다.
        for (const image of event.images ?? []) this.#emitImage(live, image, turnId, event.toolCallId);
        return;
      case 'child_finished':
        this.#flushBuffers(live, turnId);
        this.#enqueue(live, [{ type: 'tool_update', payload: { tool_call_id: event.childRunId, status: event.status, output: boundedValue(event.output) }, turn_id: turnId }]);
        return;
      case 'usage': {
        // 어댑터가 준 값도 공용 계약으로 접는다 — CLI 별로 뜻이 다른 숫자가 그대로
        // 화면에 나가면 "어떤 CLI 는 잘 나오고 어떤 건 이상하다"가 된다.
        const usage = normalizeSessionUsage({
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          cachedReadTokens: event.cachedReadTokens,
          cacheWriteTokens: (event as any).cacheWriteTokens,
          reasoningTokens: event.thoughtTokens,
          totalTokens: event.totalTokens,
        });
        if (!usage) return;
        if (live.turn) live.turn.sawUsage = true;
        this.#enqueue(live, [{ type: 'usage', payload: usageEventPayload(usage), turn_id: turnId }]);
        return;
      }
      case 'diagnostic': {
        const data = (event.data ?? {}) as Record<string, unknown>;
        const kind = String(data.sessionUpdate ?? data.session_update ?? '');
        if (event.method === 'session/update') {
          switch (kind) {
            case 'current_mode_update': {
              const modeId = String(data.currentModeId ?? data.current_mode_id ?? '');
              if (modeId) {
                live.currentMode = modeId;
                this.#enqueue(live, [], { current_mode: modeId, reason: 'mode' });
              }
              return;
            }
            case 'config_option_update':
              live.configOptions = parseConfigOptions(data.configOptions ?? data.config_options);
              this.#enqueue(live, [], { config_options: live.configOptions, reason: 'config_option' });
              return;
            case 'plan':
            case 'plan_update': {
              const entries = parsePlanEntries(kind === 'plan' ? data.entries : (data.plan as any)?.entries ?? data.entries);
              if (entries) {
                this.#flushBuffers(live, turnId);
                this.#enqueue(live, [{ type: 'plan', payload: { entries }, turn_id: turnId }]);
              }
              return;
            }
            case 'plan_removed':
              return;
            default:
              break;
          }
        }
        if (event.method === 'elicitation/complete') {
          // URL 방식 elicitation 이 끝났다는 어댑터의 알림 — 카드를 '완료' 로 닫는다.
          const elicitationId = String(data.elicitationId ?? data.elicitation_id ?? '');
          if (elicitationId) {
            this.#enqueue(live, [{ type: 'elicitation_decision', payload: { elicitation_id: elicitationId, action: 'accept', decided_by: 'agent' }, turn_id: turnId }]);
          }
          return;
        }
        log(`[agent-session ${live.cli} ${live.sessionId.slice(0, 8)}] diagnostic ${event.method}${kind ? ` (${kind})` : ''}`);
        return;
      }
      default:
        return;
    }
  }

  /** 멈추는 중인 턴에 새로 온 요청은 묻지 않고 취소로 답한다 — 사용자가 이미 버린 턴이다. */
  #isStopping(live: LiveSession): boolean {
    return !!live.turn?.stopping && !live.turn.settled;
  }

  async #onPermission(live: LiveSession, permission: AcpPermissionRequest, withdrawn: AbortSignal): Promise<AcpPermissionOutcome> {
    if (live.loading || this.#isStopping(live)) return { outcome: 'cancelled' };
    const turnId = live.turn?.turnId;
    this.#flushBuffers(live, turnId);
    const requestId = randomUUID();
    const options = (permission.options ?? []).map((o) => ({ option_id: o.optionId, name: o.name, kind: o.kind }));
    const meta = (permission._meta?.permission ?? null) as Record<string, unknown> | null;
    const title = permission.title || permission.toolCall?.title || (typeof meta?.title === 'string' ? meta.title : '');
    const description = permission.description || (typeof meta?.description === 'string' ? meta.description : '');
    const [requestEvent] = this.#enqueue(live, [{
      type: 'permission_request',
      payload: {
        request_id: requestId,
        tool_call_id: permission.toolCall?.toolCallId ?? permission.subject?.toolCallId ?? '',
        title,
        ...(description ? { description } : {}),
        kind: permission.toolCall?.kind ?? '',
        options,
        raw_input: boundedValue((permission.toolCall as any)?.rawInput ?? (permission.toolCall as any)?.raw_input),
      },
      turn_id: turnId,
    }], { status: 'awaiting_permission', reason: 'permission' });
    return new Promise<AcpPermissionOutcome>((resolve) => {
      const cancel = (decidedBy: DecidedBy, reason: string) => () => this.#decide(live, reason, this.#settlePermission(live, requestId, { outcome: 'cancelled' }, decidedBy));
      const timer = setTimeout(cancel('timeout', 'permission_timeout'), this.#options.permissionTimeoutMs);
      timer.unref?.();
      live.pendingPermissions.set(requestId, { resolve, timer, event: requestEvent });
      withdrawn.addEventListener('abort', cancel('agent', 'permission_withdrawn'), { once: true });
    });
  }

  /** 권한 요청 하나를 답으로 풀고, 카드를 닫을 결정 행을 돌려준다. 이미 끝난 요청이면 null. */
  #settlePermission(live: LiveSession, requestId: string, outcome: AcpPermissionOutcome, decidedBy: DecidedBy): AgentSessionEventInput | null {
    const pending = live.pendingPermissions.get(requestId);
    if (!pending) return null;
    clearTimeout(pending.timer);
    live.pendingPermissions.delete(requestId);
    pending.resolve(outcome);
    return {
      type: 'permission_decision',
      payload: { request_id: requestId, outcome: outcome.outcome, option_id: outcome.outcome === 'selected' ? outcome.optionId : null, decided_by: decidedBy },
      turn_id: live.turn?.turnId,
    };
  }

  /** 질문 하나를 답으로 풀고, 카드를 닫을 결정 행을 돌려준다. 이미 끝난 질문이면 null. */
  #settleElicitation(live: LiveSession, elicitationId: string, outcome: AcpElicitationOutcome, decidedBy: DecidedBy): AgentSessionEventInput | null {
    const pending = live.pendingElicitations.get(elicitationId);
    if (!pending) return null;
    clearTimeout(pending.timer);
    live.pendingElicitations.delete(elicitationId);
    pending.resolve(outcome);
    return {
      type: 'elicitation_decision',
      payload: {
        elicitation_id: elicitationId, action: outcome.action,
        ...(outcome.action === 'accept' ? { content: boundedValue(outcome.content ?? {}) } : {}), decided_by: decidedBy,
      },
      turn_id: live.turn?.turnId,
    };
  }

  /**
   * 결정 행을 그 뒤의 상태와 함께 보낸다. 상태는 남은 요청과 턴에서 다시 읽는다 — 결정이 늘 도는 턴의 것은 아니다(백그라운드
   * 서브에이전트의 요청은 턴이 끝난 뒤에도 남는다). 예전엔 무조건 `busy` 로 적어서, 턴이 없는 세션이 끝낼 턴도 없이
   * "작업 중" 에 묶이고 그 뒤에 보낸 메시지가 전달되지 않았다.
   */
  #decide(live: LiveSession, reason: string, event: AgentSessionEventInput | null): void {
    if (!event) return;
    this.#enqueue(live, [event], { status: this.#statusOf(live), reason });
    this.#releasePrompts(live);
  }

  /**
   * 열려 있는 권한 요청과 질문을 모두 취소로 푼다. 결정 행을 같이 중계해야 화면의 카드가 "대기 중" 으로 남지 않는다.
   * `reason` 이 없으면(프로세스 종료·close·credential 재오픈) 상태는 부르는 쪽이 따로 보낸다.
   */
  #cancelOpenRequests(live: LiveSession, decidedBy: DecidedBy, reason?: string): void {
    const events = [
      ...[...live.pendingPermissions.keys()].map((id) => this.#settlePermission(live, id, { outcome: 'cancelled' }, decidedBy)),
      ...[...live.pendingElicitations.keys()].map((id) => this.#settleElicitation(live, id, { action: 'cancel' }, decidedBy)),
    ].filter((event): event is AgentSessionEventInput => event !== null);
    if (events.length) this.#enqueue(live, events, reason ? { status: this.#statusOf(live), reason } : undefined);
  }

  /**
   * 어댑터의 `elicitation/create` — 에이전트가 사용자에게 구조화된 입력을 요청한다(claude 의
   * AskUserQuestion, codex 의 질문 등). form 은 JSON Schema 를 그대로 카드로 넘기고 답이 올 때까지
   * 요청을 연다. url 은 링크 카드만 남기고 바로 accept 한다(완료는 `elicitation/complete` 로 온다).
   */
  async #onElicitation(live: LiveSession, request: AcpElicitationRequest, withdrawn: AbortSignal): Promise<AcpElicitationOutcome> {
    if (live.loading || this.#isStopping(live)) return { action: 'cancel' };
    if (live.nativeWatcher?.ownsElicitation?.(request)) return { action: 'cancel' };
    const turnId = live.turn?.turnId;
    this.#flushBuffers(live, turnId);
    const mode = request.mode === 'url' ? 'url' : 'form';
    const nativeId = request.elicitationId ?? request.requestId ?? request.toolCallId;
    const requestKey = nativeId == null || nativeId === '' ? '' : createHash('sha256').update(JSON.stringify([
      turnId, nativeId, mode, request.toolCallId, request.message, request.requestedSchema, request.url,
    ])).digest('hex');
    if (requestKey) {
      const existing = live.elicitationResults.get(requestKey);
      if (existing) return this.#awaitElicitation(live, existing, requestKey, withdrawn);
    }
    const elicitationId = (mode === 'url' && typeof request.elicitationId === 'string' && request.elicitationId) ? request.elicitationId : randomUUID();
    const payload: Record<string, unknown> = {
      elicitation_id: elicitationId,
      mode,
      message: typeof request.message === 'string' ? request.message.slice(0, 8_000) : '',
      tool_call_id: typeof request.toolCallId === 'string' ? request.toolCallId : '',
    };
    if (mode === 'form') payload.schema = boundedValue(request.requestedSchema ?? {});
    if (mode === 'url') payload.url = typeof request.url === 'string' ? request.url.slice(0, 2_048) : '';
    if (mode === 'url') {
      this.#enqueue(live, [{ type: 'elicitation_request', payload, turn_id: turnId }]);
      return { action: 'accept' };
    }
    const [requestEvent] = this.#enqueue(live, [{ type: 'elicitation_request', payload, turn_id: turnId }], { status: 'awaiting_input', reason: 'elicitation' });
    const result = new Promise<AcpElicitationOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.#decide(live, 'elicitation_timeout', this.#settleElicitation(live, elicitationId, { action: 'cancel' }, 'timeout'));
      }, this.#options.permissionTimeoutMs);
      timer.unref?.();
      live.pendingElicitations.set(elicitationId, { resolve, timer, event: requestEvent, waiting: 0 });
    });
    const form = { elicitationId, result };
    if (requestKey) {
      if (live.elicitationResults.size >= 256) live.elicitationResults.delete(live.elicitationResults.keys().next().value!);
      live.elicitationResults.set(requestKey, form);
    }
    return this.#awaitElicitation(live, form, requestKey, withdrawn);
  }

  /**
   * 요청 하나가 폼의 답을 기다린다. 어댑터가 그 요청을 거두면 그 요청에만 취소로 답하고, 폼을 기다리는 요청이 더 없을 때
   * 카드를 닫는다. 거둔 질문을 다시 보내면 새로 묻게 그 답은 남기지 않는다.
   */
  #awaitElicitation(
    live: LiveSession,
    { elicitationId, result }: { elicitationId: string; result: Promise<AcpElicitationOutcome> },
    requestKey: string,
    withdrawn: AbortSignal,
  ): Promise<AcpElicitationOutcome> {
    const pending = live.pendingElicitations.get(elicitationId);
    if (!pending) return result;
    pending.waiting += 1;
    return new Promise((resolve) => {
      void result.then(resolve);
      withdrawn.addEventListener('abort', () => {
        resolve({ action: 'cancel' });
        pending.waiting -= 1;
        if (pending.waiting > 0 || live.pendingElicitations.get(elicitationId) !== pending) return;
        live.elicitationResults.delete(requestKey);
        this.#decide(live, 'elicitation_withdrawn', this.#settleElicitation(live, elicitationId, { action: 'cancel' }, 'agent'));
      }, { once: true });
    });
  }

  #resolveElicitation(cli: string, sessionId: string, elicitationId: string, action: 'accept' | 'decline' | 'cancel', content: Record<string, unknown> | null): void {
    const live = this.#live.get(this.#key(cli, sessionId));
    if (!live) return;
    const asyncQuestion = live.asyncQuestions.get(elicitationId);
    if (asyncQuestion) {
      clearTimeout(asyncQuestion.timer);
      live.asyncQuestions.delete(elicitationId);
      const payload = { elicitation_id: elicitationId, action, ...(action === 'accept' ? { content: boundedValue(content ?? {}) } : {}), decided_by: 'user' };
      this.#enqueue(live, [{ type: 'elicitation_decision', payload, turn_id: live.turn?.turnId }], { status: this.#statusOf(live), reason: `elicitation_${action}` });
      if (action === 'accept') {
        const text = `User answer to your asynchronous question (${elicitationId}):\n${asyncQuestion.question.message}\n${JSON.stringify(content ?? {})}`;
        const answer = { turnId: randomUUID(), text };
        this.#enqueue(live, [{ type: 'user_prompt', payload: { text, queued: !!live.turn }, turn_id: answer.turnId }]);
        if (live.turn) live.queuedPrompts.push(answer);
        else void this.#runPrompt(live, answer);
      }
      return;
    }
    const event = this.#settleElicitation(live, elicitationId, action === 'accept' ? { action, content: content ?? {} } : { action }, 'user');
    if (!event) log(`[agent-session ${cli} ${sessionId.slice(0, 8)}] elicitation ${elicitationId.slice(0, 8)} not pending (late or duplicate answer)`);
    this.#decide(live, `elicitation_${action}`, event);
  }

  #onAsyncQuestion(live: LiveSession, question: CliAsyncQuestion): void {
    if (live.asyncQuestions.has(question.id)) return;
    this.#flushBuffers(live, live.turn?.turnId);
    const [event] = this.#enqueue(live, [{
      type: 'elicitation_request',
      payload: {
        elicitation_id: question.id, mode: 'form', message: question.message, schema: question.schema, async: true,
        ...(question.toolCallId ? { tool_call_id: question.toolCallId } : {}),
        ...(question.echoText ? { echo_text: question.echoText } : {}),
      },
      turn_id: live.turn?.turnId,
    }], { status: this.#statusOf(live), reason: 'async_question' });
    const timer = setTimeout(() => {
      live.asyncQuestions.delete(question.id);
      this.#enqueue(live, [{ type: 'elicitation_decision', payload: { elicitation_id: question.id, action: 'cancel', decided_by: 'timeout' } }]);
    }, this.#options.permissionTimeoutMs);
    timer.unref();
    live.asyncQuestions.set(question.id, { question, event, timer });
  }

  #resolvePermission(cli: string, sessionId: string, requestId: string, optionId: string | null): void {
    const live = this.#live.get(this.#key(cli, sessionId));
    if (!live) return;
    const event = this.#settlePermission(live, requestId, optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }, 'user');
    if (!event) log(`[agent-session ${cli} ${sessionId.slice(0, 8)}] permission ${requestId.slice(0, 8)} not pending (late or duplicate decision)`);
    this.#decide(live, optionId ? 'permission_allowed' : 'permission_denied', event);
  }

  // ─── 버퍼/전송 ────────────────────────────────────────────────────────

  #scheduleFlush(live: LiveSession): void {
    if (live.flushTimer) return;
    live.flushTimer = setTimeout(() => {
      live.flushTimer = null;
      this.#flushBuffers(live, live.turn?.turnId);
    }, this.#options.flushIntervalMs);
  }

  #flushBuffers(live: LiveSession, turnId: string | undefined): void {
    if (live.flushTimer) {
      clearTimeout(live.flushTimer);
      live.flushTimer = null;
    }
    const events: AgentSessionEventInput[] = [];
    if (live.reasoningBuffer) {
      events.push({ type: 'reasoning', payload: { text: live.reasoningBuffer }, turn_id: turnId });
      live.reasoningBuffer = '';
    }
    if (live.textBuffer) {
      events.push({ type: 'text', payload: { text: live.textBuffer }, turn_id: turnId });
      live.textBuffer = '';
    }
    if (events.length) this.#enqueue(live, events);
  }

  /** 세션당 FIFO — 서버는 저장하지 않지만 소유자 UI 는 seq 순서로 병합한다. 찍힌 행을 돌려준다. */
  /**
   * 에이전트가 내보낸 이미지 — **참조만** 이벤트로 보내고 바이트는 디스크에 둔다.
   *
   * 이벤트는 **동기로** 찍는다. 예전 구현은 파일 쓰기를 await 한 뒤 enqueue 했는데, seq 는
   * enqueue 시점에 매겨지므로 이미지가 전사의 **맨 뒤로 밀렸다** — 문장 중간에 있어야 할
   * 그림이 대화 끝에 붙었다(회귀 테스트가 이것을 잡았다). 그래서 참조를 먼저 발급해 순서를
   * 확정하고, 쓰기는 뒤따라 돌린다. 아직 쓰는 중인 ref 를 화면이 먼저 요청할 수 있으므로
   * `readStoredImage` 가 그 약속을 기다린다.
   *
   * AWB 는 이 바이트를 저장하지 않는다 — 장비에 남고 요청마다 매니저가 읽어 준다.
   */
  #emitImage(
    live: LiveSession,
    event: { mimeType: string; data: string; uri: string; from?: 'user' | 'agent' },
    turnId: string | undefined,
    toolCallId?: string,
  ): void {
    const mimeType = event.mimeType || 'application/octet-stream';
    // 어댑터가 URL 로 준 경우 — 바이트가 없으니 참조만 넘긴다.
    if (!event.data && event.uri) {
      this.#enqueue(live, [{
        type: 'image',
        payload: { image_ref: '', mime_type: mimeType, size: 0, uri: event.uri, ...(toolCallId ? { tool_call_id: toolCallId } : {}) },
        turn_id: turnId,
      }]);
      return;
    }
    if (!event.data) return;
    let bytes: Buffer;
    try {
      bytes = Buffer.from(event.data, 'base64');
    } catch {
      return;
    }
    if (bytes.length === 0) return;
    const limit = event.from === 'user' ? PROMPT_IMAGES_TOTAL_BYTES : LOCAL_IMAGE_MAX_BYTES;
    if (bytes.length > limit) {
      // 버리더라도 **조용히** 버리지 않는다 — 조용한 소실이 이 버그의 본질이었다.
      this.#enqueue(live, [{
        type: 'system',
        payload: {
          text: `Agent sent a ${Math.round(bytes.length / 1024)}KB image — too large to show (cap ${Math.round(limit / 1024)}KB).`,
          code: 'image_too_large',
        },
        turn_id: turnId,
      }]);
      return;
    }
    const ref = imageRefOf(event.data);
    // 같은 tool 결과가 업데이트로 다시 와도 한 번만 그린다.
    // 메시지 이미지는 같은 그림이 다른 턴에 다시 나올 수 있으므로 턴까지 키에 넣는다.
    const seenKey = `${toolCallId ?? `turn:${turnId ?? ''}`}:${ref}`;
    if (live.emittedImages.has(seenKey)) return;
    live.emittedImages.add(seenKey);
    void this.#persistImage(live.cli, live.sessionId, ref, bytes);
    this.#enqueue(live, [{
      type: 'image',
      payload: { image_ref: ref, mime_type: mimeType, size: bytes.length, ...(event.from ? { from: event.from } : {}), ...(toolCallId ? { tool_call_id: toolCallId } : {}) },
      turn_id: turnId,
    }]);
  }

  /**
   * 이미지 바이트를 이 세션의 scratch 에 쓴다. 참조는 **내용 주소**(sha256)라 같은 이미지는 같은
   * 파일이다 — 라이브로 받은 것과 나중에 기록에서 다시 읽은 것이 같은 참조가 되어, 두 번 저장하지도
   * 화면이 서로 다른 참조를 들고 헤매지도 않는다. 쓰기는 기다리지 않고 돌리며(순서를 지키려고 이벤트를
   * 먼저 보낸다), 읽기가 진행 중인 쓰기를 기다린다.
   */
  #persistImage(cli: string, sessionId: string, ref: string, bytes: Buffer): Promise<void> {
    const key = `${this.#key(cli, sessionId)}:${ref}`;
    const pending = this.#imageWrites.get(key);
    if (pending) return pending;
    const dir = this.#imageDir(cli, sessionId);
    const path = join(dir, ref);
    const write = (async () => {
      // 이미 있으면 다시 쓰지 않는다 — 내용 주소라 같은 바이트다.
      if (await stat(path).then(() => true, () => false)) return;
      await mkdir(dir, { recursive: true });
      await writeFile(path, bytes);
    })();
    this.#imageWrites.set(key, write);
    void write
      .catch((err: any) => {
        log(`[agent-session] image write failed ${cli}/${sessionId.slice(0, 8)}: ${err?.message ?? err}`);
      })
      .finally(() => {
        if (this.#imageWrites.get(key) === write) this.#imageWrites.delete(key);
      });
    return write.catch(() => undefined);
  }

  /**
   * 기록 파서용 이미지 저장 통로. 세션을 다시 열면 전사는 CLI 홈의 기록 파일에서 다시 만들어지는데,
   * 그 파일에 들어 있는 이미지(tool 결과의 PNG 등)도 같은 경로로 보이게 한다. 참조를 돌려준다.
   */
  async storeHistoryImage(cli: string, sessionId: string, base64: string, from?: 'user' | 'agent'): Promise<{ ref: string; size: number } | null> {
    let bytes: Buffer;
    try {
      bytes = Buffer.from(base64, 'base64');
    } catch {
      return null;
    }
    if (!bytes.length || bytes.length > (from === 'user' ? PROMPT_IMAGES_TOTAL_BYTES : LOCAL_IMAGE_MAX_BYTES)) return null;
    const ref = imageRefOf(base64);
    await this.#persistImage(cli, sessionId, ref, bytes);
    return { ref, size: bytes.length };
  }

  /** 이 세션의 이미지 보관 디렉터리. 세션 단위로 나눠 두어 close 때 통째로 지운다. */
  #imageDir(cli: string, sessionId: string): string {
    return join(this.#options.sessionHomesDir, '..', 'session-images', cli, sessionId);
  }

  /** `image` RPC — 보관된 이미지 한 장의 바이트. 참조는 경로 조작이 불가능한 모양만 받는다. */
  async readStoredImage(cli: string, sessionId: string, ref: string, offset = 0): Promise<{ base64: string; offset: number; size: number } | null> {
    if (!Number.isSafeInteger(offset) || offset < 0) return null;
    if (!/^[A-Za-z0-9-]{1,80}$/.test(ref)) return null;
    // 화면이 이벤트를 받자마자 요청하면 쓰기가 아직 끝나지 않았을 수 있다 — 순서를 지키려고
    // 이벤트를 먼저 보내기 때문이다. 그 약속을 기다린 뒤에 읽는다(실패해도 아래 read 가 판정).
    await this.#imageWrites.get(`${this.#key(cli, sessionId)}:${ref}`)?.catch(() => undefined);
    try {
      const file = await open(join(this.#imageDir(cli, sessionId), ref), 'r');
      try {
        const { size } = await file.stat();
        if (offset >= size || size > PROMPT_IMAGES_TOTAL_BYTES) return null;
        const bytes = Buffer.allocUnsafe(Math.min(STORED_IMAGE_CHUNK_BYTES, size - offset));
        let read = 0;
        while (read < bytes.length) {
          const { bytesRead } = await file.read(bytes, read, bytes.length - read, offset + read);
          if (!bytesRead) return null;
          read += bytesRead;
        }
        return { offset, size, base64: bytes.toString('base64') };
      } finally {
        await file.close();
      }
    } catch {
      return null;
    }
  }

  #enqueue(live: LiveSession, events: AgentSessionEventInput[], state?: AgentSessionStatePatch): StampedEvent[] {
    // 세션 id 가 정해지기 전(session/new 응답 전)에 어댑터가 보내는 알림은 보낼 곳이 없다. 예전엔
    // seq 만 올리고 버려서 이후 행의 seq 가 한 칸씩 어긋났고, UI 의 유실 감지(hasSeqGap)가 계속
    // 재조회를 돌게 했다. 아예 세지 않는다.
    // 세션 id 가 정해지기 전(session/new 응답 전)에 어댑터가 보내는 행은 보낼 곳이 없다 — 예전엔
    // seq 만 올리고 버려서 이후 행의 seq 가 한 칸씩 어긋났다(UI 의 유실 감지가 계속 재조회를 돌았다).
    // 세지 말고 모아 뒀다가 세션이 열리면 순서대로 내보낸다(MCP 연결 실패 안내가 여기 실린다).
    if (!live.sessionId) {
      live.preSessionEvents.push(...events);
      return [];
    }
    // 진행 신호 1 — 어댑터가 무엇이든 내보냈다. 모든 이벤트가 이 깔때기를 지나므로
    // 여기서만 찍으면 된다(throttle 하지 않는다 — idle gate 의 증거라 한 줄도 놓치면 안 된다).
    if (events.length) live.lastOutputAtMs = Date.now();
    const now = new Date().toISOString();
    const stamped: StampedEvent[] = events.map((e) => {
      live.seq += 1;
      return { ...e, payload: boundedPayload(e.payload), seq: live.seq, id: `${live.sessionId}:live:${live.nonce}:${live.seq}`, created_at: now };
    });
    const ref = this.#ref(live.cli, live.sessionId);
    live.delivery ??= new AgentSessionDelivery((batch, patch) => {
      if (patch) live.publishedState = patch;
      return postAgentSessionEvents(this.#config, ref, batch, patch);
    });
    const patch = state ? {
      ...state,
      status: state.status ?? live.queuedStatus ?? this.#statusOf(live),
      state_id: live.nonce,
      state_seq: ++live.stateSeq,
      turn_id: state.turn_id ?? live.turn?.turnId ?? '',
    } : undefined;
    if (patch) live.queuedStatus = patch.status;
    live.postChain = live.delivery.enqueue(stamped, patch);
    return stamped;
  }

  // ─── 수명주기 ─────────────────────────────────────────────────────────

  #touch(live: LiveSession): void {
    this.#clearIdle(live);
    if (live.turn) return;
    const ms = this.#options.idleMinutes * 60_000;
    if (ms <= 0) return;
    live.idleTimer = setTimeout(() => {
      // **타이머 만료는 CHECK 이고 KILL 이 아니다** (session-progress.ts 의 지배 원칙).
      // 시계가 흘렀다는 것 자체는 증거가 아니다 — 죽이는 근거는 진행 증거의 *부재* 뿐이다.
      void this.#reapIfIdle(live, ms);
    }, ms);
    live.idleTimer.unref?.();
  }

  /**
   * 유휴 타이머가 만료됐다 — **회수해도 되는지 확인한다.**
   *
   * 턴·대기 중 권한/질문만 보던 예전 판정은 세션이 들고 있는 자식들을 보지 못해, 서브에이전트나
   * 백그라운드 빌드가 도는 세션을 죽였다. chat/ticket 세션 쪽은 이 문제를 이미 3-신호 gate 로
   * 풀어 놨으므로(`session-progress.ts`, 티켓 6ff827cb) 같은 판정을 그대로 쓴다 — 두 세션 타입이
   * 한 규칙을 공유하니 한쪽만 고쳐지는 드리프트도 없다. 신호 셋 중 **하나라도** 신선하면 살아있다:
   *
   *   1. 어댑터 출력(`lastOutputAtMs`)
   *   2. 살아있는 비-benign 자손 프로세스 — 에이전트가 띄워 기다리는 긴 빌드·테스트
   *   3. cli-home 서브트리 mtime — **같은 OS 프로세스 안에서 도는 서브에이전트/Workflow**.
   *      그건 stdout 도 자식 프로세스도 만들지 않지만 transcript 파일은 계속 자란다.
   *
   * 신호가 하나도 없으면 "죽었다" 가 아니라 "관측 가능한 증거가 없다" 다 — 순수한 외부 대기는
   * 어느 신호에도 안 걸린다(session-progress.ts 의 gap 3). 그래서 이 경로는 기본으로 꺼져 있고
   * (`agent_sessions.idle_minutes` 기본 0), 켠 호스트에서만 돈다.
   */
  async #reapIfIdle(live: LiveSession, freshMs: number): Promise<void> {
    if (live.closing || live.exited) return;
    // 턴·승인 대기는 gate 를 돌릴 필요도 없는 확정 신호다.
    if (live.turn || live.pendingPermissions.size > 0 || live.pendingElicitations.size > 0 || live.asyncQuestions.size > 0) {
      this.#touch(live);
      return;
    }
    const pid = live.client.process?.pid ?? null;
    if (pid) {
      let progress: ProgressCheckResult | null = null;
      try {
        progress = await checkSessionProgress(
          { pid, cliHomeDir: live.cliHome, cwd: live.cwd, freshMs },
          live.lastOutputAtMs,
        );
      } catch (err: any) {
        // 판정을 못 했으면 **죽이지 않는다** — 증거 없음과 확인 실패는 다르다.
        log(`[agent-session] idle gate failed ${live.cli}/${live.sessionId.slice(0, 8)}: ${err?.message ?? err} — keeping the session`);
        this.#touch(live);
        return;
      }
      if (progress.alive) {
        log(`[agent-session] idle timer fired but ${live.cli}/${live.sessionId.slice(0, 8)} is alive (${progress.reasons.join('; ')}) — re-arming`);
        this.#touch(live);
        return;
      }
    }
    await this.#closeLive(live.cli, live.sessionId, 'idle', 'idle');
  }

  #clearIdle(live: LiveSession): void {
    if (live.idleTimer) {
      clearTimeout(live.idleTimer);
      live.idleTimer = null;
    }
  }

  #onProcessExit(key: string, live: LiveSession, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#live.get(key) !== live) return;
    live.exited = true;
    this.#closeAsyncQuestions(live);
    this.#clearIdle(live);
    if (live.closing) {
      this.#cancelOpenRequests(live, 'system');
      return;
    }
    this.#live.delete(key);
    void live.runtimeLease?.close().catch(() => undefined);
    const exit = `Agent process exited (${signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`}).`;
    log(`[agent-session ${live.cli} ${live.sessionId.slice(0, 8)}] ${exit}`);
    const shutdown = this.#shutdownReason;
    const detail = shutdown ? `Agent process stopped (${shutdown}).` : exit;
    this.#flushBuffers(live, live.turn?.turnId);
    this.#cancelOpenRequests(live, 'system');
    // 프로세스가 없으니 상태는 무조건 idle 이다 — 턴 중이었어도 마찬가지(#runPrompt 의 catch 가
    // 곧 error 행 + turn(finished) 을 덧붙이고 같은 idle 을 다시 보낸다). 예전엔 턴 중이면 상태를
    // 안 보냈고, 그 사이 매니저가 종료되면 서버에 busy/awaiting_permission 이 그대로 남았다.
    const report = () => this.#enqueue(live, [{ type: 'system', payload: { text: `${detail} The next prompt reopens the session.` } }],
      { status: 'idle', reason: shutdown ?? 'process_exit' });
    // 매니저와 함께 내려간 것이면 `#closeLive` 처럼 턴의 끝을 먼저 알린다 — 서버는 뒤따르는 이유를 보고 사용자가 멈춘 턴과 구분한다.
    if (shutdown && live.turn) void live.turn.ended.then(report);
    else report();
    this.#exited.push(live);
    if (this.#exited.length > 50) this.#exited.splice(0, this.#exited.length - 50);
  }

  #closeLive(cli: string, sessionId: string, finalStatus: 'closed' | 'idle', reason: string = finalStatus): Promise<void> {
    const key = this.#key(cli, sessionId);
    const closing = this.#closeProcess(key, cli, sessionId, finalStatus, reason).finally(() => {
      if (this.#closing.get(key) === closing) this.#closing.delete(key);
    });
    this.#closing.set(key, closing);
    return closing;
  }

  async #closeProcess(key: string, cli: string, sessionId: string, finalStatus: 'closed' | 'idle', reason: string): Promise<void> {
    const live = this.#live.get(key);
    if (!live) {
      if (finalStatus === 'closed') {
        const workspace = await this.#workspaces.prepare(cli, sessionId, '').catch(() => null);
        if (workspace) {
          const text = await this.#workspaces.close(cli, sessionId, workspace);
          if (text) await postAgentSessionEvents(this.#config, this.#ref(cli, sessionId), [{
            id: `${sessionId}:cleanup:${randomUUID()}`, seq: 0, turn_id: '', type: 'system', payload: { text }, created_at: new Date().toISOString(),
          }], { status: 'closed', reason: 'workspace_cleanup' });
        }
      }
      return;
    }
    live.closing = true;
    this.#closeAsyncQuestions(live);
    this.#clearIdle(live);
    this.#cancelOpenRequests(live, 'system');
    const turn = live.turn;
    if (turn) await live.client.cancel(live.acpSessionId).catch(() => undefined);
    this.#flushBuffers(live, turn?.turnId);
    // 취소에 답하지 않은 어댑터는 닫기에도 답하지 않는다 — 이미 기다려 봤으니 요청 기한(1분)을 다 쓰지 않는다.
    const unanswered = turn?.stalled || reason === 'stop_unanswered';
    if (!live.exited) {
      await live.client.closeSession(live.acpSessionId, unanswered ? { timeoutMs: this.#options.closeTurnGraceMs } : undefined).catch(() => undefined);
    }
    // 닫기에 답했어도 턴은 아직 끝나지 않았을 수 있다(`CLOSE_TURN_GRACE_MS`).
    if (turn && !unanswered && !live.exited) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([turn.ended, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.#options.closeTurnGraceMs); })]);
      clearTimeout(timer);
    }
    if (this.#live.get(key) === live) this.#live.delete(key);
    const child = live.client.process;
    const pid = child?.pid;
    live.client.close();
    if (pid && child) await terminateDetachedProcessTree(pid, 250, { child }).catch(() => undefined);
    await live.runtimeLease?.close().catch(() => undefined);
    if (finalStatus === 'closed' && live.workspace) {
      const cleanup = await this.#workspaces.close(cli, sessionId, live.workspace);
      if (cleanup) this.#enqueue(live, [{ type: 'system', payload: { text: cleanup } }]);
    }
    const text = finalStatus === 'closed'
      ? 'Agent process stopped.'
      : reason === 'idle'
        ? `No progress for ${this.#options.idleMinutes} min (no output, no background task, no cli-home activity) `
          + '— agent process stopped. The next prompt reopens the session.'
        : reason === 'credential_changed'
          ? 'CLI settings changed — reopening the session with the new credential.'
          : reason === 'stop_unanswered'
            ? `${cli} did not end the turn within ${formatSpan(this.#options.stopTurnGraceMs)} of Stop — agent process stopped. The next prompt reopens the session.`
          : `Agent process stopped (${reason}). The next prompt reopens the session.`;
    this.#enqueue(live, [{ type: 'system', payload: { text } }], { status: finalStatus, reason });
    await live.postChain;
  }

  #closeAsyncQuestions(live: LiveSession): void {
    live.nativeWatcher?.close();
    live.nativeWatcher = null;
    live.usageLimitsWatcher?.close();
    live.usageLimitsWatcher = null;
    for (const [id, pending] of live.asyncQuestions) {
      clearTimeout(pending.timer);
      this.#enqueue(live, [{ type: 'elicitation_decision', payload: { elicitation_id: id, action: 'cancel', decided_by: 'system' } }]);
    }
    live.asyncQuestions.clear();
    // 턴이 끝나길 기다리던 프롬프트는 프로세스와 함께 사라진다 — 조용히 버리지 않고 각 행에 알린다.
    for (const dropped of live.queuedPrompts.splice(0)) {
      this.#enqueue(live, [{
        type: 'error',
        payload: { message: 'Not sent — the agent process stopped before the current turn ended. Send it again.', code: 'prompt_dropped' },
        turn_id: dropped.turnId,
      }]);
    }
  }
}
