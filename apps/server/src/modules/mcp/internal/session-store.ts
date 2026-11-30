/**
 * Unified MCP session store.
 *
 * Merges the transport-session map (previously duplicated between
 * mcp-server.ts and mcp.controller.ts) with the agent-auth context map
 * (previously a standalone `sessionAuthMap` inside mcp-tools.ts) into a
 * single source of truth with a shared 10-minute idle TTL.
 *
 * Bug fix (Phase 2 C3): the old `sessionAuthMap` had no TTL — entries were
 * only removed when an explicit sessionClose notification ran. If a client
 * disconnected abnormally and the transport.onclose handler was missed, the
 * auth entry leaked forever. With the unified store every entry (transport,
 * server, auth) is tied to the same `lastActivity` timestamp and is purged
 * by the same cleanup pass.
 *
 * The singleton `sessionStore` is safe to import from multiple entry points
 * (standalone mcp-server.ts HTTP mode + NestJS McpController). Its cleanup
 * timer is started lazily via `ensureCleanupStarted()` and is idempotent —
 * the first caller wins and subsequent calls short-circuit, so the interval
 * can never be double-registered even if both entry points run in the same
 * process (e.g. during tests). The interval is `.unref()`'d so it never
 * keeps the Node.js event loop alive on its own.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { ToolProfile } from '../shared/tool-profiles';

export interface McpAgentContext {
  agentId?: string;
  /** Browser-consented user, distinct from any Host or runtime identity. */
  userId?: string;
  canManageKeys?: boolean;
  offlineAccess?: boolean;
  agentName?: string;
  accountId?: string;
  scope?: string;
  source: 'db' | 'env' | 'dev-mode' | 'oauth';
  keyId?: string;
  // P4c-2b: runtime-tuple identity (`rt-<hex16>`) for host-bound keys that
  // carry no Agent row. agentId for such sessions is the HOST uuid (stable,
  // uuid-shaped so Postgres uuid-column lookups degrade to null instead of
  // throwing); runtimeKey is what orchestration gates compare against stored
  // rt- assignee/orchestrator ids.
  runtimeKey?: string;
  // Role + ticket context the plugin's subagent-manager pins per spawn via
  // X-AWB-Subagent-Role / X-AWB-Subagent-Ticket-Id headers. Lets server-side
  // tools (add_comment, etc.) attribute work to the role the subagent is
  // acting as without making every tool call carry the role explicitly.
  // Empty when the caller is a top-level Runtime Host session or a chat session.
  subagentRole?: string;
  subagentTicketId?: string;
  // Trigger source the subagent was spawned for, pinned by the agent-manager
  // alongside role + ticket. Lets sensitive tools distinguish the post-Done
  // retrospective path from other reviewer wake-ups on the same ticket.
  subagentTriggerSource?: string;
  subagentTriggerId?: string;
  subagentSessionId?: string;
  // Protocol-runtime attribution. These values are pinned by the Runtime Host
  // on its authenticated MCP connection and are used for proposal-only APIs.
  clientType?: 'subagent' | 'managed-subagent' | 'runtime-child';
  // Agent Session(CLI 직접 세션)에 매니저가 주입한 연결이면(`X-AWB-Client-Type: agent-session`) 그 세션 id
  // (`X-AWB-Session-Id`). operator 세션만 부를 수 있는 도구가 호출자를 알아보는 데 쓴다(operator-config.ts).
  agentSessionId?: string;
  runtimeRunId?: string;
  executionStrategy?: 'single' | 'delegated' | 'swarm';
  // Ticket ee26302d: opt-in reduced MCP tool surface for small-context
  // backends, declared via X-AWB-Tool-Profile on the initialize request.
  // Undefined/'full' = unchanged behavior (every pre-existing client).
  // Stamped once at session init and never changes for the session's
  // lifetime — see shared/tool-profiles.ts for what 'compact' does.
  toolProfile?: ToolProfile;
}

