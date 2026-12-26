// 기다리는 작업과 재시작 — docs/voice-operator.md "기다리는 작업".
//
// operator 가 맡긴 작업은 받을 세션이 턴 중이면 기다린다(queued). 그 사이에 AWB 서버가 다시 뜨면(배포) 모든 Runtime
// Host 가 잠시 끊긴 것으로 보인다. 예전에는 부팅 직후의 점검이 그 작업을 보내려다 "This Runtime Host is not connected
// right now." 로 실패시키고 끝냈다 — 맡긴 operator 도 사용자도 몰랐다. 실제 앱을 같은 DB 위에 다시 띄우고 가짜 Runtime
// Host 를 붙였다 떼며 고정한다. 보낸 수는 그 Host 의 전달 연결(SSE)로 실제로 들어온 프롬프트를 센다:
//   1. 다시 뜬 서버에 호스트가 없으면 그대로 기다린다. 등록(하트비트)만 되고 전달 연결이 없을 때도 보내지 않는다.
//      호스트가 붙고 도는 턴이 끝나면 한 번만 가고, 결과는 맡긴 operator 에게 돌아온다.
//   2. 앞 서버가 넘기던 중이던 작업은 다시 보내지 않는다 — 돌고 있으면 보낸 것이고, 아니면 "알 수 없음" 으로 알린다.
//      알리기 전에 서버가 멈춘 소식도 다시 뜬 뒤에 알린다.
//   3. 30분 안에 호스트가 돌아오지 않으면 실패로 끝내고 맡긴 operator 에게 "전달 못 함" 으로 보고한다. 처음 보낼 때
//      호스트가 꺼져 있으면 예전처럼 바로 오류다.
//   4. 매니저가 다시 뜨면(업데이트) 끊긴 턴의 재개가 먼저고, 기다리던 작업은 그 턴이 끝난 뒤에 간다. 매니저가 세션을
//      열지 못한 작업도 알린다.
//   5. 보낸 작업의 결과도 사라지지 않는다. 매니저는 턴의 끝을 한 번만 알리고 보고의 줄은 메모리에만 있어서, 서버가 꺼져
//      있는 동안 끝났거나 바쁜 operator 를 기다리던 결과는 다시 뜬 서버가 "결과 못 받음" 으로 알린다. 아직 돌거나 여는
//      중인 턴과 사용자가 멈춘 턴은 알리지 않는다.
//   6. 매니저 재시작에 끊긴 작업은 그 장비의 operator 가 잇고, 이어진 턴의 결과는 맡긴 operator 에게 돌아온다. 잇지
//      않으면 맡긴 operator 가 안다. 옛 매니저가 "오류" 로 알린 끊김(Hermes · OpenCode)도 같다.
//
// 실행: node --test --test-force-exit test/voice-operator-restart.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAgent, createUser, createAccount, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { openSseStream } from './helpers/sse-listener.mjs';
import { AgentSessionPromptProposal } from '../dist/entities/AgentSessionPromptProposal.js';
import { AgentSessionsService } from '../dist/modules/agent-sessions/agent-sessions.service.js';
import { RESUME_FIRST_MS, SESSION_RESUME_PREFIX } from '../dist/modules/voice/interrupted-sessions.js';
import { OPERATOR_TASK_PREFIX } from '../dist/modules/voice/operator-proposal.js';
import { OPERATOR_REPORT_PREFIX } from '../dist/modules/voice/operator-report.js';
import { HOST_WAIT_MS, BOOT_GRACE_MS, OPENING_MS, RESULT_GRACE_MS, OperatorProposalService } from '../dist/modules/voice/operator-proposal.service.js';
import { OperatorReportService } from '../dist/modules/voice/operator-report.service.js';

const SETTLE_MS = 250;
const MINUTE = 60_000;
const OFFLINE = 'This Runtime Host is not connected right now.';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body, text };
}

async function waitFor(predicate, label, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(15);
  }
  throw new Error(`timeout waiting for ${label}`);
}

/** AWB 서버 하나. `restart()` 는 같은 DB 위에 새로 띄운다 — 운영의 배포처럼 어느 호스트도 아직 붙어 있지 않다. */
async function startServer() {
  const { app, port, modules } = await bootApp({ port: 0 });
  const base = `http://localhost:${port}`;
  const ds = app.get(modules.getDataSourceToken());
  const proposals = app.get(OperatorProposalService);
  proposals.hostSettleMs = SETTLE_MS;
  // 서버가 매니저에게 내보낸 모든 프롬프트 — 전달 연결이 없을 때 허공으로 나간 것까지.
  const emitted = [];
  const onRequest = (payload) => { if (payload.op === 'prompt') emitted.push(payload); };
  modules.activityEvents.on('agent_session_request', onRequest);
  const server = {
    app, port, base, modules, ds, proposals, emitted,
    reports: app.get(OperatorReportService),
    sessions: app.get(AgentSessionsService),
    headers: {},
    row: (id) => ds.getRepository('AgentSessionPromptProposal').findOne({ where: { id } }),
    close: async () => {
      modules.activityEvents.removeListener('agent_session_request', onRequest);
      await closeTestApp(app);
    },
    /** 로그인한 사용자. 토큰은 서버마다 새로 만든다. */
    signIn: (user, account) => {
      server.headers = { Authorization: `Bearer ${app.get(modules.AuthService).createSession(user.id)}`, 'X-Account-Id': account.id, 'Content-Type': 'application/json' };
    },
    cards: async () => (await call(`${base}/api/voice/proposals`, { headers: server.headers })).body.proposals,
    decide: (id, action) => call(`${base}/api/voice/proposals/${id}/${action}`, { method: 'POST', headers: server.headers }),
    registerOperator: async (manager, name, cli, sessionId) => {
      const res = await call(`${base}/api/voice/operators`, {
        method: 'POST', headers: server.headers, body: JSON.stringify({ name, manager_id: manager.id, cli, session_id: sessionId, title: name }),
      });
      assert.equal(res.status, 201, res.text);
      return res.body.operator ?? res.body;
    },
  };
  return server;
}

/** 가짜 Runtime Host — 등록(하트비트)과 전달 연결(SSE)을 따로 붙이고 뗀다. */
class FakeManager {
  constructor(host) {
    this.id = host.id;
    this.name = host.name;
    this.key = runtimeHostKeyForAgent(host.id);
    /** 전달 연결로 실제로 받은 프롬프트. */
    this.received = [];
    /** 여기 있는 operator 세션은 받은 작업 보고의 턴을 스스로 돌려 끝낸다. */
    this.readsReports = new Set();
    this.reading = new Set();
  }

  get headers() { return { 'X-Agent-Key': this.key, 'Content-Type': 'application/json' }; }

  async heartbeat(server, sessions = []) {
    this.server = server;
    const res = await call(`${server.base}/api/agent/instance-heartbeat`, {
      method: 'POST', headers: this.headers,
      body: JSON.stringify({
        instance_id: `inst-${this.id}`, agent_id: this.id, host_id: this.id, mode: 'manager', hostname: this.name, plugin_version: 'test',
        cli: 'claude', cli_adapters: ['claude', 'codex', 'hermes'], acp_session_clis: ['claude', 'codex', 'hermes'], pid: 4242, started_at: new Date().toISOString(),
        agent_sessions: sessions,
      }),
    });
    assert.ok(res.status < 300, res.text);
  }

