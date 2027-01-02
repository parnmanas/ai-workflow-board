/**
 * Env vars from AWB credentials an operator exposed to agent runs
 * (`Credential.agent_env` — e.g. a Google OAuth client becomes
 * GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN).
 *
 * Fetched per spawn from `GET /api/agent-manager/agent-env?account_id=` —
 * server contract: apps/server/src/modules/credentials/credentials-agent-env.controller.ts.
 * The values never ride an SSE payload and are never written to disk here.
 * A process keeps the env it was started with, so an edited credential
 * reaches persistent sessions on their next spawn. Password-manager logins
 * are not part of this response: a login program requests them per use with
 * `awb-agent-manager with-logins` (with-logins.ts), so the server logs each use.
 *
 * Every spawn site (one-shot subagent, persistent ticket/chat session, Agent
 * Session) merges the result right after the base env, below AWB_API_KEY /
 * cli-home / per-agent credential / harness env — so it can never shadow
 * those. On top of that ordering, names the spawn itself owns are dropped
 * here: AWB_* and the CLI adapter's own auth vars (authEnvKeys()). The server
 * already refuses those at save time; this is the guard for a CLI whose auth
 * vars the server's list has not caught up with.
 *
 * Exposed git hosts (`git_credentials`) become a credential helper per host —
 * see git-host-env.ts. Exposed npm registries (`npm_registries`) become npm's
 * per-registry `_authToken` config — see npm-registry-env.ts. The same response feeds the dispatcher's provisioning
 * git (`agentGitEnvFor`), so provisioning can reuse the git-only part for 5s. Each new agent fetches current login grants.
 * The account's MCP servers (`mcp_servers`) come along, because their tokens need the same care — see account-mcp-servers.ts.
 *
 * A lookup that fails for a passing reason (no answer, no connection, 5xx, 408, 429) is tried again. What still
 * fails is logged with the reason and returned to the caller (`agentCredentials`), so an Agent Session can say it
 * started without them. One launch asks more than once (provisioning, then the spawn), so for 5s after such a failure
 * a lookup tries once: the run is not held up by the same pauses again. Only the kind of failure is ever reported — an answer may hold login values, and a JSON
 * error quotes the text it could not read.
 */
import { createHash } from 'node:crypto';
import { readAccountMcpServers, type AccountMcpServer } from './account-mcp-servers.js';
import { log } from './logging.js';
import type { AwbConfig } from './rest.js';
import { gitCredentialEnv, type GitHostCredential } from './git-host-env.js';
import { npmRegistryEnv, type NpmRegistryCredential } from './npm-registry-env.js';

export type AgentEnvFetcher = (config: AwbConfig, accountId: string) => Promise<AgentEnvResponse>;

export interface AgentEnvResponse {
  env: Record<string, string>;
  git_credentials?: GitHostCredential[];
  npm_registries?: NpmRegistryCredential[];
  /** Read it with `readAccountMcpServers`. */
  mcp_servers?: unknown[];
  skipped: Array<{ credential_id?: string; name?: string; reason?: string }>;
}

/**
 * Shorter than the general REST timeout: this sits in front of every spawn. All tries together take 17 s at most,
 * which leaves a session time to open inside the 30 s `send_session_message` waits for one (session-messages.service.ts).
 */
const LIMITS = { timeoutMs: 5_000, pausesMs: [500, 1_500] };
const CACHE_TTL_MS = 5_000;

/** `failure` — why there is no answer. An older server without the route (404) has no logins to give: no failure. */
interface AgentEnvLookup {
  response: AgentEnvResponse | null;
  failure: string | null;
}

class AgentEnvHttpError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}

let fetcherOverride: AgentEnvFetcher | null = null;
let limits = LIMITS;
let missingRouteLogged = false;
const inFlight = new Map<string, Promise<AgentEnvLookup>>();
/** Until when a lookup that just failed in spite of its retries is not retried again. */
const gaveUp = new Map<string, number>();
const gitCache = new Map<string, { expires: number; credentials: GitHostCredential[] }>();

/** Test seam — spawn tests must not reach for a real AWB server. */
export function setAgentEnvFetcherForTests(fetcher: AgentEnvFetcher | null, testLimits: Partial<typeof LIMITS> = {}): void {
  fetcherOverride = fetcher;
  limits = { ...LIMITS, ...testLimits };
  missingRouteLogged = false;
  inFlight.clear();
  gaveUp.clear();
  gitCache.clear();
}

