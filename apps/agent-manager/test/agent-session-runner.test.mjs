// Agent Session(CLI 직접 세션) 러너 — fake-acp-server.mjs 로 실제 ACP 왕복을 돌리며
// 서버 contract(rpc 응답 · events 중계 · state patch)를 고정한다(docs/agent-sessions.md).
//   1. list / history RPC 는 저장소(CLI 홈 파일)에서 읽어 응답한다.
//   2. open(신규) 은 session/new 로 네이티브 id 를 받아 인덱스에 기록하고 상태 ready.
//   3. prompt 는 스트림을 순서대로 중계하고, permission 은 사용자 결정으로 풀린다.
//   4. open(기존 id) 는 session/load 로 복원한다(cwd 는 기록에서).
//   5. 없는 cwd / 알 수 없는 CLI 는 RPC 오류로 응답한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';

import { AgentSessionRunner, detectAcpSessionClis, redactSecrets, resolveAcpCommandForCli } from '../dist/lib/agent-session-runner.js';
import { AgentSessionStore } from '../dist/lib/agent-session-store.js';
import { HOST_AWB_MCP_INSTRUCTION } from '../dist/lib/awb-mcp-preference.js';
import { CLAUDE_ARTIFACTS_INSTRUCTION } from '../dist/lib/clis/claude/artifacts.js';
import { watchCodexRollout } from '../dist/lib/clis/codex/rollout-watcher.js';
import { codexAsyncRecord } from './fixtures/codex-async-elicitation.mjs';
import { appendFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-server.mjs', import.meta.url));
const MANAGER = 'manager-1';
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';

function installFakeServer() {
  const calls = [];
  /** 본문 상한에 걸려 거절된 요청(서버 앞 프록시처럼 **보낸 바이트**로 잰다). */
  const rejected = [];
  const original = globalThis.fetch;
  const server = { maxBodyBytes: Infinity };
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    const method = init?.method || 'GET';
    const wire = init?.body ? Buffer.from(init.body) : null;
    const gzipped = init?.headers?.['Content-Encoding'] === 'gzip';
    if (wire && wire.length > server.maxBodyBytes) {
      rejected.push({ url: target, bytes: wire.length, gzipped });
      return new Response('<html><body>413 Request Entity Too Large</body></html>', { status: 413, headers: { 'content-type': 'text/html' } });
    }
    const body = wire ? JSON.parse((gzipped ? gunzipSync(wire) : wire).toString('utf8')) : null;
    calls.push({ url: target, method, body, apiKey: init?.headers?.['X-Agent-Key'], bytes: wire?.length ?? 0, gzipped });
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return Object.assign(server, {
    calls,
    rejected,
    restore: () => { globalThis.fetch = original; },
    rpc: (requestId) => calls.find((c) => c.url.endsWith(`/api/agent/sessions/rpc/${requestId}`))?.body ?? null,
    events: (sessionId) => calls
      .filter((c) => c.method === 'POST' && c.url.includes(`/api/agent/sessions/${MANAGER}/`) && c.url.endsWith(`/${sessionId}/events`))
      .flatMap((c) => c.body.events.map((e) => ({ ...e, state: c.body.state ?? null }))),
    states: (sessionId) => calls
      .filter((c) => c.url.includes(`/api/agent/sessions/${MANAGER}/`) && (c.url.endsWith(`/${sessionId}/events`) || c.url.endsWith(`/${sessionId}`)))
      .map((c) => (c.method === 'PATCH' ? c.body : c.body.state)).filter(Boolean),
  });
}

async function waitFor(predicate, label, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function request(op, extra = {}) {
  return { manager_id: MANAGER, cli: 'claude', op, driver_user_id: 'user-1', issued_at: new Date().toISOString(), ...extra };
}

/** `root` 아래를 cwd 로 물고 있는 살아 있는 프로세스의 pid. Linux 에서만 답할 수
 *  있다(/proc). Windows 에서는 그런 프로세스가 있으면 rmdir 이 EBUSY 로 실패하므로
 *  rm 자체가 검출기다 — 이 함수는 그 **Windows 전용 결함을 ubuntu 축에서도 빨갛게**
 *  만들려고 있다(ticket 445453a7). 러너를 어떻게 만들었든 상관없이 OS 에 직접 묻기
 *  때문에, 하네스가 정리 등록을 빠뜨려도 그대로 잡힌다.
 *  (죽은 직후 zombie 는 cwd 링크를 읽을 수 없어 자연히 제외된다.) */
async function pidsHoldingCwd(root) {
  let entries;
  try {
    entries = await readdir('/proc');
  } catch {
    return []; // /proc 이 없는 축 — 여기서는 검출할 수 없다.
  }
  const holders = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cwd = await readlink(`/proc/${entry}/cwd`);
      if (cwd === root || cwd.startsWith(`${root}/`)) holders.push(entry);
    } catch {
      /* 이미 사라졌거나 읽을 권한이 없는 프로세스 */
    }
  }
  return holders;
}

async function harness(t, runnerOptions = {}, adapterEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), 'awb-agent-session-'));
  const cwd = join(root, 'work');
  await mkdir(cwd, { recursive: true });
  const claudeHome = join(root, 'claude');
  const projectDir = join(claudeHome, 'projects', '-work');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, `${CLAUDE_ID}.jsonl`), [
    JSON.stringify({ type: 'user', uuid: 'u1', sessionId: CLAUDE_ID, cwd, timestamp: '2026-09-17T00:00:00.000Z', message: { role: 'user', content: 'existing prompt' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', sessionId: CLAUDE_ID, cwd, timestamp: '2026-09-17T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'existing answer' }] } }),
  ].join('\n') + '\n');
  const store = new AgentSessionStore({ claudeHome, codexHome: join(root, 'codex'), indexPath: join(root, 'index.json') });
  const server = installFakeServer();
  const runner = new AgentSessionRunner(
    { url: 'http://127.0.0.1:0', apiKey: 'manager-key' },
    {
      getManagerId: () => MANAGER,
      store,
      sessionHomesDir: join(root, 'session-homes'),
      commandResolver: async () => ({ command: process.execPath, args: [fixture] }),
      // 어댑터 프로세스의 env — 픽스처가 MCP handshake 결과 같은 시나리오를 바꾸는 스위치로 읽는다.
      ...(Object.keys(adapterEnv).length ? { baseEnv: { ...process.env, ...adapterEnv } } : {}),
      flushIntervalMs: 10,
      idleMinutes: 0,
      permissionTimeoutMs: 5000,
      requestTimeoutMs: 10_000,
      turnStallMs: 20_000,
      ...runnerOptions,
    },
  );
  // root 를 cwd 로 물고 있는 러너를 모두 여기 모은다. node:test 의 t.after 는
  // 등록 순서(FIFO)로 돌기 때문에, 중첩 하네스가 자기 러너를 별도 t.after 로 걸면
  // **여기 있는 rm(root) 이 먼저** 돌아 자식이 cwd 를 문 채로 삭제된다. Windows 는
  // 프로세스의 cwd 가 디렉터리 핸들을 잡으므로 그 rmdir 이 EBUSY 로 실패한다
  // (POSIX 는 열린 cwd 여도 unlink 가 성공해 조용히 지나간다 — ticket 445453a7).
  const rootHolders = [runner];
  t.after(async () => {
    for (const holder of [...rootHolders].reverse()) await holder.stopAll('test').catch(() => undefined);
    // 진단은 rm 전에 걷고, **단언은 정리를 다 끝낸 뒤에** 한다. 훅 도중에 던지면
    // 남은 정리(server.restore · rm · 아직 안 멈춘 러너)가 통째로 건너뛰어져,
    // 살아남은 자식 때문에 테스트 러너가 종료하지 못하고 hang 처럼 보인다.
    const leaked = rootHolders.flatMap((holder) => holder._snapshot());
    const holding = await pidsHoldingCwd(root);
    // 진단만 하고 두면 그 프로세스가 러너의 이벤트 루프를 붙잡아, 실패가 읽을 수
    // 있는 단언이 아니라 hang 으로 나타난다(실측: 149s 뒤 timeout). 정리까지 여기서
    // 끝내고 단언은 그 뒤에 한다 — root 는 이 하네스만 쓰는 mkdtemp 라 이 pid 들은
    // 정의상 우리가 띄운 자식이다.
    for (const pid of holding) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch { /* 이미 사라졌다 */ }
    }
    server.restore();
    const rmError = await rm(root, { recursive: true, force: true }).then(() => null, (err) => err);

    // 좁은 진단부터 넓은 진단 순으로 단언한다.
    assert.deepEqual(leaked, [], `rm(root) 전에 살아 있는 세션이 남았다: ${JSON.stringify(leaked)}`);
    // 위 단언은 **등록된** 러너만 본다 — 등록을 빠뜨린 하네스는 그냥 통과한다.
    // 그래서 등록과 무관하게 OS 에 직접 묻는 이 검사가 실제 게이트다.
    assert.deepEqual(holding, [], `rm(root) 전에 root 를 cwd 로 쥔 프로세스가 남았다 (pid ${holding.join(', ')})`);
    // Windows 는 위 두 단언이 못 보는 잠금까지 여기서 드러난다(EBUSY).
    assert.equal(rmError, null, `임시 root 를 지우지 못했다: ${rmError?.message ?? ''}`);
  });
  // 이 root 를 공유하는 러너를 추가로 등록한다 — 자기 t.after 를 따로 걸지 말 것.
  const holdsRoot = (extra) => { rootHolders.push(extra); };
  return { root, cwd, store, server, runner, holdsRoot };
}

test('list / history RPCs answer from the CLI home store', async (t) => {
  const { cwd, server, runner } = await harness(t);
  await runner.handle(request('list', { request_id: 'rpc-list' }));
  const list = server.rpc('rpc-list');
  assert.equal(list.ok, true);
  assert.equal(list.manager_id, MANAGER);
  assert.deepEqual(list.result.sessions.map((s) => s.session_id), [CLAUDE_ID]);
  assert.equal(list.result.sessions[0].cwd, cwd);
  assert.equal(list.result.sessions[0].live_status, undefined, 'no live process yet');

  await runner.handle(request('history', { request_id: 'rpc-history', session_id: CLAUDE_ID }));
  const history = server.rpc('rpc-history');
  assert.equal(history.ok, true);
  assert.deepEqual(history.result.events.map((e) => e.type), ['user_prompt', 'text']);
  assert.equal(history.result.live, null);

  await runner.handle(request('history', { request_id: 'rpc-missing', session_id: 'missing-1' }));
  assert.equal(server.rpc('rpc-missing').ok, false);
  assert.equal(server.rpc('rpc-missing').code, 'not_found');
});

/** 프롬프트와 답이 번갈아 있는 claude 기록. 내용은 압축이 안 되는 글이다. */
function claudeHistoryLines(root, sessionId, count) {
  return Array.from({ length: count }, (_, i) => {
    const text = `${i}: ${randomBytes(8000).toString('base64')}`;
    const base = { uuid: `native-${i}`, sessionId, cwd: root, timestamp: new Date(i * 1000).toISOString() };
    return `${JSON.stringify(i % 2
      ? { ...base, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }
      : { ...base, type: 'user', message: { role: 'user', content: text } })}\n`;
  });
}

test('history pages cross a slow upload link without losing earlier events or a newly appended turn', async (t) => {
  const { root, runner, server } = await harness(t);
  const path = join(root, 'claude', 'projects', '-work', `${CLAUDE_ID}.jsonl`);
  const lines = claudeHistoryLines(root, CLAUDE_ID, 180);
  await writeFile(path, lines.join(''));
  // The real failure was a 786KB compressed upload that arrived after the 40s RPC deadline.
  // This transport drops a reply larger than 150KB, rather than returning HTTP 413.
  const transport = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/rpc/') && Buffer.byteLength(init.body) > 150 * 1024) throw new TypeError('fetch failed');
    return transport(url, init);
  };
  let before;
  let collected = [];
  let page = 0;
  do {
    const id = `rpc-page-${page++}`;
    await runner.handle(request('history', { request_id: id, session_id: CLAUDE_ID, history_page_bytes: 128 * 1024, ...(before ? { history_before: before } : {}) }));
    const reply = server.rpc(id);
    assert.equal(reply.ok, true);
    assert.ok(Buffer.byteLength(JSON.stringify(reply.result.events)) < 128 * 1024);
    collected = [...reply.result.events, ...collected];
    before = reply.result.next_before;
    if (page === 1) await appendFile(path, lines[0].replace('0: ', 'arrived later: '));
    assert.ok(page < 30, 'cursor makes backwards progress');
  } while (before);
  assert.deepEqual(collected.map((e) => Number(e.payload.text.split(':')[0])), lines.map((_, i) => i));
  assert.equal(new Set(collected.map((e) => e.id)).size, lines.length);
  assert.ok(page > 1);

  // 업데이트 전에 연 화면은 앞에서부터 센 번호를 커서로 들고 있다.
  await runner.handle(request('history', { request_id: 'rpc-old-cursor', session_id: CLAUDE_ID, history_page_bytes: 128 * 1024, history_before: `${CLAUDE_ID}:5` }));
  assert.deepEqual(server.rpc('rpc-old-cursor').result.events.map((e) => e.id), collected.slice(0, 4).map((e) => e.id));
  await runner.handle(request('history', { request_id: 'rpc-bad-cursor', session_id: CLAUDE_ID, history_page_bytes: 128 * 1024, history_before: 'gone' }));
  assert.equal(server.rpc('rpc-bad-cursor').code, 'history_cursor_expired');
});

test('a lost new-session reply retries delivery without creating a second session', async (t) => {
  const { runner, store, cwd, server } = await harness(t);
  const record = t.mock.method(store, 'recordAwbSession');
  const transport = globalThis.fetch;
  let attempts = 0;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/rpc/rpc-open-lost')) {
      bodies.push(Buffer.from(init.body).toString());
      if (++attempts === 1) throw new TypeError('fetch failed');
    }
    return transport(url, init);
  };
  await runner.handle(request('open', { request_id: 'rpc-open-lost', cwd }));
  assert.equal(server.rpc('rpc-open-lost').ok, true);
  assert.equal(attempts, 2);
  assert.equal(record.mock.callCount(), 1, 'session/new is executed once');
  assert.equal(bodies[0], bodies[1], 'retry sends the identical created session');
});

test('a timed-out history upload retries a smaller page within the server deadline', async (t) => {
  const { root, runner, server } = await harness(t);
  await writeFile(join(root, 'claude', 'projects', '-work', `${CLAUDE_ID}.jsonl`), claudeHistoryLines(root, CLAUDE_ID, 40).join(''));
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    timeouts.push(ms);
    const controller = new AbortController();
    // This fake transport has no socket to keep Node alive. AbortSignal.timeout's
    // unref timer can otherwise cancel the entire test file before the abort fires.
    const timer = setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), 20);
    t.after(() => clearTimeout(timer));
    return controller.signal;
  });
  const transport = globalThis.fetch;
  let attempts = 0;
  const sizes = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/rpc/rpc-history-timeout')) {
      sizes.push(Buffer.byteLength(init.body));
      if (++attempts === 1) {
        await new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        });
      }
    }
    return transport(url, init);
  };
  await runner.handle(request('history', { request_id: 'rpc-history-timeout', session_id: CLAUDE_ID, history_page_bytes: 128 * 1024 }));
  const reply = server.rpc('rpc-history-timeout');
  assert.equal(reply.ok, true);
  assert.equal(attempts, 2);
  assert.ok(sizes[1] < sizes[0], 'the failed transfer is retried with fewer events');
  assert.ok(timeouts.every((ms) => ms <= 8000), 'no 30-second upload can consume the 40-second history deadline');
  assert.equal(reply.result.next_before, reply.result.events[0].id, 'the smaller retry preserves access to older events');
});

test('reopening reads metadata without parsing the whole transcript again', async (t) => {
  const { runner, store, server } = await harness(t);
  const history = t.mock.method(store, 'readHistory', () => { throw new Error('Unexpected transcript scan'); });
  const page = t.mock.method(store, 'readHistoryPage', () => { throw new Error('Unexpected transcript scan'); });
  await runner.handle(request('open', { request_id: 'rpc-info-resume', session_id: CLAUDE_ID }));
  assert.equal(server.rpc('rpc-info-resume').ok, true);
  assert.equal(history.mock.callCount() + page.mock.callCount(), 0);
});

