// Codex model ids for the host's model pickers (heartbeat `available_models`).
//
// Codex has no `codex models` command. Its official app-server protocol has
// `model/list`, which answers for the login in CODEX_HOME using the installed
// client and rewrites `$CODEX_HOME/models_cache.json` as a side effect.
//
// The manager used to read only the operator's `~/.codex/models_cache.json`.
// But AWB sessions run in their own homes (`<session-homes>/codex/<credential_id>`),
// so nothing refreshed the operator's cache after a Codex update: on Rolf it was
// two days and three client versions old, and `gpt-6.3-astra` was missing on
// every host while a session home's newer cache already listed it.
//
// So we ask app-server first. A cache is only the fallback, and the newest cache
// we may use must belong to the same Codex account (`identity`) as the operator's
// home. Mixing accounts would offer models that the other account cannot run.
// There is no hardcoded catalog. Hidden models stay hidden.

import crossSpawn from 'cross-spawn';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';

export const CODEX_MODEL_LIST_TIMEOUT_MS = 20_000;
/** Defensive cap on `model/list` pages. The real list is one page. */
const MAX_PAGES = 20;

export interface CodexAppServerResult {
  models: string[] | null;
  /** Why there is no list: spawn error code, `timeout`, `exit <code>` or the RPC error message. */
  error?: string;
}

/**
 * Run `codex app-server` with `env` (CODEX_HOME picks the login) and page through
 * `model/list`. Never throws. Closes stdin when done, because app-server exits on
 * EOF, and kills it only on timeout. On Windows `kill()` would only reach the
 * cmd.exe wrapper of an npm `.cmd` shim.
 */
export function codexAppServerModels(
  bin: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs = CODEX_MODEL_LIST_TIMEOUT_MS,
): Promise<CodexAppServerResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof crossSpawn>;
    try {
      child = crossSpawn(bin, ['app-server'], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (err: any) {
      resolve({ models: null, error: err?.code ?? String(err?.message ?? err) });
      return;
    }
    const models: string[] = [];
    let settled = false;
    let nextId = 1;
    let pages = 0;
    let buffer = '';
    const finish = (result: CodexAppServerResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin?.end(); } catch { /* already closed */ }
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish({ models: null, error: 'timeout' });
    }, timeoutMs);
    const send = (message: Record<string, unknown>) => {
      try { child.stdin?.write(`${JSON.stringify(message)}\n`); } catch { /* close handler reports */ }
    };
    const requestPage = (cursor?: string) => {
      pages += 1;
      send({ id: ++nextId, method: 'model/list', params: cursor ? { cursor } : {} });
    };
    const onMessage = (msg: any) => {
      if (!msg || typeof msg !== 'object' || msg.id === undefined || msg.id === null) return;
      if (msg.error) {
        finish({ models: null, error: String(msg.error?.message ?? 'rpc error').slice(0, 200) });
        return;
      }
      if (msg.id === 1) {
        send({ method: 'initialized' });
        requestPage();
        return;
      }
      if (msg.id !== nextId) return;
      const page = Array.isArray(msg.result?.data) ? msg.result.data : [];
      for (const entry of page) {
        if (!entry || typeof entry !== 'object' || entry.hidden === true) continue;
        const id = String(entry.model || entry.id || '').trim();
        if (id) models.push(id);
      }
      const cursor = typeof msg.result?.nextCursor === 'string' && msg.result.nextCursor ? msg.result.nextCursor : '';
      if (cursor && pages < MAX_PAGES) {
        requestPage(cursor);
        return;
      }
      const unique = [...new Set(models)];
      finish(unique.length ? { models: unique } : { models: null, error: 'empty model/list' });
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try { onMessage(JSON.parse(line)); } catch { /* not a JSON-RPC line */ }
      }
    });
    child.stdin?.on('error', () => { /* EPIPE when the child died; close handler reports */ });
    child.on('error', (err: any) => finish({ models: null, error: err?.code ?? String(err?.message ?? err) }));
    child.on('close', (code) => finish({ models: null, error: `exit ${code}` }));
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'awb-agent-manager', version: '0' } } });
  });
}

interface ModelsCache {
  fetchedAt: number;
  identity: string;
  models: string[];
}

async function readModelsCache(home: string): Promise<ModelsCache | null> {
  try {
    const parsed = JSON.parse(await fsp.readFile(join(home, 'models_cache.json'), 'utf8'));
    if (!Array.isArray(parsed?.models)) return null;
    const models: string[] = parsed.models
      .filter((entry: any) => entry?.visibility !== 'hide')
      .map((entry: any) => String(entry?.slug || entry?.model || '').trim())
      .filter((model: string) => !!model);
    const fetchedAt = Date.parse(String(parsed.fetched_at ?? ''));
    return {
      fetchedAt: Number.isFinite(fetchedAt) ? fetchedAt : 0,
      identity: typeof parsed.identity === 'string' ? parsed.identity : '',
      models: [...new Set<string>(models)],
    };
  } catch {
    return null;
  }
}

/**
 * Visible models from the newest `models_cache.json` that Codex wrote for the
 * operator's account. That is the operator's own home, or an AWB session home
 * (`<credentialHomesRoot>/<credential_id>`) whose cache carries the same
 * `identity`. A home with another identity, or without one, is never used. The
 * result is a single cache, not a union.
 */
export async function newestCodexModelCache(mainHome: string, credentialHomesRoot: string | null): Promise<string[]> {
  const main = await readModelsCache(mainHome);
  if (!main) return [];
  let best = main;
  if (main.identity && credentialHomesRoot) {
    const entries = await fsp.readdir(credentialHomesRoot).catch(() => [] as string[]);
    for (const name of entries) {
      const cache = await readModelsCache(join(credentialHomesRoot, name));
      if (cache && cache.identity === main.identity && cache.fetchedAt > best.fetchedAt && cache.models.length) best = cache;
    }
  }
  return best.models;
}
