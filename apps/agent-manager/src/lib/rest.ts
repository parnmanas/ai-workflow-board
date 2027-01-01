import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { REQUEST_TIMEOUT_MS } from './constants.js';
import { log } from './logging.js';

export interface AwbConfig {
  url: string;
  apiKey: string;
  account_id?: string;
  /** Loopback web services the local operator allows the AWB session viewer to read. */
  web_preview_ports?: number[];
  agent_id?: string;
  cli?: string;
  /** Override for `hasAuditTrailSince`'s grace delay (ticket 2fd06686).
   *  Production leaves this unset (real 2s grace); tests set it to 0 so the
   *  re-verification path they're exercising doesn't add real wall-clock
   *  time to every "no local comment seen" case. */
  silentExitVerifyDelayMs?: number;
  /** 아래 chat-room/output-liveness/silent-exit 전송 함수들과 mcp-client.ts의
   *  MCP 툴콜이 주 `apiKey` 가 401/403 을 받았을 때 딱 한 번 재시도할 fallback
   *  `X-Agent-Key`/`Authorization` (ticket 7d8ea7c9 후속, ticket 23253aeb로
   *  ticket-dispatch 세션까지 확장). chat/ticket 세션의 per-agent 키는 spawn
   *  시점에 한 번만 캡처되어 세션 수명 내내 재사용되는데, 세션 도중 stale
   *  해지거나 스코프를 벗어나면 매니저 자체의 항상 유효하고 account 에
   *  종속되지 않는 키만이 실패 알림을 조용히 유실시키지 않고 전달할 유일한
   *  수단이다 (401/403 은 classifyHttpSendFailure 가 'permanent' 로 분류해
   *  이후 버퍼링/재시도되지 않는다). 미설정 시 재시도 없음 — `apiKey` 를
   *  별도로 override 하지 않는 다른 모든 rest.ts 호출자의 기존 동작 그대로.
   */
  retryApiKey?: string;
  [key: string]: unknown;
}

function trimSlash(url: string): string {
  return url.replace(/\/$/, '');
}