// 원격 서버에서 89MB(이미지 107장) 세션이 한 시간 동안 열리지 않았다 — 매니저 로그에 rpc POST 413 이 56번 남았고,
// 응답이 버려질 때마다 서버는 답을 받지 못해 화면은 40초 타임아웃만 봤다. 본문 상한은 AWB 서버만 두는 게 아니다
// (서버 앞의 프록시는 nginx 기본 1MB). 그래서 413 이면 기록은 최근 것을 지키며 줄여 다시 보내고, 끝내 못 보내는
// 응답(이미지)은 이유를 담은 짧은 실패로 바꿔 화면이 바로 알게 한다. 큰 응답은 gzip 으로 보낸다.
test('rpc replies survive a body cap in front of the server: history shrinks to fit, an image becomes a too_large error', async (t) => {
  const { root, server, runner } = await harness(t);
  const sid = '11111111-2222-4333-8444-5555555555bb';
  const rows = [];
  for (let i = 0; i < 160; i += 1) {
    // 압축이 잘 안 되는 내용(base64 난수) — gzip 만으로 통과해 버리면 줄이는 경로를 시험할 수 없다.
    rows.push({ type: 'user', uuid: `u${i}`, sessionId: sid, cwd: join(root, 'work'), timestamp: new Date(Date.UTC(2026, 9, 16, 0, 0, i * 2)).toISOString(), message: { role: 'user', content: `prompt ${i}` } });
    rows.push({ type: 'assistant', uuid: `a${i}`, sessionId: sid, timestamp: new Date(Date.UTC(2026, 9, 16, 0, 0, i * 2 + 1)).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: `answer ${i} ${randomBytes(11_000).toString('base64')}` }] } });
  }
  await writeFile(join(root, 'claude', 'projects', '-work', `${sid}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  server.maxBodyBytes = 1024 * 1024;

  await runner.handle(request('history', { request_id: 'rpc-big-history', session_id: sid }));
  assert.ok(server.rejected.length >= 1, 'the full window was rejected first');
  assert.ok(server.rejected.every((r) => r.gzipped), 'large replies go out gzip-compressed');
  const history = server.rpc('rpc-big-history');
  assert.equal(history?.ok, true, 'a smaller window got through instead of leaving the screen to time out');
  const events = history.result.events;
  assert.equal(history.result.truncated, true);
  assert.equal(events[0].type, 'system');
  const omitted = Number(/Earlier history omitted \((\d+) events\)/.exec(events[0].payload.text)?.[1]);
  assert.equal(omitted + events.length - 1, rows.length, 'the notice counts exactly what was left out');
  assert.match(events.at(-1).payload.text, /^answer 159 /, 'the newest answer is kept');
  assert.deepEqual(events.slice(1).map((e) => e.seq), events.slice(1).map((_, i) => rows.length - (events.length - 1) + i + 1), 'seq stays absolute and contiguous');

  const stored = await runner.storeHistoryImage('claude', sid, randomBytes(2 * 1024 * 1024).toString('base64'));
  await runner.handle(request('image', { request_id: 'rpc-big-image', session_id: sid, image_ref: stored.ref }));
  const image = server.rpc('rpc-big-image');
  assert.equal(image?.ok, false);
  assert.equal(image.code, 'too_large', 'the server maps this to 413 at once');
  assert.match(image.error, /too large/);
});

test('heartbeat, history and list publish the same ordered state as the event delivery', async (t) => {
  const { cwd, store, server, runner } = await harness(t, {}, { FAKE_ACP_FAST_PROMPT: '1' });
  await runner.handle(request('open', { request_id: 'rpc-drain-open', session_id: null, cwd }));
  const sid = server.rpc('rpc-drain-open').result.session_id;
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  t.after(release);
  let releaseOutput;
  const outputBlocked = new Promise((resolve) => { releaseOutput = resolve; });
  t.after(releaseOutput);
  let outputStarted = false;
  let finalPatch;
  let finalDeliveryStarted = false;
  let nativeTurnFinished = false;
  store.touchAwbSession = async () => { nativeTurnFinished = true; };
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (body?.events?.some((e) => e.type === 'turn' && e.payload.phase === 'started')) {
      outputStarted = true;
      await outputBlocked;
    }
    if (body?.events?.some((e) => e.type === 'turn' && e.payload.phase === 'finished')) {
      finalPatch = body.state;
      finalDeliveryStarted = true;
      await blocked;
    }
    return fetch(url, init);
  };
  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: 't-drain', text: 'hello' }));
  try {
    await waitFor(() => outputStarted && nativeTurnFinished, 'finished CLI with an output backlog');
    assert.equal(runner.liveStates()[0].status, 'busy', 'heartbeat must not overtake pending output');
    await runner.handle(request('history', { request_id: 'rpc-drain-history', session_id: sid }));
    assert.equal(server.rpc('rpc-drain-history').result.live.status, 'busy', 'history must not advertise premature Ready either');
    const busy = runner.liveStates()[0];
    releaseOutput();
    await waitFor(() => finalDeliveryStarted, 'final delivery awaiting its HTTP acknowledgement');
    const ready = runner.liveStates()[0];
    assert.equal(ready.status, 'ready', 'an in-flight heartbeat cannot contradict the terminal event now being delivered');
    assert.equal(ready.state_id, busy.state_id);
    assert.ok(ready.state_seq > busy.state_seq);
    assert.equal(ready.state_seq, finalPatch.state_seq);
    assert.equal(ready.turn_id, 't-drain');
    await runner.handle(request('history', { request_id: 'rpc-final-history', session_id: sid }));
    const history = server.rpc('rpc-final-history').result.live;
    await runner.handle(request('list', { request_id: 'rpc-final-list' }));
    const listed = server.rpc('rpc-final-list').result.sessions.find((s) => s.session_id === sid);
    for (const state of [history, listed]) {
      assert.equal(state.status, 'ready');
      assert.equal(state.state_id, ready.state_id);
      assert.equal(state.state_seq, ready.state_seq);
    }
    assert.equal(listed.live_status, 'ready');
  } finally {
    releaseOutput();
    release();
    await turn;
  }
  assert.equal(runner.liveStates()[0].status, 'ready');
  assert.equal(server.events(sid).at(-1).state.status, 'ready');
});

test('open(new) → prompt stream → permission relay → turn finished, and the session lands in the AWB index', async (t) => {
  const { cwd, store, server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-open', session_id: null, cwd, title: 'Try things' }));
  const opened = server.rpc('rpc-open');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.result.session_id, 'session-1');
  assert.equal(opened.result.status, 'ready');
  assert.equal(opened.result.resume_supported, true);
  const sid = opened.result.session_id;
  await waitFor(() => server.events(sid).some((e) => e.type === 'system' && /Session opened/.test(e.payload.text)), 'opened row');
  assert.equal(server.events(sid)[0].state.status, 'ready');
  assert.equal(server.events(sid)[0].state.title, 'Try things');
  assert.equal(server.calls[0].apiKey, 'manager-key', 'relay uses the manager key');
  assert.equal((await store.listSessions('claude')).find((s) => s.session_id === sid)?.source, 'awb');

  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: 't-1', text: 'hello there' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'permission_request'), 'permission_request row');
  const permission = server.events(sid).find((e) => e.type === 'permission_request');
  assert.equal(permission.state?.status, 'awaiting_permission');
  // `image` — fixture 가 보낸 이미지 블록이 끝까지 흘러 세션 이벤트가 된다. 예전에는
  // acp-client 가 content 의 `.text` 만 읽어 **조용히 사라졌다**("이미지를 보여달라" 고 해도
  // 아무것도 안 나온 원인). 위치도 계약이다: 이미지는 앞서 흐르던 text 뒤에 와야 순서가 맞는다.
  assert.deepEqual(
    server.events(sid).map((e) => e.type),
    // 이미지는 fixture 가 보낸 **제 자리**(text 뒤, tool_call 앞)에 와야 한다. 파일 쓰기를
    // await 한 뒤 enqueue 하면 seq 가 늦게 매겨져 맨 뒤로 밀린다 — 그 버그를 이 순서가 막는다.
    // 두 번째 `image` 는 **tool 결과 이미지**(PNG 를 Read 한 경우)다 — 그 tool 카드 바로 뒤에 온다.
    // 예전에는 rawOutput 만 읽어 이 이미지가 사라지고 모델용 주석(`[Image: original …]`)만 남았다.
    ['system', 'turn', 'reasoning', 'text', 'image', 'tool_call', 'tool_update', 'image', 'permission_request'],
  );
  const toolImage = server.events(sid).filter((e) => e.type === 'image')[1];
  assert.equal(toolImage.payload.tool_call_id, 'tool-1', 'tool 결과 이미지는 어느 tool 의 것인지 싣는다');
  assert.equal(toolImage.payload.mime_type, 'image/png');
  const toolUpdate = server.events(sid).find((e) => e.type === 'tool_update');
  assert.equal(JSON.stringify(toolUpdate.payload.output).includes('iVBORw0KGgo'), false, 'tool 출력에는 base64 가 남지 않는다');
  const image = server.events(sid).find((e) => e.type === 'image');
  assert.equal(image.payload.mime_type, 'image/png');
  assert.ok(image.payload.size > 0, '크기는 원본 바이트 수다');
  assert.match(image.payload.image_ref, /^[a-f0-9]{32}$/, '참조는 내용 주소(sha256 앞 32자)다 — 경로 조작이 불가능하다');
  // 같은 바이트면 같은 참조 — 라이브와 기록이 같은 이미지를 같은 참조로 가리킨다.
  assert.equal(toolImage.payload.image_ref, image.payload.image_ref);
  // **바이트는 이벤트에 없다** — base64 를 실으면 payload 상한에 걸려 또 사라진다.
  assert.equal(image.payload.data, undefined);
  assert.equal(JSON.stringify(image.payload).length < 300, true, 'payload 는 작게 유지된다');
  assert.equal(server.events(sid).find((e) => e.type === 'text').payload.text, 'hello');
  assert.equal(server.events(sid).find((e) => e.type === 'turn').state.status, 'busy');
  assert.ok(server.events(sid).every((e, i) => e.seq === i + 1), 'seq is contiguous per session');

  await runner.handle(request('permission', { session_id: sid, permission_request_id: permission.payload.request_id, option_id: 'allow-once' }));
  await turn;
  await waitFor(() => server.events(sid).some((e) => e.type === 'turn' && e.payload.phase === 'finished'), 'turn(finished) row');
  const types = server.events(sid).map((e) => e.type);
  assert.equal(types[types.indexOf('permission_request') + 1], 'permission_decision', 'the runner records the user decision right after the request');
  const decision = server.events(sid).find((e) => e.type === 'permission_decision');
  assert.equal(decision.payload.decided_by, 'user');
  assert.equal(decision.payload.option_id, 'allow-once');
  const finished = server.events(sid).filter((e) => e.type === 'turn').at(-1);
  assert.equal(finished.payload.stop_reason, 'end_turn');
  assert.equal(finished.state.status, 'ready');
  assert.ok(types.includes('usage'));

  await runner.handle(request('list', { request_id: 'rpc-list-2' }));
  assert.equal(server.rpc('rpc-list-2').result.sessions.find((s) => s.session_id === sid).live_status, 'ready');

  await runner.handle(request('close', { session_id: sid }));
  assert.equal(runner._snapshot().length, 0);
  assert.equal(server.events(sid).at(-1).state.status, 'closed');
});

for (const mode of ['folder', 'repository', 'existing']) {
  test(`${mode} sessions send the explicit-ticket policy on initial and subsequent turns`, async (t) => {
    const captureDir = await mkdtemp(join(tmpdir(), 'awb-work-policy-'));
    const captureFile = join(captureDir, 'prompt.json');
    const { cwd, server, runner } = await harness(t, {}, { FAKE_ACP_PROMPT_CAPTURE_FILE: captureFile });
    t.after(() => rm(captureDir, { recursive: true, force: true }));
    if (mode === 'repository') {
      execFileSync('git', ['init', '-b', 'main', cwd]);
      execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init']);
    }
    await runner.handle(request('open', { request_id: 'policy-open', session_id: mode === 'existing' ? CLAUDE_ID : null, cwd }));
    const sid = server.rpc('policy-open').result.session_id;
    for (const [i, text] of ['Implement this large feature', 'Continue and fix what you find'].entries()) {
      const turnId = `policy-${i}`;
      const turn = runner.handle(request('prompt', { session_id: sid, turn_id: turnId, text }));
      await waitFor(() => server.events(sid).some((e) => e.turn_id === turnId && e.type === 'permission_request'), 'prompt captured');
      const sent = JSON.parse(await readFile(captureFile, 'utf8'));
      assert.equal(sent.prompt.length, 2);
      assert.match(sent.prompt[0].text, /Perform requested work directly.*regardless of task size/);
      assert.match(sent.prompt[0].text, /only when the user explicitly requests ticket creation/);
      assert.match(sent.prompt[0].text, /missing tools and newly discovered work do not authorize ticket creation/);
      assert.ok(sent.prompt[0].text.includes(HOST_AWB_MCP_INSTRUCTION));
      assert.match(sent.prompt[0].text, /each work turn, call `mcp__awb__get_knowledge`/);
      assert.match(sent.prompt[0].text, /Load applicable skills with `mcp__awb__get_skill`/);
      assert.deepEqual(sent.prompt[1], { type: 'text', text }, 'the user message is preserved');
      if (mode === 'repository') assert.match(sent.prompt[0].text, /Session Git workflow: main/);
      else assert.doesNotMatch(sent.prompt[0].text, /Session Git workflow:/, 'policy also reaches sessions without managed Git metadata');
      const permission = server.events(sid).find((e) => e.turn_id === turnId && e.type === 'permission_request');
      await runner.handle(request('permission', { session_id: sid, permission_request_id: permission.payload.request_id, option_id: 'allow-once' }));
      await turn;
    }
  });
}

test('large prompt attachment is echoed, restored and returned in bounded RPCs', async t => {
  const { cwd, server, runner } = await harness(t, {}, { FAKE_ACP_FAST_PROMPT: '1' });
  await runner.handle(request('open', { request_id: 'open-large', cwd }));
  const sid = server.rpc('open-large').result.session_id;
  const chunk = 8 * 1024 * 1024;
  const original = Buffer.alloc(chunk + 5, 17);
  const base64 = original.toString('base64');
  await runner.handle(request('prompt', { session_id: sid, turn_id: 'large', text: '',
    images: [{ base64, mime_type: 'image/png' }] }));
  const echo = server.events(sid).find(e => e.type === 'image');
  assert.equal(echo?.payload.size, original.length);
  const ref = echo.payload.image_ref;
  assert.equal((await runner.storeHistoryImage('claude', sid, base64, 'user')).ref, ref);
  assert.equal(await runner.storeHistoryImage('claude', sid, base64, 'agent'), null);
  for (const offset of [0, chunk]) {
    const request_id = 'chunk-' + offset;
    await runner.handle(request('image', { request_id, session_id: sid, image_ref: ref, offset }));
    const part = server.rpc(request_id).result;
    assert.equal(part.size, original.length);
    assert.equal(part.offset, offset);
    assert.ok(Buffer.from(part.base64, 'base64').equals(original.subarray(offset, offset + chunk)));
  }
  assert.equal(await runner.readStoredImage('claude', sid, ref, original.length), null);
  assert.equal(await runner.readStoredImage('claude', sid, ref, -1), null);
});

test('prompt with images sends ACP image blocks and echoes them as image events', async (t) => {
  // 세션에 이미지를 올려 opencode 같은 CLI 가 보게 한다 — 텍스트 전용이던 prompt 에
  // Image 블록을 덧붙이는 네이티브 경로다(opencode `promptCapabilities.image` 실측).
  const captureDir = await mkdtemp(join(tmpdir(), 'awb-prompt-capture-'));
  t.after(() => rm(captureDir, { recursive: true, force: true }));
  const captureFile = join(captureDir, 'prompt.json');
  const { cwd, server, runner } = await harness(t, {}, { FAKE_ACP_PROMPT_CAPTURE_FILE: captureFile });
  await runner.handle(request('open', { request_id: 'rpc-img-open', session_id: null, cwd, title: 'image turn' }));
  const sid = server.rpc('rpc-img-open').result.session_id;
  // 1x1 PNG 한 장 + SVG 한 장(SVG 는 미리보기 파이프라인에서 받지 않아 빠진다).
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const { createHash } = await import('node:crypto');
  const ref = createHash('sha256').update(png).digest('hex').slice(0, 32);
  const turn = runner.handle(request('prompt', {
    session_id: sid,
    turn_id: 't-img',
    text: 'look at this',
    images: [
      { base64: png, mime_type: 'image/png' },
      { base64: png, mime_type: 'image/svg+xml' },
    ],
  }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'permission_request'), 'permission_request row');
  // 어댑터가 받은 모양 — 텍스트 뒤에 Image 블록 하나(SVG 는 빠진다).
  const sent = JSON.parse(await readFile(captureFile, 'utf8'));
  assert.match(sent.prompt[0].text, /only when the user explicitly requests ticket creation/);
  assert.deepEqual(sent.prompt.slice(1), [
    { type: 'text', text: 'look at this' },
    { type: 'image', data: png, mimeType: 'image/png' },
  ]);
  // 보낸 그림은 에코로 전사에 남는다 — 받은 이미지와 같은 image 이벤트다.
  const echo = server.events(sid).find((e) => e.type === 'image' && e.payload.image_ref === ref);
  assert.ok(echo, 'sent image is echoed as an image event');
  assert.equal(echo.payload.mime_type, 'image/png');
  assert.equal(echo.payload.tool_call_id, undefined);
  assert.ok(server.events(sid).some((e) => e.type === 'system' && e.payload.code === 'prompt_image_skipped'),
    'SVG 는 무엇이 빠졌는지 남기고 턴은 계속된다');
  // 에코된 그림은 이미지 RPC 로 바이트까지 돌아온다 — 화면이 그릴 수 있다.
  await runner.handle(request('image', { request_id: 'rpc-img-bytes', session_id: sid, image_ref: ref }));
  const got = server.rpc('rpc-img-bytes');
  assert.equal(got.ok, true);
  assert.equal(got.result.base64, png);
  const permission = server.events(sid).find((e) => e.type === 'permission_request');
  await runner.handle(request('permission', { session_id: sid, permission_request_id: permission.payload.request_id, option_id: 'allow-once' }));
  await turn;
  await waitFor(() => server.events(sid).some((e) => e.type === 'turn' && e.payload.phase === 'finished'), 'turn(finished) row');
});

test('restart kills the process and reopens the SAME session — 새 프로세스, 같은 대화', async (t) => {
  // 살아 있는 세션 프로세스는 **기동 시점의 CLI 상태**를 물고 있다. CLI 를 올려도 그
  // 프로세스가 아는 모델 목록·기능은 옛 바이너리의 것이라, 다시 띄우기 전에는 바뀌지
  // 않는다(실측: claude 업그레이드 뒤에도 돌고 있던 세션에는 새 모델이 끝내 안 나왔다).
  // close 와 다른 점은 **다음 프롬프트를 기다리지 않는다**는 것이다.
  const { server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-restart-open', session_id: CLAUDE_ID }));
  const sid = CLAUDE_ID;
  const before = runner._snapshot()[0]?.pid;
  assert.ok(before, '재시작 전에 살아 있는 프로세스가 있어야 한다');

  await runner.handle(request('restart', { session_id: sid }));

  const after = runner._snapshot()[0]?.pid;
  assert.ok(after, '재시작 뒤에도 프로세스가 살아 있어야 한다 — close 와 달리 즉시 되살린다');
  assert.notEqual(after, before, '프로세스는 실제로 새로 떠야 한다');
  assert.equal(runner._snapshot()[0]?.session_id, sid, '같은 세션 id 로 다시 연다 — 새 대화가 아니다');
  await waitFor(
    () => server.events(sid).some((e) => /restarted/i.test(e.payload?.text || '')),
    'restart 를 알리는 system 이벤트',
  );
});

test('a prompt sent mid-turn goes INTO the running turn when the adapter advertises steering — desktop-style, no second turn', async (t) => {
  // Claude Code/Codex 데스크탑처럼 작업 중에 보낸 말은 그 턴에 바로 들어가 에이전트가 이어서 읽는다.
  // 예전엔 화면이 큐에 쌓아 두었다가 턴이 끝난 뒤에야 보냈고, 매니저도 turn_in_progress 로 거절했다.
  const { cwd, server, runner } = await harness(t, {}, { FAKE_ACP_STEERING: '1' });
  await runner.handle(request('open', { request_id: 'rpc-steer-open', session_id: null, cwd }));
  const sid = server.rpc('rpc-steer-open').result.session_id;
  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: 't-work', text: 'HOLD_TURN_TEST refactor the parser' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'text' && /working on it/.test(e.payload.text)), 'the turn is working');

  await runner.handle(request('prompt', { session_id: sid, turn_id: 't-steer', text: 'also update the docs' }));
  await turn;
  await waitFor(() => server.events(sid).some((e) => e.type === 'turn' && e.payload.phase === 'finished'), 'turn(finished)');

  const events = server.events(sid);
  const heard = events.find((e) => e.type === 'text' && /heard:/.test(e.payload.text));
  assert.ok(heard, 'the agent read the message inside the running turn');
  assert.match(heard.payload.text, /heard: also update the docs \(promptRequired, 1 block\)/, 'only the text goes in (no per-turn instruction), asking the adapter to hand it back if the turn already ended');
  assert.equal(heard.turn_id, 't-work', 'its answer streams as part of the running turn');
  assert.deepEqual(events.filter((e) => e.type === 'turn' && e.payload.phase === 'started').map((e) => e.turn_id), ['t-work'], 'no second turn was opened');
  assert.equal(events.some((e) => e.type === 'error'), false, `no turn_in_progress error: ${JSON.stringify(events.filter((e) => e.type === 'error'))}`);
  assert.equal(events.filter((e) => e.type === 'turn').at(-1).state.status, 'ready');
});

test('an adapter without steering: the manager holds the mid-turn prompt, says so in the transcript, and sends it the moment the turn ends', async (t) => {
  const { cwd, server, runner } = await harness(t, {}, { FAKE_ACP_FAST_PROMPT: '1' });
  await runner.handle(request('open', { request_id: 'rpc-hold-open', session_id: null, cwd }));
  const sid = server.rpc('rpc-hold-open').result.session_id;
  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: 't-work', text: 'HOLD_TURN_TEST long job' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'text' && /working on it/.test(e.payload.text)), 'the turn is working');

  await runner.handle(request('prompt', { session_id: sid, turn_id: 't-next', text: 'then run the tests' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'system' && e.payload.code === 'prompt_queued'), 'queued notice');
  const notice = server.events(sid).find((e) => e.payload?.code === 'prompt_queued');
  assert.equal(notice.turn_id, 't-next', 'the notice sits on the held prompt');
  assert.equal(server.events(sid).some((e) => e.type === 'turn' && e.turn_id === 't-next'), false, 'it does not start while the turn runs');

  await runner.handle(request('cancel', { session_id: sid }));
  await turn;
  await waitFor(() => server.events(sid).some((e) => e.type === 'turn' && e.turn_id === 't-next' && e.payload.phase === 'finished'), 'the held prompt ran as the next turn');
  const turns = server.events(sid).filter((e) => e.type === 'turn').map((e) => `${e.turn_id}:${e.payload.phase}`);
  assert.deepEqual(turns, ['t-work:started', 't-work:finished', 't-next:started', 't-next:finished']);
});

test('a prompt that arrives during a restart waits for the restarted process instead of opening a second one', async (t) => {
  const { server, runner } = await harness(t, {}, { FAKE_ACP_FAST_PROMPT: '1' });
  await runner.handle(request('open', { request_id: 'rpc-restart-race', session_id: CLAUDE_ID }));
  const before = runner._snapshot()[0]?.pid;
  await Promise.all([
    runner.handle(request('restart', { session_id: CLAUDE_ID })),
    runner.handle(request('prompt', { session_id: CLAUDE_ID, turn_id: 't-after-restart', text: 'continue' })),
  ]);
  const live = runner._snapshot();
  assert.equal(live.length, 1, 'one process for the session');
  assert.notEqual(live[0].pid, before, 'it is the restarted process');
  await waitFor(() => server.events(CLAUDE_ID).some((e) => e.type === 'turn' && e.turn_id === 't-after-restart' && e.payload.phase === 'finished'), 'the prompt ran on the restarted process');
  assert.equal(server.events(CLAUDE_ID).some((e) => e.type === 'error'), false, JSON.stringify(server.events(CLAUDE_ID).filter((e) => e.type === 'error')));
});

test('restart 는 열려 있는 세션을 요구한다 — 세션 id 없이는 되살릴 대상이 없다', async (t) => {
  const { server, runner } = await harness(t);
  await runner.handle(request('restart', { session_id: null }));
  // 조용히 넘어가지 않는다. 에러 이벤트로 드러나야 운영자가 이유를 안다.
  assert.equal(runner._snapshot().length, 0);
});

test('open(existing id) resumes via session/load using the cwd recorded in the CLI home', async (t) => {
  const { cwd, server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-resume', session_id: CLAUDE_ID }));
  const resumed = server.rpc('rpc-resume');
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.result.session_id, CLAUDE_ID);
  assert.equal(resumed.result.cwd, cwd);
  await waitFor(() => server.events(CLAUDE_ID).some((e) => /Session resumed/.test(e.payload.text)), 'resumed row');
  assert.equal(server.events(CLAUDE_ID)[0].state.reason, 'resumed');
  // prompt on the resumed session reuses the live process
  const before = runner._snapshot()[0]?.pid;
  const turn = runner.handle(request('prompt', { session_id: CLAUDE_ID, turn_id: 't-2', text: 'continue' }));
  await waitFor(() => server.events(CLAUDE_ID).some((e) => e.type === 'permission_request'), 'permission');
  const permission = server.events(CLAUDE_ID).find((e) => e.type === 'permission_request');
  await runner.handle(request('permission', { session_id: CLAUDE_ID, permission_request_id: permission.payload.request_id, option_id: null }));
  await turn;
  assert.equal(runner._snapshot()[0]?.pid, before, 'same process');
  await waitFor(() => server.events(CLAUDE_ID).some((e) => e.type === 'turn' && e.payload.phase === 'finished'), 'finished');
  assert.equal(server.events(CLAUDE_ID).filter((e) => e.type === 'turn').at(-1).payload.stop_reason, 'refusal');
});

test('errors: unknown cwd for a new session and a missing session file fail as RPC errors, nothing spawned', async (t) => {
  const { server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-bad-cwd', session_id: null, cwd: '/definitely/not/here' }));
  assert.equal(server.rpc('rpc-bad-cwd').ok, false);
  assert.match(server.rpc('rpc-bad-cwd').error, /does not exist/);
  await runner.handle(request('open', { request_id: 'rpc-no-file', session_id: 'unknown-session' }));
  assert.equal(server.rpc('rpc-no-file').ok, false);
  assert.match(server.rpc('rpc-no-file').error, /No working directory/);
  assert.equal(runner._snapshot().length, 0);
  // fire-and-forget prompt on an unknown session → error row + state error
  await runner.handle(request('prompt', { session_id: 'unknown-session', turn_id: 't', text: 'x' }));
  const err = server.events('unknown-session').find((e) => e.type === 'error');
  assert.ok(err, 'error row relayed');
  assert.equal(err.state?.status, 'error');
});

test('command resolution: env override, npx fallback, unknown cli; detectAcpSessionClis reads PATH', async (t) => {
  process.env.AWB_ACP_COMMAND_CODEX = 'node /tmp/codex-acp.js --x';
  try {
    assert.deepEqual(await resolveAcpCommandForCli('codex'), { command: 'node', args: ['/tmp/codex-acp.js', '--x'] });
  } finally {
    delete process.env.AWB_ACP_COMMAND_CODEX;
  }
  await assert.rejects(() => resolveAcpCommandForCli('pi'), /No ACP adapter/);
  const claude = await resolveAcpCommandForCli('claude');
  // 어댑터는 매니저 의존성으로 번들되고 번들본이 PATH 보다 앞이다 — 그때는 명령이
  // `node`(process.execPath)이고 패키지 경로가 args 에 실린다. 번들이 없는 설치에서는
  // 예전처럼 PATH 의 claude-agent-acp 나 npx 로 떨어진다. 순서 자체는
  // bundled-acp-adapter.test.mjs 가 고정한다.
  assert.ok(
    claude.command === 'npx' ||
      /claude-agent-acp/.test(claude.command) ||
      /claude-agent-acp/.test(claude.args[0] ?? ''),
    `claude → 번들·PATH·npx 중 하나: ${claude.command} ${claude.args.join(' ')}`,
  );

  const binDir = await mkdtemp(join(tmpdir(), 'awb-acp-bin-'));
  t.after(() => rm(binDir, { recursive: true, force: true }));
  await writeFile(join(binDir, 'codex-acp'), '#!/bin/sh\n', { mode: 0o755 });
  const originalPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    const clis = await detectAcpSessionClis({});
    assert.deepEqual(clis, ['codex']);
    assert.deepEqual(await detectAcpSessionClis({ AWB_ACP_COMMAND_CLAUDE: 'x' }), ['claude', 'codex']);
  } finally {
    process.env.PATH = originalPath;
  }
});

// ─── CLI 설정 credential 적용 ───────────────────────────────────────────────
// credential 이 묶이면 운영자 홈 대신 세션 전용 cli-home 을 쓰되, 기록 디렉터리는
// 운영자 홈으로 링크해 기존 세션이 그대로 보이고 이어진다. 운영자 홈 파일은 불변.
import { lstat, readFile, stat as statFile } from 'node:fs/promises';

async function credentialHarness(t, provider, fields, cli = 'claude', adapterEnv = {}) {
  const base = await harness(t);
  const captureFile = join(base.root, 'capture.json');
  const sessionCaptureFile = join(base.root, 'session-capture.json');
  const sessionHomesDir = join(base.root, 'session-homes');
  const codexHome = join(base.root, 'codex');
  await mkdir(join(codexHome, 'sessions'), { recursive: true });
  const store = new AgentSessionStore({ claudeHome: join(base.root, 'claude'), codexHome, indexPath: join(base.root, 'index.json') });
  const fetches = [];
  const runner = new AgentSessionRunner(
    { url: 'http://127.0.0.1:0', apiKey: 'manager-key' },
    {
      getManagerId: () => MANAGER,
      store,
      sessionHomesDir,
      commandResolver: async () => ({ command: process.execPath, args: [fixture] }),
      // 운영자 셸의 API 키가 credential 을 덮지 않아야 한다 + 운영자 홈은 env 로 고정.
      // 운영자 환경의 CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY 등이 테스트에
      // 흘러들어오면 "credential 없는 operator-login" 케이스가 오염된다 — 명시적으로 덮는다.
      // 러너 셸의 ANTHROPIC_BASE_URL/ANTHROPIC_MODEL(예: Claude Code 세션 안에서 테스트를 돌릴 때)이
      // 픽스처로 새면 "프로파일 없음 → 기본 엔드포인트" 단언이 환경에 따라 흔들린다 — 걷어낸다.
      baseEnv: { ...process.env, FAKE_ACP_CAPTURE_FILE: captureFile, FAKE_ACP_SESSION_CAPTURE_FILE: sessionCaptureFile, DISABLE_MCP_CONFIG_FILTERING: 'false', ANTHROPIC_API_KEY: 'operator-shell-key', OPENAI_API_KEY: 'operator-openai-key', CLAUDE_CONFIG_DIR: join(base.root, 'claude'), CODEX_HOME: codexHome, CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_BASE_URL: undefined, ANTHROPIC_AUTH_TOKEN: undefined, CLAUDE_CODE_ARTIFACT: undefined, CLAUDE_CODE_DISABLE_ARTIFACT: undefined, ANTHROPIC_MODEL: undefined, CLAUDE_CODE_MAX_CONTEXT_TOKENS: undefined, ...adapterEnv },
      credentialFetcher: async (id, ws) => {
        fetches.push({ id, ws });
        return provider ? { credential_id: id, provider, fields } : null;
      },
      flushIntervalMs: 10, idleMinutes: 0, permissionTimeoutMs: 5000, requestTimeoutMs: 10_000, turnStallMs: 20_000,
    },
  );
  base.holdsRoot(runner);
  const capture = async () => JSON.parse(await readFile(captureFile, 'utf8'));
  const captureSession = async () => JSON.parse(await readFile(sessionCaptureFile, 'utf8'));
  return { ...base, runner, sessionHomesDir, captureFile, capture, captureSession, fetches, cli, server: base.server };
}

test('credential (claude_oauth_token): session cli-home + CLAUDE_CODE_OAUTH_TOKEN, operator key stripped, projects linked back', async (t) => {
  const h = await credentialHarness(t, 'claude_oauth_token', { oauth_token: 'sk-ant-oat-test' });
  await h.runner.handle({ ...request('open', { request_id: 'rpc-cred', session_id: null, cwd: h.cwd, account_id: 'ws-1', credential_id: 'cred-1' }) });
  const opened = h.server.rpc('rpc-cred');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.deepEqual(h.fetches, [{ id: 'cred-1', ws: 'ws-1' }]);
  const cap = await h.capture();
  const home = join(h.sessionHomesDir, 'claude', 'cred-1');
  assert.equal(cap.CLAUDE_CONFIG_DIR, home, 'session-specific cli-home');
  assert.equal(cap.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat-test');
  assert.equal(cap.CLAUDE_CODE_ARTIFACT, '1', 'a claude.ai login can use artifacts, even with an API key in the operator shell');
  // 세션 홈의 config.toml 은 awb MCP 서버를 `bearer_token_env_var = "AWB_API_KEY"` + `required = true`
  // 로 적는다 — 이 값이 없으면 codex 가 세션 초기화를 중단하고 재개가 통째로 실패한다(실측: ralf).
  assert.equal(cap.AWB_API_KEY, 'manager-key', 'the manager key the config references is in the session env');
  assert.equal(cap.ANTHROPIC_API_KEY, null, 'operator shell key is stripped so it cannot shadow the credential');
  const link = join(home, 'projects');
  assert.ok((await lstat(link)).isSymbolicLink(), 'projects is a symlink');
  assert.equal(await readlink(link), join(h.root, 'claude', 'projects'), 'linked to the operator home so existing sessions stay visible');
  const trust = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8'));
  assert.equal(trust.projects[h.cwd].hasTrustDialogAccepted, true, 'account trust seeded for headless use');
  await assert.rejects(statFile(join(home, '.credentials.json')), 'oauth token mode writes no credentials file');
});

test('credential (claude_subscription): .credentials.json lands in the session home only; operator home untouched', async (t) => {
  const h = await credentialHarness(t, 'claude_subscription', { credentials_json: '{"claudeAiOauth":{"accessToken":"x"}}' });
  await h.runner.handle(request('open', { request_id: 'rpc-sub', session_id: null, cwd: h.cwd, account_id: 'ws-1', credential_id: 'cred-2' }));
  assert.equal(h.server.rpc('rpc-sub').ok, true, JSON.stringify(h.server.rpc('rpc-sub')));
  const home = join(h.sessionHomesDir, 'claude', 'cred-2');
  assert.equal(await readFile(join(home, '.credentials.json'), 'utf8'), '{"claudeAiOauth":{"accessToken":"x"}}');
  const cap = await h.capture();
  assert.equal(cap.CLAUDE_CONFIG_DIR, home);
  assert.equal(cap.CLAUDE_CODE_OAUTH_TOKEN, null);
  await assert.rejects(statFile(join(h.root, 'claude', '.credentials.json')), 'operator home never receives the file');
});

test('credential (codex_subscription): auth.json in the session home with sessions linked back', async (t) => {
  const h = await credentialHarness(t, 'codex_subscription', { auth_json: '{"tokens":{"access_token":"a"}}', config_toml: '' }, 'codex');
  await h.runner.handle({ ...request('open', { request_id: 'rpc-codex', session_id: null, cwd: h.cwd, account_id: 'ws-1', credential_id: 'cred-3' }), cli: 'codex' });
  const opened = h.server.rpc('rpc-codex');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const home = join(h.sessionHomesDir, 'codex', 'cred-3');
  assert.equal(await readFile(join(home, 'auth.json'), 'utf8'), '{"tokens":{"access_token":"a"}}');
  const cap = await h.capture();
  assert.equal(cap.CODEX_HOME, home);
  assert.equal(cap.OPENAI_API_KEY, null, 'operator OPENAI_API_KEY stripped');
  assert.ok((await lstat(join(home, 'sessions'))).isSymbolicLink());
});

// credential 로 도는 세션에서 CLI 가 로그인을 거부했다(만료된 사본 · 다른 호스트가 이미 쓴 refresh token).
// "장비에서 codex login 하라"는 안내는 틀렸다 — 사본을 버리고 AWB 의 지금 사본으로 다시 열게 한다.
test('credential (codex_subscription): a rejected login names the credential and drops the dead copy', async (t) => {
  const login = '{"tokens":{"account_id":"a","access_token":"expired","refresh_token":"spent"},"last_refresh":"2026-11-25T03:08:45Z"}';
  const h = await credentialHarness(t, 'codex_subscription', { auth_json: login, config_toml: '' }, 'codex', { FAKE_ACP_AUTH_REQUIRED: '1' });
  await h.runner.handle({ ...request('open', { request_id: 'rpc-rejected', session_id: null, cwd: h.cwd, account_id: 'ws-1', credential_id: 'cred-dead' }), cli: 'codex' });
  const opened = h.server.rpc('rpc-rejected');
  assert.equal(opened.ok, false, JSON.stringify(opened));
  assert.equal(opened.code, 'auth_required');
  assert.match(opened.error, /login in the AWB credential was rejected/);
  assert.doesNotMatch(opened.error, /run `codex login`/, 'a bound credential is not fixed by logging in on the host');
  const home = join(h.sessionHomesDir, 'codex', 'cred-dead');
  await assert.rejects(statFile(join(home, 'auth.json')), 'the rejected copy is gone, so the next open takes the copy AWB holds');
});

test('operator login: an unauthenticated CLI still gets the log-in-on-the-host guidance', async (t) => {
  const h = await credentialHarness(t, null, {}, 'codex', { FAKE_ACP_AUTH_REQUIRED: '1' });
  await h.runner.handle({ ...request('open', { request_id: 'rpc-operator', session_id: null, cwd: h.cwd }), cli: 'codex' });
  const opened = h.server.rpc('rpc-operator');
  assert.equal(opened.code, 'auth_required', JSON.stringify(opened));
  assert.match(opened.error, /run `codex login` there, or bind a credential/);
});

test('Codex native MCP attribution overrides shared config for new and resumed sessions', async (t) => {
  const h = await credentialHarness(t, 'codex_api_key', { api_key: 'test-key' }, 'codex');
  const open = async (rpc, sessionId) => {
    await h.runner.handle(request('open', {
      cli: 'codex', request_id: rpc, session_id: sessionId, cwd: h.cwd,
      account_id: 'ws-1', credential_id: 'shared-credential',
    }));
    assert.equal(h.server.rpc(rpc).ok, true, JSON.stringify(h.server.rpc(rpc)));
    const env = await h.capture();
    assert.equal(env.DISABLE_MCP_CONFIG_FILTERING, 'true', 'ACP headers must win even when the parent env disables overrides');
    const params = await h.captureSession();
    const awb = params.mcpServers.find((server) => server.name === 'awb');
    const headers = Object.fromEntries(awb.headers.map(({ name, value }) => [name, value]));
    assert.equal(headers.Authorization, 'Bearer manager-key');
    assert.equal(headers['X-AWB-Client-Type'], 'agent-session');
    // Sessions get this host's screen tools from the same server as ticket and chat agents.
    const host = params.mcpServers.find((server) => server.name === 'host');
    assert.equal(host.args.at(-1), 'mcp-host');
    assert.deepEqual(host.env, []);
    return { id: h.server.rpc(rpc).result.session_id, ref: headers['X-AWB-Session-Id'], home: env.CODEX_HOME };
  };
  const first = await open('rpc-native-first', null);
  assert.match(first.ref, /^pending-/);
  assert.equal(h.runner.liveStates().find((state) => state.session_id === first.id).mcp_session_ref, first.ref);
  const second = await open('rpc-native-second', 'other-native-session');
  assert.equal(second.ref, second.id);
  assert.notEqual(first.ref, second.ref);
  assert.equal(first.home, second.home, 'sessions share credentials but must not share MCP attribution');
  assert.equal(h.runner.liveStates().find((state) => state.session_id === first.id).mcp_session_ref, first.ref);
  const config = parseToml(await readFile(join(first.home, 'config.toml'), 'utf8'));
  assert.equal(config.mcp_servers.awb.http_headers['X-AWB-Client-Type'], 'managed-subagent');
  assert.equal(config.mcp_servers.awb.http_headers['X-AWB-Session-Id'], undefined, 'no session ID leaks into a shared home');

  await h.runner.handle(request('close', { cli: 'codex', session_id: first.id }));
  const resumed = await open('rpc-native-resume', first.id);
  assert.equal(resumed.ref, first.id, 'resume uses the native ID, not the old pending alias');
});

for (const resumed of [false, true]) {
  test(`Codex ${resumed ? 'resume' : 'new'} uses the saved model and effort when opening completes`, async (t) => {
    const inherited = { model: 'gpt-6.1-sol', model_reasoning_effort: 'medium', features: { multi_agent: true } };
    const h = await credentialHarness(t, 'codex_api_key', { api_key: 'test-key' }, 'codex', {
      FAKE_ACP_CODEX_CONFIG: '1', FAKE_ACP_RECORDED_MODEL: 'gpt-6-astra', CODEX_CONFIG: JSON.stringify(inherited),
    });
    await h.runner.handle(request('open', {
      cli: 'codex', request_id: 'rpc-model-startup', session_id: resumed ? 'recorded-codex-session' : null,
      cwd: h.cwd, account_id: 'ws-1', credential_id: 'shared-credential',
      config_defaults: { model: 'gpt-6-astra', reasoning_effort: 'xhigh' },
    }));
    const opened = h.server.rpc('rpc-model-startup');
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const sid = opened.result.session_id;
    // Commands/auth patches also carry status=ready and can arrive before the
    // opening snapshot. They are partial patches, not missing configuration.
    const ready = h.server.states(sid).find((s) => s.reason === (resumed ? 'resumed' : 'opened'));
    assert.equal(ready?.status, 'ready', 'opening publishes a ready snapshot');
    assert.equal(ready.config_options.find((o) => o.config_id === 'model').current_value, 'gpt-6-astra');
    assert.equal(ready.config_options.find((o) => o.config_id === 'reasoning_effort').current_value, 'xhigh');
    assert.deepEqual(JSON.parse((await h.capture()).CODEX_CONFIG), {
      ...inherited, model: 'gpt-6-astra', model_reasoning_effort: 'xhigh',
    }, 'keep unrelated adapter settings while applying per-session choices');
    assert.equal(h.server.events(sid).some((e) => /Model set to|Reasoning effort set to/.test(e.payload?.text)), false,
      'no temporary default model or corrective change after opening');
    await h.runner.handle(request('prompt', {
      cli: 'codex', session_id: sid, turn_id: 'model-turn', text: 'RESUME_MODEL_TEST',
      cwd: h.cwd, account_id: 'ws-1', credential_id: 'shared-credential',
      config_defaults: { model: 'gpt-6-astra', reasoning_effort: 'xhigh' },
    }));
    const answer = h.server.events(sid).filter((e) => e.type === 'text').map((e) => e.payload.text).join('');
    assert.match(answer, /Initial model: gpt-6-astra; turn model: gpt-6-astra/);
    assert.doesNotMatch(answer, /Warning:/, 'resume must not queue a model-switch warning for a model we already selected');
  });
}

test('Codex session model overrides stay out of the shared credential home and other sessions', async (t) => {
  const h = await credentialHarness(t, 'codex_api_key', { api_key: 'test-key' }, 'codex', {
    FAKE_ACP_CODEX_CONFIG: '1', CODEX_CONFIG: JSON.stringify({ features: { multi_agent: true } }),
  });
  const open = async (sid, defaults) => {
    await h.runner.handle(request('open', {
      cli: 'codex', request_id: sid, session_id: sid, cwd: h.cwd, account_id: 'ws-1',
      credential_id: 'shared-credential', config_defaults: defaults,
    }));
    assert.equal(h.server.rpc(sid).ok, true, JSON.stringify(h.server.rpc(sid)));
    return h.capture();
  };
  const first = await open('codex-astra', { model: 'gpt-6-astra', reasoning_effort: 'xhigh' });
  const configPath = join(first.CODEX_HOME, 'config.toml');
  const sharedConfig = await readFile(configPath, 'utf8');
  const second = await open('codex-sol', { model: 'gpt-6.1-sol', reasoning_effort: 'medium' });
  assert.equal(first.CODEX_HOME, second.CODEX_HOME);
  assert.equal(JSON.parse(first.CODEX_CONFIG).model, 'gpt-6-astra');
  assert.equal(JSON.parse(second.CODEX_CONFIG).model, 'gpt-6.1-sol');
  assert.equal(await readFile(configPath, 'utf8'), sharedConfig, 'session choices must never rewrite the shared config');
  const defaultSession = await open('codex-default', undefined);
  assert.deepEqual(JSON.parse(defaultSession.CODEX_CONFIG), { features: { multi_agent: true } }, 'no prior session choice leaks');
});

test('credential errors: provider mismatch, unsupported cli, and missing material fail the open RPC without spawning', async (t) => {
  const mismatch = await credentialHarness(t, 'codex_api_key', { api_key: 'k' });
  await mismatch.runner.handle(request('open', { request_id: 'rpc-mismatch', session_id: null, cwd: mismatch.cwd, account_id: 'ws-1', credential_id: 'cred-x' }));
  assert.equal(mismatch.server.rpc('rpc-mismatch').ok, false);
  assert.equal(mismatch.server.rpc('rpc-mismatch').code, 'credential_provider_mismatch');
  assert.equal(mismatch.runner._snapshot().length, 0);

  const hermes = await credentialHarness(t, 'claude_api_key', { api_key: 'k' });
  await hermes.runner.handle({ ...request('open', { request_id: 'rpc-hermes', session_id: null, cwd: hermes.cwd, account_id: 'ws-1', credential_id: 'cred-h' }), cli: 'hermes' });
  assert.equal(hermes.server.rpc('rpc-hermes').code, 'credential_unsupported');

  const missing = await credentialHarness(t, null, {});
  await missing.runner.handle(request('open', { request_id: 'rpc-missing-cred', session_id: null, cwd: missing.cwd, account_id: 'ws-1', credential_id: 'cred-gone' }));
  assert.equal(missing.server.rpc('rpc-missing-cred').code, 'credential_unavailable');
});

test('no credential bound → operator login: env untouched, no session home created', async (t) => {
  const h = await credentialHarness(t, 'claude_api_key', { api_key: 'unused' });
  await h.runner.handle(request('open', { request_id: 'rpc-plain', session_id: null, cwd: h.cwd, account_id: 'ws-1' }));
  assert.equal(h.server.rpc('rpc-plain').ok, true);
  assert.deepEqual(h.fetches, [], 'credential is never fetched without a binding');
  const cap = await h.capture();
  assert.equal(cap.CLAUDE_CONFIG_DIR, join(h.root, 'claude'), 'operator home stays the CLI home');
  assert.equal(cap.ANTHROPIC_API_KEY, 'operator-shell-key');
  await assert.rejects(statFile(join(h.sessionHomesDir, 'claude')), 'no session home');
});

test('binding a credential after the session is live reopens the process with the credential on the next prompt', async (t) => {
  const h = await credentialHarness(t, 'claude_oauth_token', { oauth_token: 'sk-ant-oat-late' });
  await h.runner.handle(request('open', { request_id: 'rpc-first', session_id: null, cwd: h.cwd, account_id: 'ws-1' }));
  const first = h.server.rpc('rpc-first');
  assert.equal(first.ok, true);
  const sid = first.result.session_id;
  assert.equal((await h.capture()).CLAUDE_CODE_OAUTH_TOKEN, null, 'opened with the operator login');
  const pidBefore = h.runner._snapshot()[0]?.pid;

  // the operator binds a credential in CLI settings, then prompts again
  const turn = h.runner.handle(request('prompt', { session_id: sid, turn_id: 't-late', text: 'hi', account_id: 'ws-1', credential_id: 'cred-late' }));
  await waitFor(() => h.server.events(sid).some((e) => e.type === 'permission_request'), 'permission after reopen');
  const permission = h.server.events(sid).find((e) => e.type === 'permission_request');
  await h.runner.handle(request('permission', { session_id: sid, permission_request_id: permission.payload.request_id, option_id: 'allow-once' }));
  await turn;
  assert.notEqual(h.runner._snapshot()[0]?.pid, pidBefore, 'a new adapter process was started');
  assert.equal((await h.capture()).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat-late', 'the new process carries the credential');
  assert.ok(h.server.events(sid).some((e) => e.type === 'system' && /CLI settings changed/.test(e.payload.text)), 'the transcript explains the reopen');
  assert.deepEqual(h.fetches, [{ id: 'cred-late', ws: 'ws-1' }]);
});

test('credential whitespace is repaired before use (a token pasted with a line wrap still works) and incomplete credentials are refused', async (t) => {
  const wrapped = await credentialHarness(t, 'claude_oauth_token', { oauth_token: 'sk-ant-oat-first-half\n second-half' });
  await wrapped.runner.handle(request('open', { request_id: 'rpc-wrap', session_id: null, cwd: wrapped.cwd, account_id: 'ws-1', credential_id: 'cred-wrap' }));
  assert.equal(wrapped.server.rpc('rpc-wrap').ok, true, JSON.stringify(wrapped.server.rpc('rpc-wrap')));
  assert.equal((await wrapped.capture()).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat-first-halfsecond-half', 'interior whitespace stripped');

  const empty = await credentialHarness(t, 'claude_oauth_token', { oauth_token: '   ' });
  await empty.runner.handle(request('open', { request_id: 'rpc-empty', session_id: null, cwd: empty.cwd, account_id: 'ws-1', credential_id: 'cred-empty' }));
  assert.equal(empty.server.rpc('rpc-empty').ok, false);
  assert.equal(empty.server.rpc('rpc-empty').code, 'credential_incomplete');
  assert.equal(empty.runner._snapshot().length, 0);
});

test('redactSecrets hides bearer tokens and API keys quoted by CLI error messages', () => {
  const msg = 'API Error: Headers.append: "Bearer sk-ant-oat01-AAAAbbbbCCCCdddd1234\n more" is an invalid header value; api_key="sk-live-abcdefghijklmnopqrstuvwxyz"';
  const out = redactSecrets(msg);
  assert.doesNotMatch(out, /oat01-AAAA/);
  assert.doesNotMatch(out, /sk-live-abcdefghijklmnop/);
  assert.match(out, /Bearer <redacted>/);
  assert.match(out, /api_key="<redacted>"/);
  assert.equal(redactSecrets('plain message'), 'plain message');
});

// ─── 미결 permission 의 재전송과 취소 중계 ─────────────────────────────────────
//
// permission_request 는 CLI 홈 파일에 남지 않고 SSE 로만 흘렀다. 다른 화면에 있다가 들어온
// 사용자는 history 만 받으므로 상태는 "승인 대기" 인데 카드가 없었고, 프로세스가 죽거나
// close 되면 결정 행이 없어 카드가 영원히 대기 중으로 남았다.
test('history RPC replays pending permission requests with live status; a process dying mid-turn relays a system-cancelled decision and idle', async (t) => {
  const { cwd, server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-open-p', session_id: null, cwd, title: 'Pending' }));
  const sid = server.rpc('rpc-open-p').result.session_id;
  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: 't-p', text: 'hello' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'permission_request'), 'permission_request row');
  const asked = server.events(sid).find((e) => e.type === 'permission_request');

  // 화면을 새로 연 사용자가 history 로 다시 읽으면 미결 요청이 기록 끝에 **같은 id** 로 실려 온다
  await runner.handle(request('history', { request_id: 'rpc-history-p', session_id: sid }));
  const history = server.rpc('rpc-history-p');
  assert.equal(history.ok, true, JSON.stringify(history));
  const replayed = history.result.events.filter((e) => e.type === 'permission_request');
  assert.equal(replayed.length, 1, 'the pending permission is replayed exactly once');
  assert.equal(replayed[0].id, asked.id, 'same id as the live row so the UI dedupes it');
  assert.equal(replayed[0].payload.request_id, asked.payload.request_id);
  assert.equal(history.result.live.status, 'awaiting_permission');
  assert.ok(history.result.events.every((e, i) => e.seq === i + 1), 'history seq stays contiguous after the replay');

  // 프로세스가 턴 중에 죽으면(systemd 는 SIGTERM 을 cgroup 전체에 보낸다) 미결 요청은 system 취소로, 상태는 idle 로 중계된다
  const pid = runner._snapshot()[0].pid;
  process.kill(pid, 'SIGTERM');
  await turn;
  await waitFor(() => server.states(sid).some((s) => s.status === 'idle' && s.reason === 'process_exit'), 'idle after exit');
  const decision = server.events(sid).find((e) => e.type === 'permission_decision');
  assert.ok(decision, 'a decision row is relayed for the orphaned request');
  assert.equal(decision.payload.request_id, asked.payload.request_id);
  assert.equal(decision.payload.outcome, 'cancelled');
  assert.equal(decision.payload.decided_by, 'system');
  assert.equal(runner._snapshot().length, 0);
  assert.equal(server.states(sid).at(-1).status, 'idle', 'the last state the server hears is idle, never busy/awaiting_permission');

  // 기록에는 더 이상 미결 요청이 없고 live 는 null — stopAll 은 이미 죽은 세션의 마지막 전송을 기다려 준다
  await runner.stopAll('test');
  await runner.handle(request('history', { request_id: 'rpc-history-p2', session_id: sid }));
  const after = server.rpc('rpc-history-p2');
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(after.result.events.some((e) => e.type === 'permission_request'), false);
  assert.equal(after.result.live, null);
});

test('close while a permission is pending relays a system-cancelled decision and ends in the closed state', async (t) => {
  const { cwd, server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-open-c', session_id: null, cwd }));
  const sid = server.rpc('rpc-open-c').result.session_id;
  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: 't-c', text: 'hello' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'permission_request'), 'permission_request row');
  const asked = server.events(sid).find((e) => e.type === 'permission_request');
  await runner.handle(request('close', { session_id: sid }));
  await turn;
  const types = server.events(sid).map((e) => e.type);
  const decisionIdx = types.indexOf('permission_decision');
  assert.ok(decisionIdx > types.indexOf('permission_request'), 'the decision follows the request');
  const decision = server.events(sid)[decisionIdx];
  assert.equal(decision.payload.request_id, asked.payload.request_id);
  assert.equal(decision.payload.outcome, 'cancelled');
  assert.equal(decision.payload.decided_by, 'system');
  assert.equal(server.states(sid).at(-1).status, 'closed');
  assert.equal(runner._snapshot().length, 0);
});

// ─── 세션을 닫느라 끊은 턴은 오류가 아니라 취소다 ─────────────────────────────────
//
// 닫아 달라는 요청에는 곧바로 답하고 취소한 턴은 잠시 뒤에 끝내는 어댑터가 있다 — Hermes 는 `session/close` 를 모른다고 답하고,
// OpenCode 는 알겠다고 답한다(2026-12-26 두 어댑터로 실측). 예전에는 그 사이에 연결을 닫아 그 턴이 오류로 끝났다 — 매니저
// 업데이트에 끊긴 작업이 실패로 보고되고, 이어서 끝낸 결과는 맡긴 operator 에게 가지 않았다.
async function runningTurn(t, runnerOptions = {}, adapterEnv = {}) {
  const h = await harness(t, runnerOptions, { FAKE_ACP_NO_CLOSE: '1', ...adapterEnv });
  await h.runner.handle(request('open', { request_id: 'rpc-running', session_id: null, cwd: h.cwd }));
  const sid = h.server.rpc('rpc-running').result.session_id;
  const turn = h.runner.handle(request('prompt', { session_id: sid, turn_id: 't-running', text: 'HOLD_TURN_TEST long job' }));
  await waitFor(() => h.server.events(sid).some((e) => (adapterEnv.FAKE_ACP_SILENT_PROMPT ? e.type === 'turn' : e.type === 'text')), 'a running turn');
  return { ...h, sid, turn };
}

/** 그 턴은 취소로 끝났고, 오류는 어디에도 없으며, 프로세스가 내려간 이유가 서버에 닿았다. */
function assertCutNotFailed(server, sid, gone) {
  const events = server.events(sid);
  assert.deepEqual(events.filter((e) => e.type === 'error').map((e) => e.payload), [], 'cutting a turn is not a failure');
  const ends = events.filter((e) => e.type === 'turn' && e.payload.phase === 'finished');
  assert.deepEqual(ends.map((e) => [e.turn_id, e.payload.stop_reason]), [['t-running', 'cancelled']]);
  assert.equal(ends[0].state.last_error, null);
  assert.equal(server.states(sid).some((s) => s.reason === 'turn_failed' || s.status === 'error'), false, 'the session never shows an error');
  assert.ok(server.states(sid).some((s) => s.status === gone.status && s.reason === gone.reason), JSON.stringify(server.states(sid).map((s) => [s.status, s.reason])));
}

for (const [adapter, noClose] of [['has no session/close', '1'], ['answers session/close before the turn is over', '0']]) {
  test(`a manager going down lets the cancelled turn end by itself when the adapter ${adapter}`, async (t) => {
    const { server, runner, sid, turn } = await runningTurn(t, {}, { FAKE_ACP_NO_CLOSE: noClose, FAKE_ACP_CANCEL_DELAY_MS: '300' });
    await runner.stopAll('self_update_restart');
    await turn;
    assertCutNotFailed(server, sid, { status: 'idle', reason: 'self_update_restart' });
    assert.equal(server.states(sid).at(-1).status, 'idle');
    const events = server.events(sid);
    assert.match(events.filter((e) => e.type === 'text').map((e) => e.payload.text).join(''), /stopped cleanly/, 'what the agent said while stopping is kept');
    const end = events.findIndex((e) => e.type === 'turn' && e.payload.phase === 'finished');
    assert.ok(events.findIndex((e) => /Agent process stopped/.test(e.payload?.text ?? '')) > end, 'the turn ends before the process is reported gone');
    assert.equal(runner._snapshot().length, 0);
  });
}

test('an adapter that never answers the cancel is stopped after a moment, and the turn still ends as cancelled', async (t) => {
  const { server, runner, sid, turn } = await runningTurn(t, { closeTurnGraceMs: 200 }, { FAKE_ACP_SILENT_PROMPT: '1' });
  const started = Date.now();
  await runner.stopAll('manager_shutdown');
  await turn;
  assert.ok(Date.now() - started < 5_000, 'the shutdown does not wait for it any longer');
  assertCutNotFailed(server, sid, { status: 'idle', reason: 'manager_shutdown' });
});

for (const op of ['close', 'restart']) {
  test(`${op} during a turn ends it as cancelled`, async (t) => {
    const { server, runner, sid, turn } = await runningTurn(t, {}, { FAKE_ACP_CANCEL_DELAY_MS: '100' });
    await runner.handle(request(op, { session_id: sid }));
    await turn;
    assertCutNotFailed(server, sid, { status: op === 'close' ? 'closed' : 'idle', reason: op === 'close' ? 'closed' : 'restart' });
  });
}

test('an adapter that dies mid-turn is a failure, unless the whole service is being stopped', async (t) => {
  // systemd 는 종료 신호를 서비스의 모든 프로세스에 한꺼번에 보낸다 — 매니저가 세션을 닫기 전에 어댑터가 먼저 죽는다.
  const crashed = await runningTurn(t);
  process.kill(crashed.runner._snapshot()[0].pid, 'SIGKILL');
  await crashed.turn;
  assert.equal(crashed.server.events(crashed.sid).find((e) => e.type === 'error')?.payload.code, 'acp_process_exited');
  assert.equal(crashed.server.events(crashed.sid).filter((e) => e.type === 'turn').at(-1).payload.stop_reason, 'error');

  const { server, runner, sid, turn } = await runningTurn(t);
  runner.noteShutdown('manager_shutdown');
  process.kill(runner._snapshot()[0].pid, 'SIGKILL');
  await turn;
  await runner.stopAll('manager_shutdown');
  assertCutNotFailed(server, sid, { status: 'idle', reason: 'manager_shutdown' });
  assert.equal(server.states(sid).at(-1).reason, 'manager_shutdown', 'the end of the turn is told first, then why it ended');
});

test('interruptedTurns lists a session cut off mid-decision, and nothing once the turn is over', async (t) => {
  // 매니저 재시작 직전에 저장할 것(restart-resume.ts) — 턴 중이거나 그 안에서 결정을 기다리는 세션만.
  const { cwd, server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-open-i', session_id: null, cwd }));
  const sid = server.rpc('rpc-open-i').result.session_id;
  assert.deepEqual(runner.interruptedTurns(), [], 'an open session with no turn has nothing to continue');
  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: 't-i', text: 'hello' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'permission_request'), 'permission_request row');
  const [cut] = runner.interruptedTurns();
  assert.equal(cut.session_id, sid);
  assert.equal(cut.cli, 'claude');
  assert.equal(cut.cwd, cwd);
  assert.equal(cut.state, 'awaiting_permission');
  assert.ok(Date.parse(cut.turn_started_at) <= Date.now());
  await runner.handle(request('close', { session_id: sid }));
  await turn;
  assert.deepEqual(runner.interruptedTurns(), []);
});

// Windows 회귀 가드 (ralf): 어댑터가 npm 배치 shim 이거나 `npx` 폴백이면 node 의 spawn() 은
// `spawn npx ENOENT` / `spawn EINVAL` 로 죽는다. ACP 어댑터는 반드시 cross-spawn 으로 띄운다.
test('ACP adapters are spawned through cross-spawn so Windows .cmd shims and the npx fallback resolve', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/lib/runtime/acp/acp-client.ts', import.meta.url), 'utf8');
  assert.match(source, /from 'cross-spawn'/, 'acp-client imports cross-spawn');
  assert.doesNotMatch(source, /import \{[^}]*\bspawn\b[^}]*\} from 'node:child_process'/, 'acp-client no longer spawns with node:child_process directly');
});

// ─── 세션 설정(모델 등) · slash command · plan · 질문/폼(elicitation) ────────────────
//
// ACP 가 이미 제공하는 상호작용을 러너가 서버 contract 로 옮긴다: `session/new` 의 configOptions 와
// `config_option_update` → 상태 config_options, `available_commands_update` → available_commands,
// `plan` → plan 행, `elicitation/create` → elicitation_request 행 + awaiting_input, 답은 `elicitation` op.
test('config options / slash commands / plan / elicitation flow through the runner and history carries the live state', async (t) => {
  const { cwd, server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-open-x', session_id: null, cwd, title: 'Interactive' }));
  const opened = server.rpc('rpc-open-x');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sid = opened.result.session_id;
  assert.deepEqual(opened.result.config_options.map((o) => [o.config_id, o.type, o.current_value]), [['model', 'select', 'fake-fast'], ['fast_mode', 'boolean', false], ['mode', 'select', 'agent']], 'session/new configOptions (SDK 1.x `id` key) land in the open result');
  assert.deepEqual(opened.result.config_options[0].options.map((o) => o.value), ['fake-fast', 'fake-smart']);
  await waitFor(() => server.states(sid).some((s) => Array.isArray(s.available_commands) && s.available_commands.length === 2), 'available_commands patch');
  assert.equal(server.events(sid).some((e) => e.payload?.tool_call_id === 'mcp_startup.awb'), false, "the adapter's MCP handshake is not agent work — a successful one leaves no card");
  const commands = server.states(sid).find((s) => Array.isArray(s.available_commands) && s.available_commands.length === 2).available_commands;
  assert.deepEqual(commands, [{ name: 'review', description: 'Review the working tree', input_hint: 'optional focus' }, { name: 'compact', description: 'Compact the context' }]);

  // 모델 변경 — session/set_config_option 왕복, 전체 목록으로 갱신, system 행
  await runner.handle(request('set_config_option', { session_id: sid, config_id: 'model', config_value: 'fake-smart' }));
  await waitFor(() => server.states(sid).some((s) => s.reason === 'config_option'), 'config_option patch');
  const patched = server.states(sid).filter((s) => s.reason === 'config_option').at(-1);
  assert.equal(patched.config_options.find((o) => o.config_id === 'model').current_value, 'fake-smart');
  assert.ok(server.events(sid).some((e) => e.type === 'system' && e.payload.text === 'Model set to Fake Smart.'), 'system row names the chosen option');
  await runner.handle(request('set_config_option', { session_id: sid, config_id: 'fast_mode', config_value: true }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'system' && e.payload.text === 'Fast mode set to on.'), 'boolean option row');
  // approval 모드가 config option(category mode) 이면 legacy current_mode 도 같이 맞춘다
  await runner.handle(request('set_config_option', { session_id: sid, config_id: 'mode', config_value: 'read-only' }));
  await waitFor(() => server.states(sid).some((s) => s.current_mode === 'read-only'), 'current_mode follows the mode config option');

  // history 의 live 가 설정·명령·모드를 실어 보낸다(서버 재시작 뒤에도 화면이 복원된다)
  await runner.handle(request('history', { request_id: 'rpc-history-x', session_id: sid }));
  const history = server.rpc('rpc-history-x');
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.result.live.config_options.find((o) => o.config_id === 'model').current_value, 'fake-smart');
  assert.equal(history.result.live.config_options.find((o) => o.config_id === 'fast_mode').current_value, true);
  assert.deepEqual(history.result.live.available_commands.map((c) => c.name), ['review', 'compact']);

  // 질문/폼: plan 행 → elicitation_request 행 + awaiting_input → history 재전송 → 답 → 턴 종료
  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: 't-x', text: 'ELICIT_TEST deploy please' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'elicitation_request'), 'elicitation_request row');
  const asked = server.events(sid).find((e) => e.type === 'elicitation_request');
  assert.equal(asked.state?.status, 'awaiting_input');
  assert.equal(asked.payload.mode, 'form');
  assert.equal(asked.payload.message, 'Which environment should I deploy to?');
  assert.deepEqual(asked.payload.schema.required, ['env']);
  assert.deepEqual(asked.payload.schema.properties.env.enum, ['dev', 'prod']);
  const plan = server.events(sid).find((e) => e.type === 'plan');
  assert.ok(plan, 'plan row relayed before the question');
  assert.deepEqual(plan.payload.entries.map((e) => e.status), ['in_progress', 'pending']);
  await runner.handle(request('history', { request_id: 'rpc-history-x2', session_id: sid }));
  const replay = server.rpc('rpc-history-x2');
  assert.equal(replay.result.live.status, 'awaiting_input');
  assert.equal(replay.result.events.filter((e) => e.type === 'elicitation_request').length, 1, 'the pending question is replayed for a reloaded screen');
  assert.equal(replay.result.events.find((e) => e.type === 'elicitation_request').id, asked.id);

  await runner.handle(request('elicitation', { session_id: sid, elicitation_id: asked.payload.elicitation_id, elicitation_action: 'accept', elicitation_content: { env: 'prod' } }));
  await turn;
  await waitFor(() => server.events(sid).some((e) => e.type === 'turn' && e.payload.phase === 'finished'), 'turn finished');
  const decision = server.events(sid).find((e) => e.type === 'elicitation_decision');
  assert.equal(decision.payload.action, 'accept');
  assert.equal(decision.payload.decided_by, 'user');
  assert.deepEqual(decision.payload.content, { env: 'prod' });
  assert.equal(decision.state?.status, 'busy', 'answering puts the session back to busy until the turn ends');
  assert.ok(server.events(sid).some((e) => e.type === 'text' && e.payload.text.includes('Deploying to prod')), 'the agent received the answer');
  const plans = server.events(sid).filter((e) => e.type === 'plan');
  assert.equal(plans.at(-1).payload.entries[0].status, 'completed', 'the updated plan is relayed as another plan row (UI folds it)');
  assert.equal(server.events(sid).filter((e) => e.type === 'turn').at(-1).payload.stop_reason, 'end_turn');
  assert.equal(server.states(sid).at(-1).status, 'ready');
});

test('closing a session while a question is pending cancels it with a system decision', async (t) => {
  const { cwd, server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-open-y', session_id: null, cwd }));
  const sid = server.rpc('rpc-open-y').result.session_id;
  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: 't-y', text: 'ELICIT_TEST' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'elicitation_request'), 'elicitation_request row');
  await runner.handle(request('close', { session_id: sid }));
  await turn;
  const decision = server.events(sid).find((e) => e.type === 'elicitation_decision');
  assert.ok(decision, 'decision row relayed');
  assert.equal(decision.payload.action, 'cancel');
  assert.equal(decision.payload.decided_by, 'system');
  assert.equal(server.states(sid).at(-1).status, 'closed');
  assert.equal(runner._snapshot().length, 0);
});

test('repeated ACP question requests share one form and the same answer, including a retry after answering', async (t) => {
  const { cwd, server, runner } = await harness(t, { permissionTimeoutMs: 60_000 });
  await runner.handle(request('open', { request_id: 'duplicate-open', session_id: null, cwd }));
  const sid = server.rpc('duplicate-open').result.session_id;
  for (const turnId of ['first', 'second']) {
    const turn = runner.handle(request('prompt', { session_id: sid, turn_id: turnId, text: 'ELICIT_DUPLICATE' }));
    await waitFor(() => server.events(sid).some(e => e.turn_id === turnId && e.type === 'elicitation_request'), 'question');
    const asked = server.events(sid).find(e => e.turn_id === turnId && e.type === 'elicitation_request');
    await runner.handle(request('elicitation', { session_id: sid, elicitation_id: asked.payload.elicitation_id, elicitation_action: 'accept', elicitation_content: { env: 'dev' } }));
    await turn;
    const events = server.events(sid).filter(e => e.turn_id === turnId);
    assert.equal(events.filter(e => e.type === 'elicitation_request').length, 1);
    assert.equal(events.filter(e => e.type === 'elicitation_decision').length, 1);
    const replies = JSON.parse(events.filter(e => e.type === 'text').map(e => e.payload.text).join(''));
    assert.deepEqual(replies, Array.from({ length: 3 }, () => ({ action: 'accept', content: { env: 'dev' } })));
  }
});

for (const first of ['adapter', 'watcher']) for (const answerStatus of ['busy', 'ready']) test(`Codex native ACP and rollout produce one question (${first} first, answer when ${answerStatus})`, { timeout: 30_000 }, async (t) => {
  const { root, cwd, store, server, runner } = await harness(t, { permissionTimeoutMs: 60_000 });
  const path = join(root, 'native.jsonl');
  await writeFile(path, '');
  let watcher;
  store.watchNativeEvents = async (_cli, _id, receive) => (watcher = await watchCodexRollout(async () => path, receive));
  await runner.handle(request('open', { request_id: 'dual-open', session_id: null, cwd }));
  const sid = server.rpc('dual-open').result.session_id;
  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: 'dual-turn', text: 'ASYNC_QUESTION_TEST' }));
  const text = () => server.events(sid).filter(e => e.type === 'text').map(e => e.payload.text).join('');
  const forms = () => server.events(sid).filter(e => e.type === 'elicitation_request');
  await waitFor(() => text().includes('working on it'), 'active turn');
  const fromAdapter = async () => {
    await runner.handle(request('set_config_option', { session_id: sid, config_id: 'fast_mode', config_value: true }));
    await waitFor(() => text().includes('[async-form-sent]'), 'native adapter form');
  };
  const fromWatcher = async () => {
    await appendFile(path, JSON.stringify(codexAsyncRecord('call-async-question')) + '\n');
    await watcher.poll();
    await waitFor(() => forms().some(e => e.payload.async), 'rollout question');
  };
  if (first === 'adapter') { await fromAdapter(); await fromWatcher(); }
  else { await fromWatcher(); await fromAdapter(); }
  assert.equal(forms().length, 1, 'one native request_user_input_async must not become two forms with different IDs');
  assert.equal(forms()[0].payload.elicitation_id, 'call-async-question');
  assert.equal(forms()[0].payload.async, true);
  assert.equal(server.states(sid).some(s => s.status === 'awaiting_input'), false, 'an optional async form must not claim to block the CLI');
  await waitFor(() => text().includes('[async-form-reply:cancel]'), 'duplicate ACP request released without a second answer path');

  await runner.handle(request('history', { request_id: 'dual-history', session_id: sid }));
  assert.equal(server.rpc('dual-history').result.events.filter(e => e.type === 'elicitation_request').length, 1, 'reconnecting must also show one form');
  // Same wording from another call is a separate question, not a text duplicate.
  await appendFile(path, JSON.stringify(codexAsyncRecord('call-another-question')) + '\n');
  await watcher.poll();
  await waitFor(() => forms().length === 2, 'a different native call');

  if (answerStatus === 'ready') {
    await runner.handle(request('set_config_option', { session_id: sid, config_id: 'fast_mode', config_value: false }));
    await turn;
    assert.equal(server.states(sid).at(-1).status, 'ready');
    await runner.handle(request('history', { request_id: 'ready-history', session_id: sid }));
    assert.ok(server.rpc('ready-history').result.events.some(e => e.type === 'elicitation_request' && e.payload.elicitation_id === 'call-async-question'), 'reloading after turn end still replays the pending question');
  }
  const answer = request('elicitation', { session_id: sid, elicitation_id: 'call-async-question', elicitation_action: 'accept', elicitation_content: { q_1: '짧게' } });
  await runner.handle(answer);
  await runner.handle(answer);
  await waitFor(() => server.events(sid).some(e => e.type === 'user_prompt' && e.payload.text.includes('짧게')), 'answer event flushed');
  assert.equal(server.events(sid).filter(e => e.type === 'user_prompt' && e.payload.text.includes('짧게')).length, 1, 'one answer delivery even if the browser repeats the submit');
  assert.equal(server.events(sid).find(e => e.type === 'user_prompt').payload.queued, answerStatus === 'busy');
  if (answerStatus === 'busy') await runner.handle(request('set_config_option', { session_id: sid, config_id: 'fast_mode', config_value: false }));
  await waitFor(() => server.events(sid).some(e => e.type === 'permission_request'), 'queued answer reaches the CLI');
  const permission = server.events(sid).find(e => e.type === 'permission_request');
  await runner.handle(request('permission', { session_id: sid, permission_request_id: permission.payload.request_id, option_id: 'allow-once' }));
  await turn;
  await waitFor(() => server.states(sid).at(-1).status === 'ready', 'answer turn finishes');
});

test('an ACP async form remains answerable if its native watcher could not start', async (t) => {
  const { cwd, store, server, runner } = await harness(t);
  store.watchNativeEvents = async () => { throw new Error('native records unavailable'); };
  await runner.handle(request('open', { request_id: 'no-watcher', session_id: null, cwd }));
  const sid = server.rpc('no-watcher').result.session_id;
  const turn = runner.handle(request('prompt', { session_id: sid, text: 'ASYNC_QUESTION_TEST' }));
  await waitFor(() => server.events(sid).some(e => e.type === 'text' && e.payload.text.includes('working on it')), 'active turn');
  await runner.handle(request('set_config_option', { session_id: sid, config_id: 'fast_mode', config_value: true }));
  await waitFor(() => server.events(sid).some(e => e.type === 'elicitation_request'), 'ACP form fallback');
  const form = server.events(sid).find(e => e.type === 'elicitation_request');
  await runner.handle(request('elicitation', { session_id: sid, elicitation_id: form.payload.elicitation_id,
    elicitation_action: 'accept', elicitation_content: { question_0: '짧게' } }));
  await waitFor(() => server.events(sid).some(e => e.type === 'text' && e.payload.text.includes('[async-form-reply:accept]')), 'answer returned to ACP');
  await runner.handle(request('set_config_option', { session_id: sid, config_id: 'fast_mode', config_value: false }));
  await turn;
});

test('native async questions are reported while work continues, replay after turn end, and deliver one answer prompt', async (t) => {
  // Exercise replay/answering without racing the async question's expiry against
  // the fixture's ordinary permission timeout (especially on Windows CI).
  const { root, cwd, store, server, runner } = await harness(t, { permissionTimeoutMs: 60_000 });
  const path = join(root, 'native.jsonl');
  await writeFile(path, '');
  let watcherClosed = false;
  store.watchNativeEvents = async (_cli, _id, receive) => {
    const watcher = await watchCodexRollout(async () => path, receive);
    return { ...watcher, close: () => { watcherClosed = true; watcher.close(); } };
  };
  await runner.handle(request('open', { request_id: 'async-open', session_id: null, cwd }));
  const sid = server.rpc('async-open').result.session_id;
  await appendFile(path, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'AgentMessage', id: 'native-q', delivery: 'async', content: [{ type: 'Text', text: '요약 방식?\n- 짧게\n- 자세히' }], questions: [{ title: '요약 방식?', options: ['짧게', '자세히'] }],
  } } }) + '\n');
  const originalTurn = runner.handle(request('prompt', { session_id: sid, turn_id: 'original-turn', text: 'continue working' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'permission_request')
    && server.events(sid).some((e) => e.type === 'elicitation_request' && e.payload.async), 'permission and native question while working');
  const asked = server.events(sid).find((e) => e.type === 'elicitation_request');
  assert.equal(asked.payload.async, true);
  assert.equal(asked.payload.tool_call_id, 'native-q');
  assert.equal(asked.payload.echo_text, '요약 방식?\n- 짧게\n- 자세히');
  assert.equal(asked.state.reason, 'async_question');
  const originalPermission = server.events(sid).find((e) => e.type === 'permission_request');
  await runner.handle(request('permission', { session_id: sid, permission_request_id: originalPermission.payload.request_id, option_id: 'allow-once' }));
  await originalTurn;
  assert.equal(server.states(sid).at(-1).status, 'ready', 'the question does not block a turn');
  await runner.handle(request('history', { request_id: 'async-history', session_id: sid }));
  assert.ok(server.rpc('async-history').result.events.some((e) => e.payload?.elicitation_id === 'native-q'));
  const inProgress = runner.handle(request('prompt', { session_id: sid, turn_id: 'blocked-turn', text: 'ELICIT_TEST still working' }));
  await waitFor(() => server.events(sid).some((e) => e.type === 'elicitation_request' && !e.payload.async), 'blocking request');
  const blocking = server.events(sid).find((e) => e.type === 'elicitation_request' && !e.payload.async);
  await runner.handle(request('elicitation', { session_id: sid, elicitation_id: 'native-q', elicitation_action: 'accept', elicitation_content: { q_1: '짧게' } }));
  assert.equal(server.events(sid).filter((e) => e.type === 'turn' && e.payload.phase === 'started').length, 2, 'the answer waits instead of starting a concurrent turn');
  await runner.handle(request('elicitation', { session_id: sid, elicitation_id: blocking.payload.elicitation_id, elicitation_action: 'accept', elicitation_content: { env: 'dev' } }));
  await waitFor(() => server.events(sid).filter((e) => e.type === 'permission_request').length === 2, 'queued answer permission');
  const answerPermission = server.events(sid).filter((e) => e.type === 'permission_request').at(-1);
  await runner.handle(request('permission', { session_id: sid, permission_request_id: answerPermission.payload.request_id, option_id: 'allow-once' }));
  await inProgress;
  await waitFor(() => server.events(sid).filter((e) => e.type === 'turn' && e.payload.phase === 'finished').length === 3, 'queued answer prompt finished');
  assert.equal(server.states(sid).at(-1).status, 'ready', 'the queued answer finishes successfully, not through a prompt timeout');
  assert.equal(server.events(sid).some((e) => e.type === 'turn' && e.payload.stop_reason === 'error'), false);
  assert.equal(server.events(sid).filter((e) => e.type === 'user_prompt' && e.payload.text.includes('짧게')).length, 1);
  await runner.handle(request('elicitation', { session_id: sid, elicitation_id: 'native-q', elicitation_action: 'accept', elicitation_content: { q_1: '자세히' } }));
  assert.equal(server.events(sid).filter((e) => e.type === 'user_prompt').length, 1, 'a duplicate answer does not prompt twice');
  await runner.handle(request('close', { session_id: sid }));
  assert.equal(watcherClosed, true);
});

// codex-acp 는 MCP 서버 연결을 `mcp_startup.<server>` 라는 update 없는 한 번짜리 tool_call 로 알리고,
// 그것도 session/new 응답보다 먼저 보낸다. 예전엔 (1) 상태를 버리고 중계해 카드가 영원히 "running" 으로
// 남거나, (2) 세션 id 를 모르는 시점이라 조용히 버려지면서 seq 만 올려 이후 행이 한 칸씩 어긋났다.
test('the adapter MCP handshake never becomes a running card, and it never eats a seq number', async (t) => {
  const { cwd, server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-open-mcp', session_id: null, cwd }));
  const sid = server.rpc('rpc-open-mcp').result.session_id;
  const events = server.events(sid);
  assert.equal(events.some((e) => e.payload?.tool_call_id === 'mcp_startup.awb'), false, 'a successful handshake is silent');
  assert.equal(events[0].seq, 1, 'the first relayed row still starts at seq 1 — the dropped notification consumed nothing');
  assert.ok(events.every((e, i) => e.seq === i + 1), 'seq stays contiguous');
});

test('a FAILED MCP handshake is surfaced as a system note, not as a stuck tool card', async (t) => {
  const { cwd, server, runner } = await harness(t, {}, { FAKE_ACP_MCP_STARTUP_STATUS: 'failed' });
  await runner.handle(request('open', { request_id: 'rpc-open-mcp-fail', session_id: null, cwd }));
  const sid = server.rpc('rpc-open-mcp-fail').result.session_id;
  const note = server.events(sid).find((e) => e.type === 'system' && /MCP server/.test(e.payload.text));
  assert.ok(note, 'the operator is told which server failed');
  assert.match(note.payload.text, /"awb" did not connect/);
  assert.equal(server.events(sid).some((e) => e.payload?.tool_call_id === 'mcp_startup.awb'), false, 'still no tool card');
});

test('set_config_option / set_mode on a session that is not live open it first (choose the model before the first prompt)', async (t) => {
  const { cwd, server, runner } = await harness(t);
  assert.equal(runner._snapshot().length, 0, 'nothing live yet');
  await runner.handle(request('set_config_option', { session_id: CLAUDE_ID, config_id: 'model', config_value: 'fake-smart' }));
  assert.equal(runner._snapshot().length, 1, 'the existing CLI session was opened via session/load');
  await waitFor(() => server.states(CLAUDE_ID).some((s) => s.reason === 'config_option'), 'config_option patch');
  assert.ok(server.events(CLAUDE_ID).some((e) => /Session resumed/.test(e.payload.text)), 'opened with the cwd recorded in the CLI home');
  assert.equal(server.states(CLAUDE_ID).filter((s) => s.reason === 'config_option').at(-1).config_options.find((o) => o.config_id === 'model').current_value, 'fake-smart');
  await runner.handle(request('set_mode', { session_id: CLAUDE_ID, mode_id: 'plan' }));
  await waitFor(() => server.states(CLAUDE_ID).some((s) => s.reason === 'mode' && s.current_mode === 'plan'), 'mode patch');
  assert.equal(runner._snapshot().length, 1, 'same process reused for set_mode');
  await runner.handle(request('close', { session_id: CLAUDE_ID }));
  assert.equal(runner._snapshot().length, 0);
});

// 거대한 한 줄이 세션을 죽이던 사고: "ACP stdout line exceeds the configured byte limit" 뒤
// 프로세스가 SIGTERM 으로 내려가 턴이 error 로 끝났다. 개행이 재동기화 지점이므로 그 줄만
// 버리면 나머지 스트림과 턴은 그대로 살아 있어야 한다.
test('an oversized adapter message drops that message only — the turn finishes and the session stays live', async (t) => {
  const { cwd, server, runner } = await harness(t, { maxLineBytes: 2048 });
  await runner.handle(request('open', { request_id: 'rpc-open-big', session_id: null, cwd }));
  const sid = server.rpc('rpc-open-big').result.session_id;
  await runner.handle(request('prompt', { session_id: sid, turn_id: 't-big', text: 'OVERSIZED_TEST please' }));

  const events = server.events(sid);
  const note = events.find((e) => e.type === 'system' && /larger than this session can relay/.test(e.payload.text));
  assert.ok(note, 'the user is told one message was dropped');
  assert.match(note.payload.text, /still running/);
  assert.ok(events.some((e) => e.type === 'text' && e.payload.text === 'still here'), 'the stream resynchronizes — the next message is relayed');
  const finished = events.filter((e) => e.type === 'turn').at(-1);
  assert.equal(finished.payload.phase, 'finished');
  assert.equal(finished.payload.stop_reason, 'end_turn', 'the turn ends normally instead of dying');
  assert.equal(finished.state.status, 'ready');
  assert.deepEqual(runner.liveStates().map((s) => s.status), ['ready'], 'the session process survives');
  assert.equal(events.some((e) => e.type === 'error'), false, 'no protocol error is surfaced');
});

// ─── 기억된 설정(approval 모드·모델)을 열 때마다 다시 건다 ─────────────────────
//
// 어댑터 프로세스는 매번 자기 기본값으로 시작한다 — 유휴로 회수되거나 다른 세션에 갔다 오면
// 사용자의 선택이 사라졌다. 서버가 호스트×CLI 로 기억해 둔 값을 open payload 에 실어 보내고,
// 러너가 세션을 연 직후 다시 건다.
test('config_defaults are re-applied when the session opens, and values that no longer exist are ignored', async (t) => {
  const { cwd, server, runner } = await harness(t);
  await runner.handle(request('open', {
    request_id: 'rpc-open-def', session_id: null, cwd,
    config_defaults: { model: 'fake-smart', mode: 'read-only', fast_mode: true, gone: 'nope', fake_fast: 'wrong-type' },
  }));
  const opened = server.rpc('rpc-open-def');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sid = opened.result.session_id;
  await waitFor(() => server.states(sid).filter((s) => s.reason === 'config_option').length >= 3, 'defaults applied');
  const latest = server.states(sid).filter((s) => s.config_options).at(-1).config_options;
  assert.equal(latest.find((o) => o.config_id === 'model').current_value, 'fake-smart', 'the remembered model is restored');
  assert.equal(latest.find((o) => o.config_id === 'mode').current_value, 'read-only', 'the remembered approval mode is restored');
  assert.equal(latest.find((o) => o.config_id === 'fast_mode').current_value, true, 'boolean options too');
  assert.equal(latest.some((o) => o.config_id === 'gone'), false, 'an option the adapter no longer offers is skipped, not an error');
  await runner.handle(request('close', { session_id: sid }));
});

test('re-applying skips options already at the wanted value, and a resumed session gets them too', async (t) => {
  const { cwd, server, runner } = await harness(t);
  // fake 의 기본값은 model=fake-fast — 같은 값을 주면 왕복도 system 행도 없어야 한다
  await runner.handle(request('open', { request_id: 'rpc-open-same', session_id: null, cwd, config_defaults: { model: 'fake-fast' } }));
  const sid = server.rpc('rpc-open-same').result.session_id;
  assert.equal(server.events(sid).some((e) => e.type === 'system' && /Model set to/.test(e.payload.text)), false, 'no needless round trip when it already matches');
  await runner.handle(request('close', { session_id: sid }));

  // 기존 CLI 세션을 이어 열 때(session/load)도 같은 복원이 걸린다
  await runner.handle(request('open', { request_id: 'rpc-open-resume-def', session_id: CLAUDE_ID, config_defaults: { model: 'fake-smart' } }));
  assert.equal(server.rpc('rpc-open-resume-def').ok, true);
  await waitFor(() => server.events(CLAUDE_ID).some((e) => e.type === 'system' && e.payload.text === 'Model set to Fake Smart.'), 'restored on resume');
  await runner.handle(request('close', { session_id: CLAUDE_ID }));
});

// ─── 이 세션이 어떤 계정으로 도는가 ──────────────────────────────────────────────
//
// 어댑터가 `_auth/status_update` 로 자기 로그인 신원을 민다(claude-agent-acp · codex-acp 공통 확장).
// 매니저는 거기에 **출처**(계정 Credential 인지 장비 운영자 로그인인지 — 어댑터는 모르는 사실)를
// 더해 상태로 올리고, history 의 live 에도 실어 화면이 다시 들어와도 볼 수 있게 한다.
for (const timing of ['before-initialize', 'with-initialize']) {
  for (const source of ['operator', 'credential']) {
    for (const resumed of [false, true]) {
      test(`startup auth survives ${timing}: ${source}, ${resumed ? 'load' : 'new'}`, async (t) => {
        const { cwd, server, runner } = await harness(t, {
          credentialFetcher: async () => ({ credential_id: 'cred-auth', provider: 'claude_oauth_token', fields: { oauth_token: 'sk-ant-oat-xxxxxxxxxxxx' } }),
        }, { FAKE_ACP_AUTH_TIMING: timing });
        await runner.handle(request('open', {
          request_id: 'rpc-startup-auth', session_id: resumed ? CLAUDE_ID : null, cwd,
          ...(source === 'credential' ? { credential_id: 'cred-auth', account_id: 'ws-1' } : {}),
        }));
        const opened = server.rpc('rpc-startup-auth');
        assert.equal(opened.ok, true, JSON.stringify(opened));
        const sid = opened.result.session_id;
        const expected = {
          source, kind: 'account', label: 'Fake Max',
          account: { email: 'probe@example.com', organization: 'Fake Org', plan: 'max' },
        };
        // Inspect the opening snapshot, not an earlier commands-only ready patch.
        // Startup identity must already be present; do not wait for a later auth push.
        const ready = server.states(sid).find((s) => s.reason === (resumed ? 'resumed' : 'opened'));
        assert.equal(ready?.status, 'ready', 'opening publishes a ready snapshot');
        assert.deepEqual(ready.auth, expected);
        await runner.handle(request('history', { request_id: 'rpc-startup-history', session_id: sid }));
        assert.deepEqual(server.rpc('rpc-startup-history').result.live.auth, expected);
        await runner.handle(request('close', { session_id: sid }));
      });
    }
  }
}

test('the adapter-reported account is relayed with the credential source the manager knows', async (t) => {
  const { cwd, server, runner } = await harness(t);
  await runner.handle(request('open', { request_id: 'rpc-open-auth', session_id: null, cwd }));
  const sid = server.rpc('rpc-open-auth').result.session_id;
  await waitFor(() => server.states(sid).some((s) => s.auth), 'auth patch');
  const auth = server.states(sid).filter((s) => s.auth).at(-1).auth;
  assert.deepEqual(auth, {
    source: 'operator',
    kind: 'account',
    label: 'Fake Max',
    account: { email: 'probe@example.com', organization: 'Fake Org', plan: 'max' },
  }, 'no credential bound → the host own login, with the identity the adapter reported');

  await runner.handle(request('history', { request_id: 'rpc-history-auth', session_id: sid }));
  assert.deepEqual(server.rpc('rpc-history-auth').result.live.auth, auth, 'history carries it so a reopened screen shows the account');
  await runner.handle(request('close', { session_id: sid }));
});

test('a session opened with a account credential reports source=credential', async (t) => {
  const { cwd, server, runner } = await harness(t, {
    credentialFetcher: async () => ({ credential_id: 'cred-auth', provider: 'claude_oauth_token', fields: { oauth_token: 'sk-ant-oat-xxxxxxxxxxxx' } }),
  });
  await runner.handle(request('open', { request_id: 'rpc-open-cred-auth', session_id: null, cwd, credential_id: 'cred-auth', account_id: 'ws-1' }));
  const sid = server.rpc('rpc-open-cred-auth').result.session_id;
  await waitFor(() => server.states(sid).some((s) => s.auth), 'auth patch');
  assert.equal(server.states(sid).filter((s) => s.auth).at(-1).auth.source, 'credential');
  await runner.handle(request('close', { session_id: sid }));
});

// ─── 세션 전용 cli-home 의 기록 링크가 끊어졌을 때 ───────────────────────────────
//
// Windows junction 은 끊어져도 경로가 그대로 남아 빈 디렉터리처럼 보인다(실측: ralf 의 credential 홈에서
// `sessions` 는 있는데 그 아래가 통째로 비어, codex 가 `no rollout found for thread id` 로 재개를 거부했다).
// 예전에는 "경로가 있으면 성공" 으로 보고 넘어가서 한 번 끊어진 링크가 영영 고쳐지지 않았다 — 그 credential
// 로 여는 모든 세션의 재개가 실패했다. 이제 내용이 보이는지 확인하고 끊어졌으면 다시 만든다.
test('a broken session-store link is detected and rebuilt, and a real directory with content is left alone', async (t) => {
  // credentialHarness 는 세션 전용 cli-home 을 tmp 로 격리해 준다(기존 credential 테스트와 같은 배선).
  const h = await credentialHarness(t, 'claude_oauth_token', { oauth_token: 'sk-ant-oat-test' });
  const { cwd, server, runner, root } = h;
  const open = (requestId) => runner.handle(request('open', { request_id: requestId, session_id: null, cwd, credential_id: 'cred-1', account_id: 'ws-1' }));
  const linkPath = join(h.sessionHomesDir, 'claude', 'cred-1', 'projects');
  const operatorStore = join(root, 'claude', 'projects');

  // 1. 첫 open 이 링크를 만든다 — 운영자 홈의 기록이 그 링크를 통해 보여야 한다.
  await open('rpc-link-1');
  assert.equal(server.rpc('rpc-link-1').ok, true, JSON.stringify(server.rpc('rpc-link-1')));
  assert.ok((await lstat(linkPath)).isSymbolicLink(), 'the store is linked, not copied');
  assert.ok(existsSync(join(linkPath, '-work')), 'the operator history is visible through it');
  assert.ok(existsSync(join(operatorStore, '-work')), 'sanity: the operator store has the recorded session');
  await runner.handle(request('close', { session_id: server.rpc('rpc-link-1').result.session_id }));

  // 2. 링크를 끊는다(엉뚱한 곳을 가리키게) — 경로는 남아 있지만 기록은 보이지 않는다.
  await rm(linkPath, { recursive: true, force: true });
  await symlink(join(root, 'nowhere'), linkPath, 'dir');
  assert.equal(existsSync(join(linkPath, '-work')), false, 'the history is not visible through the broken link');

  // 3. 다음 open 이 고친다.
  await open('rpc-link-2');
  assert.equal(server.rpc('rpc-link-2').ok, true, JSON.stringify(server.rpc('rpc-link-2')));
  assert.ok(existsSync(join(linkPath, '-work')), 'the link was rebuilt, so sessions can resume again');
  await runner.handle(request('close', { session_id: server.rpc('rpc-link-2').result.session_id }));

  // 4. 링크가 아니라 내용이 있는 진짜 디렉터리면 지우지 않는다 — 운영자의 자료일 수 있다.
  await rm(linkPath, { recursive: true, force: true });
  await mkdir(join(linkPath, 'someone-elses'), { recursive: true });
  await writeFile(join(linkPath, 'someone-elses', 'keep.txt'), 'keep me');
  await open('rpc-link-3');
  assert.equal(server.rpc('rpc-link-3').ok, true, 'the session still opens');
  assert.ok(existsSync(join(linkPath, 'someone-elses', 'keep.txt')), 'the real directory and its content survive');
  await runner.handle(request('close', { session_id: server.rpc('rpc-link-3').result.session_id }));
});

// ─── Claude backend profile (세션을 다른 엔드포인트로 띄우기) ────────────────────
//
// CLI 설정에서 고른 backend profile 이 open payload 에 실려 오면, 디스패치 경로와 같은 기계
// (startRuntimeProfile → lease.claudeEnv())로 엔드포인트·모델 env 를 세션 프로세스에 건다.
test('a Claude backend profile points the session at its endpoint and model', async (t) => {
  const h = await credentialHarness(t, 'claude_oauth_token', { oauth_token: 'sk-ant-oat-test' });
  // anthropic-compatible 은 어댑터 사이드카 없이 엔드포인트만 바꾸는 가장 단순한 형태다
  // (openai-compatible 은 validateRuntimeProfile 이 adapter 를 요구한다).
  const profile = {
    id: 'gateway-box',
    kind: 'claude-backend',
    protocol: 'anthropic-compatible',
    base_url: 'http://gateway.local:8000',
    model: 'claude-via-gateway',
    context_window: 200000,
  };
  await h.runner.handle(request('open', {
    request_id: 'rpc-backend', session_id: null, cwd: h.cwd, account_id: 'ws-1', credential_id: 'cred-1',
    runtime_profile: profile,
  }));
  const opened = h.server.rpc('rpc-backend');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const cap = await h.capture();
  assert.equal(cap.ANTHROPIC_BASE_URL, 'http://gateway.local:8000', 'the session talks to the profile endpoint');
  assert.equal(cap.ANTHROPIC_MODEL, 'claude-via-gateway', 'and uses its model');
  assert.equal(cap.CLAUDE_CODE_ARTIFACT, null, 'a gateway cannot publish to claude.ai');
  assert.equal(cap.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '200000', 'context window rides along');
  assert.equal(cap.CLAUDE_CONFIG_DIR, join(h.sessionHomesDir, 'claude', 'cred-1'), 'the credential cli-home is still used');
  await h.runner.handle(request('close', { session_id: opened.result.session_id }));
});

test('no backend profile leaves the endpoint alone, and a broken one fails the open with a named reason', async (t) => {
  const h = await credentialHarness(t, 'claude_oauth_token', { oauth_token: 'sk-ant-oat-test' });
  await h.runner.handle(request('open', { request_id: 'rpc-nobackend', session_id: null, cwd: h.cwd, account_id: 'ws-1', credential_id: 'cred-1' }));
  assert.equal(h.server.rpc('rpc-nobackend').ok, true);
  const cap = await h.capture();
  assert.equal(cap.ANTHROPIC_BASE_URL, null, 'without a profile the CLI keeps its default endpoint');
  await h.runner.handle(request('close', { session_id: h.server.rpc('rpc-nobackend').result.session_id }));

  await h.runner.handle(request('open', {
    request_id: 'rpc-badbackend', session_id: null, cwd: h.cwd, account_id: 'ws-1', credential_id: 'cred-1',
    runtime_profile: { id: 'broken', kind: 'claude-backend', protocol: 'anthropic-compatible', base_url: '', model: '' },
  }));
  const bad = h.server.rpc('rpc-badbackend');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /backend profile "broken" is unusable/i, 'the operator is told which profile and why');
});

// ─── opencode: 중첩 storeSubdir 의 기록 링크 ────────────────────────────────────
//
// opencode 의 기록 디렉터리는 `.local/share/opencode` 처럼 **중첩** 경로다(claude
// `projects` / codex `sessions` 는 한 단계). 부모 `.local/share` 를 만들지 않고 symlink
// 를 걸어 ENOENT 로 죽었고 — credential 을 묶은 호스트에서는 opencode 세션의 open/new
// 가 **전부** 실패했다(rolf 실측: "open rpc failed: ENOENT … symlink").
test('credential (opencode_api_key): the nested session-store link is created with its parents, and OPENCODE_API_KEY reaches the process', async (t) => {
  const captureFile = join(tmpdir(), `awb-oc-capture-${process.pid}-${Date.now()}.json`);
  const h = await harness(t);
  // harness 는 root 를 만든 뒤에야 알려 주므로 운영자 HOME 과 세션 홈을 그 아래로 잡은 러너를 하나 더 띄운다.
  const operatorHome = join(h.root, 'home');
  const sessionHomesDir = join(h.root, 'session-homes');
  const runner = new AgentSessionRunner(
    { url: 'http://127.0.0.1:0', apiKey: 'manager-key' },
    {
      getManagerId: () => MANAGER,
      store: new AgentSessionStore({ claudeHome: join(h.root, 'claude'), codexHome: join(h.root, 'codex'), indexPath: join(h.root, 'index2.json') }),
      sessionHomesDir,
      commandResolver: async () => ({ command: process.execPath, args: [fixture] }),
      baseEnv: { ...process.env, HOME: operatorHome, FAKE_ACP_CAPTURE_FILE: captureFile, OPENCODE_API_KEY: 'operator-shell-key' },
      credentialFetcher: async (id) => ({ credential_id: id, provider: 'opencode_api_key', fields: { api_key: 'sk-go-test' } }),
      flushIntervalMs: 10, idleMinutes: 0, permissionTimeoutMs: 5000, requestTimeoutMs: 10_000, turnStallMs: 20_000,
    },
  );
  h.holdsRoot(runner);
  t.after(() => rm(captureFile, { force: true }));

  await runner.handle(request('open', { request_id: 'rpc-oc-cred', session_id: null, cwd: h.cwd, account_id: 'ws-1', credential_id: 'cred-oc', cli: 'opencode' }));
  const opened = h.server.rpc('rpc-oc-cred');
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const linkPath = join(sessionHomesDir, 'opencode', 'cred-oc', '.local', 'share', 'opencode');
  assert.ok((await lstat(linkPath)).isSymbolicLink(), 'the nested store dir is a link, and its parents were created first');
  assert.equal(await readlink(linkPath), join(operatorHome, '.local', 'share', 'opencode'));

  const cap = JSON.parse(await readFile(captureFile, 'utf8'));
  assert.equal(cap.OPENCODE_API_KEY, 'sk-go-test', `the credential key wins over the operator shell key (got ${JSON.stringify(cap.OPENCODE_API_KEY)}; keys=${Object.keys(cap).filter((k) => /OPENCODE|XDG|HOME/.test(k)).join(',')})`);
  assert.equal(cap.XDG_CONFIG_HOME, join(sessionHomesDir, 'opencode', 'cred-oc', '.config'));
  await runner.handle(request('close', { session_id: opened.result.session_id }));
});

// ─── 조용한 턴 경고 ───────────────────────────────────────────────────────────
//
// CLI 가 업스트림 오류를 조용히 재시도하면 ACP 응답도 stderr 도 이벤트도 없이 멎는다
// (실측: opencode 1.18.32 + 무료 모델 `opencode/big-pickle` → 429 를 말없이 재시도).
// 프롬프트 타임아웃은 기본 6시간이라 화면은 그동안 "Working" 하나만 띄운 채 멈춰 있었다.
// 턴을 죽이지는 않되, 아무 말도 없었다는 사실만은 알려야 한다.
test('a turn that emits nothing gets a silence warning in the transcript, and a talking turn does not', async (t) => {
  const quiet = await harness(t, { turnStallMs: 1000, silenceWarnMs: 150 }, { FAKE_ACP_SILENT_PROMPT: '1' });
  await quiet.runner.handle(request('open', { request_id: 'rpc-silent', session_id: null, cwd: quiet.cwd }));
  const sid = quiet.server.rpc('rpc-silent').result.session_id;
  await quiet.runner.handle(request('prompt', { session_id: sid, turn_id: 'turn-silent', text: 'hello?' }));
  const warn = quiet.server.events(sid).find((e) => e.type === 'system' && e.payload?.code === 'turn_silent');
  assert.ok(warn, `expected a silence warning; got ${quiet.server.events(sid).map((e) => e.type).join(',')}`);
  assert.match(warn.payload.text, /sent nothing/);
  assert.equal(warn.turn_id, 'turn-silent');
  await quiet.runner.handle(request('close', { session_id: sid }));

  // 말을 하는 턴은 경고하지 않는다 — 감시는 첫 이벤트에서 꺼진다.
  const talking = await harness(t, { turnStallMs: 20_000, silenceWarnMs: 150 });
  await talking.runner.handle(request('open', { request_id: 'rpc-talk', session_id: null, cwd: talking.cwd }));
  const tid = talking.server.rpc('rpc-talk').result.session_id;
  await talking.runner.handle(request('prompt', { session_id: tid, turn_id: 'turn-talk', text: 'hello' }));
  assert.equal(
    talking.server.events(tid).some((e) => e.payload?.code === 'turn_silent'),
    false,
    'a turn that streamed text must not be flagged as silent',
  );
  await talking.runner.handle(request('close', { session_id: tid }));
});

test('a turn that runs past the stall window keeps going while it shows progress — no timeout, no false "ended"', async (t) => {
  // 2026-10-19 ralf: 6시간 넘게 커밋·push 하던 claude 턴이 session/prompt 기한에 걸려 "타임아웃으로 종료" 로 보고됐는데,
  // CLI 는 그 뒤로도 몇 분 더 일했다. 창은 턴 길이 상한이 아니라 "진행 증거 없음" 의 창이다.
  const { cwd, server, runner } = await harness(t, { turnStallMs: 300, silenceWarnMs: 0 }, { FAKE_ACP_TICKS: '12', FAKE_ACP_TICK_MS: '100' });
  await runner.handle(request('open', { request_id: 'rpc-long', session_id: null, cwd }));
  const sid = server.rpc('rpc-long').result.session_id;
  const started = Date.now();
  await runner.handle(request('prompt', { session_id: sid, turn_id: 't-long', text: 'TICK_TURN_TEST build everything' }));
  assert.ok(Date.now() - started >= 1000, 'the turn outlived the 300ms window several times over');
  const events = server.events(sid);
  assert.equal(events.some((e) => e.payload?.code === 'turn_stalled' || e.type === 'error'), false, JSON.stringify(events.filter((e) => e.type !== 'text')));
  const finished = events.filter((e) => e.type === 'turn').at(-1);
  assert.equal(finished.payload.stop_reason, 'end_turn', 'the turn ended when the CLI ended it');
  assert.equal(finished.state.status, 'ready');
  assert.match(events.filter((e) => e.type === 'text').map((e) => e.payload.text).join(''), /step 12/);
});

test('a turn with no progress for the whole window is actually cancelled — the CLI stops too, not just the manager', async (t) => {
  const { cwd, server, runner } = await harness(t, { turnStallMs: 300, silenceWarnMs: 0 });
  await runner.handle(request('open', { request_id: 'rpc-stall', session_id: null, cwd }));
  const sid = server.rpc('rpc-stall').result.session_id;
  await runner.handle(request('prompt', { session_id: sid, turn_id: 't-stall', text: 'HOLD_TURN_TEST then go quiet' }));
  const events = server.events(sid);
  const stalled = events.find((e) => e.payload?.code === 'turn_stalled');
  assert.ok(stalled, 'the transcript says why the turn stopped');
  assert.match(stalled.payload.text, /No progress for/);
  const finished = events.filter((e) => e.type === 'turn').at(-1);
  assert.equal(finished.payload.stop_reason, 'cancelled', 'the adapter was told to stop and answered as cancelled');
  assert.equal(finished.state.status, 'ready');
  assert.equal(runner._snapshot().length, 1, 'an adapter that honours cancel keeps its process');
});

test('a stalled turn whose adapter ignores cancel gets its process stopped, so nothing keeps running behind a "failed" turn', async (t) => {
  const { cwd, server, runner } = await harness(t, { turnStallMs: 300, silenceWarnMs: 0 }, { FAKE_ACP_SILENT_PROMPT: '1' });
  await runner.handle(request('open', { request_id: 'rpc-wedged', session_id: null, cwd }));
  const sid = server.rpc('rpc-wedged').result.session_id;
  await runner.handle(request('prompt', { session_id: sid, turn_id: 't-wedged', text: 'hello?' }));
  await waitFor(() => server.events(sid).some((e) => e.state?.status === 'idle'), 'idle after the process is stopped');
  const events = server.events(sid);
  assert.ok(events.some((e) => e.payload?.code === 'turn_stalled' && e.type === 'system'), 'cancel notice');
  const error = events.find((e) => e.type === 'error');
  assert.equal(error?.payload.code, 'turn_stalled');
  assert.match(error.payload.message, /did not stop when cancelled/);
  assert.equal(runner._snapshot().length, 0, 'the wedged process is gone');
});

test('provider failure details reach the existing error event and state with secrets redacted', async (t) => {
  const { cwd, store, server, runner } = await harness(t);
  const start = Date.now();
  store.readTurnFailure = async (cli, id, startedAt) => {
    assert.equal(cli, 'claude'); // Runner delegates; no OpenCode-name branch.
    assert.ok(id);
    assert.ok(startedAt >= start);
    return { status: 400, provider: 'opencode-go', model: 'muse-spark', previousTokens: 1016258, compactCommand: '/compact', message: 'Rejected api_key=secret-value' };
  };
  await runner.handle(request('open', { request_id: 'error-open', cwd }));
  const sessionId = server.rpc('error-open').result.session_id;
  await runner.handle(request('prompt', { session_id: sessionId, turn_id: 'failure-turn', text: 'PROVIDER_ERROR_TEST' }));
  await waitFor(() => server.events(sessionId).some((e) => e.type === 'turn' && e.payload.phase === 'finished'), 'failed turn');
  const error = server.events(sessionId).find((e) => e.type === 'error');
  assert.equal(error.payload.code, 'acp_remote_error');
  assert.match(error.payload.message, /HTTP 400/);
  assert.match(error.payload.message, /1,016,258/);
  assert.match(error.payload.message, /\/compact/);
  assert.doesNotMatch(error.payload.message, /secret-value/);
  assert.equal(server.states(sessionId).find((s) => s.reason === 'turn_failed').last_error, error.payload.message);
});

test('native diagnostic failure cannot swallow the original provider error or leave the turn busy', async (t) => {
  const { cwd, store, server, runner } = await harness(t);
  store.readTurnFailure = async () => { throw new Error('native store unavailable'); };
  await runner.handle(request('open', { request_id: 'fallback-open', cwd }));
  const sessionId = server.rpc('fallback-open').result.session_id;
  await runner.handle(request('prompt', { session_id: sessionId, turn_id: 'fallback-turn', text: 'PROVIDER_ERROR_TEST' }));
  await waitFor(() => server.events(sessionId).some((e) => e.type === 'turn' && e.payload.phase === 'finished'), 'failed turn');
  const error = server.events(sessionId).find((e) => e.type === 'error');
  assert.equal(error.payload.code, 'acp_remote_error');
  assert.match(error.payload.message, /The request contains invalid parameters/);
  assert.doesNotMatch(error.payload.message, /native store unavailable/);
  assert.equal(server.states(sessionId).find((s) => s.reason === 'turn_failed').status, 'error');
});

test('new_conversation starts an empty native thread in the recorded source directory without sending a prompt', async t => {
  const { cwd, store, server, runner } = await harness(t);
  const original = await store.readHistory('claude', CLAUDE_ID);
  await runner.handle(request('new_conversation', { request_id: 'fresh', session_id: CLAUDE_ID, cwd: '/ignored', title: 'Fresh chat' }));
  const reply = server.rpc('fresh');
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.notEqual(reply.result.session_id, CLAUDE_ID);
  assert.equal(reply.result.cwd, cwd);
  assert.equal(reply.result.title, 'Fresh chat');
  assert.equal((await store.readHistory('claude', reply.result.session_id)).events.length, 0);
  assert.deepEqual((await store.readHistory('claude', CLAUDE_ID)).events, original.events);
  assert.ok(!server.events(reply.result.session_id).some(e => e.type === 'user_prompt' || e.type === 'turn'));
  await runner.handle(request('new_conversation', { request_id: 'missing-source', session_id: 'missing', cwd }));
  assert.equal(server.rpc('missing-source').code, 'not_found');
});

test('Claude ID rotation keeps two sessions in the same directory independently addressable and reports the working one', async t => {
  const home = await mkdtemp(join(tmpdir(), 'awb-claude-binding-'));
  const registry = join(home, 'sessions');
  await mkdir(registry);
  const { cwd, store, server, runner } = await harness(t, {}, {
    CLAUDE_CONFIG_DIR: home, FAKE_ACP_CLAUDE_REGISTRY: registry, FAKE_ACP_FAST_PROMPT: '1', FAKE_ACP_STEERING: '1',
  });
  t.after(() => rm(home, { recursive: true, force: true }));
  const fresh = 'aaaaaaaa-2222-4333-8444-555555555555';
  await writeFile(join(store.claudeHome, 'projects', '-work', `${fresh}.jsonl`), [
    JSON.stringify({ sessionId: CLAUDE_ID, type: 'file-history-snapshot' }),
    JSON.stringify({ sessionId: fresh, type: 'user', cwd, message: { content: 'fresh conversation' } }),
  ].join('\n') + '\n');
  const open = async (id, rpcId) => {
    await runner.handle(request('open', { session_id: id, request_id: rpcId, cwd }));
    assert.equal(server.rpc(rpcId).ok, true);
  };
  await open(CLAUDE_ID, 'original');
  await open(fresh, 'other');
  const pidOf = id => runner._snapshot().find(s => s.session_id === id).pid;
  const originalPid = pidOf(CLAUDE_ID);
  const freshPid = pidOf(fresh);
  const rotate = async pid => {
    const path = join(registry, `${pid}.json`);
    const registration = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...registration, sessionId: fresh }));
  };
  const hold = (id, turn_id) => runner.handle(request('prompt', { session_id: id, turn_id, text: 'HOLD_TURN_TEST' }));
  const working = (id, turn) => server.events(id).some(e => e.type === 'text' && e.turn_id === turn && e.payload.text.includes('working on it'));
  const oldTurn = hold(CLAUDE_ID, 'old-turn');
  const newTurn = hold(fresh, 'new-turn');
  await waitFor(() => working(CLAUDE_ID, 'old-turn') && working(fresh, 'new-turn'), 'both workers started');
  await rotate(originalPid);
  await runner.handle(request('prompt', { session_id: CLAUDE_ID, text: 'queued for original', turn_id: 'queued' }));
  await runner.handle(request('cancel', { session_id: CLAUDE_ID }));
  await oldTurn;
  assert.notEqual(pidOf(CLAUDE_ID), originalPid);
  assert.equal(pidOf(fresh), freshPid, 'the unrelated live worker keeps its turn');
  const observed = (await readFile(join(registry, 'received.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(observed.filter(row => row.text.includes('queued for original')).length, 1);
  assert.ok(observed.every(row => row.sessionId === row.publicId), 'each prompt reached the intended native transcript');

  const statuses = async (oldStatus, freshStatus, suffix) => {
    const expected = [oldStatus, freshStatus];
    const ids = [CLAUDE_ID, fresh];
    const heartbeat = runner.liveStates();
    assert.deepEqual(ids.map(id => heartbeat.find(s => s.session_id === id).status), expected);
    await runner.handle(request('list', { request_id: 'list-' + suffix }));
    const listed = server.rpc('list-' + suffix).result.sessions;
    assert.deepEqual(ids.map(id => listed.find(s => s.session_id === id).live_status), expected);
    for (const op of ['history', 'info']) {
      for (const [i, id] of ids.entries()) {
        const request_id = [op, id, suffix].join('-');
        await runner.handle(request(op, { request_id, session_id: id }));
        const { session, live } = server.rpc(request_id).result;
        assert.equal(session.session_id, id);
        assert.equal(live.status, expected[i]);
      }
    }
  };
  await statuses('ready', 'busy', 'fresh-working');
  // Also repair an idle worker on reuse. Concurrent opens must share the reload.
  const idlePid = pidOf(CLAUDE_ID);
  await rotate(idlePid);
  await Promise.all([open(CLAUDE_ID, 'reopen-1'), open(CLAUDE_ID, 'reopen-2')]);
  assert.notEqual(pidOf(CLAUDE_ID), idlePid);
  assert.equal(server.states(CLAUDE_ID).filter(s => s.reason === 'native_session_changed').length, 2);
  await runner.handle(request('cancel', { session_id: fresh }));
  await newTurn;
  const resumed = hold(CLAUDE_ID, 'resumed');
  await waitFor(() => working(CLAUDE_ID, 'resumed'), 'original worker started');
  await statuses('busy', 'ready', 'original-working');
  await runner.handle(request('cancel', { session_id: CLAUDE_ID }));
  await resumed;
  await statuses('ready', 'ready', 'settled');
});

for (const [cli, name] of [['claude', 'compact'], ['codex', 'review-branch'], ['opencode', 'init'], ['hermes', 'compress']]) {
  test(`${cli}: native slash commands survive reopen, execute verbatim, and follow live list updates`, async (t) => {
    const commands = [{ name, description: `${cli} command`, input: { hint: 'optional argument' } }];
    const { cwd, server, runner } = await harness(t, {}, { FAKE_ACP_COMMANDS: JSON.stringify(commands) });
    await runner.handle(request('open', { cli, request_id: `${cli}-new`, cwd }));
    const opened = server.rpc(`${cli}-new`);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.deepEqual(opened.result.available_commands.map((c) => c.name), [name], 'announcement before session/new response is kept');
    const sid = opened.result.session_id;
    await runner.handle(request('close', { cli, session_id: sid }));
    await runner.handle(request('open', { cli, request_id: `${cli}-resume`, session_id: sid, cwd }));
    const resumed = server.rpc(`${cli}-resume`);
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.deepEqual(resumed.result.available_commands, [{ name, description: `${cli} command`, input_hint: 'optional argument' }], 'announcement during session/load must not be discarded as transcript replay');
    const text = `/${name} focus on auth / keep this argument`;
    await runner.handle(request('prompt', { cli, session_id: sid, turn_id: `${cli}-slash`, text }));
    await waitFor(() => server.events(sid).some((e) => e.type === 'turn' && e.payload.phase === 'finished'), 'slash command finished');
    const output = server.events(sid).filter((e) => e.type === 'text').map((e) => e.payload.text).join('');
    assert.match(output, new RegExp(`Native command: /${name}`));
    assert.ok(output.includes(text), 'arguments go through the normal ACP prompt unchanged');
    assert.ok(!output.includes('OLD_REPLAY_MUST_NOT_APPEAR'), 'history replay remains suppressed');
    assert.deepEqual(server.states(sid).filter((s) => s.reason === 'commands').at(-1).available_commands, [], 'empty updates remove stale commands');
  });
}


for (const suppliedCwd of [false, true]) {
  test(`resume preserves native title on the next prompt (supplied cwd: ${suppliedCwd})`, async (t) => {
    const { cwd, store, server, runner } = await harness(t, {}, { FAKE_ACP_FAST_PROMPT: '1' });
    const original = (await store.readHistory('claude', CLAUDE_ID)).session.title;
    assert.ok(original);
    await runner.handle(request('open', {
      request_id: 'title-open', session_id: CLAUDE_ID,
      ...(suppliedCwd ? { cwd } : {}),
    }));
    assert.equal(server.rpc('title-open').result.title, original);
    await runner.handle(request('prompt', { session_id: CLAUDE_ID, turn_id: 'title-turn', text: 'An unrelated follow-up' }));
    await waitFor(() => server.states(CLAUDE_ID).some((s) => s.reason === 'turn_finished'), 'title turn finished');
    assert.equal(server.states(CLAUDE_ID).find((s) => s.reason === 'turn_started').title, original);
  });
}

test('prompt-triggered resume restores the indexed title over a stale caller title', async (t) => {
  const { cwd, store, server, runner } = await harness(t, {}, { FAKE_ACP_FAST_PROMPT: '1' });
  const sid = 'indexed-title-session';
  await store.recordAwbSession({ cli: 'claude', session_id: sid, cwd, title: 'Original project' });
  await runner.handle(request('prompt', { session_id: sid, cwd, title: 'Stale title', turn_id: 'title-turn', text: 'Follow-up' }));
  await waitFor(() => server.states(sid).some((s) => s.reason === 'turn_finished'), 'resumed turn finished');
  assert.equal(server.states(sid).find((s) => s.reason === 'turn_started').title, 'Original project');
  assert.equal((await store.readHistory('claude', sid)).session.title, 'Original project');
});

test('an existing session with unreadable metadata is not renamed from the next prompt', async (t) => {
  const { cwd, server, runner } = await harness(t, {}, { FAKE_ACP_FAST_PROMPT: '1' });
  const sid = 'no-local-metadata';
  await runner.handle(request('prompt', { session_id: sid, cwd, turn_id: 'title-turn', text: 'Do not use this as the title' }));
  await waitFor(() => server.states(sid).some((s) => s.reason === 'turn_finished'), 'unknown-title turn finished');
  assert.equal(server.states(sid).find((s) => s.reason === 'turn_started').title, '');
});

test('a new untitled session keeps its first prompt title across restart and later input', async (t) => {
  const { cwd, store, server, runner } = await harness(t, {}, { FAKE_ACP_FAST_PROMPT: '1' });
  await runner.handle(request('open', { request_id: 'title-new', cwd }));
  const sid = server.rpc('title-new').result.session_id;
  await runner.handle(request('prompt', { session_id: sid, turn_id: 'title-first', text: 'Original task' }));
  await waitFor(() => server.states(sid).some((s) => s.reason === 'turn_finished'), 'first title turn');
  await runner.handle(request('restart', { session_id: sid, cwd }));
  await runner.handle(request('history', { request_id: 'title-restart', session_id: sid }));
  assert.equal(server.rpc('title-restart').result.live.title, 'Original task');
  await runner.handle(request('prompt', { session_id: sid, turn_id: 'title-second', text: 'Different follow-up' }));
  await waitFor(() => server.events(sid).some((e) => e.turn_id === 'title-second' && e.payload.phase === 'finished'), 'second title turn');
  assert.equal(server.states(sid).filter((s) => s.reason === 'turn_started').at(-1).title, 'Original task');
  assert.equal((await store.readHistory('claude', sid)).session.title, 'Original task');
});

for (const stage of ['NEW', 'LOAD', 'PROMPT']) {
  test(`CLI title update during ${stage.toLowerCase()} overrides and persists the title`, async (t) => {
    const title = `CLI title from ${stage}`;
    const { cwd, store, server, runner } = await harness(t, {}, {
      FAKE_ACP_FAST_PROMPT: '1', [`FAKE_ACP_${stage}_TITLE`]: title,
    });
    let sid = 'cli-title-session';
    if (stage !== 'NEW') await store.recordAwbSession({ cli: 'claude', session_id: sid, cwd, title: 'Previous title' });
    await runner.handle(request('open', { request_id: 'cli-title-open', session_id: stage === 'NEW' ? null : sid, cwd, title: 'Caller title' }));
    sid = server.rpc('cli-title-open').result.session_id;
    if (stage !== 'PROMPT') assert.equal(server.rpc('cli-title-open').result.title, title);
    await runner.handle(request('prompt', { session_id: sid, turn_id: 'cli-title-turn', text: 'Follow-up' }));
    await waitFor(() => server.states(sid).some((s) => s.reason === 'turn_finished'), 'CLI title turn');
    await runner.handle(request('history', { request_id: 'cli-title-history', session_id: sid }));
    assert.equal(server.rpc('cli-title-history').result.live.title, title);
    assert.equal((await store.readHistory('claude', sid)).session.title, title);
    await runner.handle(request('restart', { session_id: sid, cwd }));
    await runner.handle(request('history', { request_id: 'cli-title-restart', session_id: sid }));
    assert.equal(server.rpc('cli-title-restart').result.live.title, title);
  });
}


test('history read failures reach the RPC caller instead of returning an empty successful transcript', async (t) => {
  const { store, server, runner } = await harness(t);
  store.readHistory = async () => { throw Object.assign(new Error('Unable to read OpenCode session history: database query timed out.'), { code: 'history_read_failed' }); };
  await runner.handle(request('history', { cli: 'opencode', request_id: 'history-failure', session_id: 'ses_history_failure' }));
  const response = server.rpc('history-failure');
  assert.equal(response.ok, false);
  assert.equal(response.code, 'history_read_failed');
  assert.match(response.error, /database query timed out/);
});


test('selected launch permission is applied through ACP and unavailable modes fail visibly', async (t) => {
  const { runner, server, cwd } = await harness(t);
  await runner.handle(request('open', { cli: 'codex', request_id: 'launch-agent', cwd, config_defaults: { __permission_mode: 'agent' } }));
  assert.equal(server.rpc('launch-agent').ok, true);
  assert.equal(server.rpc('launch-agent').result.current_mode, 'agent');
  await runner.handle(request('close', { cli: 'codex', session_id: server.rpc('launch-agent').result.session_id }));
  await runner.handle(request('open', { cli: 'codex', request_id: 'launch-unavailable', cwd, config_defaults: { __permission_mode: 'agent-full-access' } }));
  assert.equal(server.rpc('launch-unavailable').ok, false);
  assert.match(server.rpc('launch-unavailable').error, /does not offer permission mode/);
  await runner.handle(request('open', { cli: 'claude', request_id: 'launch-invalid', cwd, config_defaults: { __permission_mode: 'agent-full-access' } }));
  assert.equal(server.rpc('launch-invalid').ok, false);
  assert.match(server.rpc('launch-invalid').error, /Unsupported session option/);
});

test('session worktree is used by ACP, preserved on restart and cleaned on explicit close after merge', async (t) => {
  const { runner, server, cwd } = await harness(t);
  const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(cwd, 'init', '-b', 'main');
  git(cwd, 'config', 'user.name', 'Test'); git(cwd, 'config', 'user.email', 'test@example.invalid');
  await writeFile(join(cwd, 'base'), 'base'); git(cwd, 'add', '.'); git(cwd, 'commit', '-m', 'initial');
  await runner.handle(request('open', { request_id: 'managed-worktree', cwd, config_defaults: { __git_workflow: 'worktree' } }));
  const opened = server.rpc('managed-worktree');
  assert.equal(opened.ok, true, opened.error);
  const sid = opened.result.session_id;
  const workDir = opened.result.cwd;
  assert.notEqual(workDir, cwd);
  const branch = git(workDir, 'branch', '--show-current');
  await runner.handle(request('restart', { session_id: sid, cwd, config_defaults: { __git_workflow: 'worktree' } }));
  assert.equal(git(workDir, 'branch', '--show-current'), branch);
  await writeFile(join(workDir, 'feature'), 'done'); git(workDir, 'add', 'feature'); git(workDir, 'commit', '-m', 'feature');
  git(cwd, 'merge', '--ff-only', branch);
  await runner.handle(request('close', { session_id: sid }));
  assert.equal(existsSync(workDir), false);
  assert.ok(server.events(sid).some(e => e.payload.text?.includes('Merged session worktree and local branch removed')));
  assert.equal(runner._snapshot().length, 0);
});

for (const stage of ['LOAD', 'PROMPT']) {
  test(`injected policy title during ${stage} preserves the existing title`, async (t) => {
    const { cwd, store, server, runner } = await harness(t, {}, {
      FAKE_ACP_FAST_PROMPT: '1', [`FAKE_ACP_${stage}_TITLE`]: 'AWB work policy: - Perform requested work directly',
    });
    const sid = 'policy-title-session';
    await store.recordAwbSession({ cli: 'claude', session_id: sid, cwd, title: 'Original task' });
    await runner.handle(request('open', { request_id: 'policy-open', session_id: sid, cwd }));
    await runner.handle(request('prompt', { session_id: sid, turn_id: 'policy-turn', text: 'Follow-up' }));
    await waitFor(() => server.states(sid).some((s) => s.reason === 'turn_finished'), 'policy turn');
    assert.equal((await store.readHistory('claude', sid)).session.title, 'Original task');
    await runner.handle(request('history', { request_id: 'policy-history', session_id: sid }));
    assert.equal(server.rpc('policy-history').result.live.title, 'Original task');
  });
}

test('native quota reaches the session stream when a turn finishes', async (t) => {
  const { cwd, root, server, runner } = await harness(t, {}, { FAKE_ACP_FAST_PROMPT: '1' });
  await runner.handle(request('open', { cli: 'codex', request_id: 'quota-open', cwd }));
  const sid = server.rpc('quota-open').result.session_id;
  const dir = join(root, 'codex', 'sessions', '2026', '10', '27');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `rollout-test-${sid}.jsonl`), JSON.stringify({
    type: 'event_msg', timestamp: '2026-10-27T10:00:00Z', payload: { type: 'token_count', info: null, rate_limits: {
      primary: { used_percent: 42, window_minutes: 300, resets_at: 1793124000 },
    } },
  }) + '\n');
  await runner.handle(request('prompt', { cli: 'codex', session_id: sid, turn_id: 'quota-turn', text: 'Continue' }));
  await waitFor(() => server.states(sid).some((s) => s.reason === 'turn_finished'), 'quota turn finished');
  assert.equal(server.events(sid).find((e) => e.type === 'usage_limits').payload.windows[0].used_percent, 42);
});

test('usage limit RPC reads native quota without loading history or starting a CLI', async (t) => {
  const { root, server, runner, store } = await harness(t, { commandResolver: async () => { throw new Error('must not start a CLI'); } });
  const sid = 'quota-focus-session';
  const dir = join(root, 'codex', 'sessions', '2026', '10', '27');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `rollout-test-${sid}.jsonl`), JSON.stringify({
    type: 'event_msg', timestamp: '2026-10-27T10:00:00Z', payload: { type: 'token_count', info: null, rate_limits: {
      primary: { used_percent: 68, window_minutes: 300, resets_at: 1793124000 },
    } },
  }) + '\n');
  store.readHistory = async () => { throw new Error('must not load history'); };
  await runner.handle(request('usage_limits', { cli: 'codex', request_id: 'focus-limits', session_id: sid }));
  const response = server.rpc('focus-limits');
  assert.equal(response.ok, true);
  assert.equal(response.result.events[0].payload.windows[0].used_percent, 68);
  assert.deepEqual(runner.liveStates(), []);
  await runner.handle(request('usage_limits', { cli: 'claude', request_id: 'focus-unsupported', session_id: sid }));
  assert.deepEqual(server.rpc('focus-unsupported').result.events, []);
});

test('info RPC reads one session\'s recorded settings without loading history or starting a CLI', async (t) => {
  const { root, server, runner, store } = await harness(t, { commandResolver: async () => { throw new Error('must not start a CLI'); } });
  store.readHistory = async () => { throw new Error('must not load history'); };
  await appendFile(join(root, 'claude', 'projects', '-work', `${CLAUDE_ID}.jsonl`), JSON.stringify({
    type: 'assistant', uuid: 'a2', sessionId: CLAUDE_ID, timestamp: '2026-09-17T00:00:02.000Z', version: '2.1.300',
    requestedModel: 'opus', effort: 'high', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }] },
  }) + '\n');
  // 기록에 usage 가 없으면 컨텍스트 크기는 모른다 — 칸을 싣지 않는다(0 이 아니다).
  await runner.handle(request('info', { request_id: 'info-0', session_id: CLAUDE_ID }));
  assert.equal('context_tokens' in server.rpc('info-0').result.session, false);
  await appendFile(join(root, 'claude', 'projects', '-work', `${CLAUDE_ID}.jsonl`), JSON.stringify({
    type: 'assistant', uuid: 'a3', sessionId: CLAUDE_ID, timestamp: '2026-09-17T00:00:03.000Z', version: '2.1.300',
    requestedModel: 'opus', effort: 'high', message: {
      role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 2, cache_read_input_tokens: 41000, cache_creation_input_tokens: 500, output_tokens: 7 },
    },
  }) + '\n');
  await runner.handle(request('info', { request_id: 'info-1', session_id: CLAUDE_ID }));
  const response = server.rpc('info-1');
  assert.equal(response.ok, true);
  assert.equal(response.result.session.session_id, CLAUDE_ID);
  assert.equal(response.result.session.title, 'existing prompt');
  assert.equal(response.result.session.context_tokens, 41502, 'the input side of the latest model call, cache included');
  await runner.handle(request('list', { request_id: 'list-context' }));
  assert.equal(server.rpc('list-context').result.sessions[0].context_tokens, 41502, 'list carries the same value per session');
  assert.deepEqual([response.result.settings.model, response.result.settings.effort, response.result.settings.cli_version], ['claude-opus-5-5', 'high', '2.1.300']);
  assert.equal(response.result.live, null);
  assert.deepEqual(runner.liveStates(), []);
  await runner.handle(request('info', { request_id: 'info-missing', session_id: 'aaaaaaaa-0000-4000-8000-00000000ffff' }));
  assert.equal(server.rpc('info-missing').code, 'not_found');
});

// ─── 명령이 정한 env(CliAcpCommand.env) ───────────────────────────────────────
// claude 모듈이 세션이 띄울 claude 실행 파일을 `CLAUDE_CODE_EXECUTABLE` 로 넘긴다
// (clis/claude/session-executable.ts). 러너는 그것을 어댑터 env 에 **깔되** 운영자가 매니저 env 에
// 둔 같은 키는 덮지 않는다.
test('command env reaches the adapter process, below the operator env', async (t) => {
  const captureDir = await mkdtemp(join(tmpdir(), 'awb-command-env-'));
  t.after(() => rm(captureDir, { recursive: true, force: true }));
  const captureFile = join(captureDir, 'env.json');
  const { cwd, server, runner } = await harness(
    t,
    { commandResolver: async () => ({ command: process.execPath, args: [fixture], env: { CLAUDE_CODE_EXECUTABLE: '/host/bin/claude' } }) },
    { FAKE_ACP_CAPTURE_FILE: captureFile, CLAUDE_CODE_EXECUTABLE: undefined },
  );
  await runner.handle(request('open', { request_id: 'cmd-env-open', session_id: null, cwd }));
  assert.equal(server.rpc('cmd-env-open').ok, true, JSON.stringify(server.rpc('cmd-env-open')));
  const cap = JSON.parse(await readFile(captureFile, 'utf8'));
  assert.equal(cap.CLAUDE_CODE_EXECUTABLE, '/host/bin/claude', 'the executable the command chose reaches the adapter');
});

test('operator CLAUDE_CODE_EXECUTABLE in the manager env wins over the command env', async (t) => {
  const captureDir = await mkdtemp(join(tmpdir(), 'awb-command-env-op-'));
  t.after(() => rm(captureDir, { recursive: true, force: true }));
  const captureFile = join(captureDir, 'env.json');
  const { cwd, server, runner } = await harness(
    t,
    { commandResolver: async () => ({ command: process.execPath, args: [fixture], env: { CLAUDE_CODE_EXECUTABLE: '/host/bin/claude' } }) },
    { FAKE_ACP_CAPTURE_FILE: captureFile, CLAUDE_CODE_EXECUTABLE: '/operator/pinned/claude' },
  );
  await runner.handle(request('open', { request_id: 'cmd-env-op-open', session_id: null, cwd }));
  assert.equal(server.rpc('cmd-env-op-open').ok, true);
  const cap = JSON.parse(await readFile(captureFile, 'utf8'));
  assert.equal(cap.CLAUDE_CODE_EXECUTABLE, '/operator/pinned/claude', 'an operator pin is never overridden');
});

// ─── operator 지침(docs/voice-operator.md "지침") ───────────────────────────
// 서버가 요청에 실어 보낸 `operator_instructions { version, text }` 를 세션을 띄울 때 시스템 지침으로 넣고,
// 프로세스가 받은 판과 다르면 다음 새 턴 앞에 한 번 붙인다.

const OPERATOR_V1 = { version: 'aaaaaaaaaaaa', text: '[AWB Operator 지침]\n너는 operator "Rolf" 이다.\n\n운영 지침\n위임 규칙 v1' };
const OPERATOR_V2 = { version: 'bbbbbbbbbbbb', text: '[AWB Operator 지침]\n너는 operator "Rolf" 이다.\n\n운영 지침\n위임 규칙 v2' };

/** 턴 하나를 돌리고 어댑터가 받은 프롬프트 블록을 돌려준다(픽스처는 permission 을 한 번 묻고 끝낸다). */
async function operatorTurn({ runner, server }, captureFile, sid, turnId, text, extra = {}) {
  const turn = runner.handle(request('prompt', { session_id: sid, turn_id: turnId, text, ...extra }));
  await waitFor(() => server.events(sid).some((e) => e.turn_id === turnId && e.type === 'permission_request'), `${turnId} captured`);
  const sent = JSON.parse(await readFile(captureFile, 'utf8'));
  const permission = server.events(sid).find((e) => e.turn_id === turnId && e.type === 'permission_request');
  await runner.handle(request('permission', { ...(extra.cli ? { cli: extra.cli } : {}), session_id: sid, permission_request_id: permission.payload.request_id, option_id: 'allow-once' }));
  await turn;
  const note = server.events(sid).find((e) => e.turn_id === turnId && e.type === 'system' && e.payload.code === 'operator_instructions') ?? null;
  return { instruction: sent.prompt[0].text, user: sent.prompt.at(-1).text, note };
}

async function operatorHarness(t) {
  const captureDir = await mkdtemp(join(tmpdir(), 'awb-operator-instructions-'));
  t.after(() => rm(captureDir, { recursive: true, force: true }));
  const promptFile = join(captureDir, 'prompt.json');
  const sessionFile = join(captureDir, 'session.json');
  const h = await harness(t, {}, {
    FAKE_ACP_PROMPT_CAPTURE_FILE: promptFile, FAKE_ACP_SESSION_CAPTURE_FILE: sessionFile,
    // artifact 지침은 로그인 환경을 본다 — 테스트를 돌리는 셸의 것이 섞이지 않게 한다.
    ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_BASE_URL: undefined, CLAUDE_CODE_ARTIFACT: undefined, CLAUDE_CODE_DISABLE_ARTIFACT: undefined,
  });
  return { ...h, promptFile, sessionFile };
}

test('operator instructions enter a claude session as its system prompt when it is loaded, and a changed version is prepended once', async (t) => {
  const h = await operatorHarness(t);
  await h.runner.handle(request('open', { request_id: 'op-open', session_id: CLAUDE_ID, cwd: h.cwd, operator_instructions: OPERATOR_V1 }));
  assert.equal(h.server.rpc('op-open').ok, true, JSON.stringify(h.server.rpc('op-open')));
  const loaded = JSON.parse(await readFile(h.sessionFile, 'utf8'));
  assert.equal(loaded.sessionId, CLAUDE_ID, 'an operator is an existing session, so this is session/load');
  assert.deepEqual(loaded._meta, { systemPrompt: { append: `${CLAUDE_ARTIFACTS_INSTRUCTION}\n\n${OPERATOR_V1.text}` } }, 'the full text rides the adapter\'s system prompt, after what every Claude session gets');

  // 첫 턴: 전문은 시스템 지침에 있다 — 턴 앞에는 "이 판이 시스템 지침에 있다" 는 한 줄만 붙는다.
  const first = await operatorTurn(h, h.promptFile, CLAUDE_ID, 'op-1', '상태 알려 줘', { operator_instructions: OPERATOR_V1 });
  assert.match(first.instruction, /\[AWB operator 지침 vaaaaaaaaaaaa · 시스템 지침 적용\]\n[^\n]*\n\[\/AWB operator 지침\]$/);
  assert.ok(!first.instruction.includes('위임 규칙 v1'), 'the body is not repeated in the turn');
  assert.match(first.instruction, /^AWB work policy:/, 'the per-turn work policy still leads');
  assert.equal(first.user, '상태 알려 줘');
  assert.deepEqual([first.note.payload.kind, first.note.payload.version], ['applied', 'aaaaaaaaaaaa']);

  // 같은 판이면 다시 붙이지 않는다.
  const second = await operatorTurn(h, h.promptFile, CLAUDE_ID, 'op-2', '계속', { operator_instructions: OPERATOR_V1 });
  assert.ok(!second.instruction.includes('[AWB operator 지침'));
  assert.equal(second.note, null);

  // 서버의 판이 달라졌다 — 다음 턴 앞에 "바뀌었다" 와 새 전문을 한 번.
  const changed = await operatorTurn(h, h.promptFile, CLAUDE_ID, 'op-3', '다음 일', { operator_instructions: OPERATOR_V2 });
  assert.match(changed.instruction, /\[AWB operator 지침 vbbbbbbbbbbbb · 변경\]\noperator 지침이 바뀌었다/);
  assert.ok(changed.instruction.includes('위임 규칙 v2'));
  assert.ok(changed.instruction.trimEnd().endsWith('[/AWB operator 지침]'));
  assert.deepEqual([changed.note.payload.kind, changed.note.payload.version], ['changed', 'bbbbbbbbbbbb']);
  assert.ok(changed.note.payload.detail.includes('위임 규칙 v2'), 'the transcript note keeps what was attached');
  const again = await operatorTurn(h, h.promptFile, CLAUDE_ID, 'op-4', '또', { operator_instructions: OPERATOR_V2 });
  assert.ok(!again.instruction.includes('[AWB operator 지침'), 'only once per version');

  // 요청이 지침을 싣지 않으면(매니저가 스스로 만든 프롬프트 · 구버전 서버) 받은 판을 건드리지 않는다.
  const silent = await operatorTurn(h, h.promptFile, CLAUDE_ID, 'op-5', '말 없는 요청');
  assert.ok(!silent.instruction.includes('[AWB operator 지침'));

  // 등록이 풀렸다(null) — 한 번 알리고 끝.
  const released = await operatorTurn(h, h.promptFile, CLAUDE_ID, 'op-6', '이제 일반 세션', { operator_instructions: null });
  assert.match(released.instruction, /\[AWB operator 지침 해제\]\n이 세션은 더 이상 AWB operator 가 아니다/);
  assert.equal(released.note.payload.kind, 'released');
  const after = await operatorTurn(h, h.promptFile, CLAUDE_ID, 'op-7', '끝', { operator_instructions: null });
  assert.ok(!after.instruction.includes('[AWB operator 지침'));
});

test('a session already running when it becomes an operator gets the full instructions at the start of its next turn', async (t) => {
  const h = await operatorHarness(t);
  await h.runner.handle(request('open', { request_id: 'plain-open', session_id: CLAUDE_ID, cwd: h.cwd, operator_instructions: null, config_defaults: { __claude_artifacts: 'off' } }));
  assert.equal('_meta' in JSON.parse(await readFile(h.sessionFile, 'utf8')), false, 'an ordinary session without artifacts gets no system prompt from AWB');
  const before = await operatorTurn(h, h.promptFile, CLAUDE_ID, 'pre-1', '평범한 일', { operator_instructions: null });
  assert.ok(!before.instruction.includes('[AWB operator 지침'), 'nothing to release either — it never was an operator');

  // slash command 는 감싸지 않는다 — 지침도 붙이지 않고, 받은 것으로 치지도 않는다.
  const slash = h.runner.handle(request('prompt', { session_id: CLAUDE_ID, turn_id: 'pre-slash', text: '/status', operator_instructions: OPERATOR_V1 }));
  await waitFor(() => h.server.events(CLAUDE_ID).some((e) => e.turn_id === 'pre-slash' && e.type === 'permission_request'), 'slash captured');
  assert.deepEqual(JSON.parse(await readFile(h.promptFile, 'utf8')).prompt, [{ type: 'text', text: '/status' }]);
  const asked = h.server.events(CLAUDE_ID).find((e) => e.turn_id === 'pre-slash' && e.type === 'permission_request');
  await h.runner.handle(request('permission', { session_id: CLAUDE_ID, permission_request_id: asked.payload.request_id, option_id: 'allow-once' }));
  await slash;

  const registered = await operatorTurn(h, h.promptFile, CLAUDE_ID, 'reg-1', '등록 알림', { operator_instructions: OPERATOR_V1 });
  assert.match(registered.instruction, /\[AWB operator 지침 vaaaaaaaaaaaa\]\n이 세션은 AWB operator 로 등록돼 있다/);
  assert.ok(registered.instruction.includes('위임 규칙 v1'), 'the live process had no system prompt, so the full text goes in the turn');
  assert.equal(registered.note.payload.kind, 'initial');
  const next = await operatorTurn(h, h.promptFile, CLAUDE_ID, 'reg-2', '다음', { operator_instructions: OPERATOR_V1 });
  assert.ok(!next.instruction.includes('[AWB operator 지침'));
});

test('a CLI without a system-prompt channel gets the full operator instructions at the start of the process\'s first turn', async (t) => {
  const h = await operatorHarness(t);
  await h.runner.handle({ ...request('open', { request_id: 'codex-op', session_id: null, cwd: h.cwd, operator_instructions: OPERATOR_V1 }), cli: 'codex' });
  const opened = h.server.rpc('codex-op');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sid = opened.result.session_id;
  assert.equal('_meta' in JSON.parse(await readFile(h.sessionFile, 'utf8')), false, 'codex has no channel that reaches a resumed thread');
  const first = await operatorTurn(h, h.promptFile, sid, 'codex-1', '상태', { cli: 'codex', operator_instructions: OPERATOR_V1 });
  assert.match(first.instruction, /\[AWB operator 지침 vaaaaaaaaaaaa\]\n/);
  assert.ok(first.instruction.includes('위임 규칙 v1'));
  assert.equal(first.note.payload.kind, 'initial');
  const second = await operatorTurn(h, h.promptFile, sid, 'codex-2', '계속', { cli: 'codex', operator_instructions: OPERATOR_V1 });
  assert.ok(!second.instruction.includes('[AWB operator 지침'));
});

test('Codex login changes and restarts before a first turn preserve the AWB address across the first rollout', async t => {
  const h = await credentialHarness(t, 'codex_api_key', { api_key: 'fixture' }, 'codex', { FAKE_CODEX_LAZY: '1' });
  const invoke = (op, params) => h.runner.handle(request(op, { cli: 'codex', account_id: 'ws-1', credential_id: 'cred-b', ...params }));
  await invoke('open', { request_id: 'first', cwd: h.cwd, credential_id: 'cred-a' });
  const sid = h.server.rpc('first').result.session_id;
  const address = { session_id: sid, cwd: h.cwd };
  assert.equal(await h.store.findSessionFile('codex', sid), null);
  await invoke('open', { ...address, request_id: 'switch' });
  assert.equal(h.server.rpc('switch').result?.session_id, sid);
  assert.deepEqual(h.fetches.map(f => f.id), ['cred-a', 'cred-b']);
  const intermediate = await h.store.nativeSessionId('codex', sid);
  assert.notEqual(intermediate, sid);
  await invoke('restart', { ...address, config_defaults: { model: 'fake-smart' } });
  const native = await h.store.nativeSessionId('codex', sid);
  assert.notEqual(native, intermediate);
  assert.equal(h.runner._snapshot()[0].session_id, sid);
  await invoke('prompt', { ...address, turn_id: 'first-turn', text: 'first prompt' });
  await waitFor(() => h.server.events(sid).some(e => e.type === 'turn' && e.payload.phase === 'finished'), 'first turn');
  const fresh = new AgentSessionStore({ indexPath: h.store.indexPath, codexHome: h.store.codexHome });
  const path = await fresh.findSessionFile('codex', sid);
  assert.ok(path?.endsWith(native + '.jsonl'));
  assert.deepEqual((await fresh.listSessions('codex')).map(s => s.session_id), [sid]);
  assert.equal((await fresh.readSessionInfo('codex', sid)).session.session_id, sid);
  assert.equal((await fresh.readHistory('codex', sid)).session.session_id, sid);
  await assert.rejects(fresh.readSessionInfo('codex', native), e => e.code === 'not_found');
  await invoke('restart', address);
  assert.equal((await h.captureSession()).sessionId, native, 'the persisted thread is loaded');
  // A missing transcript after any prompt must never produce a blank replacement.
  await invoke('close', address);
  await rm(path);
  await invoke('open', { ...address, request_id: 'deleted' });
  assert.equal(h.server.rpc('deleted').code, 'resume_failed');
  assert.equal(await fresh.nativeSessionId('codex', sid), native);
  await invoke('open', { ...address, session_id: 'unknown', request_id: 'unknown' });
  assert.equal(h.server.rpc('unknown').code, 'resume_failed');
});

test('Codex view_image shows the same single tool and image live and after reload, even without the original file', async t => {
  const h = await credentialHarness(t, 'codex_api_key', { api_key: 'fixture' }, 'codex', { FAKE_CODEX_LAZY: '1' });
  const invoke = (op, params) => h.runner.handle(request(op, { cli: 'codex', account_id: 'ws-1', credential_id: 'cred', ...params }));
  await invoke('open', { request_id: 'image-open', cwd: h.cwd });
  const session_id = h.server.rpc('image-open').result.session_id;
  await invoke('prompt', { session_id, turn_id: 'image-turn', text: 'VIEW_IMAGE_TEST' });
  const live = h.server.events(session_id);
  await invoke('history', { session_id, request_id: 'image-history' });
  const replay = h.server.rpc('image-history').result.events;
  for (const rows of [live, replay]) {
    const views = rows.filter(e => e.type === 'tool_call' && e.payload.tool_call_id === 'call-view');
    assert.equal(views.length, 1);
    const images = rows.filter(e => e.type === 'image');
    assert.equal(images.length, 1);
    assert.equal(images[0].payload.tool_call_id, 'call-view');
    assert.equal(images[0].payload.mime_type, 'image/png');
    assert.ok(!JSON.stringify(rows).includes('iVBORw0K'));
  }
  const image = live.find(e => e.type === 'image');
  assert.equal(image.turn_id, 'image-turn');
  assert.ok(live.indexOf(image) < live.findIndex(e => e.type === 'turn' && e.payload.phase === 'finished'));
  assert.equal(image.payload.image_ref, replay.find(e => e.type === 'image').payload.image_ref);
  assert.ok((await h.runner.readStoredImage('codex', session_id, image.payload.image_ref)).base64.startsWith('iVBOR'));
});

test('Codex async notice appears once between adjacent replies, both live and on reopening', async t => {
  const h = await credentialHarness(t, 'codex_api_key', { api_key: 'fixture' }, 'codex', { FAKE_CODEX_LAZY: '1' });
  const invoke = (op, params) => h.runner.handle(request(op, { cli: 'codex', account_id: 'ws-1', credential_id: 'cred', ...params }));
  await invoke('open', { request_id: 'notice-open', cwd: h.cwd });
  const session_id = h.server.rpc('notice-open').result.session_id;
  await invoke('prompt', { session_id, turn_id: 'notice-turn', text: 'ASYNC_MESSAGE_TEST' });
  const live = h.server.events(session_id);
  await invoke('history', { session_id, request_id: 'notice-refresh' });
  await invoke('close', { session_id });
  await invoke('history', { session_id, request_id: 'notice-reopen' });
  for (const rows of [h.server.rpc('notice-refresh').result.events, h.server.rpc('notice-reopen').result.events, live]) {
    const messages = rows.filter(e => e.type === 'text');
    assert.deepEqual(messages.map(e => e.payload.text), ['Before', 'The build **passed**.', 'After']);
    assert.equal(messages[1].payload.message_id, 'call_notice');
    assert.ok(!rows.some(e => e.payload.tool_call_id === 'call_notice' || e.type === 'elicitation_request'));
  }
});
