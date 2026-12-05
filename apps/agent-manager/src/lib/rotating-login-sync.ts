/**
 * Rotating CLI logins — keep AWB's copy and every cli-home's copy on the newest pair.
 *
 * A Codex subscription credential is an `auth.json` with an access token (valid
 * ~10 days) and a single-use refresh token. Each cli-home on each Runtime Host
 * gets a private copy, and Codex rotates that copy in place. AWB used to keep
 * the pair from the day the credential was saved, so a host with no live Codex
 * at the moment the token expired — a laptop that was asleep, a manager that
 * had just restarted — held a refresh token another host had already spent and
 * every later open failed with "Authentication required" while the other hosts
 * kept working on the same credential.
 *
 * Two rules, shared by every surface because both sit under the adapter's
 * `prepareCliHome` (sessions, tickets, chat, missions, boot rehydrate):
 *
 *   1. Newest wins when a home is prepared (`chooseRotatingLogin`): the home
 *      keeps its copy only when it rotated past what AWB holds; otherwise it
 *      takes AWB's.
 *   2. A home that rotated uploads its pair (`syncRotatingLoginsOnce`, on a
 *      timer) so AWB serves it to the next host. `awb-auth-source.sha256` in
 *      the home is the hash of the copy AWB last gave or accepted; a different
 *      `auth.json` means "rotated here, not yet in AWB". The server takes an
 *      upload only against that base hash (apps/server common/rotating-login.ts).
 *
 * Homes are remembered in a small registry file so a rotation made just before
 * a manager restart is still uploaded afterwards.
 */
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { dirname, join } from 'node:path';
import { AGENT_MANAGER_HOME, REQUEST_TIMEOUT_MS } from './constants.js';
import { log } from './logging.js';
import type { AwbConfig } from './rest.js';

export const ROTATING_LOGIN_FILE = 'auth.json';
export const ROTATING_LOGIN_STAMP = 'awb-auth-source.sha256';
export const ROTATING_LOGINS_PATH = join(AGENT_MANAGER_HOME, 'rotating-logins.json');
const SYNC_INTERVAL_MS = 60_000;

export interface RotatingLogin {
  /** ChatGPT account the tokens belong to (`tokens.account_id`). */
  accountId: string;
  /** `last_refresh` as epoch ms. */
  lastRefreshMs: number;
}

interface TrackedHome {
  cli: string;
  home: string;
  credential_id: string;
}

export function rotatingLoginSha256(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** Null when `raw` is not a complete subscription login (also: caught mid-write). */
export function readRotatingLogin(raw: string): RotatingLogin | null {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const tokens = parsed?.tokens;
  if (!tokens || typeof tokens !== 'object') return null;
  const accountId = typeof tokens.account_id === 'string' ? tokens.account_id : '';
  const lastRefreshMs = Date.parse(typeof parsed.last_refresh === 'string' ? parsed.last_refresh : '');
  if (!accountId || !tokens.refresh_token || !Number.isFinite(lastRefreshMs)) return null;
  return { accountId, lastRefreshMs };
}

/**
 * Which copy a cli-home should run on: the one already in it, or the one AWB
 * just served. The home's copy wins only when it is the same ChatGPT account
 * and strictly newer — everything else (older, another account, unreadable)
 * takes AWB's, which is also how a re-saved credential reaches every host.
 */
export function chooseRotatingLogin(local: string, source: string): 'local' | 'source' {
  if (local.trim() === source.trim()) return 'local';
  const mine = readRotatingLogin(local);
  const theirs = readRotatingLogin(source);
  if (!mine || !theirs || mine.accountId !== theirs.accountId) return 'source';
  return mine.lastRefreshMs > theirs.lastRefreshMs ? 'local' : 'source';
}

// ── registry ────────────────────────────────────────────────────────────────

let registryPath: string | null = null;
let tracked = new Map<string, TrackedHome>();
let persistChain: Promise<void> = Promise.resolve();
/** `<base>:<local>` hashes the server refused — not retried until either changes. */
const refused = new Map<string, string>();

async function persistRegistry(): Promise<void> {
  const path = registryPath;
  if (!path) return;
  const body = JSON.stringify({ homes: [...tracked.values()] }, null, 2);
  persistChain = persistChain.then(async () => {
    try {
      await fsp.mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, body, { mode: 0o600 });
      await fsp.rename(tmp, path);
    } catch (err: any) {
      log(`[rotating-login] registry write failed: ${err?.message ?? err}`);
    }
  });
  await persistChain;
}