export async function postRuntimeChildEvent(
  config: AwbConfig,
  body: {
    phase: 'start' | 'finish';
    parent_agent_id: string;
    parent_run_id: string;
    child_run_id: string;
    strategy: 'delegated' | 'swarm';
    depth?: number;
    budget?: number;
    title?: string;
    status?: 'completed' | 'failed' | 'cancelled';
    summary?: string;
    metadata?: unknown;
  },
): Promise<void> {
  try {
    const url = `${trimSlash(config.url)}/api/agent-manager/runtime/child-runs/${body.phase}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      log(
        `ChildRun ${body.phase} POST failed: ${response.status} ` +
        `(run=${body.parent_run_id} child=${body.child_run_id})`,
      );
    }
  } catch (error: any) {
    log(
      `ChildRun ${body.phase} POST error: ${error?.message ?? error} ` +
      `(run=${body.parent_run_id} child=${body.child_run_id})`,
    );
  }
}

// ── durable outbox hookup ────────────────────────────────────────────────────
// Send-failure trichotomy shared by the live wrappers below and the outbox
// replay path (lib/outbox.ts):
//   'ok'        — landed.
//   'retryable' — transport-level failure (fetch threw: refused / DNS / timeout)
//                 or a server-side 5xx / 408 / 429. The message itself is fine;
//                 the server just couldn't take it — buffer + replay later.
//   'permanent' — any other HTTP failure (4xx): a replay would fail identically,
//                 so buffering it would only wedge the queue.
export type SendOutcome = 'ok' | 'retryable' | 'permanent';

export function classifyHttpSendFailure(status: number): SendOutcome {
  return status >= 500 || status === 408 || status === 429 ? 'retryable' : 'permanent';
}

/** Kinds the wrappers below know how to buffer — mirror of OutboxKind
 *  (lib/outbox.ts). Declared structurally here so rest.ts does not import the
 *  outbox module (main.ts injects the live instance at boot). */
interface RestOutboxSink {
  enqueue(
    kind: 'chat_message' | 'silent_exit_comment' | 'dispatch_ack' | 'command_ack' | 'cli_login_progress',
    payload: unknown,
  ): void;
}

let outboxSink: RestOutboxSink | null = null;

/** Wire (or clear) the durable outbox the send wrappers buffer retryable
 *  failures into. null (the default, and pre-boot state) = old fire-and-log
 *  behavior. Replays go through the *Raw functions, which never re-enqueue —
 *  so a replay that fails again cannot duplicate its own entry. */
export function setRestOutbox(sink: RestOutboxSink | null): void {
  outboxSink = sink;
}

/**
 * Fetch a fresh ticket with comments from AWB REST.
 * Returns null on any failure; caller falls back to embedded trigger payload.
 */
export async function fetchTicketContext(
  config: AwbConfig,
  ticketId: string | undefined,
): Promise<any | null> {
  if (!ticketId) return null;
  try {
    const url = `${trimSlash(config.url)}/api/agent/tickets/${encodeURIComponent(ticketId)}`;
    const resp = await fetch(url, {
      headers: {
        'X-Agent-Key': config.apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(`Ticket fetch failed: ${resp.status} ${resp.statusText} (ticket=${ticketId})`);
      return null;
    }
    return await resp.json();
  } catch (err: any) {
    log(`Ticket fetch error: ${err?.message ?? err} (ticket=${ticketId})`);
    return null;
  }
}

/** The server rechecks ownership and workflow state and rebuilds the work order. */
export async function prepareSuppressedReplay(config: AwbConfig, ticketId: string, agentId: string): Promise<any | null> {
  try {
    const response = await fetch(`${trimSlash(config.url)}/api/agent/tickets/${encodeURIComponent(ticketId)}/suppressed-replay`, {
      method: 'POST',
      headers: { 'X-Agent-Key': config.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: agentId }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json() as any;
    if (result.payload) return result.payload;
    log(`[dispatch] suppressed force_respawn replay skipped: ticket=${ticketId} reason=${result.reason || 'no_payload'}`);
  } catch (err: any) {
    log(`[dispatch] suppressed force_respawn replay skipped: ticket=${ticketId} lookup failed: ${err?.message ?? err}`);
  }
  return null;
}

/** Grace delay before the silent-exit re-verification fetch below (ticket
 *  2fd06686) — gives a comment/move POSTed right as the child exited a
 *  moment to actually land before we re-check for it. */
const SILENT_EXIT_VERIFY_DELAY_MS = 2_000;
/** Buffer subtracted from the session-start lower bound so a manager clock
 *  running a few seconds ahead of the server's doesn't cause a genuine
 *  audit-trail comment posted right at session start to be missed. */
const SILENT_EXIT_VERIFY_BUFFER_MS = 5_000;

/**
 * Re-verify against the ticket's ACTUAL comments before trusting a subagent
 * exit handler's local "no audit trail seen" verdict (ticket 2fd06686). The
 * local verdict comes from a live scan of the CLI's own stdout for a
 * comment-creating tool call; that scan can race the child's `exit` event
 * and — before this ticket — never recognized `move_ticket` as audit trail
 * at all. A `move_ticket` call makes the server post a system "moved from X
 * to Y" Comment row, so checking the real rows (not just the local tool-call
 * scan) catches both gaps in one pass, regardless of which one actually
 * caused a given false positive.
 *
 * Only comments created at/after `sinceMs` (minus the clock-skew buffer)
 * count — this is meant to answer "did THIS session's run produce
 * anything", not "does this ticket have any history at all". Comments
 * carrying `metadata.reason === 'silent_exit'` are excluded: those are the
 * manager's OWN prior fallback rows, not evidence of subagent work.
 *
 * Fails CLOSED (returns false — "no evidence found") on any fetch error, so
 * a flaky verification call falls back to the pre-existing behavior instead
 * of silently swallowing a genuine silent exit.
 */
export async function hasAuditTrailSince(
  config: AwbConfig,
  ticketId: string | undefined,
  sinceMs: number,
): Promise<boolean> {
  if (!ticketId) return false;
  const graceDelayMs = config.silentExitVerifyDelayMs ?? SILENT_EXIT_VERIFY_DELAY_MS;
  if (graceDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, graceDelayMs));
  }
  const ticket = await fetchTicketContext(config, ticketId);
  const comments = Array.isArray(ticket?.comments) ? ticket.comments : [];
  const cutoff = sinceMs - SILENT_EXIT_VERIFY_BUFFER_MS;
  return comments.some((c: any) => {
    if (c?.metadata?.reason === 'silent_exit') return false;
    const createdAt = new Date(c?.created_at).getTime();
    return Number.isFinite(createdAt) && createdAt >= cutoff;
  });
}

/**
 * Did `agentId` post a comment on `ticketId` whose id is NOT in
 * `knownCommentIds`? Confirms a Hermes comment-mention dispatch that ended
 * stopReason='end_turn' actually produced the `add_comment` MCP call it was
 * asked to make — 'end_turn' only means the ACP session ended cleanly, not
 * that any tool call inside it landed (ticket e8105c84).
 *
 * `knownCommentIds` is the id set from the ticket fetch taken BEFORE
 * dispatch (handleCommentMention already fetches the ticket once for prompt
 * composition — callers snapshot ids from that same response, no extra round
 * trip). This is exact id-set membership, not a timestamp window: an earlier
 * version of this check used `created_at >= sinceMs - buffer`, but no buffer
 * is simultaneously wide enough to absorb inter-host clock skew and narrow
 * enough to not also match a genuinely OLDER comment the same agent posted
 * moments before this dispatch started (review round 2) — id membership has
 * neither failure mode.
 *
 * No grace delay: the ACP session/prompt response that #dispatchHermes()
 * resolves on only arrives after Hermes's own add_comment call has already
 * round-tripped, so the write is already committed by the time this runs (no
 * exited-process-vs-in-flight-write race like the silent-exit case).
 *
 * Fails CLOSED (returns false — "no new reply seen") on any fetch error.
 */
export async function hasNewAgentComment(
  config: AwbConfig,
  ticketId: string | undefined,
  agentId: string | undefined,
  knownCommentIds: ReadonlySet<string>,
): Promise<boolean> {
  if (!ticketId || !agentId) return false;
  const ticket = await fetchTicketContext(config, ticketId);
  const comments = Array.isArray(ticket?.comments) ? ticket.comments : [];
  return comments.some(
    (c: any) => c?.author_id === agentId && c?.id && !knownCommentIds.has(c.id),
  );
}

/**
 * Fetch recent chat room messages from AWB REST API.
 * Returns array (possibly empty) on success or empty on failure.
 */
export async function fetchChatRoomHistory(
  config: AwbConfig,
  roomId: string | undefined,
  limit = 20,
): Promise<any[]> {
  if (!roomId) return [];
  try {
    const url = `${trimSlash(config.url)}/api/agent/chat-rooms/${encodeURIComponent(roomId)}/messages?limit=${limit}`;
    const resp = await fetch(url, {
      headers: { 'X-Agent-Key': config.apiKey },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(`Chat room history fetch failed: ${resp.status} (room=${roomId})`);
      return [];
    }
    const data = await resp.json();
    return Array.isArray(data) ? data : (data?.messages ?? []);
  } catch (err: any) {
    log(`Chat room history fetch error: ${err?.message ?? err} (room=${roomId})`);
    return [];
  }
}

export interface OrdinaryWorkBoardCandidate {
  id: string;
  name: string;
  description?: string;
}

/** Board-less ticket destinations for chat "ordinary work" (docs/tickets.md):
 *  projects + the account's tags. `boards` is set only when the server predates
 *  the board-less model (its candidate endpoint 404s) — the prompt then keeps the
 *  legacy "pick an existing board" wording. */
export interface OrdinaryWorkCandidates {
  projects: Array<{ id: string; name: string; repo_url?: string }>;
  tags: Array<{ tag: string; count?: number }>;
  boards?: OrdinaryWorkBoardCandidate[];
}

/**
 * non-native 채팅 런타임이 임의 UUID 대신 실제 프로젝트·태그만 고르도록 후보를 조회한다.
 * 조회 실패를 빈 목록으로 축약하지 않고 전파한다(ticket-first 작업이 direct-chat 으로
 * 조용히 강등되지 않도록). board-less 엔드포인트가 404 인 구버전 서버만 종전 보드 후보로
 * 폴백한다.
 */
export async function fetchOrdinaryWorkCandidates(
  config: AwbConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<OrdinaryWorkCandidates> {
  const accountQuery = config.account_id
    ? `?account_id=${encodeURIComponent(config.account_id)}`
    : '';
  const url = `${trimSlash(config.url)}/api/agent/ordinary-work-candidates${accountQuery}`;
  const resp = await fetchImpl(url, {
    headers: { 'X-Agent-Key': config.apiKey },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (resp.status === 404) {
    return { projects: [], tags: [], boards: await fetchOrdinaryWorkBoardCandidates(config, fetchImpl) };
  }
  if (!resp.ok) {
    throw new Error(`일반 작업 티켓 후보 조회 실패: HTTP ${resp.status}`);
  }
  const data = await resp.json() as any;
  if (!data || typeof data !== 'object' || !Array.isArray(data.projects)) {
    throw new Error('일반 작업 티켓 후보 조회 실패: 응답에 projects 배열이 없습니다');
  }
  return {
    projects: data.projects
      .filter((p: any) => p && typeof p.id === 'string' && p.id)
      .map((p: any) => ({
        id: p.id,
        name: typeof p.name === 'string' ? p.name : '',
        ...(typeof p.repo_url === 'string' && p.repo_url ? { repo_url: p.repo_url } : {}),
      })),
    tags: Array.isArray(data.tags)
      ? data.tags
        .filter((t: any) => t && typeof t.tag === 'string' && t.tag)
        .map((t: any) => ({ tag: t.tag, ...(typeof t.count === 'number' ? { count: t.count } : {}) }))
      : [],
  };
}

/**
 * 구버전(board 모델) 서버의 보드 후보 — fetchOrdinaryWorkCandidates 의 404 폴백 전용.
 * 빈 배열은 서버가 정상 응답한 실제 빈 목록만 뜻한다. 조회 실패를 빈 목록으로
 * 축약하면 ticket-first 작업이 direct-chat 예외로 잘못 강등되므로 반드시 전파한다.
 */
export async function fetchOrdinaryWorkBoardCandidates(
  config: AwbConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<OrdinaryWorkBoardCandidate[]> {
  const accountQuery = config.account_id
    ? `?account_id=${encodeURIComponent(config.account_id)}`
    : '';
  const url = `${trimSlash(config.url)}/api/agent/ordinary-work-board-candidates${accountQuery}`;
  const resp = await fetchImpl(url, {
    headers: { 'X-Agent-Key': config.apiKey },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!resp.ok) {
    throw new Error(`일반 작업 보드 후보 조회 실패: HTTP ${resp.status}`);
  }
  const data = await resp.json();
  if (!Array.isArray(data)) {
    throw new Error('일반 작업 보드 후보 조회 실패: 응답이 배열이 아닙니다');
  }
  return data;
}

/**
 * POST a response payload back to AWB for a pending fs_request.
 * Fire-and-log on failure — server-side timeout will surface a 504 to the UI.
 */
export async function postFsResponse(
  config: AwbConfig,
  requestId: string,
  body: unknown,
): Promise<void> {
  if (!requestId) return;
  try {
    const url = `${trimSlash(config.url)}/api/fs/responses/${encodeURIComponent(requestId)}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(`fs response POST failed: ${resp.status} ${resp.statusText} (request=${requestId})`);
    }
  } catch (err: any) {
    log(`fs response POST error: ${err?.message ?? err} (request=${requestId})`);
  }
}

/**
 * ST-5b — manager → server ack for an agent_manager_command. Fire-and-log
 * because the server's audit trail is best-effort (the command itself
 * already landed via SSE). Caller passes 'ok' or 'error' + a short detail
 * the operator can read from server logs.
 */
export async function postCommandAck(
  config: AwbConfig,
  command_id: string,
  status: 'ok' | 'error',
  detail?: string,
  /** 기계용 결과 코드(예: `npm_slow`). 예전 서버는 이 필드를 무시한다. */
  code?: string,
): Promise<void> {
  if (!command_id) return;
  const outcome = await postCommandAckRaw(config, command_id, status, detail, code);
  if (outcome === 'retryable') {
    outboxSink?.enqueue('command_ack', { command_id, status, detail: detail ?? '', ...(code ? { code } : {}) });
  }
}

/** Transport-only variant of {@link postCommandAck} — classifies the failure
 *  instead of buffering it. The outbox replay path calls this directly. */
export async function postCommandAckRaw(
  config: AwbConfig,
  command_id: string,
  status: 'ok' | 'error',
  detail?: string,
  code?: string,
): Promise<SendOutcome> {
  try {
    const url = `${trimSlash(config.url)}/api/agent-manager/command/ack`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ command_id, status, detail: detail ?? '', ...(code ? { code } : {}) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(`command ack POST failed: ${resp.status} ${resp.statusText} (command=${command_id})`);
      return classifyHttpSendFailure(resp.status);
    }
    return 'ok';
  } catch (err: any) {
    log(`command ack POST error: ${err?.message ?? err} (command=${command_id})`);
    return 'retryable';
  }
}

