// 가짜 어댑터(fake-stop-adapter.mjs)로 연 Agent Session 하나 — agent-session-stop · agent-session-logins 테스트가 함께 쓴다.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { AgentSessionRunner } from '../../dist/lib/agent-session-runner.js';
import { AgentSessionStore } from '../../dist/lib/agent-session-store.js';

const adapter = fileURLToPath(new URL('./fake-stop-adapter.mjs', import.meta.url));
const MANAGER = 'manager-1';

export async function waitFor(read, label, timeoutMs = 8_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 10))) {
    const value = await read();
    if (value) return value;
  }
  throw new Error(`timeout waiting for ${label}`);
}

/**
 * 어댑터를 `env` 대로 띄울 러너와, 열린 세션. `events` · `states` 는 서버가 받은 행과 상태, `rpc` 는 RPC 의 마지막 답,
 * `log` 는 어댑터가 받은 메시지다. `open: false` 면 여는 것은 테스트가 한다.
 */
export async function sessionLab(t, { env = {}, options = {}, cli = 'claude', open = true, request = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'awb-session-lab-'));
  const cwd = join(root, 'work');
  await mkdir(cwd);
  const events = [];
  const states = [];
  let rpc = null;
  let sessionId = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const raw = init?.body ? Buffer.from(init.body) : null;
    const body = raw ? JSON.parse((init.headers?.['Content-Encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8')) : {};
    events.push(...(body.events ?? []));
    if (body.state) states.push(body.state);
    if (String(url).includes('/rpc/')) {
      rpc = body;
      sessionId = body.result?.session_id ?? sessionId;
    }
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const logFile = join(root, 'adapter.log');
  const runner = new AgentSessionRunner({ url: 'http://127.0.0.1:0', apiKey: 'manager-key' }, {
    getManagerId: () => MANAGER,
    store: new AgentSessionStore({ claudeHome: join(root, 'claude'), codexHome: join(root, 'codex'), indexPath: join(root, 'index.json') }),
    sessionHomesDir: join(root, 'session-homes'),
    commandResolver: async () => ({ command: process.execPath, args: [adapter] }),
    baseEnv: { ...process.env, STOP_LOG: logFile, ...env },
    flushIntervalMs: 5, idleMinutes: 0, permissionTimeoutMs: 60_000, requestTimeoutMs: 10_000,
    ...options,
  });
  t.after(async () => {
    await runner.stopAll('test').catch(() => undefined);
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const send = (op, extra = {}) => runner.handle({
    manager_id: MANAGER, cli, op, driver_user_id: 'user-1', issued_at: new Date().toISOString(), session_id: sessionId, ...request, ...extra,
  });
  const openSession = (extra = {}) => send('open', { request_id: 'open', cwd, ...extra });
  if (open) {
    await openSession();
    assert.ok(sessionId, `the session opened: ${JSON.stringify(rpc)}`);
  }
  const rows = (type) => events.filter((event) => event.type === type);
  return {
    runner, events, states, send, openSession, rows,
    /** 어댑터에 시키는 말 — `session/set_mode` 는 턴 중에도 그대로 지나간다. */
    tell: (command) => send('set_mode', { mode_id: command }),
    prompt: (text, turnId = text) => send('prompt', { turn_id: turnId, text }),
    ends: () => rows('turn').filter((event) => event.payload.phase === 'finished').map((event) => [event.turn_id, event.payload.stop_reason]),
    text: () => rows('text').map((event) => event.payload.text).join(''),
    log: async () => (existsSync(logFile) ? (await readFile(logFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)) : []),
    asked: (type, count = 1) => waitFor(() => rows(type).length >= count && rows(type), type),
    status: () => runner.liveStates()[0]?.status,
    rpc: () => rpc,
  };
}
