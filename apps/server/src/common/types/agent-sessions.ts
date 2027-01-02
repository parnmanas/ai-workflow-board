/**
 * Agent Session (CLI 직접 세션) 공유 상수·타입.
 *
 * 세션의 단위는 **(Runtime Host, CLI, CLI 네이티브 세션 id)** 다. AWB 는 세션 내용을
 * 저장하지 않는다 — Claude Code(`~/.claude/projects`), Codex(`~/.codex/sessions`) 가
 * 자기 홈에 전문을 갖고 있으므로, 서버는 매니저에게 "이 장비의 이 CLI 에 어떤 세션이
 * 있는가 / 이 세션의 기록은 무엇인가" 를 reverse RPC 로 묻고, 살아 있는 턴의 스트림만
 * 소유자 브라우저로 중계한다.
 *
 * 서버 모듈(modules/agent-sessions), SSE contract(stream-events.ts), agent-manager
 * (apps/agent-manager/src/lib/agent-session-runner.ts · agent-session-store.ts)가 같은
 * 문자열 집합을 본다. 값 추가/변경은 서버·agent-manager 를 같은 PR 로.
 */

import { CLI_CATALOG } from '../cli-catalog';

export const AGENT_SESSION_STATUSES = [
  'idle',                  // 매니저에 살아 있는 프로세스 없음 — 다음 prompt 가 연다(기록은 CLI 홈에 있음)
  'starting',              // ACP 프로세스를 여는 중
  'ready',                 // ACP 세션이 열려 있고 프롬프트를 받을 수 있음
  'busy',                  // 프롬프트 턴 진행 중
  'awaiting_permission',   // 에이전트가 permission 을 요청하고 사용자 결정을 기다림
  'awaiting_input',        // 에이전트가 구조화된 입력(ACP elicitation: 질문/폼)을 요청하고 사용자 답을 기다림
  'error',                 // 마지막 동작이 실패 — last_error 참조, 다음 prompt 로 재시도
  'closed',                // 사용자가 닫음 — 프로세스 종료. 다시 prompt 하면 idle 처럼 재오픈
] as const;
export type AgentSessionStatus = (typeof AGENT_SESSION_STATUSES)[number];

/** Server-issued automatic checks remain distinguishable after a server restart. */
export const HOST_CHECK_TURN_PREFIX = 'awb-host-check-';

/**
 * 자동 개선 · 자동 QA(docs/auto-runs.md)가 연 턴. 결과는 실행 기록에 남고, 밤에도 도는 일이라 작업 보고나 알림음으로 하나씩
 * 나가지 않는다. 접두어라 서버가 다시 떠도 알아본다.
 */
export const AUTO_RUN_TURN_PREFIX = 'awb-auto-run-';

/** 사용자 결정을 기다리는 상태 — 카드(permission / elicitation)에 답해야 턴이 이어진다. */
export const AGENT_SESSION_WAITING_STATUSES: ReadonlySet<string> = new Set(['awaiting_permission', 'awaiting_input']);

/** 프롬프트를 받을 수 있는 상태 — 진행 중(busy / 대기 / starting)만 아니면 매니저가 (재)오픈한다. */
export function agentSessionAcceptsPrompt(status: string | null | undefined): boolean {
  return status !== 'busy' && status !== 'starting' && !AGENT_SESSION_WAITING_STATUSES.has(status || '');
}