/**
 * ticket b2e79108 — manager → server progress/completion report for a
 * cli_login_start device-auth session. Deliberately a SEPARATE channel from
 * command/ack: that ack fires once per command_id and the server's
 * command-ledger 410s anything past its 10-minute TTL (command-ledger.
 * service.ts), but a human completing a browser OAuth approval can easily
 * exceed 10 minutes. So the first command/ack just confirms "process
 * spawned"; every awaiting_user / succeeded / failed / timed_out / cancelled
 * transition after that goes through this endpoint instead, with no TTL tied
 * to the original command dispatch.
 *
 * On 'succeeded' this carries the credential_fields the manager harvested
 * from the isolated CODEX_HOME's auth.json (+ config.toml) — the ONLY place
 * that raw content travels over the wire. The server encrypts + stores it
 * and never echoes it back.
 */
export interface CliLoginProgressBody {
  session_id: string;
  command_id: string;
  status: 'awaiting_user' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  verification_url?: string;
  user_code?: string;
  raw_output_fallback?: string;
  error_detail?: string;
  credential_fields?: Record<string, string>;
}

/** Test-only override for the in-process retry backoff below — real delays
 *  would make a test wait ~17s. Reset to null to restore the real schedule. */
let succeededRetryDelaysMsOverride: number[] | null = null;
export function _setSucceededRetryDelaysMsForTests(delays: number[] | null): void {
  succeededRetryDelaysMsOverride = delays;
}
const DEFAULT_SUCCEEDED_RETRY_DELAYS_MS = [2000, 5000, 10000];

/**
 * Reviewer finding (ticket b2e79108 review round 1): a 'succeeded' body
 * carries `credential_fields` — the raw harvested auth.json/config.toml, the
 * one place that content ever travels over the wire. Buffering it into the
 * durable send outbox (outbox.json, a plaintext file, up to 20-minute TTL)
 * on a transient failure would leave the secret sitting in cleartext on disk
 * far longer / in a less-scoped location than the isolated CODEX_HOME it
 * came from. So 'succeeded' NEVER reaches the outbox — it gets bounded
 * in-process retries instead, entirely in memory. If every retry fails, the
 * caller (CliLoginManager#finish) is told delivery never succeeded (return
 * false) so it deliberately leaves the isolated home on disk rather than
 * deleting the only copy of the harvested credential.
 */
export async function postCliLoginProgress(config: AwbConfig, body: CliLoginProgressBody): Promise<boolean> {
  if (!body.session_id) return false;
  const outcome = await postCliLoginProgressRaw(config, body);
  if (outcome === 'ok') return true;
  if (outcome === 'permanent') return false;
  if (body.status === 'succeeded') {
    return retrySucceededProgress(config, body);
  }
  outboxSink?.enqueue('cli_login_progress', { body });
  return false;
}

async function retrySucceededProgress(config: AwbConfig, body: CliLoginProgressBody): Promise<boolean> {
  const delays = succeededRetryDelaysMsOverride ?? DEFAULT_SUCCEEDED_RETRY_DELAYS_MS;
  for (const delayMs of delays) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const outcome = await postCliLoginProgressRaw(config, body);
    if (outcome === 'ok') return true;
    if (outcome === 'permanent') break;
  }
  log(
    `cli-login progress: succeeded report for session=${body.session_id} could not be delivered after retries. ` +
      `The harvested credential is NOT lost — it remains on disk in the isolated CODEX_HOME (deliberately not ` +
      `deleted) for manual recovery. Investigate connectivity to the AWB server.`,
  );
  return false;
}

/** Transport-only variant of {@link postCliLoginProgress} — the outbox replay
 *  path calls this directly (never re-enqueues its own replay). */
export async function postCliLoginProgressRaw(
  config: AwbConfig,
  body: CliLoginProgressBody,
): Promise<SendOutcome> {
  try {
    const url = `${trimSlash(config.url)}/api/agent-manager/cli-login/${encodeURIComponent(body.session_id)}/progress`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(
        `cli-login progress POST failed: ${resp.status} ${resp.statusText} ` +
          `(session=${body.session_id} status=${body.status})`,
      );
      return classifyHttpSendFailure(resp.status);
    }
    return 'ok';
  } catch (err: any) {
    log(`cli-login progress POST error: ${err?.message ?? err} (session=${body.session_id} status=${body.status})`);
    return 'retryable';
  }
}

/**
 * ticket e7c87517 — manager → server ack for an `agent_trigger` dispatch,
 * closing the durable dispatch outbox loop. Called right after the manager
 * 하위 에이전트 spawn 성공은 `outcome='processed'`, spawn 중단은
 * `outcome='nack'`, 이미 진행 중인 쌍둥이 억제는 `outcome='suppressed'`로
 * 서버에 보고한다.
 * `triggerId` echoes the value received on the trigger payload (SSE
 * `field_changed`) so the server matches the ack to THAT dispatch and drops a
 * stale one. Fire-and-log: a dropped ack just means the server's reconciler
 * falls back to its processing-grace timeout before re-dispatching — the
 * durability guarantee never depends on this POST landing.
 */
export interface DispatchAckBody {
  ticket_id: string;
  role: string;
  trigger_id: string;
  outcome: 'processed' | 'nack' | 'suppressed';
  reason?: string;
  skill_snapshot_run_id?: string;
}

export async function postDispatchAck(
  config: AwbConfig,
  body: DispatchAckBody,
): Promise<void> {
  if (!body.ticket_id || !body.role) return;
  const outcome = await postDispatchAckRaw(config, body);
  // Buffered with a SHORT TTL (see outbox.ts): a replayed 'processed' ack that
  // still lands inside the server's processing-grace window prevents a
  // duplicate re-dispatch of work the manager already spawned; past that
  // window the server matches trigger_id and drops the stale ack harmlessly.
  if (outcome === 'retryable') {
    outboxSink?.enqueue('dispatch_ack', { body });
  }
}

/** Transport-only variant of {@link postDispatchAck} — classifies the failure
 *  instead of buffering it. The outbox replay path calls this directly. */
export async function postDispatchAckRaw(
  config: AwbConfig,
  body: DispatchAckBody,
): Promise<SendOutcome> {
  try {
    const url = `${trimSlash(config.url)}/api/agent-manager/dispatch/ack`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        ticket_id: body.ticket_id,
        role: body.role,
        trigger_id: body.trigger_id || '',
        outcome: body.outcome,
        reason: body.reason ?? '',
        skill_snapshot_run_id: body.skill_snapshot_run_id ?? '',
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(`dispatch ack POST failed: ${resp.status} ${resp.statusText} (ticket=${body.ticket_id.slice(0, 8)} outcome=${body.outcome})`);
      return classifyHttpSendFailure(resp.status);
    }
    return 'ok';
  } catch (err: any) {
    log(`dispatch ack POST error: ${err?.message ?? err} (ticket=${body.ticket_id.slice(0, 8)} outcome=${body.outcome})`);
    return 'retryable';
  }
}

/**
 * ticket d35b7b7d(Ontology Graph 6/7) 완료조건 4 — 같은 (agent_id, ticket_id)
 * 표본에서 graph_ MCP 툴 대 네이티브 Grep/Read/Bash 호출 비율을 비교하기 위한
 * 집계 카운트 전송. ticket-session-manager.ts가 턴 하나가 끝날 때마다(턴 경계
 * 사이에는 누적만 하고 전송하지 않음) 그 턴에서 관측된 카운트를 이걸로
 * 보고한다 — postOutputLiveness와 같은 REST-only 패턴(fire-and-forget,
 * retryApiKey 폴백), 새 SSE 이벤트 타입 아님(reporter 결정, d35b7b7d 코멘트).
 * 서버는 호출당 로그 라인이 아니라 이 집계값 하나만 기록한다(LogService
 * ring 2000-cap 보호). Claude CLI stream-json 경로에서만 관측 가능 —
 * ticket-session-manager.ts의 `_onStdoutParsed`가 이 카운트를 쌓는 지점 자체가
 * `parsed.raw?.type === 'assistant'` 분기 안에 있고, 그 분기는 Codex/
 * Gemini/커스텀 등 비-JSON 어댑터에는 도달하지 않는다(같은 파일의 "Non-JSON
 * adapters" 코멘트 참고) — 그 CLI들은 이 표본에서 데이터 없음으로 남는다.
 */