/** One uncached request. null = the server has no route (older than this manager). */
export async function fetchAgentEnv(config: AwbConfig, accountId: string): Promise<AgentEnvResponse | null> {
  // An empty account_id means "the key's own account" on the server.
  const qs = accountId ? '?' + new URLSearchParams({ account_id: accountId }) : '';
  const resp = await fetch(`${config.url.replace(/\/$/, '')}/api/agent-manager/agent-env${qs}`, {
    method: 'GET', redirect: 'error',
    headers: { 'X-Agent-Key': config.apiKey, Accept: 'application/json' },
    signal: AbortSignal.timeout(limits.timeoutMs),
  });
  // An AWB server older than this manager has no route — nothing to inject.
  if (resp.status === 404) {
    if (!missingRouteLogged) log('[agent-env] server has no /api/agent-manager/agent-env route — credential env disabled');
    missingRouteLogged = true;
    return null;
  }
  if (!resp.ok) throw new AgentEnvHttpError(resp.status);
  const body = await resp.json();
  return {
    env: body?.env && typeof body.env === 'object' ? body.env : {},
    git_credentials: Array.isArray(body?.git_credentials) ? body.git_credentials : [],
    npm_registries: Array.isArray(body?.npm_registries) ? body.npm_registries : [],
    mcp_servers: Array.isArray(body?.mcp_servers) ? body.mcp_servers : [],
    skipped: Array.isArray(body?.skipped) ? body.skipped : [],
  };
}

function hostCacheKey(config: AwbConfig, account: string): string {
  const keyId = createHash('sha256').update(config.apiKey).digest('hex');
  return JSON.stringify([config.url, account, keyId]);
}

function describeFailure(err: any): { reason: string; passing: boolean } {
  if (err instanceof AgentEnvHttpError) {
    return { reason: err.message, passing: err.status >= 500 || err.status === 408 || err.status === 429 };
  }
  if (err?.name === 'TimeoutError') return { reason: `no answer within ${limits.timeoutMs / 1000}s`, passing: true };
  if (err instanceof SyntaxError) return { reason: 'unreadable answer', passing: false };
  const code = err?.cause?.code ?? err?.code;
  return { reason: `connection failed${typeof code === 'string' ? ` (${code})` : ''}`, passing: true };
}

// Concurrent lookups can share their request. A later spawn always checks the server again.
async function loadAgentEnv(config: AwbConfig, account: string, tag: string): Promise<AgentEnvLookup> {
  const key = hostCacheKey(config, account);
  const current = inFlight.get(key);
  if (current) return current;
  const pauses = (gaveUp.get(key) ?? 0) > Date.now() ? [] : limits.pausesMs;
  const pending = (async (): Promise<AgentEnvLookup> => {
    for (let tries = 1; ; tries += 1) {
      try {
        const response = await (fetcherOverride ?? fetchAgentEnv)(config, account);
        if (response) {
          const entry = { expires: Date.now() + CACHE_TTL_MS, credentials: response.git_credentials ?? [] };
          gitCache.set(key, entry);
          setTimeout(() => { if (gitCache.get(key) === entry) gitCache.delete(key); }, CACHE_TTL_MS).unref();
        }
        gaveUp.delete(key);
        return { response, failure: null };
      } catch (err) {
        const { reason, passing } = describeFailure(err);
        const pause = passing ? pauses[tries - 1] : undefined;
        const failure = `${reason}${tries > 1 ? `, ${tries} tries` : ''}`;
        log(`${tag} credential env fetch failed for account ${account.slice(0, 8)}: ${failure}${pause === undefined ? '' : ' — trying again'}`);
        if (pause === undefined) {
          if (passing) gaveUp.set(key, Date.now() + CACHE_TTL_MS);
          return { response: null, failure };
        }
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
  })();
  inFlight.set(key, pending);
  try { return await pending; }
  finally { if (inFlight.get(key) === pending) inFlight.delete(key); }
}

const PERSONAL_LOGIN_ENV = /^PERSONAL_VAULT_[A-F0-9]{32}_[A-Z0-9_]+$/i;

// Personal vault logins reach a process only through a logged with-logins
// request. Spawns strip them — stale inherited values, board/CLI overrides,
// an older server still sending them — including Windows case variants.
export function stripPersonalLoginEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (PERSONAL_LOGIN_ENV.test(key) || ['AWB_VAULT_GRANT', 'AWB_VAULT_PAYMENT'].includes(key.toUpperCase())) delete env[key];
  }
}