async function loadRegistry(path: string): Promise<void> {
  tracked = new Map();
  try {
    const parsed = JSON.parse(await fsp.readFile(path, 'utf8'));
    for (const entry of Array.isArray(parsed?.homes) ? parsed.homes : []) {
      if (entry && typeof entry.home === 'string' && typeof entry.credential_id === 'string' && typeof entry.cli === 'string') {
        tracked.set(entry.home, { cli: entry.cli, home: entry.home, credential_id: entry.credential_id });
      }
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') log(`[rotating-login] registry unreadable, starting empty: ${err?.message ?? err}`);
  }
}

/**
 * Remember a cli-home that runs on a rotating login. Called by the adapter each
 * time it prepares such a home. A no-op until the manager starts the sync, so
 * adapters used on their own (tests, one-off tools) leave no registry behind.
 */
export function trackRotatingLoginHome(cli: string, home: string, credentialId: string): void {
  if (!registryPath || !home || !credentialId) return;
  const known = tracked.get(home);
  if (known && known.credential_id === credentialId && known.cli === cli) return;
  tracked.set(home, { cli, home, credential_id: credentialId });
  void persistRegistry();
}

// ── upload ──────────────────────────────────────────────────────────────────

export type RotatedLoginUpload = (
  config: AwbConfig,
  credentialId: string,
  baseSha256: string,
  authJson: string,
) => Promise<{ status: number; error?: string }>;

const uploadRotatedLogin: RotatedLoginUpload = async (config, credentialId, baseSha256, authJson) => {
  const url = `${config.url.replace(/\/+$/, '')}/api/agent-manager/credentials/${encodeURIComponent(credentialId)}/rotated-login`;
  const resp = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'X-Agent-Key': config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ base_sha256: baseSha256, auth_json: authJson }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let error: string | undefined;
  if (!resp.ok) {
    try { error = String((await resp.json())?.error ?? ''); } catch { /* no body */ }
  }
  return { status: resp.status, error };
};

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await fsp.readFile(path, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
}

/**
 * Upload every tracked home whose login rotated past the copy AWB gave it.
 * Returns how many uploads AWB accepted. Never throws: a failed home is logged
 * and tried again on the next pass.
 */
export async function syncRotatingLoginsOnce(config: AwbConfig, upload: RotatedLoginUpload = uploadRotatedLogin): Promise<number> {
  let accepted = 0;
  let pruned = false;
  for (const entry of [...tracked.values()]) {
    const tag = `[rotating-login ${entry.cli} ${entry.credential_id.slice(0, 8)}]`;
    try {
      const authPath = join(entry.home, ROTATING_LOGIN_FILE);
      const stampPath = join(entry.home, ROTATING_LOGIN_STAMP);
      const stat = await fsp.lstat(authPath).catch((err: any) => {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
        throw err;
      });
      if (!stat) {
        // The home itself is gone (agent removed, session home cleaned) — stop tracking it.
        const homeExists = await fsp.stat(entry.home).then(() => true, () => false);
        if (!homeExists) {
          tracked.delete(entry.home);
          refused.delete(entry.home);
          pruned = true;
        }
        continue;
      }
      // Never read through a link into the operator's own CLI home.
      if (!stat.isFile()) continue;
      const base = ((await readIfPresent(stampPath)) ?? '').trim();
      const local = ((await readIfPresent(authPath)) ?? '').trim();
      if (!base || !local) continue;
      const localSha = rotatingLoginSha256(local);
      if (localSha === base) continue;
      const attempt = `${base}:${localSha}`;
      if (refused.get(entry.home) === attempt) continue;
      if (!readRotatingLogin(local)) continue;

      const result = await upload(config, entry.credential_id, base, local);
      if (result.status >= 200 && result.status < 300) {
        // AWB now holds exactly this copy: it is the new base for this home.
        await fsp.writeFile(stampPath, localSha, { mode: 0o600 });
        refused.delete(entry.home);
        accepted++;
        log(`${tag} rotated login stored in AWB`);
      } else if (result.status >= 400 && result.status < 500 && result.status !== 408 && result.status !== 429) {
        // A decision, not an outage. `base_mismatch` means another host's rotation
        // reached AWB first; this home takes that copy the next time it is prepared.
        refused.set(entry.home, attempt);
        log(`${tag} AWB kept its copy (${result.error || `HTTP ${result.status}`})`);
      } else {
        log(`${tag} upload failed (HTTP ${result.status}) — will retry`);
      }
    } catch (err: any) {
      log(`${tag} sync failed: ${err?.message ?? err} — will retry`);
    }
  }
  if (pruned) await persistRegistry();
  return accepted;
}

export interface RotatingLoginSyncOptions {
  registryPath?: string;
  intervalMs?: number;
  upload?: RotatedLoginUpload;
}

/**
 * Start tracking and the periodic upload. `getConfig` is read on every pass so
 * a reloaded config (new URL or key) is picked up. Returns a stop function.
 *
 * Stopping takes effect at once: tracking is off and nothing new is written.
 * Work that had already started — registry writes queued by earlier tracking
 * and a pass still writing stamps — finishes on its own, so the promise the
 * stop function returns settles only once nothing will touch the registry's
 * folder or a tracked home again. A caller that removes those folders awaits
 * it; on Windows a write landing mid-removal fails it with ENOTEMPTY.
 */
export async function startRotatingLoginSync(
  getConfig: () => AwbConfig | null | undefined,
  options: RotatingLoginSyncOptions = {},
): Promise<() => Promise<void>> {
  registryPath = options.registryPath ?? ROTATING_LOGINS_PATH;
  refused.clear();
  await loadRegistry(registryPath);
  let inFlight: Promise<void> | null = null;
  const pass = () => {
    const config = getConfig();
    if (inFlight || !config?.url || !config.apiKey) return;
    inFlight = syncRotatingLoginsOnce(config, options.upload)
      .then(() => undefined, () => undefined)
      .finally(() => { inFlight = null; });
  };
  const timer = setInterval(pass, options.intervalMs ?? SYNC_INTERVAL_MS);
  timer.unref?.();
  pass();
  return async () => {
    clearInterval(timer);
    registryPath = null;
    tracked = new Map();
    refused.clear();
    await inFlight;
    await persistChain;
  };
}