export async function postToolCallTelemetry(
  config: AwbConfig,
  apiKey: string,
  body: { agent_id: string; ticket_id: string; role: string; graph_calls: number; native_calls: number },
): Promise<void> {
  if (!body.agent_id || !body.ticket_id || (body.graph_calls <= 0 && body.native_calls <= 0)) return;
  try {
    const url = `${trimSlash(config.url)}/api/agent-manager/tool-call-telemetry`;
    const effectiveKey = apiKey || config.apiKey;
    const send = (key: string) => fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': key,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let resp = await send(effectiveKey);
    if (!resp.ok && (resp.status === 401 || resp.status === 403)
      && config.retryApiKey && config.retryApiKey !== effectiveKey) {
      log(`tool-call-telemetry POST ${resp.status} with session key — retrying with manager key (ticket=${body.ticket_id})`);
      resp = await send(config.retryApiKey);
    }
    if (!resp.ok) {
      log(`tool-call-telemetry POST failed: ${resp.status} ${resp.statusText} (ticket=${body.ticket_id})`);
    }
  } catch (err: any) {
    log(`tool-call-telemetry POST error: ${err?.message ?? err} (ticket=${body.ticket_id})`);
  }
}

/**
 * ticket fdc69c13 — manager → server output-liveness heartbeat. Called
 * (throttled by OUTPUT_LIVENESS_MIN_INTERVAL_MS) whenever a ticket subagent
 * emits model output, so the server's TicketSupervisor knows the
 * (agent,ticket,role) strand is alive and must NOT be force-respawned into the
 * exit-143 deathloop. Fire-and-log: a dropped heartbeat just means the
 * supervisor falls back to ticket-write staleness for that window. `apiKey` is
 * the effective (managed-agent-or-manager) key so the report authenticates even
 * when the child runs as a managed agent. (ticket 23253aeb) 이 per-agent 키가
 * stale/스코프 이탈(401/403)이면, 포기하기 전에 이 파일의 chat-room 발신
 * 함수들과 동일한 방식으로 `config.retryApiKey`로 한 번 더 재시도한다.
 */
export async function postOutputLiveness(
  config: AwbConfig,
  apiKey: string,
  body: { agent_id: string; ticket_id: string; role: string },
): Promise<void> {
  if (!body.agent_id || !body.ticket_id) return;
  try {
    const url = `${trimSlash(config.url)}/api/agent-manager/output-liveness`;
    const effectiveKey = apiKey || config.apiKey;
    const send = (key: string) => fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': key,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let resp = await send(effectiveKey);
    if (!resp.ok && (resp.status === 401 || resp.status === 403)
      && config.retryApiKey && config.retryApiKey !== effectiveKey) {
      log(`output-liveness POST ${resp.status} with session key — retrying with manager key (ticket=${body.ticket_id})`);
      resp = await send(config.retryApiKey);
    }
    if (!resp.ok) {
      log(`output-liveness POST failed: ${resp.status} ${resp.statusText} (ticket=${body.ticket_id})`);
    }
  } catch (err: any) {
    log(`output-liveness POST error: ${err?.message ?? err} (ticket=${body.ticket_id})`);
  }
}

/**
 * ST-7 — pull a managed agent's record from AWB. Used when the manager
 * receives a spawn_agent / set_working_dir command and needs to know the
 * canonical working_dir / cli for that agent identity. Returns null on any
 * failure; caller decides whether to surface error or fall through.
 *
 * Endpoint switched from /api/agents/:id (user-session gated, always 401
 * for the manager's agent apiKey) to the manager-auth peer at
 * /api/agent-manager/managed-agents/:id, which validates ownership
 * server-side (target.manager_agent_id === caller). Server also enriches
 * spawn_agent args at dispatch time, so a 404/403 here is no longer
 * fatal — the SSE payload typically already carries the same fields.
 */