export const AGENT_SESSION_EVENT_TYPES = [
  'user_prompt',          // { text }
  'text',                 // { text } — 스트리밍 청크. 같은 turn 의 연속 text 는 UI 가 병합
  'reasoning',            // { text }
  'tool_call',            // { tool_call_id, title, kind?, input? }
  'tool_update',          // { tool_call_id, status?, output? }
  'permission_request',   // { request_id, tool_call_id, title?, description?, kind?, options: [{ option_id, name, kind }] }
  'permission_decision',  // { request_id, outcome, option_id?, decided_by: 'user'|'policy'|'timeout'|'system' } — system: 프로세스 종료/close 로 매니저가 취소
  'elicitation_request',  // { elicitation_id, mode: 'form'|'url', message, schema?, url?, tool_call_id?, async?: true, echo_text? } — async questions survive turn end; echo_text identifies the native text mirror
  'elicitation_decision', // { elicitation_id, action: 'accept'|'decline'|'cancel', content?, decided_by: 'user'|'agent'|'system' }
  'plan',                 // { entries: [{ content, priority, status }] } — 같은 turn 의 최신 plan 이 이전 것을 대체한다
  // { input_tokens, output_tokens, cached_read_tokens, cache_write_tokens,
  //   total_tokens, reasoning_tokens, context_tokens?, context_window?, cost_usd? }
  // `input_tokens` 는 **캐시를 제외한** 신규 입력이라는 것이 계약이다 — CLI 마다 뜻이
  // 달라(claude 제외 / codex 포함) 매니저가 정규화해서 보낸다. 자세한 근거는
  // agent-manager `src/lib/session-usage.ts`. 화면은 합계와 캐시를 함께 보여 준다.
  'usage',
  // Provider quota snapshot: { limit_id, limit_name?, observed_at, windows: [{ id, used_percent, window_minutes, resets_at }] }.
  // Independent of token usage; no provider credentials or account identity.
  'usage_limits',
  'turn',                 // { phase: 'started'|'finished', stop_reason? }
  'error',                // { message, code? }
  'system',               // { text }
  // { image_ref, mime_type, size, alt? } — 에이전트가 내보낸 이미지 한 장.
  //
  // **바이트는 여기 없다.** base64 는 원본의 1.33배라 스크린샷 한 장이 payload 상한을
  // 넘기고, 예전에는 그 경우 `{truncated:true}` 로 바뀌어 이미지가 조용히 사라졌다.
  // 바이트는 `image` RPC op 으로 매니저에서 따로 받아 전용 엔드포인트가 스트리밍한다.
  'image',
] as const;
export type AgentSessionEventType = (typeof AGENT_SESSION_EVENT_TYPES)[number];