interface SessionEntry {
  transport: WebStandardStreamableHTTPServerTransport;
  server: McpServer;
  auth?: McpAgentContext;
  lastActivity: number;
}

/**
 * Invoked for each session evicted by the idle-cleanup pass, after the
 * entry has already been removed from the store and transport.close() has
 * been fired. Use for downstream side effects (agent offline marking,
 * additional logging).
 */
export type SessionEvictionHook = (sessionId: string, entry: SessionEntry) => void;

export const SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes idle timeout
const CLEANUP_INTERVAL_MS = 2 * 60 * 1000;    // sweep every 2 minutes
export const DEFAULT_MAX_SESSIONS = 200;

class SessionStore {
  private sessions = new Map<string, SessionEntry>();
  private evictionHooks: SessionEvictionHook[] = [];
  private cleanupTimer: NodeJS.Timeout | null = null;
  private cleanupReporter: ((removed: number, remaining: number) => void) | null = null;
  // Hard ceiling on concurrent sessions. When `register()` would exceed it,
  // the oldest-idle session is evicted (LRU) so unbounded subagent fanout
  // can't grow the in-memory store without bound. Configurable via
  // `mcp.max_sessions` admin setting; SettingsController + McpController
  // call setMaxSessions() at startup and on every PATCH so the live cap
  // tracks the DB without restart.
  private maxSessions = DEFAULT_MAX_SESSIONS;

  setMaxSessions(n: number): void {
    if (!Number.isFinite(n) || n <= 0) return;
    this.maxSessions = Math.floor(n);
  }

  getMaxSessions(): number {
    return this.maxSessions;
  }

  /** Register a new session's transport + server. Auth may be attached now or later. */
  register(
    sessionId: string,
    transport: WebStandardStreamableHTTPServerTransport,
    server: McpServer,
    auth?: McpAgentContext,
  ): void {
    // Cap enforcement runs BEFORE the new session is added, so a user
    // bursting past the limit immediately frees a slot instead of leaving
    // the store transiently above the cap.
    if (this.sessions.size >= this.maxSessions) {
      this.evictOldestIdle();
    }
    this.sessions.set(sessionId, {
      transport,
      server,
      auth,
      lastActivity: Date.now(),
    });
  }

  /**
   * Pop the least-recently-active session. Used by the LRU cap; idle TTL
   * cleanup uses runCleanup() which evicts every session past TTL in one pass.
   * Eviction hooks fire so downstream concerns (agent offline marking,
   * subagent monitor cleanup) stay consistent with TTL-driven eviction.
   */
  private evictOldestIdle(): void {
    let oldestSid: string | null = null;
    let oldestActivity = Infinity;
    for (const [sid, entry] of this.sessions) {
      if (entry.lastActivity < oldestActivity) {
        oldestActivity = entry.lastActivity;
        oldestSid = sid;
      }
    }
    if (!oldestSid) return;
    const entry = this.sessions.get(oldestSid);
    if (!entry) return;
    this.sessions.delete(oldestSid);
    entry.transport.close().catch(() => {});
    for (const hook of this.evictionHooks) {
      try { hook(oldestSid, entry); } catch { /* hook errors swallowed to protect other sessions */ }
    }
    if (this.cleanupReporter) {
      this.cleanupReporter(1, this.sessions.size);
    }
  }

  /** Attach or replace auth context for an existing session. */
  setAuth(sessionId: string, auth: McpAgentContext): void {
    const entry = this.sessions.get(sessionId);
    if (entry) {
      entry.auth = auth;
    }
  }

  /** Retrieve auth context — used by MCP tool handlers to identify the caller. */
  getAuth(sessionId: string): McpAgentContext | undefined {
    return this.sessions.get(sessionId)?.auth;
  }

