// `session_options` RPC — 이 실행 설정으로 **새 세션을 열면** 어댑터가 내놓을 선택지(ACP `session/options`).
// 서버의 호스트 모델 목록이 이 답이다(server host-models.service.ts). 고정하는 것:
//   - 새 세션과 같은 경로로 어댑터를 띄워 묻고, 세션·기록은 만들지 않으며, 어댑터 프로세스는 반드시 닫는다.
//   - 어댑터가 `sessionCapabilities.options` 를 광고하지 않으면 `unsupported` 로 답한다(서버는 그 CLI 만 세션 보고를 쓴다).
//   - 같은 설정의 동시 요청은 어댑터 하나를 나눈다.
//   - 로그인이 거부되면 세션과 같은 `auth_required` 로 답한다.
// 실행: npm run build -w awb-agent-manager && node --test apps/agent-manager/test/agent-session-options.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AgentSessionRunner } from '../dist/lib/agent-session-runner.js';
import { AgentSessionStore } from '../dist/lib/agent-session-store.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-server.mjs', import.meta.url));
const MANAGER = 'manager-options';

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function harness(t, adapterEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), 'awb-session-options-'));
  await mkdir(join(root, 'claude'), { recursive: true });
  const capture = join(root, 'options-capture.jsonl');
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const store = new AgentSessionStore({ claudeHome: join(root, 'claude'), codexHome: join(root, 'codex'), indexPath: join(root, 'index.json') });
  const runner = new AgentSessionRunner(
    { url: 'http://127.0.0.1:0', apiKey: 'manager-key' },
    {
      getManagerId: () => MANAGER,
      store,
      sessionHomesDir: join(root, 'session-homes'),
      commandResolver: async () => ({ command: process.execPath, args: [fixture] }),
      baseEnv: { ...process.env, FAKE_ACP_OPTIONS_CAPTURE_FILE: capture, ...adapterEnv },
      flushIntervalMs: 10,
      idleMinutes: 0,
      requestTimeoutMs: 10_000,
    },
  );
  t.after(async () => {
    await runner.stopAll('test').catch(() => undefined);
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  });
  const reply = (requestId) => calls.find((c) => c.url.endsWith(`/api/agent/sessions/rpc/${requestId}`))?.body ?? null;
  const captured = () => (existsSync(capture) ? readFileSync(capture, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  const ask = (requestId, extra = {}) => runner.handle({
    manager_id: MANAGER, cli: 'claude', op: 'session_options', request_id: requestId, account_id: '',
    config_defaults: {}, runtime_profile: null, driver_user_id: '', ...extra,
  });
  return { root, runner, store, calls, reply, captured, ask };
}

test('session_options answers what a new session would offer, without creating a session, and closes the adapter', async (t) => {
  const { root, runner, store, reply, captured, ask } = await harness(t, {
    FAKE_ACP_SESSION_OPTIONS: '1',
    FAKE_ACP_OPTIONS_MODELS: 'opus,fable,sonnet',
    CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude',
  });
  await ask('opts-1');
  const body = reply('opts-1');
  assert.equal(body?.ok, true, JSON.stringify(body));
  assert.equal(body.manager_id, MANAGER);
  const model = body.result.config_options.find((o) => o.category === 'model');
  assert.deepEqual(model.options.map((o) => o.value), ['opus', 'fable', 'sonnet'], 'the adapter\'s new-session model list, as reported');
  assert.ok(body.result.config_options.some((o) => o.config_id === 'mode'), 'other new-session choices come along');
  assert.equal(body.result.current_mode, 'agent');
  assert.deepEqual(body.result.adapter, { core: '/opt/claude/bin/claude' }, 'the CLI core the adapter ran is reported');

  const [probe] = captured();
  assert.equal(probe.params.cwd, join(root, 'session-options'), 'asked from an empty folder, not a project');
  assert.equal(probe.AWB_SESSION_ID, 'new', 'the same environment a new session gets');
  assert.deepEqual(runner._snapshot(), [], 'no live session is created');
  assert.deepEqual(await store.listSessions('claude'), [], 'nothing is recorded as an AWB session');
  for (let i = 0; i < 100 && alive(probe.pid); i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(alive(probe.pid), false, 'the adapter process is closed after answering');
});

test('session_options reports unsupported when the adapter does not advertise session/options', async (t) => {
  const { reply, captured, ask, runner } = await harness(t);
  await ask('opts-unsupported');
  const body = reply('opts-unsupported');
  assert.equal(body?.ok, false);
  assert.equal(body.code, 'unsupported');
  assert.match(body.error, /does not answer session\/options/);
  assert.deepEqual(captured(), [], 'the adapter is not asked a method it did not advertise');
  assert.deepEqual(runner._snapshot(), []);
});

test('concurrent session_options for the same settings share one adapter process', async (t) => {
  const { reply, captured, ask } = await harness(t, { FAKE_ACP_SESSION_OPTIONS: '1' });
  await Promise.all([ask('opts-a'), ask('opts-b')]);
  assert.equal(reply('opts-a')?.ok, true);
  assert.equal(reply('opts-b')?.ok, true);
  assert.deepEqual(reply('opts-a').result, reply('opts-b').result);
  assert.equal(captured().length, 1, 'one adapter answered both requests');
});

test('a rejected login answers auth_required like opening a session', async (t) => {
  const { reply, ask } = await harness(t, { FAKE_ACP_SESSION_OPTIONS: '1', FAKE_ACP_AUTH_REQUIRED: '1' });
  await ask('opts-auth');
  const body = reply('opts-auth');
  assert.equal(body?.ok, false);
  assert.equal(body.code, 'auth_required');
});