/** 서버 → 매니저 요청. `request_id` 가 있으면 매니저가 `POST /api/agent/sessions/rpc/:id` 로 응답하는 RPC 다. */
export const AGENT_SESSION_REQUEST_OPS = [
  'list',        // RPC: 이 CLI 의 장비 내 세션 목록
  'usage_limits', // RPC: latest native quota only; no transcript or CLI process changes
  'history',     // RPC: 세션 기록(CLI 홈의 파일을 트랜스크립트 이벤트로 변환)
  // RPC: 세션 하나의 요약 + 기록에 남은 실행 설정(모델·effort·모드 …) + 살아 있으면 그 상태.
  // 트랜스크립트를 만들지 않는다 — MCP 가 세션을 고를 때 쓰는 가벼운 조회(docs/agent-sessions.md "MCP에서 세션 찾기").
  'info',
  'open',       // RPC: 세션을 연다(session_id 없으면 session/new, 있으면 session/load)
  'new_conversation', // RPC: start an empty native session in the source session's working directory
  // RPC: what a new session would offer (ACP `session/options`), asked of the same adapter, core and login
  // a new session would use. Creates no session. This is the host's model list (host-models.service.ts).
  'session_options',
  'prompt',      // { turn_id, text } — 살아 있지 않으면 매니저가 먼저 연다
  'permission',  // { permission_request_id, option_id | null }
  'elicitation', // { elicitation_id, elicitation_action: 'accept'|'decline'|'cancel', elicitation_content? } — 질문/폼 답
  'cancel',
  'set_mode',    // { mode_id }
  'set_config_option', // { config_id, config_value: string | boolean } — 모델·reasoning 등 ACP session config option
  'close',       // 프로세스 종료
  // 프로세스를 죽이고 **같은 세션 id 로** 다시 연다. close 와 달리 다음 프롬프트를
  // 기다리지 않고 즉시 되살린다.
  //
  // 왜 필요한가: 살아 있는 세션 프로세스는 **기동 시점의 CLI 상태**를 물고 있다.
  // 그 사이에 CLI 를 업그레이드해도 그 프로세스가 아는 모델 목록·기능은 옛 바이너리의
  // 것이고, 다시 띄우기 전에는 바뀌지 않는다(실측: claude 를 올린 뒤에도 돌고 있던
  // 세션에는 새 모델이 끝내 나타나지 않았다). 기록은 CLI 홈에 있으므로 재시작해도
  // 대화는 이어진다 — 죽는 것은 프로세스뿐이다.
  'restart',
  // 이 세션이 내보낸 이미지 한 장의 **바이트**를 가져온다. { image_ref, offset? } → { base64, offset, size }
  //
  // 왜 이벤트에 싣지 않는가: base64 는 원본의 1.33배로 불어나므로 스크린샷 한 장이
  // 이벤트 payload 상한(AGENT_SESSION_EVENT_PAYLOAD_MAX_CHARS)을 쉽게 넘긴다. 예전에는
  // 상한을 넘기면 `{truncated:true}` 로 바뀌어 **이미지가 조용히 사라졌다**. 그래서
  // 이벤트는 `{mime_type, size, image_ref}` 만 싣고 바이트는 이 op 으로 따로 받는다 —
  // AWB 가 세션 내용을 저장하지 않는다는 원칙도 그대로 유지된다(바이트는 매니저가 들고 있다).
  'image',
  // 에이전트가 답에 **경로로** 적은 이미지(`![alt](E:/…/shot.png)`)의 바이트. { image_path, cwd? }
  //
  // Codex 데스크톱 앱은 그 경로를 자기 장비에서 읽어 그린다 — 앱이 곧 에이전트 장비라서다.
  // AWB 화면은 다른 장비에 있으므로 매니저가 대신 읽어 준다. 이미지 파일만(확장자+매직 바이트,
  // SVG 제외) 8MB 까지 — 임의 파일 읽기 통로가 아니다. 상대 경로는 세션 cwd 기준.
  'local_image',
  // 답에 경로로 적은 **영상**의 한 조각. { image_path, cwd?, offset, length? } → { base64, mime_type, size, offset, mtime_ms }
  //
  // 경로 규칙은 local_image 와 같고(영상 확장자 + 매직 바이트) 한 편 200MB 까지. 한 편이 RPC 응답
  // 하나의 상한을 넘기 쉬우므로 화면이 offset 을 옮겨 가며 조각(최대 8MiB)을 모은다.
  'local_video',
  // 답에 경로로 적은 **3D 모델**(step · stl · 3mf · glb · obj)의 한 조각. 모양은 local_video 와 같고 하나에 100MB 까지.
  'local_model',
  'report_media', // { report_path, image_path, offset, length } resolved under the HTML file's directory
  'workspace_list',
  'workspace_upload',
  'web_preview',
  // RPC: what is left unfinished in the host's project repositories — uncommitted and unpushed work, stashes,
  // worktrees (docs/project-check.md). Read-only on the host; `{ project_check: { folders, remote } }`.
  'project_check',
  // RPC: the host connects to the account's MCP servers itself, as a session there would, and reports their tools
  // or why it could not (docs/session-mcp-servers.md). `{ mcp_check: { server_ids } }` — no address or token travels here.
  'mcp_check',
  'session_cleanup',
] as const;
export type AgentSessionRequestOp = (typeof AGENT_SESSION_REQUEST_OPS)[number];

export const SESSION_REPORT_MEDIA_ROUTE = /^\/api\/agent-sessions\/(?:hosts\/[^/]+\/[^/]+\/sessions\/[^/]+\/)?report-media(?:[/?]|$)/i;

/** Match the private file endpoint before guards, including rejected requests with query strings. */
export const SESSION_WORKSPACE_FILES_ROUTE = /^\/api\/agent-sessions\/hosts\/[^/]+\/[^/]+\/sessions\/[^/]+\/workspace-files\/?(?:\?|$)/i;