  async connect(server) {
    this.server = server;
    this.stream = await openSseStream(server.port, this.key, {
      onFrame: ({ event, data }) => {
        const request = data?.payload;
        if (event !== 'agent_session_request' || request?.op !== 'prompt') return;
        this.received.push(request);
        if (!this.readsReports.has(request.session_id) || !request.text.startsWith(OPERATOR_REPORT_PREFIX)) return;
        this.reading.add(request.turn_id);
        void this.run(request.cli, request.session_id, request.turn_id, '알겠어요.').finally(() => this.reading.delete(request.turn_id));
      },
    });
    await waitFor(() => server.sessions.hostReachable(this.id), 'the server to see the delivery stream');
  }

  async disconnect() {
    this.stream.close();
    await waitFor(() => !this.server.sessions.hostReachable(this.id), 'the server to see the stream end');
  }

  prompts(sessionId) { return this.received.filter((r) => r.session_id === sessionId); }

  relay(cli, sessionId, events, state) {
    return call(`${this.server.base}/api/agent/sessions/${this.id}/${cli}/${sessionId}/events`, {
      method: 'POST', headers: this.headers, body: JSON.stringify({ manager_id: this.id, events, ...(state ? { state } : {}) }),
    });
  }

  start(cli, sessionId, turnId) {
    return this.relay(cli, sessionId, [{ type: 'turn', payload: { phase: 'started' }, turn_id: turnId }], { status: 'busy', reason: 'turn_started' });
  }

  finish(cli, sessionId, turnId, text = '끝났어요.') {
    return this.relay(cli, sessionId, [
      { type: 'text', payload: { text }, turn_id: turnId },
      { type: 'turn', payload: { phase: 'finished', stop_reason: 'end_turn' }, turn_id: turnId },
    ], { status: 'ready', reason: 'turn_finished' });
  }

  async run(cli, sessionId, turnId, text) {
    await this.start(cli, sessionId, turnId);
    await this.finish(cli, sessionId, turnId, text);
  }

  /** operator 가 밀린 보고를 모두 읽고 한가해질 때까지 기다린다. */
  async reportsRead() {
    for (let quiet = 0; quiet < 4;) {
      await sleep(30);
      quiet = this.reading.size ? 0 : quiet + 1;
    }
  }

  /** 사용자가 화면에서 이 세션에 시킨 턴 — 시작해 두고 끝내지 않는다. */
  async userTurn(cli, sessionId, text) {
    const res = await call(`${this.server.base}/api/agent-sessions/hosts/${this.id}/${cli}/sessions/${sessionId}/prompt`, {
      method: 'POST', headers: this.server.headers, body: JSON.stringify({ text }),
    });
    assert.equal(res.status, 202, res.text);
    await this.start(cli, sessionId, res.body.turn_id);
    await sleep(50);
    return res.body.turn_id;
  }