  /** Remove only the auth context, leaving transport/server in place. */
  removeAuth(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry) {
      entry.auth = undefined;
    }
  }

  /** Mark the session as recently active (resets TTL). */
  touch(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry) entry.lastActivity = Date.now();
  }

  get(sessionId: string): SessionEntry | undefined {
    return this.sessions.get(sessionId);
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  get size(): number {
    return this.sessions.size;
  }

  /**
   * Count of DISTINCT agentIds with at least one live session. Memory
   * observability uses this as the successor to the old controller-side
   * `agentId → McpServer` map's entry count. Execution push delivery no longer
   * uses MCP; `size` counts raw tool sessions (a single identity can hold
   * several during a reconnect overlap), while this counts unique identities.
   */
  distinctAgentCount(): number {
    const agents = new Set<string>();
    for (const entry of this.sessions.values()) {
      if (entry.auth?.agentId) agents.add(entry.auth.agentId);
    }
    return agents.size;
  }

  /** Remove a session entirely (transport + server + auth). Does NOT close transport. */
  remove(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }

  /**
   * Close every live session — shutdown only.
   *
   * Each MCP session holds an open `text/event-stream` response, pumped by the
   * `while (true) reader.read()` loop in express-bridge. Nothing ended those on
   * shutdown, so `server.close()` waited on them forever and systemd SIGKILLed
   * the process at its stop timeout on every restart. Closing the transports
   * ends the underlying streams, the pump loop sees `done`, and the responses
   * finish.
   *
   * Eviction hooks are deliberately NOT fired: they mark agents offline, and a
   * shutting-down process should not be issuing writes as its DB connections
   * are being torn down. The agents are about to reconnect to the new process
   * anyway, and idle cleanup — which is what the hooks exist for — is a
   * different situation.
   */
  closeAll(): void {
    const entries = Array.from(this.sessions.values());
    this.sessions.clear();
    for (const entry of entries) {
      entry.transport.close().catch(() => { /* best-effort: we are exiting */ });
    }
  }

  /**
   * True iff any currently-registered session carries the given agentId in its
   * auth context. Used by the eviction hook to avoid marking an agent offline
   * when a stale session idles out but other live sessions for the same agent
   * (e.g. from a reconnect) are still active.
   */
  hasAgentSession(agentId: string): boolean {
    for (const entry of this.sessions.values()) {
      if (entry.auth?.agentId === agentId) return true;
    }
    return false;
  }

  /** Register a hook to run after each idle-cleanup eviction. */
  onEviction(hook: SessionEvictionHook): void {
    this.evictionHooks.push(hook);
  }

  /**
   * Lazily start the idle-cleanup timer. Idempotent — first call wins.
   * Subsequent calls update the reporter but never double-register the interval.
   */
  ensureCleanupStarted(reporter?: (removed: number, remaining: number) => void): void {
    if (reporter) this.cleanupReporter = reporter;
    if (this.cleanupTimer) return;

    const timer = setInterval(() => this.runCleanup(), CLEANUP_INTERVAL_MS);
    // Don't let the cleanup timer keep the event loop alive on its own.
    if (typeof timer.unref === 'function') timer.unref();
    this.cleanupTimer = timer;
  }

  private runCleanup(): void {
    const now = Date.now();
    const evicted: Array<[string, SessionEntry]> = [];
    for (const [sid, entry] of this.sessions) {
      if (now - entry.lastActivity > SESSION_TTL_MS) {
        evicted.push([sid, entry]);
      }
    }
    for (const [sid, entry] of evicted) {
      this.sessions.delete(sid);
      entry.transport.close().catch(() => {});
      for (const hook of this.evictionHooks) {
        try { hook(sid, entry); } catch { /* hook errors are swallowed to protect other sessions */ }
      }
    }
    if (evicted.length > 0 && this.cleanupReporter) {
      this.cleanupReporter(evicted.length, this.sessions.size);
    }
  }
}

export const sessionStore = new SessionStore();