/** 세션을 열 수 있는 CLI — cli-catalog.ts 의 `sessions.acp` 에서 파생. deepseek 는 Claude CLI
 *  홈을 공유하므로 claude 로 흡수된다. opencode 는 어댑터 사이드카 없이 자기 자신이 ACP 서버다(`opencode acp`). */
export const ACP_SESSION_CLIS: ReadonlySet<string> = new Set(
  CLI_CATALOG.filter((d) => d.sessions.acp).map((d) => d.id),
);

export interface AgentSessionModeOption {
  id: string;
  name: string;
  description?: string;
}

/**
 * ACP session config option(모델·reasoning·mode 등)의 서버/UI 투영. 어댑터가 `session/new` 응답과
 * `config_option_update` 로 전체 목록을 주고, `session/set_config_option` 으로 바꾼다.
 * `type: 'select'` 는 `options` 중 하나(`current_value` 는 value id), `'boolean'` 은 on/off.
 */
export interface AgentSessionConfigOption {
  config_id: string;
  name: string;
  description?: string;
  /** ACP SessionConfigOptionCategory — 'model' | 'mode' | 'thought_level' | 'model_config' | 그 외 문자열. UI 배치 힌트일 뿐. */
  category: string;
  type: 'select' | 'boolean' | string;
  current_value: string | boolean | null;
  /**
   * `efforts`: on a `model` choice, the effort levels a session on that model accepts — the adapter lists them
   * per model when the manager's new-session probe asks (host-effort-options.ts builds every effort picker from them).
   */
  options: Array<{ value: string; name: string; description?: string; group?: string; efforts?: string[] }>;
}

/** 어댑터가 `available_commands_update` 로 알려 준 slash command. 프롬프트 텍스트에 `/name …` 로 실어 보낸다. */
export interface AgentSessionCommand {
  name: string;
  description: string;
  /** 명령 뒤에 자유 텍스트를 받는다면 그 힌트. */
  input_hint?: string;
}

/**
 * `default_config` 안에서 레거시 `session/set_mode`(config option 이 아닌 modes) 를 가리키는 예약 키.
 * 실제 config option id 와 겹치지 않도록 `__` 접두어를 쓴다.
 */
export const AGENT_SESSION_MODE_DEFAULT_KEY = '__mode';

/**
 * 이 세션이 어떤 계정으로 도는지. 두 축이 있다:
 *   - `source` — 자격증명의 출처. `'credential'` 은 계정 Credential(CLI 설정),
 *     `'operator'` 은 그 장비 운영자의 CLI 로그인(`claude login` / `codex login`) 그대로.
 *     매니저만 아는 사실이라 매니저가 보고한다.
 *   - 나머지(`kind`/`label`/`account`) — CLI 가 실제로 쓰고 있는 신원. 어댑터가
 *     `_auth/status_update` 로 밀어 준다(claude-agent-acp · codex-acp 공통 `_meta` 확장).
 *     어댑터가 알려 주지 않으면 통째로 null — "모른다" 와 "로그아웃(`kind:'none'`)" 은 다르다.
 */
export interface AgentSessionAuth {
  source: 'credential' | 'operator';
  /** 'account' | 'api_key' | 'gateway' | 'external' | 'none' — 어댑터가 준 값 그대로. */
  kind: string;
  /** 그 자체로 화면에 쓸 수 있는 한 줄. "Claude Max", "Anthropic API key", "AWS Bedrock". */
  label: string;
  /** 두 번째 줄(키 출처, 게이트웨이 호스트 …). 없으면 `account.email` 로 대체한다. */
  detail?: string;
  account?: { email?: string; organization?: string; plan?: string };
}

export const AGENT_SESSION_CONFIG_OPTIONS_MAX = 32;
/**
 * 설정 하나(예: model)의 선택지 상한 — 크기 방어선이지 목록을 다듬는 곳이 아니다.
 * OpenCode 는 로그인한 provider 마다 모델을 전부 싣는다. 200 으로 자르던 동안 provider 넷인
 * 호스트(212개)에서 맨 뒤 provider(opencode-go)의 모델이 조용히 사라졌다(2026-11-02 ralf,
 * `opencode-go/muse-spark-1.3-contributor`).
 */