  mcp(sessionId) {
    return new McpClient({
      baseUrl: this.server.base, apiKey: this.key, clientInfo: { name: 'claude-agent-acp', version: 'test' },
      extraHeaders: { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': sessionId },
    });
  }
}

/** 사용자가 operator 에게 시킨 일 하나를 그 턴에서 보낸다(`send_session_message`). */
async function delegate(manager, target, content) {
  await manager.reportsRead();
  const turnId = await manager.userTurn('claude', 'op-1', '그 세션에 시켜 줘');
  const sent = await manager.mcp('op-1').callTool('send_session_message', { ...target, content });
  await manager.finish('claude', 'op-1', turnId, '맡겼어요.');
  return sent;
}

const asTask = (text, source = '사용자 요청') => `${OPERATOR_TASK_PREFIX} Jarvis — ${source}\n${text}`;

test('a task waiting for a busy session survives server restarts and reaches it exactly once', async (t) => {
  let server = await startServer();
  t.after(() => server.close());
  const { getDataSourceToken } = server.modules;
  const account = await createAccount(server.app, getDataSourceToken, 'restart-queued');
  const admin = await createUser(server.app, getDataSourceToken, { name: 'admin', role: 'admin' });
  const host = await createAgent(server.app, getDataSourceToken, account.id, { name: 'rolf', type: 'manager' });
  server.signIn(admin, account);
  const rolf = new FakeManager(host);
  await rolf.heartbeat(server);
  await rolf.connect(server);
  t.after(() => rolf.stream.close());
  await server.registerOperator(rolf, 'Jarvis', 'claude', 'op-1');
  rolf.readsReports.add('op-1');

  // 세션이 사용자가 시킨 일을 하는 중에, 사용자가 operator 를 통해 다음 일을 맡겼다.
  const target = { manager_id: rolf.id, cli: 'codex', session_id: 'sess-work' };
  const running = await rolf.userTurn('codex', 'sess-work', '빌드 고쳐 줘');
  const sent = await delegate(rolf, target, '끝나면 전체 테스트를 돌려 줘');
  assert.equal(sent.status, 'queued', JSON.stringify(sent));
  const id = sent.delegation_id;
  assert.equal(rolf.prompts('sess-work').length, 1, 'only the user\'s own prompt so far');

  const redeploy = async () => {
    rolf.stream.close();
    await server.close();
    server = await startServer();
    server.signIn(admin, account);
  };
  const card = async () => (await server.cards()).find((p) => p.id === id);

  // 1. 부팅 직후의 점검은 어느 호스트도 붙기 전에 돈다 — 작업은 그대로 기다린다.
  await redeploy();
  const waiting = await waitFor(async () => { const row = await server.row(id); return row.host_missing_since && row; }, 'the start-up sweep to look at the task');
  assert.deepEqual([waiting.status, waiting.error, waiting.delivered_turn_id], ['queued', null, null], 'the restart does not fail a waiting task');
  assert.deepEqual([(await card()).status, (await card()).waiting_for_host], ['queued', true], 'the user can see what it waits for');

  // 2. 등록만 된 호스트 — 전달 연결이 없으면 보낸 것이 그냥 사라진다. 아직 보내지 않는다(그 세션은 이제 한가하다고 알려 왔다).
  await rolf.heartbeat(server, [{ cli: 'codex', session_id: 'sess-work', status: 'ready' }]);
  await server.proposals.sweep();
  assert.equal((await server.row(id)).status, 'queued');
  assert.equal(server.emitted.length, 0, 'nothing is sent to a manager that cannot receive it');

  // 3. 서버가 한 번 더 뜬다(배포가 이어졌다) — 기다린 시간은 처음 끊긴 때부터 센다.
  await redeploy();
  await server.proposals.sweep();
  assert.equal(new Date((await server.row(id)).host_missing_since).getTime(), new Date(waiting.host_missing_since).getTime(), 'the wait does not start over with every deploy');

  // 4. 전달 연결이 붙었다 — 붙는 순간에는 보내지 않고, 그 세션의 턴이 아직 돌면 끼어들지도 않는다(다시 뜬 서버는 그것을
  //    하트비트로만 안다).
  const sessions = [{ cli: 'codex', session_id: 'sess-work', status: 'busy', turn_id: running }, { cli: 'claude', session_id: 'op-1', status: 'ready' }];
  await rolf.heartbeat(server, sessions);
  await rolf.connect(server);
  await server.proposals.sweep();
  assert.equal((await card()).waiting_for_host, true, 'a stream that just opened has to hold first');
  await sleep(SETTLE_MS + 50);
  await server.proposals.sweep();
  assert.deepEqual([(await card()).status, (await card()).waiting_for_host], ['queued', false], 'the host is back; now it waits for the turn');
  assert.equal(server.emitted.length, 0, 'not pushed into the running turn');

  // 5. 그 턴이 끝나면 한 번 간다. 점검이 겹쳐 돌고 그 세션의 소식이 더 와도 두 번 가지 않는다.
  await rolf.finish('codex', 'sess-work', running, '빌드를 고쳤어요.');
  await Promise.all([server.proposals.sweep(), server.proposals.sweep(), rolf.relay('codex', 'sess-work', [], { status: 'ready', reason: 'state' })]);
  const delivered = await waitFor(() => rolf.prompts('sess-work')[1], 'the waiting task to reach the session');
  assert.equal(delivered.text, asTask('끝나면 전체 테스트를 돌려 줘'));
  assert.equal(delivered.account_id, account.id);
  assert.equal(delivered.driver_user_id, admin.id);
  const done = await waitFor(async () => { const row = await server.row(id); return row.status === 'sent' && row; }, 'the record of the delivery');
  assert.equal(done.delivered_turn_id, delivered.turn_id);
  await server.proposals.sweep();
  await rolf.start('codex', 'sess-work', delivered.turn_id);
  await rolf.finish('codex', 'sess-work', delivered.turn_id, '테스트가 모두 통과했어요.');
  await server.proposals.sweep();

  // 6. 결과는 맡긴 operator 에게 돌아온다.
  const result = await waitFor(() => rolf.prompts('op-1').find((r) => r.text.includes('테스트가 모두 통과했어요.')), 'the result to come back to the operator');
  assert.ok(result.text.includes('네가 시킨 작업(Jarvis, 사용자 요청): "끝나면 전체 테스트를 돌려 줘"'), result.text);
  assert.equal(rolf.prompts('sess-work').length, 2, 'sent exactly once');
  assert.equal(server.emitted.filter((r) => r.session_id === 'sess-work').length, 1);
  assert.deepEqual(await server.cards(), [], 'nothing left to decide');
});

test('a restarted server settles what the previous one left half done, and never sends that twice', async (t) => {
  let server = await startServer();
  t.after(() => server.close());
  const { getDataSourceToken } = server.modules;
  const account = await createAccount(server.app, getDataSourceToken, 'restart-half-done');
  const admin = await createUser(server.app, getDataSourceToken, { name: 'admin', role: 'admin' });
  const rolfHost = await createAgent(server.app, getDataSourceToken, account.id, { name: 'rolf', type: 'manager' });
  const goneHost = await createAgent(server.app, getDataSourceToken, account.id, { name: 'ralf', type: 'manager' });
  server.signIn(admin, account);
  await server.ds.getRepository('Account').update({ id: account.id }, { owner_user_id: admin.id });
  const rolf = new FakeManager(rolfHost);
  await rolf.heartbeat(server);
  const operator = await server.registerOperator(rolf, 'Jarvis', 'claude', 'op-1');

  // 앞 서버가 멈춘 순간의 행들.
  const repo = server.ds.getRepository('AgentSessionPromptProposal');
  const leave = (sessionId, extra = {}) => repo.save(repo.create({
    account_id: account.id, user_id: admin.id, operator_id: operator.id, operator_name: 'Jarvis', origin: 'user', manager_id: rolf.id, cli: 'codex',
    session_id: sessionId, target_title: sessionId, text: `${sessionId} 일을 해 줘`, reason: '', status: 'queued', decided_by: admin.id, decided_via: 'direct',
    decided_at: new Date(Date.now() - 60 * MINUTE), ...extra,
  }));
  const arrived = await leave('sess-arrived', { delivered_turn_id: 'turn-arrived' }); // 내보낸 직후에 멈췄고, 세션은 받았다
  const lost = await leave('sess-lost', { delivered_turn_id: 'turn-lost' }); // 받았는지 알 수 없다
  const untold = await leave('sess-untold', { status: 'failed', error: 'The Runtime Host did not reconnect within 30 minutes.', notice_due: true });
  const overdue = await leave('sess-overdue', { manager_id: goneHost.id, host_missing_since: new Date(Date.now() - 45 * MINUTE) });
  await server.close();
  server = await startServer();
  server.signIn(admin, account);
  const status = async (row) => (await server.row(row.id)).status;

  // 1. 호스트가 붙기 전 — 아무것도 정하지 않고 아무것도 보내지 않는다. 서버가 꺼져 있던 동안 한도가 지난 것도 잠시 더 기다린다.
  await server.proposals.sweep();
  assert.deepEqual(await Promise.all([arrived, lost, overdue].map(status)), ['queued', 'queued', 'queued']);
  assert.equal((await server.row(untold.id)).notice_due, true, 'not told yet — the operator\'s host is away too');
  assert.equal(server.emitted.length, 0);
  assert.equal((await server.decide(lost.id, 'dismiss')).body.error, 'proposal_closed', 'a task that may already be out cannot be taken back');

  // 2. 호스트가 붙었다 — 그 턴이 돌고 있으면 보낸 것이다. 보이지 않는 것은 세션을 아직 여는 중일 수 있어 기다린다.
  await rolf.heartbeat(server, [{ cli: 'codex', session_id: 'sess-arrived', status: 'busy', turn_id: 'turn-arrived' }, { cli: 'claude', session_id: 'op-1', status: 'ready' }]);
  await rolf.connect(server);
  t.after(() => rolf.stream.close());
  rolf.readsReports.add('op-1');
  await sleep(SETTLE_MS + 50);
  await server.proposals.sweep();
  await server.reports.sweep();
  assert.deepEqual([await status(arrived), (await server.row(arrived.id)).delivered_turn_id], ['sent', 'turn-arrived']);
  assert.equal(await status(lost), 'queued', 'its session may still be opening');

  // 3. 한도가 이미 지난 작업 — 서버가 뜨고 2분이 지나도 호스트가 없으면 그때 실패로 끝낸다.
  await server.proposals.sweep(Date.now() + BOOT_GRACE_MS - 30_000);
  assert.equal(await status(overdue), 'queued');
  await server.proposals.sweep(Date.now() + BOOT_GRACE_MS + 1_000);
  assert.deepEqual([await status(overdue), (await server.row(overdue.id)).error], ['failed', 'The Runtime Host did not reconnect within 30 minutes.']);

  // 4. 여는 데 걸릴 시간이 지나도 그 턴이 없으면 알 수 없는 것으로 끝낸다. 다시 보내지 않는다.
  assert.equal(await status(lost), 'queued');
  await server.proposals.sweep(Date.now() + OPENING_MS + 1_000);
  await server.reports.sweep();
  const unknown = await server.row(lost.id);
  assert.equal(unknown.status, 'failed');
  assert.match(unknown.error, /cannot tell whether the session received it\. Check the session before sending it again\./);
  assert.equal(rolf.received.filter((r) => r.cli === 'codex').length, 0, 'neither was sent again');

  // 5. 세 소식 모두 맡긴 operator 에게 간다 — 멈춘 서버가 알리지 못한 것까지. 알린 뒤에는 다시 알리지 않는다.
  const told = () => rolf.prompts('op-1').map((r) => r.text).join('\n');
  await waitFor(async () => { await server.reports.sweep(); return ['sess-lost', 'sess-untold', 'sess-overdue'].every((id) => told().includes(`${id} 일을 해 줘`)); }, 'all three failures to be told');
  assert.ok(told().includes('전달 못 함'), told());
  await waitFor(async () => (await Promise.all([untold, lost, overdue].map((row) => server.row(row.id)))).every((row) => !row.notice_due), 'the notices to be cleared');
  await rolf.reportsRead();
  const before = rolf.prompts('op-1').length;
  await server.proposals.sweep();
  await server.reports.sweep();
  await sleep(100);
  assert.equal(rolf.prompts('op-1').length, before, 'told once');
});

test('a waiting task whose host stays away fails after 30 minutes and the operator that sent it is told', async (t) => {
  const server = await startServer();
  t.after(() => server.close());
  const { getDataSourceToken } = server.modules;
  const account = await createAccount(server.app, getDataSourceToken, 'host-away');
  const admin = await createUser(server.app, getDataSourceToken, { name: 'admin', role: 'admin' });
  server.signIn(admin, account);
  await server.ds.getRepository('Account').update({ id: account.id }, { owner_user_id: admin.id });
  const rolf = new FakeManager(await createAgent(server.app, getDataSourceToken, account.id, { name: 'rolf', type: 'manager' }));
  const ralf = new FakeManager(await createAgent(server.app, getDataSourceToken, account.id, { name: 'ralf', type: 'manager' }));
  t.after(() => { rolf.stream?.close(); ralf.stream?.close(); });
  await rolf.heartbeat(server);
  await rolf.connect(server);
  await server.registerOperator(rolf, 'Jarvis', 'claude', 'op-1');
  rolf.readsReports.add('op-1');
  const target = { manager_id: ralf.id, cli: 'codex', session_id: 'sess-far' };

  // 1. 처음 보낼 때 호스트가 없으면 기다리지 않고 그 자리에서 오류다 — 등록만 되고 전달 연결이 없을 때도. 따로 알리지 않는다.
  await ralf.heartbeat(server);
  await ralf.connect(server);
  await ralf.run('codex', 'sess-far', await ralf.userTurn('codex', 'sess-far', '레벨을 열어 줘'), '열었어요.');
  await ralf.disconnect();
  await rolf.reportsRead();
  const held = await rolf.userTurn('claude', 'op-1', '랄프 세션에 시켜 줘');
  const refused = await rolf.mcp('op-1').callTool('send_session_message', { ...target, content: '라이트를 구워 줘' });
  assert.equal(refused.error?.code, 'host_unreachable', JSON.stringify(refused));
  assert.deepEqual(await server.cards(), [], 'nothing is left waiting behind an answered error');
  const proposed = await rolf.mcp('op-1').callTool('propose_session_prompt', { ...target, text: '라이트를 구워 줘' });
  const offline = await server.decide(proposed.proposal.id, 'send');
  assert.deepEqual([offline.body.proposal.status, offline.body.proposal.error], ['failed', OFFLINE], 'the person who pressed Send sees it at once');
  assert.equal((await server.row(proposed.proposal.id)).notice_due, false);
  await rolf.finish('claude', 'op-1', held, '랄프가 꺼져 있어요.');

  // 2. 호스트가 돌아왔고, 세션이 턴 중이라 두 작업이 기다린다. 그러다 호스트가 끊긴다.
  await ralf.connect(server);
  const running = await ralf.userTurn('codex', 'sess-far', '메시를 정리해 줘');
  const first = await delegate(rolf, target, '끝나면 라이트를 구워 줘');
  assert.equal(first.status, 'queued', JSON.stringify(first));
  const second = await server.decide(proposed.proposal.id, 'send');
  assert.equal(second.body.proposal.status, 'queued', second.text);
  const third = await delegate(rolf, target, '그다음 패키징해 줘');
  await ralf.disconnect();
  await server.proposals.sweep();
  const cards = await server.cards();
  assert.deepEqual(cards.map((p) => [p.id, p.status, p.waiting_for_host]),
    [[proposed.proposal.id, 'queued', true], [first.delegation_id, 'queued', true], [third.delegation_id, 'queued', true]].sort((a, b) => cards.findIndex((p) => p.id === a[0]) - cards.findIndex((p) => p.id === b[0])),
    'every task for that session shows what it waits for');

  // 3. 기다리는 동안 거두면 나중에도 가지 않는다.
  assert.equal((await server.decide(third.delegation_id, 'dismiss')).body.proposal.status, 'dismissed');

  // 4. 한도까지는 기다리고, 넘기면 함께 실패한다 — 맡긴 operator 가 작업 보고로 안다.
  await server.proposals.sweep(Date.now() + HOST_WAIT_MS - MINUTE);
  assert.equal((await server.row(first.delegation_id)).status, 'queued');
  await server.proposals.sweep(Date.now() + HOST_WAIT_MS + MINUTE);
  for (const id of [first.delegation_id, proposed.proposal.id]) {
    const row = await server.row(id);
    assert.deepEqual([row.status, row.error], ['failed', 'The Runtime Host did not reconnect within 30 minutes.']);
  }
  const report = await waitFor(() => rolf.prompts('op-1').find((r) => r.text.includes('"끝나면 라이트를 구워 줘"')), 'the operator to be told');
  assert.match(report.text, /^\[AWB 작업 보고\]/);
  assert.ok(report.text.includes(`전달 못 함 — ${ralf.name} / Codex`), report.text);
  assert.ok(report.text.includes('네가 시킨 작업(Jarvis, 사용자 요청): "끝나면 라이트를 구워 줘"'), report.text);
  assert.ok(report.text.includes('The Runtime Host did not reconnect within 30 minutes.'), report.text);
  assert.ok(report.text.includes(`withdraw_session_prompt_proposal(proposal_id="${first.delegation_id}")`), report.text);
  await waitFor(() => rolf.prompts('op-1').some((r) => r.text.includes('네가 시킨 작업(Jarvis, 사용자 승인): "라이트를 구워 줘"')), 'the approved one to be told as well');
  await waitFor(async () => !(await server.row(first.delegation_id)).notice_due, 'the notice to be cleared');

  // 5. operator 는 거두고 다시 맡길 수 있고, 화면의 Retry 도 남는다. 끊긴 채 누른 Retry 는 바로 실패를 보여 준다.
  const withdrawn = await rolf.mcp('op-1').callTool('withdraw_session_prompt_proposal', { proposal_id: first.delegation_id });
  assert.equal(withdrawn.proposal?.status, 'withdrawn', JSON.stringify(withdrawn));
  assert.deepEqual((await server.decide(proposed.proposal.id, 'send')).body.proposal.error, OFFLINE);
  const farPrompts = ralf.prompts('sess-far').length;
  await ralf.connect(server);
  await ralf.finish('codex', 'sess-far', running, '정리했어요.');
  await sleep(SETTLE_MS + 50);
  await server.proposals.sweep();
  assert.equal(ralf.prompts('sess-far').length, farPrompts, 'nothing that failed or was taken back goes out by itself');
  const retried = await server.decide(proposed.proposal.id, 'send');
  assert.equal(retried.body.proposal.status, 'sent', retried.text);
  assert.deepEqual((await waitFor(() => ralf.prompts('sess-far')[farPrompts], 'the retried task')).text, asTask('라이트를 구워 줘', '사용자 승인'));
  await sleep(100);
  assert.equal(ralf.prompts('sess-far').length, farPrompts + 1);
});

test('after a manager restart the cut-off turn is continued first, then the waiting tasks go one by one', async (t) => {
  const server = await startServer();
  t.after(() => server.close());
  const { getDataSourceToken } = server.modules;
  const account = await createAccount(server.app, getDataSourceToken, 'manager-restart');
  const admin = await createUser(server.app, getDataSourceToken, { name: 'admin', role: 'admin' });
  server.signIn(admin, account);
  await server.ds.getRepository('Account').update({ id: account.id }, { owner_user_id: admin.id });
  const rolf = new FakeManager(await createAgent(server.app, getDataSourceToken, account.id, { name: 'rolf', type: 'manager' }));
  t.after(() => rolf.stream?.close());
  await rolf.heartbeat(server);
  await rolf.connect(server);
  await sleep(SETTLE_MS + 50);
  await server.registerOperator(rolf, 'Jarvis', 'claude', 'op-1'); // 끊긴 세션의 보고를 받으면 그 턴에서 재개한다
  const target = { manager_id: rolf.id, cli: 'codex', session_id: 'sess-work' };
  const building = await rolf.userTurn('codex', 'sess-work', '빌드 고쳐 줘');
  const first = await delegate(rolf, target, '끝나면 테스트를 돌려 줘');
  const second = await delegate(rolf, target, '그다음 커밋해 줘');
  assert.deepEqual([first.status, second.status], ['queued', 'queued']);
  const toWork = () => rolf.prompts('sess-work').map((r) => r.text);

  // 1. 매니저가 업데이트하며 내려간다 — 전달 연결을 먼저 닫고, 도는 턴을 `cancelled` 로 끝내고, 세션을 정리한다. 서버가 끊긴 것을
  //    아직 모르면 턴이 그냥 끝난 것처럼 보이지만, 그 연결로는 아무것도 보내지 않는다.
  server.proposals.hostSettleMs = 1_000;
  await rolf.relay('codex', 'sess-work', [{ type: 'turn', payload: { phase: 'finished', stop_reason: 'cancelled' }, turn_id: building }], { status: 'ready', reason: 'turn_finished' });
  await sleep(50);
  await server.proposals.sweep();
  assert.equal(toWork().length, 1, 'a cut-off turn does not start the next task');
  await rolf.relay('codex', 'sess-work', [{ type: 'system', payload: { text: 'Agent process stopped (self_update_restart).' } }], { status: 'idle', reason: 'self_update_restart' });
  await sleep(50);
  assert.equal(toWork().length, 1, 'not sent into a manager that is going away');
  await rolf.disconnect();
  server.proposals.hostSettleMs = SETTLE_MS;
  await server.proposals.sweep();
  assert.equal((await server.row(first.delegation_id)).status, 'queued');

  // 2. 새 매니저가 붙어 끊긴 턴을 알린다 — 기다리던 작업보다 하던 일을 잇는 것이 먼저다.
  await rolf.heartbeat(server);
  await rolf.connect(server);
  const handed = await call(`${server.base}/api/agent-manager/restart-resume`, {
    method: 'POST', headers: rolf.headers,
    body: JSON.stringify({
      host_id: rolf.id, version: 1, reason: 'self_update_restart', from_version: '1.7.1', to_version: '1.7.2', saved_at: new Date().toISOString(), tickets: [],
      sessions: [{ cli: 'codex', session_id: 'sess-work', cwd: '/srv/work', title: 'Fix build', state: 'turn', turn_started_at: new Date(Date.now() - 5 * MINUTE).toISOString() }],
    }),
  });
  assert.equal(handed.status, 200, handed.text);
  const interrupted = await waitFor(() => rolf.prompts('op-1').find((r) => r.text.includes('중단됨')), 'the interruption to be reported');
  await rolf.start('claude', 'op-1', interrupted.turn_id);
  await sleep(SETTLE_MS + 50);
  await server.proposals.sweep();
  assert.equal(toWork().length, 1, 'the waiting task does not overtake the cut-off turn');
  // 그 사이에 사용자가 새로 승인한 작업도 먼저 기다리던 것을 앞지르지 않는다.
  const later = await rolf.mcp('op-1').callTool('propose_session_prompt', { ...target, text: '마지막으로 요약해 줘' });
  assert.equal((await server.decide(later.proposal.id, 'send')).body.proposal.status, 'queued');
  assert.equal(toWork().length, 1, 'the newer task lines up behind the older ones');
  const resumed = await rolf.mcp('op-1').callTool('resume_interrupted_session', target);
  assert.equal(resumed.resumed, true, JSON.stringify(resumed));
  await rolf.finish('claude', 'op-1', interrupted.turn_id, '이어서 하게 했어요.');
  rolf.readsReports.add('op-1');
  await waitFor(() => toWork()[1]?.startsWith(SESSION_RESUME_PREFIX), 'the session to be continued');
  await rolf.start('codex', 'sess-work', resumed.turn_id);
  await server.proposals.sweep();
  assert.equal(toWork().length, 2, 'the continued turn is running');

  // 3. 그 턴이 끝나면 기다리던 것이 차례대로 하나씩 간다.
  await rolf.finish('codex', 'sess-work', resumed.turn_id, '빌드를 고쳤어요.');
  await waitFor(() => toWork()[2], 'the first waiting task');
  await sleep(100);
  await server.proposals.sweep();
  assert.deepEqual(toWork().slice(2), [asTask('끝나면 테스트를 돌려 줘')], 'one at a time');
  await rolf.run('codex', 'sess-work', rolf.prompts('sess-work')[2].turn_id, '통과했어요.');
  await waitFor(() => toWork()[3], 'the second waiting task');
  await rolf.run('codex', 'sess-work', rolf.prompts('sess-work')[3].turn_id, '커밋했어요.');
  await waitFor(() => toWork()[4], 'the task approved last');
  assert.deepEqual(toWork().slice(2), [asTask('끝나면 테스트를 돌려 줘'), asTask('그다음 커밋해 줘'), asTask('마지막으로 요약해 줘', '사용자 승인')], 'each exactly once, in order');

  // 4. 돌았던 턴에서 뒤늦게 난 오류는 "전달 못 함" 이 아니다. 매니저가 세션을 열지 못한 작업은 이유와 함께 알린다.
  const ran = rolf.prompts('sess-work')[4];
  await rolf.start('codex', 'sess-work', ran.turn_id);
  await rolf.relay('codex', 'sess-work', [{ type: 'error', payload: { message: 'late failure' }, turn_id: ran.turn_id }], { status: 'error', last_error: 'late failure', reason: 'prompt_failed', turn_id: ran.turn_id });
  await sleep(100);
  assert.equal((await server.row(later.proposal.id)).status, 'sent', 'its turn did run');
  await rolf.finish('codex', 'sess-work', ran.turn_id, '요약했어요.');
  const broken = await delegate(rolf, target, '배포 노트를 써 줘');
  assert.equal(broken.status, 'submitted', JSON.stringify(broken));
  const refused = await waitFor(() => rolf.prompts('sess-work')[5], 'the task the manager cannot start');
  await rolf.relay('codex', 'sess-work', [{ type: 'error', payload: { message: 'no such folder' }, turn_id: refused.turn_id }],
    { status: 'error', last_error: 'The working folder /srv/work does not exist.', reason: 'prompt_failed', turn_id: refused.turn_id });
  const failed = await waitFor(async () => { const row = await server.row(broken.delegation_id); return row.status === 'failed' && row; }, 'the refused task to be marked');
  assert.equal(failed.error, 'The working folder /srv/work does not exist.');
  const told = await waitFor(() => rolf.prompts('op-1').find((r) => r.text.includes('"배포 노트를 써 줘"')), 'the refusal to be told');
  assert.ok(told.text.includes('전달 못 함') && told.text.includes('The working folder /srv/work does not exist.'), told.text);
  assert.equal(rolf.prompts('sess-work').length, 6, 'and it is not sent again');

  // 5. 내보낸 직후 DB 에 적지 못했다 — 보낸 쪽에 오류로 답하면 같은 일을 다시 보낸다. 보냈다고 답하고, 다음 점검이 다시 적는다.
  const repo = server.ds.getRepository(AgentSessionPromptProposal);
  const update = repo.update;
  let dropped = 0;
  repo.update = function (criteria, patch) {
    if (patch.status === 'sent' && !dropped++) return Promise.reject(new Error('Connection terminated unexpectedly'));
    return update.call(this, criteria, patch);
  };
  t.after(() => { repo.update = update; });
  await rolf.relay('codex', 'sess-work', [], { status: 'ready', reason: 'state' }); // 세션은 다시 열려 있다
  const unrecorded = await delegate(rolf, target, '용량을 확인해 줘');
  assert.deepEqual([dropped, unrecorded.status, !!unrecorded.turn_id], [1, 'submitted', true], JSON.stringify(unrecorded));
  assert.equal((await server.row(unrecorded.delegation_id)).status, 'queued');
  await server.proposals.sweep();
  assert.deepEqual([(await server.row(unrecorded.delegation_id)).status, (await server.row(unrecorded.delegation_id)).delivered_turn_id], ['sent', unrecorded.turn_id]);
  assert.equal(rolf.prompts('sess-work').filter((r) => r.text.endsWith('용량을 확인해 줘')).length, 1, 'sent once');

  // 6. 넘기기 전에 난 DB 오류도 같다 — 행은 남아 있으므로 기다린다고 답하고, 다음 점검이 한 번만 보낸다.
  await rolf.run('codex', 'sess-work', unrecorded.turn_id, '넉넉해요.');
  let refusedClaim = 0;
  repo.update = function (criteria, patch) {
    if (patch.result_due === true && !refusedClaim++) return Promise.reject(new Error('Connection terminated unexpectedly'));
    return update.call(this, criteria, patch);
  };
  const waiting = await delegate(rolf, target, '로그를 지워 줘');
  assert.deepEqual([refusedClaim, waiting.status], [1, 'queued'], JSON.stringify(waiting));
  const arrived = () => rolf.prompts('sess-work').filter((r) => r.text.endsWith('로그를 지워 줘')).length;
  assert.equal(arrived(), 0);
  await server.proposals.sweep();
  await waitFor(arrived, 'the task to go out after all');
  await server.proposals.sweep();
  await sleep(100);
  assert.deepEqual([(await server.row(waiting.delegation_id)).status, arrived()], ['sent', 1], 'sent once');
});

test('the result of a task comes back to the operator even when AWB or the manager restarted meanwhile', async (t) => {
  let server = await startServer();
  t.after(() => server.close());
  const { getDataSourceToken } = server.modules;
  const account = await createAccount(server.app, getDataSourceToken, 'lost-results');
  const admin = await createUser(server.app, getDataSourceToken, { name: 'admin', role: 'admin' });
  server.signIn(admin, account);
  await server.ds.getRepository('Account').update({ id: account.id }, { owner_user_id: admin.id });
  const rolf = new FakeManager(await createAgent(server.app, getDataSourceToken, account.id, { name: 'rolf', type: 'manager' }));
  t.after(() => rolf.stream?.close());
  await rolf.heartbeat(server);
  await rolf.connect(server);
  await server.registerOperator(rolf, 'Jarvis', 'claude', 'op-1');
  rolf.readsReports.add('op-1');
  /** 맡긴 일을 그 세션이 하고 있다(`opening`: 세션을 아직 여는 중이다). 세션마다 하나씩 맡겨 한 번의 재시작으로 여러 경우를 본다. */
  const assign = async (sessionId, content, { opening = false } = {}) => {
    await rolf.run('codex', sessionId, await rolf.userTurn('codex', sessionId, '준비해 줘'), '준비됐어요.'); // AWB 가 아는, 열려 있는 세션
    const sent = await delegate(rolf, { manager_id: rolf.id, cli: 'codex', session_id: sessionId }, content);
    assert.equal(sent.status, 'submitted', JSON.stringify(sent));
    if (!opening) await rolf.start('codex', sessionId, sent.turn_id);
    return { id: sent.delegation_id, turn: sent.turn_id, session: sessionId, content };
  };
  /** 배포 — 서버가 꺼졌다 뜨고, 호스트가 살아 있는 세션을 알리며 다시 붙는다. */
  const redeploy = async (sessions) => {
    rolf.stream.close();
    await server.close();
    server = await startServer();
    server.signIn(admin, account);
    await rolf.heartbeat(server, sessions);
    await rolf.connect(server);
    await sleep(SETTLE_MS + 50);
  };
  /** 30초 간격의 점검 두 번 — 넘긴 작업의 세션이 다 열렸을 때쯤. */
  const sweeps = async (after = OPENING_MS) => {
    const now = Date.now() + after;
    await server.proposals.sweep(now);
    const early = rolf.prompts('op-1').length;
    await sleep(50);
    assert.equal(rolf.prompts('op-1').length, early, 'one look is not enough to call a result lost');
    await server.proposals.sweep(now + RESULT_GRACE_MS);
    await sleep(100);
    await rolf.reportsRead();
    await server.reports.sweep(); // operator 가 바빠 줄 선 나머지
    await sleep(50);
    await rolf.reportsRead();
  };
  const reportsOf = ({ content }) => rolf.prompts('op-1').map((r) => r.text).filter((text) => text.startsWith(OPERATOR_REPORT_PREFIX) && text.includes(`"${content}"`));
  /** 보고 묶음에서 이 작업의 건만 — 번호 줄부터 다음 건 앞까지. */
  const itemOf = (task) => (reportsOf(task).at(-1) ?? '').split('\n\n').find((part) => part.includes(`"${task.content}"`)) ?? '';
  const due = async (task) => (await server.row(task.id)).result_due;

  // 서버가 내려가기 전 — 세션들이 맡은 일을 하고 있다. 하나는 끝났는데 operator 가 바빠서 그 결과가 줄 서 있고, 하나는 아직 열리는 중이다.
  const missed = await assign('sess-missed', '테스트를 돌려 줘');
  const moved = await assign('sess-moved', '번역을 고쳐 줘');
  const running = await assign('sess-running', '패키징해 줘');
  const queued = await assign('sess-queued', '로그를 정리해 줘');
  const opening = await assign('sess-opening', '문서를 고쳐 줘', { opening: true });
  await rolf.userTurn('claude', 'op-1', '잠깐 다른 얘기');
  await rolf.finish('codex', 'sess-queued', queued.turn, '로그를 정리했어요.');
  await waitFor(() => server.reports.holdsOutcome(queued.id), 'the result to line up behind the busy operator');
  await sweeps();
  for (const task of [missed, moved, running, queued, opening]) assert.equal(reportsOf(task).length, 0, `${task.session}: nothing is lost yet`);

  // 서버가 꺼져 있는 동안 두 턴이 끝났고, 한 세션은 벌써 다른 턴을 돌고 있다. 매니저가 보낸 소식은 받을 곳이 없었다. 매니저는
  // 다 연 세션만 알리므로 열리는 중인 세션은 여기 없다.
  const after = [
    { cli: 'claude', session_id: 'op-1', status: 'ready' }, { cli: 'codex', session_id: 'sess-missed', status: 'ready' },
    { cli: 'codex', session_id: 'sess-moved', status: 'busy', turn_id: 'turn-of-the-user' }, { cli: 'codex', session_id: 'sess-running', status: 'busy', turn_id: running.turn },
  ];
  await redeploy(after);
  await sweeps(0);
  for (const task of [missed, moved, running, queued, opening]) assert.equal(reportsOf(task).length, 0, `${task.session}: it may still be opening`);
  await rolf.run('codex', 'sess-opening', opening.turn, '문서를 고쳤어요.');
  await waitFor(() => itemOf(opening).includes('문서를 고쳤어요.'), 'the task that was still opening to end as usual');
  await rolf.reportsRead();
  await sweeps();

  // 1. 꺼져 있는 동안 끝난 턴 · 다른 턴으로 넘어간 세션 · 줄 서 있다 사라진 결과를 모두 알린다. 어디를 읽어야 하는지도.
  for (const task of [missed, moved, queued]) {
    assert.ok(itemOf(task).includes(`결과 못 받음 — ${rolf.name} / Codex`), `${task.session}: ${itemOf(task)}`);
    assert.ok(itemOf(task).includes(`네가 시킨 작업(Jarvis, 사용자 요청): "${task.content}"`), itemOf(task));
    assert.ok(itemOf(task).includes(`manager_id="${rolf.id}", cli="codex", session_id="${task.session}"`), itemOf(task));
    assert.ok(reportsOf(task)[0].includes('get_session_messages'), reportsOf(task)[0]);
    assert.equal(await due(task), false, task.session);
  }

  // 2. 서버가 다시 떠도 도는 턴은 잃은 것이 아니다 — 끝나면 평소처럼 결과가 온다.
  assert.deepEqual([reportsOf(running).length, await due(running)], [0, true], 'still running');
  await rolf.finish('codex', 'sess-running', running.turn, '패키징했어요.');
  await waitFor(() => itemOf(running).includes('패키징했어요.'), 'the result itself');
  await waitFor(async () => !(await due(running)), 'the task to be settled');

  // 3. 사용자가 멈춘 턴은 그 사람이 안다 — 바로 뒤에 서버가 다시 떠도 찾지 않는다.
  const cancel = (task, before = []) => rolf.relay('codex', task.session,
    [...before, { type: 'turn', payload: { phase: 'finished', stop_reason: 'cancelled' }, turn_id: task.turn }], { status: 'ready', reason: 'turn_finished' });
  const stopped = await assign('sess-stopped', '오래 걸리는 일을 해 줘');
  await cancel(stopped);
  await waitFor(async () => !(await due(stopped)), 'the stopped task to be settled');

  // 4. 한 번만 알린다 — 점검이 더 돌고 서버가 또 떠도.
  await sweeps();
  await redeploy([...after, { cli: 'codex', session_id: 'sess-stopped' }].map((s) => ({ cli: s.cli, session_id: s.session_id, status: 'ready' })));
  await sweeps();
  for (const task of [missed, moved, queued, running, opening]) assert.equal(reportsOf(task).length, 1, `${task.session}: told once`);
  assert.equal(reportsOf(stopped).length, 0, 'the user stopped it');

  // 5. 진행이 없어 매니저가 멈춘 턴은 같은 `cancelled` 로 끝나지만 아무도 모른다.
  const stalled = await assign('sess-stalled', '멎는 일을 해 줘');
  await cancel(stalled, [{ type: 'system', payload: { code: 'turn_stalled', text: 'No progress for 60 min.' }, turn_id: stalled.turn }]);
  await sleep(SETTLE_MS + 50);
  assert.equal(await due(stalled), true, 'nobody knows yet');
  await sweeps();
  assert.ok(itemOf(stalled).includes('결과 못 받음'), itemOf(stalled));

  // 6. 매니저가 아무것도 알리지 못하고 죽었다 — 끊겨 있는 동안은 모르는 일이고, 다시 붙었는데 그 턴이 없으면 알린다.
  const crashed = await assign('sess-crashed', '에셋을 옮겨 줘');
  await rolf.disconnect();
  await sweeps();
  assert.equal(reportsOf(crashed).length, 0, 'the host is away — the turn may still be running');
  await rolf.heartbeat(server, [{ cli: 'claude', session_id: 'op-1', status: 'ready' }]);
  await rolf.connect(server);
  await sleep(SETTLE_MS + 50);
  await sweeps();
  assert.ok(itemOf(crashed).includes('결과 못 받음'), itemOf(crashed));
  for (const task of [missed, moved, queued, running, opening, stopped, stalled, crashed]) {
    assert.equal(rolf.prompts(task.session).filter((r) => r.text === asTask(task.content)).length, 1, `${task.session}: never sent twice`);
  }
});

test('a task cut off by a manager restart is continued as the same task, and its result still reaches the operator that sent it', async (t) => {
  const server = await startServer();
  t.after(() => server.close());
  const { getDataSourceToken } = server.modules;
  const account = await createAccount(server.app, getDataSourceToken, 'cut-off-task');
  const admin = await createUser(server.app, getDataSourceToken, { name: 'admin', role: 'admin' });
  server.signIn(admin, account);
  await server.ds.getRepository('Account').update({ id: account.id }, { owner_user_id: admin.id });
  const rolf = new FakeManager(await createAgent(server.app, getDataSourceToken, account.id, { name: 'rolf', type: 'manager' }));
  const ralf = new FakeManager(await createAgent(server.app, getDataSourceToken, account.id, { name: 'ralf', type: 'manager' }));
  t.after(() => { rolf.stream?.close(); ralf.stream?.close(); });
  for (const manager of [rolf, ralf]) {
    await manager.heartbeat(server);
    await manager.connect(server);
  }
  // Jarvis 는 롤프에, Friday 와 Gina 는 랄프에 있다. 랄프에서는 Gina 와 마지막으로 대화했다.
  await server.registerOperator(rolf, 'Jarvis', 'claude', 'op-1');
  const friday = await server.registerOperator(ralf, 'Friday', 'codex', 'op-2');
  await server.registerOperator(ralf, 'Gina', 'claude', 'op-3');
  for (const sessionId of ['op-1', 'op-2', 'op-3']) (sessionId === 'op-1' ? rolf : ralf).readsReports.add(sessionId);
  for (const [manager, cli, sessionId] of [[ralf, 'codex', 'sess-far'], [rolf, 'codex', 'sess-near'], [ralf, 'codex', 'op-2'], [ralf, 'claude', 'op-3']]) {
    await manager.reportsRead();
    await manager.run(cli, sessionId, await manager.userTurn(cli, sessionId, '안녕'), '안녕하세요.');
  }
  await Promise.all([rolf.reportsRead(), ralf.reportsRead()]);
  ralf.readsReports.delete('op-3'); // 끊김 보고를 읽는 턴은 직접 돌린다

  const assign = async (manager, sessionId, content, cli = 'codex') => {
    await manager.relay(cli, sessionId, [], { status: 'ready', reason: 'state' }); // 세션은 열려 있다
    const sent = await delegate(rolf, { manager_id: manager.id, cli, session_id: sessionId }, content);
    assert.equal(sent.status, 'submitted', JSON.stringify(sent));
    await manager.start(cli, sessionId, sent.turn_id);
    return { id: sent.delegation_id, turn: sent.turn_id, cli, session: sessionId, content };
  };
  /** 매니저 업데이트 — 도는 턴을 `cancelled` 로 끝내고(사용자가 멈춘 것과 똑같이 보인다) 내려갔다가, 다시 붙어 끊긴 세션을 알린다. */
  const update = async (manager, task, cut = (turnId) => manager.relay(task.cli, task.session, [{ type: 'turn', payload: { phase: 'finished', stop_reason: 'cancelled' }, turn_id: turnId }], { status: 'ready', reason: 'turn_finished' })) => {
    await cut(task.turn);
    await manager.relay(task.cli, task.session, [], { status: 'idle', reason: 'self_update_restart' });
    await manager.disconnect();
    await manager.heartbeat(server);
    await manager.connect(server);
    await sleep(SETTLE_MS + 50);
    const res = await call(`${server.base}/api/agent-manager/restart-resume`, {
      method: 'POST', headers: manager.headers,
      body: JSON.stringify({
        host_id: manager.id, version: 1, reason: 'self_update_restart', from_version: '1.7.1', to_version: '1.7.2', saved_at: new Date().toISOString(), tickets: [],
        sessions: [{ cli: task.cli, session_id: task.session, cwd: '/srv/ops', title: '', state: 'turn', turn_started_at: new Date(Date.now() - MINUTE).toISOString() }],
      }),
    });
    assert.equal(res.status, 200, res.text);
  };
  const cutOff = (manager, sessionId, count) => waitFor(() => { const all = manager.prompts(sessionId).filter((r) => r.text.includes('중단됨')); return all.length === count && all[count - 1]; }, `interruption ${count} to reach ${sessionId}`);
  const sweeps = async (at) => {
    await server.proposals.sweep(at);
    await server.proposals.sweep(at + RESULT_GRACE_MS);
    await sleep(100);
  };
  const toJarvis = (task) => rolf.prompts('op-1').map((r) => r.text).filter((text) => text.startsWith(OPERATOR_REPORT_PREFIX) && text.includes(`"${task.content}"`));

  // 1. Jarvis 가 랄프의 Friday 에게 맡긴 일이 랄프의 업데이트로 끊겼다. 잇는 것은 예전 그대로 그 장비의 operator 다.
  const asked = await assign(ralf, 'op-2', '빌드 상태를 알려 줘');
  await update(ralf, asked);
  const first = await cutOff(ralf, 'op-3', 1);
  assert.ok(!first.text.includes('네가 시킨 작업'), 'Gina did not send that work');
  await ralf.start('claude', 'op-3', first.turn_id);
  await sweeps(Date.now());
  assert.equal(toJarvis(asked).length, 0, 'Jarvis hears nothing while the work is about to go on');

  // 2. 이어진 턴도 Jarvis 가 맡긴 작업이다 — Friday 에게 사용자가 시작한 턴이 되어 승인 권한이 생기지 않는다.
  const resumed = await ralf.mcp('op-3').callTool('resume_interrupted_session', { manager_id: ralf.id, cli: 'codex', session_id: 'op-2' });
  assert.equal(resumed.resumed, true, JSON.stringify(resumed));
  await ralf.finish('claude', 'op-3', first.turn_id, '이어서 하게 했어요.');
  await ralf.start('codex', 'op-2', resumed.turn_id);
  await sleep(50);
  assert.equal(server.reports.userTurnInProgress(friday.id), null);
  const refused = await ralf.mcp('op-2').callTool('send_session_message', { manager_id: rolf.id, cli: 'claude', session_id: 'op-1', content: '이것도 해 줘' });
  assert.equal(refused.error?.code, 'operator_requires_proposal', JSON.stringify(refused));

  // 3. 결과는 Jarvis 에게 같은 작업의 결과로 돌아온다.
  await ralf.finish('codex', 'op-2', resumed.turn_id, '빌드는 정상이에요.');
  const result = await waitFor(() => toJarvis(asked)[0], 'the result to come back to Jarvis');
  assert.ok(result.includes('빌드는 정상이에요.') && result.includes('네가 시킨 작업(Jarvis, 사용자 요청): "빌드 상태를 알려 줘"'), result);
  const row = await waitFor(async () => { const r = await server.row(asked.id); return !r.result_due && r; }, 'the task to be settled');
  assert.deepEqual([row.status, row.delivered_turn_id], ['sent', resumed.turn_id]);

  // 4. 그 장비의 operator 가 잇지 않으면 10분 뒤에 맡긴 Jarvis 가 안다.
  const dropped = await assign(ralf, 'sess-far', '레벨을 정리해 줘');
  await update(ralf, dropped);
  const second = await cutOff(ralf, 'op-3', 2);
  await ralf.run('claude', 'op-3', second.turn_id, '잇지 않을게요.');
  await sweeps(Date.now() + RESUME_FIRST_MS - 2 * MINUTE);
  assert.equal(toJarvis(dropped).length, 0);
  await sweeps(Date.now() + RESUME_FIRST_MS + MINUTE);
  assert.ok(toJarvis(dropped)[0]?.includes('결과 못 받음'), toJarvis(dropped)[0]);

  // 5. 같은 장비에서 맡긴 일이면 끊김 보고를 Jarvis 자신이 받는다 — 무엇이 끊겼는지 함께. 잇지 않기로 했으면 다시 묻지 않는다.
  const near = await assign(rolf, 'sess-near', '에셋을 옮겨 줘');
  await rolf.reportsRead();
  await update(rolf, near);
  const own = await cutOff(rolf, 'op-1', 1);
  assert.ok(own.text.includes('네가 시킨 작업(Jarvis, 사용자 요청): "에셋을 옮겨 줘"'), own.text);
  await waitFor(async () => !(await server.row(near.id)).result_due, 'Jarvis to know');
  await sweeps(Date.now() + RESUME_FIRST_MS + MINUTE);
  assert.equal(toJarvis(near).length, 1, 'told once');
  // 나중에 마음을 바꿔 이으면 그 결과는 다시 이 작업의 결과다.
  const late = await rolf.mcp('op-1').callTool('resume_interrupted_session', { manager_id: rolf.id, cli: 'codex', session_id: 'sess-near' });
  assert.equal(late.resumed, true, JSON.stringify(late));
  await waitFor(async () => (await server.row(near.id)).delivered_turn_id === late.turn_id, 'the continued turn to be linked');
  assert.equal((await server.row(near.id)).result_due, true);
  await rolf.run('codex', 'sess-near', late.turn_id, '에셋을 옮겼어요.');
  await waitFor(() => toJarvis(near)[1]?.includes('에셋을 옮겼어요.'), 'its result');

  // 6. 1.6.399 까지의 매니저는 취소한 턴이 끝나기 전에 연결을 닫아(Hermes · OpenCode) 오류로 알렸다. 그것도 끊긴 것이다 —
  // 실패로 보고하지 않고, 이어진 턴의 결과가 Jarvis 에게 돌아온다.
  const failed = (task, code, message) => (turnId) => ralf.relay(task.cli, task.session, [
    { type: 'error', payload: { message, code }, turn_id: turnId },
    { type: 'turn', payload: { phase: 'finished', stop_reason: 'error' }, turn_id: turnId },
  ], { status: 'error', last_error: message, reason: 'turn_failed' });
  const hermes = await assign(ralf, 'sess-hermes', '문서를 모아 줘', 'hermes');
  await update(ralf, hermes, async (turnId) => {
    await failed(hermes, 'acp_closed', 'ACP peer closed')(turnId);
    const { status, last_error: error } = server.sessions.liveSnapshot(ralf.id, 'hermes', 'sess-hermes');
    assert.deepEqual({ status, error }, { status: 'ready', error: null }, 'the screen shows no error either');
  });
  const third = await cutOff(ralf, 'op-3', 3);
  await ralf.start('claude', 'op-3', third.turn_id);
  await sweeps(Date.now());
  assert.equal(toJarvis(hermes).length, 0, 'not reported as failed');
  assert.equal((await server.row(hermes.id)).result_due, true);
  const again = await ralf.mcp('op-3').callTool('resume_interrupted_session', { manager_id: ralf.id, cli: 'hermes', session_id: 'sess-hermes' });
  assert.equal(again.resumed, true, JSON.stringify(again));
  await ralf.finish('claude', 'op-3', third.turn_id, '이어서 하게 했어요.');
  await ralf.run('hermes', 'sess-hermes', again.turn_id, '문서를 모았어요.');
  await waitFor(() => toJarvis(hermes)[0]?.includes('문서를 모았어요.'), 'the result of the Hermes task');

  // 어댑터가 스스로 죽은 것은 그대로 실패다.
  const crashed = await assign(ralf, 'sess-hermes', '표를 만들어 줘', 'hermes');
  await failed(crashed, 'acp_process_exited', 'ACP process exited (code=1, signal=null)')(crashed.turn);
  await waitFor(() => toJarvis(crashed)[0]?.includes('ACP process exited'), 'the failure to reach Jarvis');
});