/** Drop what the spawn owns, keep only string values. */
export function filterAgentEnv(
  env: Record<string, unknown>,
  ownedKeys: readonly string[],
): { env: Record<string, string>; dropped: string[] } {
  const owned = new Set(ownedKeys.map((k) => k.toUpperCase()));
  const out: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    const upper = name.toUpperCase();
    // GIT_CONFIG_* is how git hosts are installed; a stray value would shift the indexes.
    // npm_config_* is npm's own config channel (registry auth is installed through it).
    if (upper.startsWith('AWB_') || upper.startsWith('GIT_CONFIG_') || upper.startsWith('NPM_CONFIG_') || owned.has(upper)) {
      dropped.push(name);
      continue;
    }
    out[name] = value;
  }
  return { env: out, dropped };
}

/**
 * Credential env and the account's MCP servers for one spawn, and why they are missing when the lookup failed. Never
 * throws: the caller decides whether the run goes ahead without them.
 */
export async function agentCredentials(
  config: AwbConfig,
  accountId: string | null | undefined,
  ownedKeys: readonly string[],
  tag: string,
): Promise<{ env: Record<string, string>; mcpServers: AccountMcpServer[]; failure: string | null }> {
  const account = String(accountId || '').trim();
  if (!account || !config?.url || !config?.apiKey) return { env: {}, mcpServers: [], failure: null };
  const { response, failure } = await loadAgentEnv(config, account, tag);
  if (!response) return { env: {}, mcpServers: [], failure };
  for (const s of response.skipped) {
    log(`${tag} credential env skipped ${s.name ?? s.credential_id ?? '?'}: ${s.reason ?? 'unknown reason'}`);
  }
  const { env, dropped } = filterAgentEnv(response.env, ownedKeys);
  if (dropped.length) log(`${tag} credential env dropped spawn-owned names: ${dropped.join(', ')}`);
  const names = Object.keys(env);
  if (names.length) log(`${tag} credential env: ${names.join(', ')}`);
  const gitEnv = gitCredentialEnv(response.git_credentials ?? []);
  if (Object.keys(gitEnv).length) log(`${tag} git hosts: ${(response.git_credentials ?? []).map((c) => c.url).join(', ')}`);
  const npmEnv = npmRegistryEnv(response.npm_registries ?? []);
  if (Object.keys(npmEnv).length) log(`${tag} npm registries: ${(response.npm_registries ?? []).map((r) => r.registry).join(', ')}`);
  return { env: { ...env, ...gitEnv, ...npmEnv }, mcpServers: await readAccountMcpServers(response.mcp_servers), failure: null };
}

/**
 * `agentCredentials` for a run that goes ahead either way — the agent then sees the variable missing, which names
 * the problem better than a refused dispatch.
 */
export async function agentCredentialEnvFor(
  config: AwbConfig,
  accountId: string | null | undefined,
  ownedKeys: readonly string[],
  tag: string,
): Promise<Record<string, string>> {
  return (await agentCredentials(config, accountId, ownedKeys, tag)).env;
}

/** The account's MCP servers only — for Hermes, whose process does not get the credential env. */
export async function accountMcpServersFor(
  config: AwbConfig,
  accountId: string | null | undefined,
  tag: string,
): Promise<AccountMcpServer[]> {
  const account = String(accountId || '').trim();
  if (!account || !config?.url || !config?.apiKey) return [];
  const { response } = await loadAgentEnv(config, account, tag);
  return readAccountMcpServers(response?.mcp_servers);
}

/** Git host config only — for the manager's own provisioning git (clone,
 *  fetch, worktree add), which needs the LFS host but none of the env vars. */
export async function agentGitEnvFor(
  config: AwbConfig,
  accountId: string | null | undefined,
  tag: string,
): Promise<Record<string, string>> {
  const account = String(accountId || '').trim();
  if (!account || !config?.url || !config?.apiKey) return {};
  const hit = gitCache.get(hostCacheKey(config, account));
  if (hit && hit.expires > Date.now()) return gitCredentialEnv(hit.credentials);
  const { response } = await loadAgentEnv(config, account, tag);
  return gitCredentialEnv(response?.git_credentials ?? []);
}