export const AGENT_SESSION_CONFIG_OPTION_VALUES_MAX = 1000;
export const AGENT_SESSION_COMMANDS_MAX = 200;

/** 장비의 CLI 홈에서 읽은 세션 한 줄. */
export interface AgentSessionSummary {
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
  created_at: string | null;
  updated_at: string;
  /** 'cli' = CLI 홈에서 발견, 'awb' = AWB 세션 화면에서 만든 것(매니저 로컬 인덱스). */
  source: 'cli' | 'awb';
  size_bytes?: number;
  /**
   * 지금 이 세션의 모델 컨텍스트가 담고 있는 토큰 수 — 가장 최근 모델 호출 하나의 입력 쪽(캐시 포함). 턴·세션 합계가
   * 아니다. 매니저가 CLI 기록에서 읽어 `list` · `info` RPC 의 요약에 싣는다(agent-manager `SessionSummary.context_tokens`
   * 와 공동 contract). 이 칸을 모르는 구버전 매니저나 값을 알 수 없는 세션은 싣지 않는다 — 0 으로 채우지 않는다.
   */
  context_tokens?: number;
  /** 매니저에 살아 있는 프로세스가 있을 때의 상태(list RPC 가 세션마다 실어 보낸다). 없으면 프로세스 없음. */
  live_status?: AgentSessionStatus | string;
}

/**
 * 매니저가 세션 기록에서 읽은 실행 설정(`info` RPC) — 칸마다 마지막으로 기록된 CLI 원문 값.
 * agent-manager `CliSessionRecordSettings` 와 같은 모양이다(공동 contract).
 */
export interface AgentSessionRecordSettings {
  model?: string;
  effort?: string;
  /** 권한·승인 모드(claude `permissionMode`, codex `approval_policy`). */
  mode?: string;
  sandbox?: string;
  collaboration_mode?: string;
  cli_version?: string;
  git_branch?: string;
  /** 기록을 남긴 클라이언트(claude `entrypoint`, codex `originator`). */
  client?: string;
  last_record_at?: string;
}

export const AGENT_SESSION_RECORD_SETTING_KEYS = [
  'model', 'effort', 'mode', 'sandbox', 'collaboration_mode', 'cli_version', 'git_branch', 'client', 'last_record_at',
] as const satisfies ReadonlyArray<keyof AgentSessionRecordSettings>;

export interface AgentSessionEventRecord {
  id: string;
  seq: number;
  turn_id: string;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

/** RPC 응답 크기 상한. */
export const AGENT_SESSION_LIST_LIMIT = 200;
export const AGENT_SESSION_HISTORY_EVENT_LIMIT = 4000;
export const AGENT_SESSION_PROMPT_MAX_CHARS = 100_000;
/** Combined original bytes in a single prompt, independent of base64 padding. */
export const AGENT_SESSION_PROMPT_MAX_IMAGES = 5;
export const AGENT_SESSION_PROMPT_IMAGES_TOTAL_BYTES = 100 * 1024 * 1024;
export const AGENT_SESSION_IMAGE_CHUNK_BYTES = 8 * 1024 * 1024;
/** Each image is padded separately. Allow worst-case JSON escapes in the text. */
export const AGENT_SESSION_PROMPT_BODY_MAX_BYTES =
  4 * (Math.ceil(AGENT_SESSION_PROMPT_IMAGES_TOTAL_BYTES / 3) + AGENT_SESSION_PROMPT_MAX_IMAGES - 1)
  + AGENT_SESSION_PROMPT_MAX_CHARS * 6 + 64 * 1024;
export const AGENT_SESSION_EVENT_BATCH_MAX = 200;
export const AGENT_SESSION_EVENT_PAYLOAD_MAX_CHARS = 256_000;

// ─── Operator 작업 제안 (docs/voice-operator.md "작업 제안") ───────────────

/** operator 가 다른 세션에 시키자고 남긴 제안 한 건 — 화면·MCP·SSE `agent_session_proposal` 이 같은 모양을 본다. */
export interface SessionProposalView {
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