export async function fetchAgentRecord(
  config: AwbConfig,
  agentId: string,
): Promise<{
  id: string;
  name: string;
  type: string;
  working_dir: string;
  manager_agent_id: string | null;
  credential_id?: string | null;
  model?: string | null;
  runtime_config?: import('./runtime/runtime-types.js').AgentRuntimeConfig | null;
} | null> {
  if (!agentId) return null;
  try {
    const url = `${trimSlash(config.url)}/api/agent-manager/managed-agents/${encodeURIComponent(agentId)}`;
    const resp = await fetch(url, {
      headers: {
        'X-Agent-Key': config.apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(`agent fetch failed: ${resp.status} ${resp.statusText} (agent=${agentId})`);
      return null;
    }
    return await resp.json() as any;
  } catch (err: any) {
    log(`agent fetch error: ${err?.message ?? err} (agent=${agentId})`);
    return null;
  }
}

/**
 * ST-6: rotate-and-fetch the apiKey for a managed agent this manager owns.
 * The server validates ownership (Agent[target].manager_agent_id === manager's
 * agent_id) and returns the raw key once. The manager persists the key into
 * `<MANAGER_HOME>/agents/<agent_id>/apikey` and embeds it in a per-agent
 * mcp-config.json so spawned subagents authenticate as the managed agent.
 *
 * Returns null on any failure — caller decides whether to throw / retry.
 */
/**
 * Fetch the decrypted CLI credential for a managed agent the manager owns.
 * Returns null when the agent has no credential set (server returns 204) and
 * also on any error (manager falls back to operator-HOME defaults). The
 * payload shape mirrors the server's
 * `/api/agent-manager/managed-agents/:id/credential` route.
 */
export async function fetchAgentCredential(
  config: AwbConfig,
  agentId: string,
  accountId?: string,
): Promise<{ credential_id: string; provider: string; fields: Record<string, string> } | null> {
  if (!agentId) return null;
  try {
    const query = accountId ? `?account_id=${encodeURIComponent(accountId)}` : '';
    const url = `${trimSlash(config.url)}/api/agent-manager/managed-agents/${encodeURIComponent(agentId)}/credential${query}`;
    const resp = await fetch(url, {
      headers: {
        'X-Agent-Key': config.apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // 204 = agent has no credential_id set — caller treats as "use operator HOME".
    if (resp.status === 204) return null;
    if (!resp.ok) {
      log(`agent credential fetch failed: ${resp.status} ${resp.statusText} (agent=${agentId})`);
      return null;
    }
    const body = (await resp.json()) as any;
    if (!body || typeof body !== 'object' || typeof body.provider !== 'string') return null;
    return {
      credential_id: typeof body.credential_id === 'string' ? body.credential_id : '',
      provider: body.provider,
      fields: body.fields && typeof body.fields === 'object' ? body.fields : {},
    };
  } catch (err: any) {
    log(`agent credential fetch error: ${err?.message ?? err} (agent=${agentId})`);
    return null;
  }
}

export async function fetchRepositoryCredential(
  config: AwbConfig,
  resourceId: string,
  agentId: string,
  accountId?: string,
): Promise<{ username?: string; token: string } | null> {
  return (await fetchRepositoryCredentialStatus(config, resourceId, agentId, accountId)).credential;
}

export interface RepositoryCredentialStatus {
  credential: { username?: string; token: string } | null;
  failure: string | null;
}

/** 자격 증명 부재(204)와 조회 실패를 구분하되 비밀 원문은 호출자에게만 반환한다.
 *
 *  board-less 서버는 저장소를 Project 로 옮기고(옛 resource 와 **같은 id**)
 *  `/projects/:id/git-credential` 을 정본으로 둔다. 그 경로가 404 인 구버전 서버만
 *  `/resources/:id/git-credential` 로 다시 묻는다 — 신 서버는 옛 경로도 alias 로
 *  유지하지만, 정본을 먼저 물어야 project 전용 조회 실패가 alias 에 가려지지 않는다. */
export async function fetchRepositoryCredentialStatus(
  config: AwbConfig,
  resourceId: string,
  agentId: string,
  accountId?: string,
): Promise<RepositoryCredentialStatus> {
  if (!resourceId || !agentId) return { credential: null, failure: 'credential_lookup_not_applicable' };
  try {
    const accountQuery = accountId ? `&account_id=${encodeURIComponent(accountId)}` : '';
    const credentialUrl = (collection: 'projects' | 'resources') =>
      `${trimSlash(config.url)}/api/agent-manager/${collection}/${encodeURIComponent(resourceId)}/git-credential?agent_id=${encodeURIComponent(agentId)}${accountQuery}`;
    const request = (url: string) => fetch(url, {
      headers: { 'X-Agent-Key': config.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let resp = await request(credentialUrl('projects'));
    if (resp.status === 404) resp = await request(credentialUrl('resources'));
    if (resp.status === 204) return { credential: null, failure: null };
    if (!resp.ok) {
      log(`repository credential fetch failed: ${resp.status} (resource=${resourceId.slice(0, 8)})`);
      return { credential: null, failure: `http_${resp.status}` };
    }
    const body = await resp.json() as any;
    return typeof body?.token === 'string' && body.token
      ? { credential: { username: typeof body.username === 'string' ? body.username : undefined, token: body.token }, failure: null }
      : { credential: null, failure: 'invalid_response' };
  } catch (err: any) {
    log(`repository credential fetch error: ${err?.message ?? err} (resource=${resourceId.slice(0, 8)})`);
    return { credential: null, failure: 'request_failed' };
  }
}

/**
 * Fetch a single chat attachment (with base64 body) for the agent-key holder.
 * Mirrors the user-session GET /api/chat-rooms/:roomId/attachments/:id but
 * gated by AgentAuthGuard + participant check, so the manager can pull
 * attachment bytes for vision / file delivery to subagent prompts without
 * needing a user session.
 */
export async function fetchChatAttachment(
  config: AwbConfig,
  roomId: string,
  attachmentId: string,
): Promise<{
  id: string;
  file_name: string;
  file_mimetype: string;
  file_size: number;
  file_data: string;
  download_url: string;
} | null> {
  if (!roomId || !attachmentId) return null;
  try {
    const url = `${trimSlash(config.url)}/api/agent/chat-rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(attachmentId)}`;
    const resp = await fetch(url, {
      headers: {
        'X-Agent-Key': config.apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(`Chat attachment fetch failed: ${resp.status} ${resp.statusText} (room=${roomId} att=${attachmentId})`);
      return null;
    }
    const body = (await resp.json()) as any;
    if (!body || typeof body !== 'object' || typeof body.file_data !== 'string') {
      return null;
    }
    return body;
  } catch (err: any) {
    log(`Chat attachment fetch error: ${err?.message ?? err} (room=${roomId} att=${attachmentId})`);
    return null;
  }
}

/**
 * Send a message to an AWB chat room on behalf of an agent.
 * Fire-and-log on failure — caller is a best-effort fallback path.
 *
 * `opts.type`:
 *   - 'message'  (default) — real chat reply, kept in agent history replay.
 *   - 'progress' — tool-call heartbeat, stripped from agent history replay
 *                  but rendered compactly in the human-facing UI. Used by
 *                  ChatSessionManager#emitProgress.
 */
export async function postChatRoomMessage(
  config: AwbConfig,
  roomId: string,
  agentId: string,
  content: string,
  // `metadata` (ticket 24694916): structured ticket-action refs the ChatSessionManager
  // captured from mcp__awb__* tool results. Forwarded to the agent-api send endpoint,
  // which sanitizes + persists it so the client renders reliable ticket cards.
  opts?: { type?: 'message' | 'progress'; metadata?: unknown },
): Promise<boolean> {
  if (!roomId || !content) return false;
  const outcome = await postChatRoomMessageRaw(config, roomId, agentId, content, opts);
  // Buffer real replies only — a replayed `progress` heartbeat is stale noise
  // by the time the server is reachable again (and the turn it narrated has
  // long since ended), so progress stays fire-and-log.
  if (outcome === 'retryable' && opts?.type !== 'progress') {
    outboxSink?.enqueue('chat_message', {
      room_id: roomId,
      agent_id: agentId,
      content,
      opts: opts ?? null,
    });
  }
  return outcome === 'ok';
}

/** Transport-only variant of {@link postChatRoomMessage} — classifies the
 *  failure instead of buffering it. The outbox replay path calls this directly. */
export async function postChatRoomMessageRaw(
  config: AwbConfig,
  roomId: string,
  agentId: string,
  content: string,
  opts?: { type?: 'message' | 'progress'; metadata?: unknown } | null,
): Promise<SendOutcome> {
  if (!roomId || !content) return 'permanent';
  try {
    const url = `${trimSlash(config.url)}/api/agent/chat-rooms/${encodeURIComponent(roomId)}/messages`;
    const body: Record<string, unknown> = { agent_id: agentId, content };
    if (opts?.type && opts.type !== 'message') body.type = opts.type;
    if (opts?.metadata) body.metadata = opts.metadata;
    const send = (apiKey: string) => fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let resp = await send(config.apiKey);
    if (!resp.ok && (resp.status === 401 || resp.status === 403)
      && config.retryApiKey && config.retryApiKey !== config.apiKey) {
      log(`chat fallback POST ${resp.status} with session key — retrying with manager key (room=${roomId})`);
      resp = await send(config.retryApiKey);
    }
    if (!resp.ok) {
      log(`chat fallback POST failed: ${resp.status} ${resp.statusText} (room=${roomId})`);
      return classifyHttpSendFailure(resp.status);
    }
    return 'ok';
  } catch (err: any) {
    log(`chat fallback POST error: ${err?.message ?? err} (room=${roomId})`);
    return 'retryable';
  }
}

/**
 * ticket e18be8ff — push a chat session's current keep-alive / live
 * background-task-count snapshot so the room UI can render "백그라운드 작업
 * N개 실행 중 · keep-alive 잔여 XX분". Same posture as the room typing
 * indicator: fire-and-log, no outbox buffering — a dropped push just means
 * the badge is stale until the next recheck (idle timer / applyKeepAlive),
 * never a correctness issue for the session itself.
 */
export async function postChatRoomSessionStatus(
  config: AwbConfig,
  roomId: string,
  agentId: string,
  body: { keep_alive_until_ms: number | null; background_task_count: number }
    | { report_turn: { report_id: string; status: string; reset?: string } },
): Promise<string | undefined> {
  if (!roomId || !agentId) return;
  try {
    const url = `${trimSlash(config.url)}/api/agent/chat-rooms/${encodeURIComponent(roomId)}/session-status`;
    const payload = JSON.stringify({ agent_id: agentId, ...body });
    const send = (apiKey: string) => fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: payload,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let resp = await send(config.apiKey);
    if (!resp.ok && (resp.status === 401 || resp.status === 403)
      && config.retryApiKey && config.retryApiKey !== config.apiKey) {
      resp = await send(config.retryApiKey);
    }
    if (resp.ok && 'report_turn' in body) return (await resp.json() as { status: string }).status;
    if (!resp.ok) {
      log(`session-status POST failed: ${resp.status} ${resp.statusText} (room=${roomId})`);
    }
  } catch (err: any) {
    log(`session-status POST error: ${err?.message ?? err} (room=${roomId})`);
  }
}

/**
 * Post a silent-exit system comment on a ticket. Used by the agent-manager
 * when a ticket subagent (persistent or one-shot) exits without ever
 * calling `add_comment` OR with a non-zero exit code — leaving no audit
 * trail on the ticket. The server endpoint (`AgentAuthGuard`-gated) creates
 * a `type='system'` Comment and emits the standard activity event so SSE
 * board_update cascades to Reviewer triggers normally.
 *
 * Fire-and-log on failure — losing the fallback comment is unfortunate but
 * the subagent already exited, so retrying is the operator's job.
 */
export async function postSilentExitSystemComment(
  config: AwbConfig,
  ticketId: string,
  body: {
    content: string;
    exit_code: number | null;
    cycle_trigger_id?: string;
    role?: string;
    actor_name?: string;
    agent_id?: string;
    subagent_session_id?: string;
    cycle_started_at?: string;
    silent_exit_attempt?: number;
    terminal_reason?: string;
    silent_exit_family_key?: string;
    silent_exit_retry_count?: number;
  },
): Promise<'created' | 'suppressed' | 'failed'> {
  if (!ticketId || !body.content) return 'failed';
  const graceDelayMs = config.silentExitVerifyDelayMs ?? 500;
  if (graceDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, graceDelayMs));
  }
  const { outcome, result } = await postSilentExitSystemCommentRaw(config, ticketId, body);
  if (outcome === 'retryable') {
    outboxSink?.enqueue('silent_exit_comment', { ticket_id: ticketId, body });
  }
  return result;
}

export async function startMentionAuditRun(
  config: AwbConfig,
  ticketId: string,
  body: { cycle_trigger_id: string; agent_id: string; role?: string; attempt: number; subagent_session_id?: string },
): Promise<{ run_token: string; attempt: number } | null> {
  try {
    const resp = await fetch(`${trimSlash(config.url)}/api/agent/tickets/${encodeURIComponent(ticketId)}/mention-audit-runs/start`, {
      method: 'POST',
      headers: { 'X-Agent-Key': config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return resp.ok ? await resp.json() : null;
  } catch {
    return null;
  }
}

export async function completeMentionAuditRun(
  config: AwbConfig,
  ticketId: string,
  runToken: string,
  exitCode: number | null,
): Promise<{ decision: 'succeeded' | 'retry' | 'retry_claimed' | 'failed'; attempt: number; reason?: string } | null> {
  try {
    const resp = await fetch(`${trimSlash(config.url)}/api/agent/tickets/${encodeURIComponent(ticketId)}/mention-audit-runs/${encodeURIComponent(runToken)}/complete`, {
      method: 'POST',
      headers: { 'X-Agent-Key': config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ exit_code: exitCode }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return resp.ok ? await resp.json() : null;
  } catch {
    return null;
  }
}

export async function failMentionAuditRetrySpawn(
  config: AwbConfig,
  ticketId: string,
  runToken: string,
): Promise<{ decision: 'failed'; attempt: 1; reason: string; family_key?: string } | null> {
  try {
    const resp = await fetch(
      `${trimSlash(config.url)}/api/agent/tickets/${encodeURIComponent(ticketId)}/mention-audit-runs/${encodeURIComponent(runToken)}/retry-spawn-failed`,
      {
        method: 'POST',
        headers: { 'X-Agent-Key': config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    return resp.ok ? await resp.json() : null;
  } catch {
    return null;
  }
}

/** Transport-only variant of {@link postSilentExitSystemComment} — no grace
 *  delay (the exit it narrates is long past by replay time) and classifies the
 *  failure instead of buffering it. The outbox replay path calls this directly.
 *  (ticket 23253aeb) 1차 키에서 401/403을 받으면 실패로 분류하기 전에
 *  `config.retryApiKey`로 한 번 더 재시도한다 — stale per-agent 키 때문에
 *  silent-exit을 설명하는 유일한 코멘트가 조용히 사라지지 않도록. */
export async function postSilentExitSystemCommentRaw(
  config: AwbConfig,
  ticketId: string,
  body: Parameters<typeof postSilentExitSystemComment>[2],
): Promise<{ outcome: SendOutcome; result: 'created' | 'suppressed' | 'failed' }> {
  if (!ticketId || !body?.content) return { outcome: 'permanent', result: 'failed' };
  try {
    const url = `${trimSlash(config.url)}/api/agent/tickets/${encodeURIComponent(ticketId)}/silent-exit-comment`;
    const send = (apiKey: string) => fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let resp = await send(config.apiKey);
    if (!resp.ok && (resp.status === 401 || resp.status === 403)
      && config.retryApiKey && config.retryApiKey !== config.apiKey) {
      log(`silent-exit comment POST ${resp.status} with session key — retrying with manager key (ticket=${ticketId})`);
      resp = await send(config.retryApiKey);
    }
    if (!resp.ok) {
      log(
        `silent-exit comment POST failed: ${resp.status} ${resp.statusText} (ticket=${ticketId})`,
      );
      return { outcome: classifyHttpSendFailure(resp.status), result: 'failed' };
    }
    const result = await resp.json().catch(() => null);
    return { outcome: 'ok', result: result?.suppressed === true ? 'suppressed' : 'created' };
  } catch (err: any) {
    log(`silent-exit comment POST error: ${err?.message ?? err} (ticket=${ticketId})`);
    return { outcome: 'retryable', result: 'failed' };
  }
}

export async function provisionManagedAgentApiKey(
  config: AwbConfig,
  agentId: string,
  accountId?: string,
): Promise<{ raw_key: string; key_id: string; agent_id: string; account_id: string } | null> {
  if (!agentId) return null;
  // Runtime identities have no Agent row or legacy managed-agent key route.
  if (/^rt-[a-f0-9]{16}$/.test(agentId)) {
    const issued = await provisionRuntimeApiKey(config, agentId, accountId || '');
    return issued ? { ...issued, agent_id: agentId } : null;
  }
  try {
    const query = accountId ? `?account_id=${encodeURIComponent(accountId)}` : '';
    const url = `${trimSlash(config.url)}/api/agent-manager/managed-agents/${encodeURIComponent(agentId)}/apikey/provision${query}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': config.apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(`apiKey provision failed: ${resp.status} ${resp.statusText} (agent=${agentId})`);
      return null;
    }
    return await resp.json() as any;
  } catch (err: any) {
    log(`apiKey provision error: ${err?.message ?? err} (agent=${agentId})`);
    return null;
  }
}

/**
 * P4c-2a: issue an account-scoped API key bound to a runtime tuple identity
 * (`rt-<hex16}`, no Agent row). The server binds it to this host (host_id from
 * our own pairing-time key) and returns the raw key once; the manager persists
 * it under the runtime key dir like a per-agent key. Returns null on any
 * failure — the caller falls back to the legacy miss path.
 */
export async function provisionRuntimeApiKey(
  config: AwbConfig,
  key: string,
  accountId: string,
  label?: string,
): Promise<{ raw_key: string; key_id: string; key: string; account_id: string } | null> {
  if (!key || !accountId) return null;
  try {
    const url = `${trimSlash(config.url)}/api/agent-manager/runtime-keys/provision`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ key, account_id: accountId, label: (label || '').slice(0, 80) || undefined }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(`runtime key provision failed: ${resp.status} ${resp.statusText} (key=${key})`);
      return null;
    }
    return await resp.json() as any;
  } catch (err: any) {
    log(`runtime key provision error: ${err?.message ?? err} (key=${key})`);
    return null;
  }
}

/**
 * Hand AWB the work a planned restart interrupted (restart-resume.ts). `retry`
 * = AWB could not be reached (keep the record); `rejected` = AWB answered 4xx
 * (sending it again cannot help).
 */
export async function postRestartResume(
  config: AwbConfig,
  body: Record<string, unknown>,
): Promise<{ status: 'ok' | 'retry' | 'rejected'; detail: string }> {
  try {
    const resp = await fetch(`${trimSlash(config.url)}/api/agent-manager/restart-resume`, {
      method: 'POST',
      headers: { 'X-Agent-Key': config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await resp.text().catch(() => '');
    if (resp.ok) return { status: 'ok', detail: text.slice(0, 300) };
    const retryable = resp.status >= 500 || resp.status === 408 || resp.status === 429;
    return { status: retryable ? 'retry' : 'rejected', detail: `${resp.status} ${text.slice(0, 200)}` };
  } catch (err: any) {
    return { status: 'retry', detail: err?.message ?? String(err) };
  }
}

/**
 * Ask the server to immediately re-push agent_trigger(s) for the given
 * (ticket, role) work a just-restarted managed agent was interrupted on.
 * Used by restart_agent right after the fresh spawn so the agent resumes on
 * the new credential without waiting for TicketSupervisorService's ~30-min
 * stale sweep. Server validates manager ownership of the agent and emits
 * each trigger with force_respawn + bypassFocus. Returns the server's
 * emitted/skipped counts, or null on any transport failure (the supervisor
 * remains the backstop, so a failed re-push only delays resume — it never
 * loses the work).
 */
export async function requestManagerTriggerRepush(
  config: AwbConfig,
  agentId: string,
  items: Array<{ ticket_id: string; role: string }>,
): Promise<{ emitted: number; skipped: number } | null> {
  if (!agentId || !Array.isArray(items) || items.length === 0) {
    return { emitted: 0, skipped: 0 };
  }
  try {
    const url = `${trimSlash(config.url)}/api/agent-manager/managed-agents/${encodeURIComponent(agentId)}/resume-triggers`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ items }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      log(`resume-triggers POST failed: ${resp.status} ${resp.statusText} (agent=${agentId})`);
      return null;
    }
    return (await resp.json()) as any;
  } catch (err: any) {
    log(`resume-triggers POST error: ${err?.message ?? err} (agent=${agentId})`);
    return null;
  }
}

// ─── Agent Session (CLI 직접 세션) ──────────────────────────────────────────
// 서버 contract: apps/server/src/modules/agent-sessions/agent-sessions-agent.controller.ts.
// 매니저 자신의 키로 (1) list/history/open RPC 응답, (2) 라이브 스트림 중계,
// (3) 상태 patch 를 보낸다. 라이브 트래픽은 시간 민감이라 outbox 에 넣지 않는다 —
// 기록은 CLI 홈에 있으므로 유실돼도 history 로 다시 읽힌다. `manager_id` 는 dev 모드
// (AGENT_DEV_MODE, 키 검증 생략)에서 서버가 호출자 identity 로 읽는다.

export interface AgentSessionRef {
  manager_id: string;
  cli: string;
  session_id: string;
}

export interface AgentSessionEventInput {
  type: string;
  payload: Record<string, unknown>;
  turn_id?: string;
  seq?: number;
  id?: string;
  created_at?: string;
}

export interface AgentSessionConfigOptionPatch {
  config_id: string;
  name: string;
  description?: string;
  category: string;
  type: string;
  current_value: string | boolean | null;
  /**
   * `efforts`: on a `model` choice, the effort levels a session on that model accepts, as the adapter
   * listed them (server host-models.service.ts builds every effort picker from these).
   */
  options: Array<{ value: string; name: string; description?: string; group?: string; efforts?: string[] }>;
}

export interface AgentSessionAuthPatch {
  source: 'credential' | 'operator';
  kind: string;
  label: string;
  detail?: string;
  account?: { email?: string; organization?: string; plan?: string };
}

export interface AgentSessionStatePatch {
  /** Process identity + monotonic state order, shared by events, heartbeat and RPC reads. */
  state_id?: string;
  state_seq?: number;
  turn_id?: string;
  status?: string;
  cwd?: string;
  title?: string;
  current_mode?: string | null;
  available_modes?: Array<{ id: string; name: string; description?: string }> | null;
  /** ACP session config options(모델·reasoning …) 전체 목록 — 서버 스냅샷 `config_options`. */
  config_options?: AgentSessionConfigOptionPatch[] | null;
  /** slash command 목록 — 서버 스냅샷 `available_commands`. */
  available_commands?: Array<{ name: string; description: string; input_hint?: string }> | null;
  /** 이 세션이 어떤 계정으로 도는지 — 서버 스냅샷 `auth`. */
  auth?: AgentSessionAuthPatch | null;
  /** 계정의 로그인(agent-env)을 받지 못한 채 떴으면 그 까닭 — 서버 스냅샷 `logins_missing`. */
  logins_missing?: string | null;
  resume_supported?: boolean;
  last_error?: string | null;
  reason?: string;
}

export interface AgentSessionRestResult {
  ok: boolean;
  status: number;
  body?: any;
}

async function sendAgentSessionRequest(
  config: AwbConfig,
  method: 'POST' | 'PATCH',
  url: string,
  payload: string | Uint8Array<ArrayBuffer>,
  label: string,
  /** 로그 접두어 — 같은 전송 경로를 쓰는 표면이 둘이라(세션/터미널) 로그에서 구분한다. */
  surface = 'agent-session',
  extraHeaders: Record<string, string> = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<AgentSessionRestResult> {
  const started = performance.now();
  try {
    const resp = await fetch(url, {
      method,
      headers: { 'X-Agent-Key': config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json', ...extraHeaders },
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body: any = null;
    try { body = await resp.json(); } catch { body = null; }
    const elapsed = Math.round(performance.now() - started);
    if (elapsed >= 2_000) log(`${surface} ${label} ${method} took ${elapsed}ms (HTTP ${resp.status})`);
    if (!resp.ok) log(`${surface} ${label} ${method} failed: HTTP ${resp.status} ${body?.error ?? ''}`.trim());
    return { ok: resp.ok, status: resp.status, body };
  } catch (err: any) {
    log(`${surface} ${label} ${method} error: ${err?.message ?? err}`);
    return { ok: false, status: 0 };
  }
}

function agentSessionPath(ref: AgentSessionRef): string {
  return `${encodeURIComponent(ref.manager_id)}/${encodeURIComponent(ref.cli)}/${encodeURIComponent(ref.session_id)}`;
}

const gzipAsync = promisify(gzip);
/**
 * 이만큼 넘는 세션 RPC 응답은 gzip 으로 보낸다(`Content-Encoding: gzip` — 서버의 json 파서가 풀어 읽는다).
 * 기록(최대 6MiB)은 글자라 몇 분의 일로 줄어, 서버 앞에 본문 상한이 작은 프록시(nginx 기본 1MB 등)가
 * 있어도 대부분 통과한다. 서버 쪽 상한은 **푼 크기**로 재므로 서버 상한을 비껴가는 수단은 아니다.
 */
const RPC_GZIP_MIN_BYTES = 64 * 1024;

export type AgentSessionRpcBody = { ok: boolean; result?: unknown; error?: string; code?: string };

export async function postAgentSessionRpcResponse(
  config: AwbConfig,
  managerId: string,
  requestId: string,
  body: AgentSessionRpcBody,
  /** 로그용 — 어떤 요청의 응답이 실패했는지 로그만 보고 알 수 있어야 한다. */
  op = '',
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<AgentSessionRestResult> {
  if (!requestId) return { ok: false, status: 0 };
  const url = `${trimSlash(config.url)}/api/agent/sessions/rpc/${encodeURIComponent(requestId)}`;
  const payload = JSON.stringify({ manager_id: managerId, ...body });
  const bytes = Buffer.byteLength(payload);
  const label = `rpc(${requestId.slice(0, 8)}${op ? ` ${op}` : ''} ${(bytes / 1048576).toFixed(2)}MiB)`;
  if (bytes >= RPC_GZIP_MIN_BYTES) {
    const sent = await sendAgentSessionRequest(config, 'POST', url, new Uint8Array(await gzipAsync(payload)), `${label} gzip`, 'agent-session', { 'Content-Encoding': 'gzip' }, timeoutMs);
    // 압축 본문을 거절하는 중간 장비(415)에만 원문으로 다시 보낸다.
    if (sent.status !== 415) return sent;
  }
  return sendAgentSessionRequest(config, 'POST', url, payload, label, 'agent-session', {}, timeoutMs);
}

/**
 * CLI Memory RPC 응답(docs/cli-memory.md). 스캔 응답은 메모리 파일 내용을 싣고 수 MiB 가 될 수
 * 있어 세션 RPC 와 같은 규칙으로 큰 본문은 gzip 으로 보낸다.
 */
export async function postCliMemoryRpcResponse(
  config: AwbConfig,
  managerId: string,
  requestId: string,
  body: AgentSessionRpcBody,
  op = '',
): Promise<AgentSessionRestResult> {
  if (!requestId) return { ok: false, status: 0 };
  const url = `${trimSlash(config.url)}/api/agent/cli-memory/rpc/${encodeURIComponent(requestId)}`;
  const payload = JSON.stringify({ manager_id: managerId, ...body });
  const bytes = Buffer.byteLength(payload);
  const label = `rpc(${requestId.slice(0, 8)}${op ? ` ${op}` : ''} ${(bytes / 1048576).toFixed(2)}MiB)`;
  if (bytes >= RPC_GZIP_MIN_BYTES) {
    const sent = await sendAgentSessionRequest(config, 'POST', url, new Uint8Array(await gzipAsync(payload)), `${label} gzip`, 'cli-memory', { 'Content-Encoding': 'gzip' });
    if (sent.status !== 415) return sent;
  }
  return sendAgentSessionRequest(config, 'POST', url, payload, label, 'cli-memory');
}

export async function postAgentSessionEvents(
  config: AwbConfig,
  ref: AgentSessionRef,
  events: AgentSessionEventInput[],
  state?: AgentSessionStatePatch | null,
): Promise<AgentSessionRestResult> {
  if (!ref.session_id || (events.length === 0 && !state)) return { ok: true, status: 204 };
  const url = `${trimSlash(config.url)}/api/agent/sessions/${agentSessionPath(ref)}/events`;
  const payload = JSON.stringify({ manager_id: ref.manager_id, events, state: state ?? undefined });
  return sendAgentSessionRequest(config, 'POST', url, payload, `events(${ref.session_id.slice(0, 8)})`);
}

export async function patchAgentSessionState(
  config: AwbConfig,
  ref: AgentSessionRef,
  state: AgentSessionStatePatch,
): Promise<AgentSessionRestResult> {
  if (!ref.session_id) return { ok: false, status: 0 };
  const url = `${trimSlash(config.url)}/api/agent/sessions/${agentSessionPath(ref)}`;
  return sendAgentSessionRequest(config, 'PATCH', url, JSON.stringify({ manager_id: ref.manager_id, ...state }), `state(${ref.session_id.slice(0, 8)})`);
}

/**
 * 운영자가 승인한 권한 상승 명령의 **정본** argv 를 받아 온다(실행 직전).
 *
 * SSE 페이로드에는 request_id 만 오고 명령은 오지 않는다. 명령을 페이로드로
 * 받으면 "운영자가 화면에서 읽고 승인한 것" 과 "실제로 도는 것" 이 갈라질 여지가
 * 생기고, 그 순간 승인이라는 개념 자체가 무의미해진다. 그래서 여기서 다시 받아 온다.
 */
export async function claimPrivilegedCommand(
  config: AwbConfig,
  instanceId: string,
  requestId: string,
): Promise<{ request_id: string; command: string; args: string[]; cwd: string | null } | null> {
  try {
    const qs = new URLSearchParams({ instance_id: instanceId });
    const url = `${trimSlash(config.url)}/api/agent/privileged-command/${encodeURIComponent(requestId)}?${qs}`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: { 'X-Agent-Key': config.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      let reason = `http_${resp.status}`;
      try {
        reason = (await resp.json())?.error || reason;
      } catch {
        /* 본문 없음 */
      }
      log(`privileged command claim failed: ${reason}`);
      return null;
    }
    const body = await resp.json();
    if (!body || typeof body.command !== 'string') return null;
    return {
      request_id: String(body.request_id ?? requestId),
      command: body.command,
      args: Array.isArray(body.args) ? body.args.map((a: unknown) => String(a)) : [],
      cwd: typeof body.cwd === 'string' && body.cwd ? body.cwd : null,
    };
  } catch (err: any) {
    log(`privileged command claim error: ${err?.message ?? err}`);
    return null;
  }
}

/** 권한 상승 명령의 실행 결과를 서버에 돌려준다 — 요청한 agent 가 이걸 읽는다. */
export async function postPrivilegedCommandResult(
  config: AwbConfig,
  instanceId: string,
  requestId: string,
  result: { ok: boolean; output: string; failure?: string | null },
): Promise<boolean> {
  try {
    const url = `${trimSlash(config.url)}/api/agent/privileged-command/${encodeURIComponent(requestId)}/result`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Agent-Key': config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ instance_id: instanceId, ...result }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) log(`privileged command result post failed: HTTP ${resp.status}`);
    return resp.ok;
  } catch (err: any) {
    log(`privileged command result post error: ${err?.message ?? err}`);
    return false;
  }
}

/**
 * 일회용 sudo 티켓의 비밀번호를 서버에서 **한 번** 받아 온다.
 *
 * SSE 로 오는 것은 티켓 id 뿐이고 비밀번호는 이 HTTPS 왕복으로만 온다 — 세션
 * credential 이 `GET /api/agent/sessions/credential/:id` 로 오는 것과 같은 모양,
 * 같은 이유다(비밀값을 이벤트 페이로드·원장·활동 로그에 남기지 않는다).
 *
 * 서버는 응답을 내주는 즉시 자기 쪽 복사본을 지운다. 그러므로 **실패해도 재시도
 * 하지 않는다** — 같은 id 로 두 번째는 언제나 404 다. 운영자가 다시 누르는 것이
 * 정상 복구 경로다.
 *
 * 반환값은 절대 로그에 남기지 않는다(호출부 포함).
 */
export async function fetchSudoTicket(
  config: AwbConfig,
  ticketId: string,
): Promise<{ password: string; scope: Record<string, any> } | null> {
  if (!ticketId) return null;
  try {
    const url = `${trimSlash(config.url)}/api/agent/sudo-ticket/${encodeURIComponent(ticketId)}`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: { 'X-Agent-Key': config.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      let reason = `http_${resp.status}`;
      try {
        reason = (await resp.json())?.error || reason;
      } catch {
        /* 본문 없음 — 상태 코드만으로 충분하다 */
      }
      // 사유만 남긴다. 비밀번호는 실패 경로에도 존재하지 않는다.
      log(`sudo ticket fetch failed: ${reason}`);
      return null;
    }
    const body = await resp.json();
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!password) return null;
    return { password, scope: body?.scope && typeof body.scope === 'object' ? body.scope : {} };
  } catch (err: any) {
    log(`sudo ticket fetch error: ${err?.message ?? err}`);
    return null;
  }
}

/** CLI 설정으로 이 매니저에 묶인 credential 원문(복호화됨). 204/403/404 → null (운영자 로그인으로 진행). */
export async function fetchSessionCredential(
  config: AwbConfig,
  managerId: string,
  credentialId: string,
  accountId: string,
): Promise<{ credential_id: string; provider: string; fields: Record<string, string> } | null> {
  if (!credentialId) return null;
  try {
    const qs = new URLSearchParams({ account_id: accountId || '', manager_id: managerId });
    const url = `${trimSlash(config.url)}/api/agent/sessions/credential/${encodeURIComponent(credentialId)}?${qs}`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: { 'X-Agent-Key': config.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (resp.status === 204) return null;
    if (!resp.ok) {
      let detail = '';
      try { detail = (await resp.json())?.error ?? ''; } catch { /* ignore */ }
      log(`agent-session credential fetch failed: HTTP ${resp.status} ${detail}`.trim());
      const err = new Error(`Credential fetch failed (HTTP ${resp.status}${detail ? ` ${detail}` : ''})`);
      (err as any).code = detail || `http_${resp.status}`;
      throw err;
    }
    const body = await resp.json();
    if (!body || typeof body.provider !== 'string') return null;
    return { credential_id: String(body.credential_id ?? credentialId), provider: body.provider, fields: body.fields && typeof body.fields === 'object' ? body.fields : {} };
  } catch (err: any) {
    if (err?.code) throw err;
    log(`agent-session credential fetch error: ${err?.message ?? err}`);
    throw Object.assign(new Error(`Credential fetch error: ${err?.message ?? err}`), { code: 'credential_fetch_error' });
  }
}

// ─── Terminal (Runtime Host 셸) ────────────────────────────────────────────
// 서버 contract: apps/server/src/modules/terminals/terminals-agent.controller.ts.
// agent-session 표면과 같은 규약 — 매니저 자신의 키로 (1) list/open/attach RPC 응답,
// (2) PTY 출력 중계, (3) 상태 patch 를 보낸다. 출력은 시간 민감이라 outbox 에 넣지
// 않는다(유실된 바이트는 되살릴 수 없지만, 스크롤백이 매니저에 남아 attach 가 메꾼다).

export interface TerminalRef {
  manager_id: string;
  terminal_id: string;
}

export interface TerminalOutputChunkInput {
  seq: number;
  /** base64 로 실린 원문 바이트. */
  data: string;
  created_at?: string;
}

export interface TerminalStatePatch {
  status?: string;
  cwd?: string;
  title?: string;
  cols?: number;
  rows?: number;
  pid?: number | null;
  exit_code?: number | null;
  last_error?: string | null;
  reason?: string;
}

function terminalPath(ref: TerminalRef): string {
  return `${encodeURIComponent(ref.manager_id)}/${encodeURIComponent(ref.terminal_id)}`;
}

export async function postTerminalRpcResponse(
  config: AwbConfig,
  managerId: string,
  requestId: string,
  body: { ok: boolean; result?: unknown; error?: string; code?: string },
): Promise<AgentSessionRestResult> {
  if (!requestId) return { ok: false, status: 0 };
  const url = `${trimSlash(config.url)}/api/agent/terminals/rpc/${encodeURIComponent(requestId)}`;
  return sendAgentSessionRequest(config, 'POST', url, JSON.stringify({ manager_id: managerId, ...body }), `rpc(${requestId.slice(0, 8)})`, 'terminal');
}

export async function postTerminalOutput(
  config: AwbConfig,
  ref: TerminalRef,
  chunks: TerminalOutputChunkInput[],
  state?: TerminalStatePatch | null,
): Promise<AgentSessionRestResult> {
  if (!ref.terminal_id || (chunks.length === 0 && !state)) return { ok: true, status: 204 };
  const url = `${trimSlash(config.url)}/api/agent/terminals/${terminalPath(ref)}/output`;
  const payload = JSON.stringify({ manager_id: ref.manager_id, chunks, state: state ?? undefined });
  return sendAgentSessionRequest(config, 'POST', url, payload, `output(${ref.terminal_id.slice(0, 8)})`, 'terminal');
}

export async function patchTerminalState(
  config: AwbConfig,
  ref: TerminalRef,
  state: TerminalStatePatch,
): Promise<AgentSessionRestResult> {
  if (!ref.terminal_id) return { ok: false, status: 0 };
  const url = `${trimSlash(config.url)}/api/agent/terminals/${terminalPath(ref)}`;
  return sendAgentSessionRequest(config, 'PATCH', url, JSON.stringify({ manager_id: ref.manager_id, ...state }), `state(${ref.terminal_id.slice(0, 8)})`, 'terminal');
}
