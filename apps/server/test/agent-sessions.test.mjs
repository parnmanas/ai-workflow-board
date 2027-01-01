// Agent Session(CLI 직접 세션) 서버 contract — docs/agent-sessions.md.
//
// 서버는 상태 없는 중계자다. 이 테스트는 가짜 Runtime Host(매니저 키 + 하트비트)를 세우고
//   1. GET hosts 가 살아 있는 매니저와 그 장비의 세션 CLI 를 보여주고,
//   2. list / history / open 이 `agent_session_request{request_id}` reverse RPC 로 매니저에
//      가서 `POST /api/agent/sessions/rpc/:id` 응답으로 풀리고(타임아웃·소유권 포함),
//   3. prompt 가 driver 를 잡고 `op:'prompt'` 를 내보내며, 매니저가 중계한 이벤트/상태가
//      driver 의 SSE 로만 흐르고(저장 없음),
//   4. permission / cancel / set_mode / close / restart 가 올바른 op 으로 나가고,
//   5. 다른 매니저 키는 RPC/이벤트를 풀 수 없다
// 를 고정한다.
//
// 실행: node --test --test-force-exit test/agent-sessions.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAgent, createUser, createAccount, createApiKey, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { openSseStream } from './helpers/sse-listener.mjs';

process.env.PORT = process.env.TEST_SERVER_PORT || '0';
process.env.AGENT_DEV_MODE = 'false';

async function call(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body, text };
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timeout waiting for ${label}`);
}

test('workspace files cross only the selected account and full Runtime Host connection', async t => {
  const { app, port, modules: { getDataSourceToken, AuthService } } = await bootApp();
  t.after(() => closeTestApp(app));
  const ds = app.get(getDataSourceToken());
  const base = 'http://localhost:' + port;
  const owner = await createUser(app, getDataSourceToken);
  const outsider = await createUser(app, getDataSourceToken);
  const account = await createAccount(app, getDataSourceToken, 'files', { ownerUserId: owner.id });
  const other = await createAccount(app, getDataSourceToken, 'other', { ownerUserId: outsider.id });
  const host = await createAgent(app, getDataSourceToken, account.id, { type: 'manager' });
  const hostKey = runtimeHostKeyForAgent(host.id);
  const runtime = await createApiKey(app, getDataSourceToken, null, { accountId: account.id, hostId: host.id });
  await ds.getRepository('ApiKey').update(runtime.id, { name: 'runtime:example:rt-0123456789abcdef' });
  const readHostKey = await createApiKey(app, getDataSourceToken, null, { accountId: account.id, hostId: host.id, scope: 'read' });
  const auth = app.get(AuthService);
  const userToken = auth.createSession(owner.id);
  const userHeaders = { Authorization: 'Bearer ' + userToken, 'X-Account-Id': account.id, 'Content-Type': 'application/json' };
  const hostHeaders = { 'X-Agent-Key': hostKey, 'Content-Type': 'application/json' };
  const heartbeat = await call(base + '/api/agent/instance-heartbeat', { method: 'POST', headers: hostHeaders, body: JSON.stringify({
    instance_id: 'workspace-host', agent_id: host.id, host_id: host.id, mode: 'manager', hostname: 'fixture',
    cli: 'codex', cli_adapters: ['codex'], acp_session_clis: ['codex'], pid: 1234, started_at: new Date().toISOString(),
  }) });
  assert.ok(heartbeat.status < 300);
  const endpoint = base + '/api/agent-sessions/hosts/' + host.id + '/codex/sessions/test-session/workspace-files';
  const streams = [];
  t.after(() => streams.forEach(stream => stream.close()));
  for (const credential of [hostKey, userToken, runtime.raw_key, readHostKey.raw_key]) {
    streams.push(await openSseStream(port, credential));
  }
  const nextRequest = async op => (await streams[0].waitFor('agent_session_request', env => env.payload?.op === op)).data.payload;
  const answer = (request, response, key = hostKey) => call(base + '/api/agent/sessions/rpc/' + request.request_id, {
    method: 'POST', headers: { ...hostHeaders, 'X-Agent-Key': key }, body: JSON.stringify({ manager_id: host.id, ...response }),
  });
  const reply = (request, result, key) => answer(request, { ok: true, result }, key);
  const upload = (path, name, base64, headers = userHeaders) => call(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ path, name, base64, cwd: '/not-a-session-root' }),
  });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: { Authorization: userHeaders.Authorization } })).status, 400);
  assert.equal((await fetch(endpoint, { headers: { ...userHeaders, Authorization: 'Bearer ' + auth.createSession(outsider.id) } })).status, 403);
  assert.equal((await upload('', 'sample.zip', '', { ...userHeaders, 'X-Account-Id': other.id })).status, 403);
  assert.equal((await upload('../other', 'sample.zip', '')).status, 400);
  assert.equal((await upload('docs', '../sample.zip', '')).status, 400);
  assert.equal((await upload('docs', 'sample.zip', 'invalid$data')).status, 400);
  assert.equal((await upload('docs', 'sample.zip', Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64'))).status, 413);

  const listing = call(endpoint + '?path=docs', { headers: userHeaders });
  const listRequest = await nextRequest('workspace_list');
  assert.equal(listRequest.directory, 'docs');
  assert.equal(listRequest.session_id, 'test-session');
  assert.equal(listRequest.account_id, account.id);
  const entries = [{ type: 'directory', name: 'nested' }, { type: 'file', name: '자료.zip' }];
  const listResult = { path: 'docs', entries, truncated: false };
  assert.equal((await reply(listRequest, listResult, runtime.raw_key)).status, 404);
  assert.equal((await reply(listRequest, listResult, readHostKey.raw_key)).status, 404);
  assert.equal((await reply(listRequest, listResult)).status, 200);
  assert.deepEqual((await listing).body, listResult);
  for (const data of [Buffer.alloc(0), Buffer.alloc(5 * 1024 * 1024, 65)]) {
    const name = data.length ? '한글 샘플.zip' : 'empty.txt';
    const writing = upload('docs', name, data.toString('base64'));
    const request = await nextRequest('workspace_upload');
    assert.equal(request.cwd, undefined);
    assert.equal(request.directory, 'docs');
    assert.equal(request.file_name, name);
    assert.ok(request.file_base64 === data.toString('base64'));
    const receipt = { path: 'docs/' + name, size: data.length };
    assert.equal((await reply(request, receipt)).status, 200);
    const response = await writing;
    assert.equal(response.status, 201);
    assert.deepEqual(response.body, receipt);
  }
  const duplicate = upload('', 'existing.zip', '');
  await answer(await nextRequest('workspace_upload'), { ok: false, code: 'file_exists' });
  assert.equal((await duplicate).status, 409);
  const unsupported = call(endpoint, { headers: userHeaders });
  await answer(await nextRequest('workspace_list'), { ok: false, code: 'bad_request', error: 'Unknown RPC op workspace_list' });
  assert.equal((await unsupported).body.error, 'manager_outdated');
  for (const stream of streams.slice(1)) {
    assert.equal(stream.snapshot().some(f => f.event === 'agent_session_request'), false);
  }
  await ds.getRepository('AgentSessionExecution').insert({ account_id: other.id, manager_id: host.id, cli: 'codex', session_id: 'test-session' });
  assert.equal((await upload('', 'sample.zip', '')).status, 403);
});

test('agent sessions relay: hosts → RPC list/history/open → prompt stream → permission → close', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const ds = app.get(getDataSourceToken());
  const base = `http://localhost:${port}`;

  const ws = await createAccount(app, getDataSourceToken, 'agent-sessions');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner', role: 'admin' });
  const plainUser = await createUser(app, getDataSourceToken, { name: 'plain', role: 'user' });
  const ownerToken = app.get(AuthService).createSession(owner.id);
  const plainToken = app.get(AuthService).createSession(plainUser.id);
  const ownerHeaders = { Authorization: `Bearer ${ownerToken}`, 'X-Account-Id': ws.id, 'Content-Type': 'application/json' };

  // 가짜 Runtime Host — createAgent 가 만든 manager identity + 그 키로 하트비트를 친다.
  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder', type: 'claude' });
  const managerId = agent.manager_agent_id;
  const managerKey = runtimeHostKeyForAgent(agent.id);
  await ds.getRepository('RuntimeHost').update({ id: managerId }, { name: 'rolf' }); // P4c-4: fixture managerId = host id
  const managerHeaders = { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' };
  const heartbeat = await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      instance_id: 'inst-rolf-1', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'rolf', plugin_version: 'test',
      cli: 'claude', cli_adapters: ['claude', 'codex', 'pi'], acp_session_clis: ['claude', 'codex'], pid: 4242,
      started_at: new Date().toISOString(),
    }),
  });
  assert.ok(heartbeat.status < 300, `heartbeat accepted: ${heartbeat.status} ${heartbeat.text}`);

  // 다른 매니저(무관한 장비)
  const other = await createAgent(app, getDataSourceToken, ws.id, { name: 'other', type: 'claude' });
  const otherKey = runtimeHostKeyForAgent(other.id);

  const requests = [];
  const onRequest = (payload) => requests.push(payload);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));
  const rpcRespond = (predicate, body) => waitFor(() => requests.some(predicate), 'rpc request').then(() => {
    const req = requests.find(predicate);
    return call(`${base}/api/agent/sessions/rpc/${req.request_id}`, { method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, ...body }) });
  });

  const stream = await openSseStream(port, ownerToken, {});
  t.after(() => stream.close());

  // 1. hosts — 권한 없는 user 롤은 403, admin 은 장비와 세션 CLI 를 본다
  const forbidden = await call(`${base}/api/agent-sessions/hosts`, { headers: { ...ownerHeaders, Authorization: `Bearer ${plainToken}` } });
  assert.equal(forbidden.status, 403, 'agent_sessions.use is admin-only by default');
  const hosts = await call(`${base}/api/agent-sessions/hosts`, { headers: ownerHeaders });
  assert.equal(hosts.status, 200, hosts.text);
  const host = hosts.body.find((h) => h.manager_id === managerId);
  assert.ok(host, 'heartbeating manager is listed as a session host');
  assert.equal(host.name, 'rolf');
  assert.deepEqual(host.clis, ['claude', 'codex'], 'only ACP-capable CLIs reported by the manager');
  assert.equal(hosts.body.some((h) => h.manager_id === other.manager_agent_id), false, 'a manager without a heartbeat is not a host');

  // 2a. list — RPC 왕복
  const listCall = call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions`, { headers: ownerHeaders });
  await rpcRespond((r) => r.op === 'list' && r.cli === 'claude', {
    ok: true,
    result: { sessions: [
      { session_id: 'sess-aaaa', cwd: '/home/parn/repo', title: 'Fix login', created_at: null, updated_at: '2026-09-17T00:00:00.000Z', source: 'cli', size_bytes: 12 },
      { session_id: 'bad id with spaces', cwd: '/x', title: 'x', updated_at: '2026-09-17T00:00:00.000Z' },
    ] },
  });
  const list = await listCall;
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.body.map((s) => s.session_id), ['sess-aaaa'], 'malformed ids are dropped');
  assert.equal(list.body[0].cli, 'claude');
  const listReq = requests.find((r) => r.op === 'list');
  assert.equal(listReq.manager_id, managerId);
  assert.equal(listReq.driver_user_id, owner.id);

  // 2b. unsupported cli → 409 without an RPC
  const unsupported = await call(`${base}/api/agent-sessions/hosts/${managerId}/pi/sessions`, { headers: ownerHeaders });
  assert.equal(unsupported.status, 409);
  assert.equal(unsupported.body.error, 'cli_unsupported');

  // 2c. rpc ownership — the other manager's key cannot resolve our request
  const historyCall = call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-aaaa`, { headers: ownerHeaders });
  await waitFor(() => requests.some((r) => r.op === 'history'), 'history rpc');
  const historyReq = requests.find((r) => r.op === 'history');
  assert.equal(historyReq.session_id, 'sess-aaaa');
  const spoof = await call(`${base}/api/agent/sessions/rpc/${historyReq.request_id}`, {
    method: 'POST', headers: { 'X-Agent-Key': otherKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ manager_id: other.manager_agent_id, ok: true, result: { session: null, events: [] } }),
  });
  assert.equal(spoof.status, 404, 'foreign manager cannot resolve the rpc');
  const historyResp = await call(`${base}/api/agent/sessions/rpc/${historyReq.request_id}`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({ manager_id: managerId, ok: true, result: {
      session: { session_id: 'sess-aaaa', cwd: '/home/parn/repo', title: 'Fix login', updated_at: '2026-09-17T00:00:00.000Z', source: 'cli' },
      events: [
        { id: 'sess-aaaa:1', seq: 1, turn_id: 't0', type: 'user_prompt', payload: { text: 'fix the login test' }, created_at: '2026-09-17T00:00:00.000Z' },
        { id: 'sess-aaaa:2', seq: 2, turn_id: 't0', type: 'text', payload: { text: 'On it.' }, created_at: '2026-09-17T00:00:01.000Z' },
        { id: 'sess-aaaa:3', seq: 3, turn_id: 't0', type: 'bogus', payload: {}, created_at: '2026-09-17T00:00:01.000Z' },
      ],
    } }),
  });
  assert.equal(historyResp.status, 200, historyResp.text);
  const history = await historyCall;
  assert.equal(history.status, 200, history.text);
  assert.equal(history.body.session.title, 'Fix login');
  assert.deepEqual(history.body.events.map((e) => e.type), ['user_prompt', 'text'], 'unknown event types are dropped from history');
  assert.equal(history.body.live.status, 'idle', 'no live process yet');
  assert.equal(history.body.live.manager_name, 'rolf');

  // 2d. open (new session) — RPC returns the native id
  const openCall = call(`${base}/api/agent-sessions/hosts/${managerId}/codex/sessions`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ cwd: '/home/parn/repo', title: 'Review PR' }) });
  await rpcRespond((r) => r.op === 'open' && r.cli === 'codex', {
    ok: true,
    result: {
      session_id: 'codex-thread-9', cwd: '/home/parn/repo', title: 'Review PR', status: 'ready', resume_supported: false,
      available_modes: [{ id: 'default', name: 'Default' }], current_mode: 'default',
      config_options: [{ config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'gpt-a', options: [{ value: 'gpt-a', name: 'A' }, { value: 'gpt-b', name: 'B' }] }],
      available_commands: [{ name: 'review', description: 'Review' }],
    },
  });
  const opened = await openCall;
  assert.equal(opened.status, 201, opened.text);
  assert.equal(opened.body.session_id, 'codex-thread-9');
  assert.equal(opened.body.status, 'ready');
  assert.equal(opened.body.driver_user_id, owner.id);
  assert.deepEqual(opened.body.available_modes.map((m) => m.id), ['default']);
  assert.deepEqual(opened.body.config_options.map((o) => [o.config_id, o.current_value]), [['model', 'gpt-a']], 'open result carries the adapter settings so the header renders immediately');
  assert.deepEqual(opened.body.available_commands.map((c) => c.name), ['review']);
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === 'codex-thread-9' && d.reason === 'opened', 4000);
  const openReq = requests.find((r) => r.op === 'open');
  assert.equal(openReq.session_id, null);
  assert.equal(openReq.cwd, '/home/parn/repo');

  // 2e. missing cwd for a new session → 400, no rpc
  const noCwd = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({}) });
  assert.equal(noCwd.status, 400);
  assert.equal(noCwd.body.error, 'cwd_required');

  // No cached metadata after reconnect: defer title recovery to the manager.
  const unknownTitle = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/uncached-title/prompt`, {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'Do not rename this session' }),
  });
  assert.equal(unknownTitle.status, 202, unknownTitle.text);
  assert.equal(unknownTitle.body.live.title, '');
  assert.equal(requests.find((r) => r.op === 'prompt' && r.session_id === 'uncached-title').title, '');

  // 3. prompt on the existing claude session (idle → starting, driver = owner)
  const prompt = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-aaaa/prompt`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'run the suite' }) });
  assert.equal(prompt.status, 202, prompt.text);
  assert.equal(prompt.body.live.status, 'starting');
  assert.equal(prompt.body.live.driver_user_id, owner.id);
  const promptReq = requests.find((r) => r.op === 'prompt' && r.session_id === 'sess-aaaa');
  assert.equal(promptReq.session_id, 'sess-aaaa');
  assert.equal(promptReq.text, 'run the suite');
  assert.equal(promptReq.title, 'Fix login', 'existing title is preserved');
  assert.equal(promptReq.turn_id, prompt.body.turn_id);
  assert.equal(promptReq.cwd, '/home/parn/repo', 'cwd from the history summary is forwarded');
  // 진행 중(starting)에도 화면의 프롬프트는 막지 않는다 — 매니저가 그 턴에 넣는다(steering). 새 턴을 열지 않으므로 상태는 그대로다.
  const during = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-aaaa/prompt`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'again' }) });
  assert.equal(during.status, 202, during.text);
  assert.equal(during.body.live.status, 'starting', 'an in-turn prompt does not restart the turn state');
  const duringReq = requests.find((r) => r.op === 'prompt' && r.turn_id === during.body.turn_id);
  assert.equal(duringReq?.text, 'again', 'the in-turn prompt reaches the manager right away');
  // 서버가 사용자 대신 보내는 프롬프트(작업 보고·작업 제안)는 끼어들지 않는다 — 턴이 끝난 뒤 보낸다.
  const { AgentSessionsService } = await import(new URL('../dist/modules/agent-sessions/agent-sessions.service.js', import.meta.url));
  await assert.rejects(
    app.get(AgentSessionsService).promptOnBehalf(ws.id, owner.id, managerId, 'claude', 'sess-aaaa', 'report'),
    (err) => err?.code === 'session_busy',
  );

  // manager relays the stream — frames reach the driver's SSE, nothing is stored
  const turnId = prompt.body.turn_id;
  const relay = await call(`${base}/api/agent/sessions/${managerId}/claude/sess-aaaa/events`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      manager_id: managerId,
      events: [
        { id: 'sess-aaaa:live:1', seq: 1, turn_id: turnId, type: 'turn', payload: { phase: 'started' }, created_at: new Date().toISOString() },
        { id: 'sess-aaaa:live:2', seq: 2, turn_id: turnId, type: 'text', payload: { text: 'Running' }, created_at: new Date().toISOString() },
        { id: 'sess-aaaa:live:3', seq: 3, turn_id: turnId, type: 'permission_request', payload: { request_id: 'perm-1', tool_call_id: 't1', title: 'Run npm test', options: [{ option_id: 'allow', name: 'Allow', kind: 'allow_once' }] }, created_at: new Date().toISOString() },
      ],
      state: { status: 'awaiting_permission', reason: 'permission' },
    }),
  });
  assert.equal(relay.status, 200, relay.text);
  assert.equal(relay.body.relayed, 3);
  assert.equal(relay.body.live.status, 'awaiting_permission');
  await stream.waitFor('agent_session_event', (d) => d?.session_id === 'sess-aaaa' && d.event?.type === 'permission_request', 4000);
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === 'sess-aaaa' && d.session.status === 'awaiting_permission', 4000);
  const foreignRelay = await call(`${base}/api/agent/sessions/${managerId}/claude/sess-aaaa/events`, {
    method: 'POST', headers: { 'X-Agent-Key': otherKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ manager_id: managerId, events: [] }),
  });
  assert.equal(foreignRelay.status, 403, 'another manager cannot relay into this host');
  const badType = await call(`${base}/api/agent/sessions/${managerId}/claude/sess-aaaa/events`, {
    method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, events: [{ type: 'bogus', payload: {} }] }),
  });
  assert.equal(badType.status, 400);

  // 4. permission → op, then manager finishes the turn
  const decide = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-aaaa/permission`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ request_id: 'perm-1', option_id: 'allow' }) });
  assert.equal(decide.status, 200, decide.text);
  assert.equal(decide.body.status, 'busy');
  const permReq = requests.find((r) => r.op === 'permission');
  assert.equal(permReq.permission_request_id, 'perm-1');
  assert.equal(permReq.option_id, 'allow');
  const finish = await call(`${base}/api/agent/sessions/${managerId}/claude/sess-aaaa`, {
    method: 'PATCH', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, status: 'ready', reason: 'turn_finished' }),
  });
  assert.equal(finish.status, 200, finish.text);
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === 'sess-aaaa' && d.session.status === 'ready', 4000);

  const mode = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-aaaa/mode`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ mode_id: 'plan' }) });
  assert.equal(mode.status, 202);
  assert.equal(requests.find((r) => r.op === 'set_mode')?.mode_id, 'plan');
  const cancel = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-aaaa/cancel`, { method: 'POST', headers: ownerHeaders });
  assert.equal(cancel.status, 202);
  assert.ok(requests.some((r) => r.op === 'cancel' && r.session_id === 'sess-aaaa'));

  // 5. close → status closed + op close; prompting again reopens (starting)
  const close = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-aaaa/close`, { method: 'POST', headers: ownerHeaders });
  assert.equal(close.status, 200);
  assert.equal(close.body.status, 'closed');
  assert.ok(requests.some((r) => r.op === 'close' && r.session_id === 'sess-aaaa'));
  const reopen = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-aaaa/prompt`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'one more' }) });
  assert.equal(reopen.status, 202);
  assert.equal(reopen.body.live.status, 'starting');

  // 5b. restart → 프로세스만 다시 띄운다. close 와 달리 다음 프롬프트를 기다리지 않고
  //     바로 starting 으로 간다 — 운영자가 재시작을 누르는 이유는 보통 "방금 CLI 를
  //     올렸으니 새 바이너리로 다시 띄워라" 이고, 그때 원하는 건 지금 살아 있는 새
  //     프로세스다. starting 은 그 사이 프롬프트가 끼어들지 못하게도 한다.
  const restart = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-aaaa/restart`, { method: 'POST', headers: ownerHeaders });
  assert.equal(restart.status, 202);
  assert.equal(restart.body.status, 'starting');
  assert.ok(
    requests.some((r) => r.op === 'restart' && r.session_id === 'sess-aaaa'),
    'restart 는 같은 세션 id 로 나간다 — 새 세션을 만드는 것이 아니다',
  );

  // 6. offline hosts and manager not_found replies surface as 404.
  const orig = requests.length;
  const slow = call(`${base}/api/agent-sessions/hosts/${managerId}/codex/sessions/never-answered`, { headers: ownerHeaders });
  await waitFor(() => requests.length > orig, 'history rpc emitted');
  // 응답 없이 두면 서비스 타임아웃(40s)이 걸린다 — 테스트에서는 오프라인 호스트 404 로 대체 확인
  const offline = await call(`${base}/api/agent-sessions/hosts/${other.manager_agent_id}/claude/sessions`, { headers: ownerHeaders });
  assert.equal(offline.status, 404);
  assert.equal(offline.body.error, 'host_offline');
  // 미응답 RPC 는 매니저가 not_found 로 닫는다
  const pendingReq = requests[requests.length - 1];
  await call(`${base}/api/agent/sessions/rpc/${pendingReq.request_id}`, { method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, ok: false, error: 'Session not found on this Runtime Host.', code: 'not_found' }) });
  const slowRes = await slow;
  assert.equal(slowRes.status, 404);
  assert.equal(slowRes.body.error, 'not_found');

  stream.close();
});

// ─── CLI 설정: Runtime Host × CLI 에 계정 Credential 바인딩 ──────────
test('cli settings: candidates by provider prefix, validation, host listing, request payload, and manager-only credential fetch', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const { encrypt } = await import('../dist/services/encryption.service.js');
  const ds = app.get(getDataSourceToken());
  const base = `http://localhost:${port}`;

  const ws = await createAccount(app, getDataSourceToken, 'cli-settings');
  const otherWs = await createAccount(app, getDataSourceToken, 'cli-settings-other');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner', role: 'admin' });
  const ownerToken = app.get(AuthService).createSession(owner.id);
  const headers = { Authorization: `Bearer ${ownerToken}`, 'X-Account-Id': ws.id, 'Content-Type': 'application/json' };

  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder', type: 'claude' });
  const managerId = agent.manager_agent_id;
  const managerKey = runtimeHostKeyForAgent(agent.id);
  await ds.getRepository('RuntimeHost').update({ id: managerId }, { name: 'rolf' }); // P4c-4: fixture managerId = host id
  await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ instance_id: 'inst-rolf-2', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'rolf', plugin_version: 'test', cli: 'claude', cli_adapters: ['claude', 'codex'], acp_session_clis: ['claude', 'codex'], pid: 1, started_at: new Date().toISOString() }),
  });
  const stranger = await createAgent(app, getDataSourceToken, ws.id, { name: 'stranger', type: 'claude' });
  const strangerKey = runtimeHostKeyForAgent(stranger.id);

  const credRepo = ds.getRepository('Credential');
  const mkCred = (account_id, name, provider, fields) => credRepo.save(credRepo.create({ account_id, name, description: '', provider, encrypted_data: encrypt(JSON.stringify(fields)) }));
  // 줄바꿈이 섞인 채 저장된 토큰(정규화 이전 row) — 서버가 정리해 보낸다
  const claudeToken = await mkCred(ws.id, 'rolf oauth token', 'claude_oauth_token', { oauth_token: 'sk-ant-oat-sec\n ret' });
  const globalClaude = await mkCred(null, 'shared claude key', 'claude_api_key', { api_key: 'sk-global' });
  const codexCred = await mkCred(ws.id, 'codex login', 'codex_subscription', { auth_json: '{}' });
  const foreignCred = await mkCred(otherWs.id, 'other ws claude', 'claude_api_key', { api_key: 'sk-other' });

  // GET: candidates = account + global credentials whose provider matches the CLI
  const initial = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/settings`, { headers });
  assert.equal(initial.status, 200, initial.text);
  assert.equal(initial.body.supports_credential, true);
  assert.equal(initial.body.credential, null);
  assert.deepEqual(initial.body.candidates.map((c) => c.id).sort(), [claudeToken.id, globalClaude.id].sort(), 'codex and other-account credentials are not offered');
  assert.equal(initial.body.candidates.find((c) => c.id === globalClaude.id).scope, 'global');
  const hermes = await call(`${base}/api/agent-sessions/hosts/${managerId}/hermes/settings`, { headers });
  assert.equal(hermes.body.supports_credential, false);
  assert.deepEqual(hermes.body.candidates, []);

  // PUT validation
  const mismatch = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/settings`, { method: 'PUT', headers, body: JSON.stringify({ credential_id: codexCred.id }) });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.error, 'credential_provider_mismatch');
  const foreign = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/settings`, { method: 'PUT', headers, body: JSON.stringify({ credential_id: foreignCred.id }) });
  assert.equal(foreign.status, 404);
  // P4c-4: 링크된 id 는 Host 로 해소되므로, 404 케이스는 아무데도 없는 id 다.
  const { randomUUID } = await import('node:crypto');
  const unknownHost = await call(`${base}/api/agent-sessions/hosts/${randomUUID()}/claude/settings`, { method: 'PUT', headers, body: JSON.stringify({ credential_id: claudeToken.id }) });
  assert.equal(unknownHost.status, 404, 'an unknown id is not a host');
  const hermesPut = await call(`${base}/api/agent-sessions/hosts/${managerId}/hermes/settings`, { method: 'PUT', headers, body: JSON.stringify({ credential_id: claudeToken.id }) });
  assert.equal(hermesPut.status, 409);

  const saved = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/settings`, { method: 'PUT', headers, body: JSON.stringify({ credential_id: claudeToken.id }) });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.credential.id, claudeToken.id);
  assert.equal(saved.body.credential.provider, 'claude_oauth_token');
  assert.ok(saved.body.updated_at);

  // hosts list carries the binding per CLI
  const hosts = await call(`${base}/api/agent-sessions/hosts`, { headers });
  const host = hosts.body.find((h) => h.manager_id === managerId);
  assert.equal(host.cli_settings.claude.name, 'rolf oauth token');
  assert.equal(host.cli_settings.codex, undefined);

  // open / prompt requests carry account_id + credential_id; list/history carry account_id only
  const requests = [];
  const onRequest = (p) => requests.push(p);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));
  const openCall = call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions`, { method: 'POST', headers, body: JSON.stringify({ cwd: '/home/parn/repo' }) });
  await waitFor(() => requests.some((r) => r.op === 'open'), 'open rpc');
  const openReq = requests.find((r) => r.op === 'open');
  assert.equal(openReq.credential_id, claudeToken.id);
  assert.equal(openReq.account_id, ws.id);
  await call(`${base}/api/agent/sessions/rpc/${openReq.request_id}`, { method: 'POST', headers: { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ manager_id: managerId, ok: true, result: { session_id: 'sess-cred', cwd: '/home/parn/repo', status: 'ready' } }) });
  assert.equal((await openCall).status, 201);
  const prompt = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-cred/prompt`, { method: 'POST', headers, body: JSON.stringify({ text: 'hi' }) });
  assert.equal(prompt.status, 202);
  assert.equal(requests.find((r) => r.op === 'prompt').credential_id, claudeToken.id);
  // restart 도 세션을 **다시 여는** 요청이다 — 개설 컨텍스트를 빠뜨리면 운영자 로그인으로
  // 열리고, 다음 op 가 바인딩된 credential 을 싣고 오는 순간 매니저가 계정을 바꿔 다시
  // 연다. 그러면 모델 목록이 통째로 달라져서 방금 고른 모델이 사라지고 설정이 실패한다
  // (실측: restart 직후 Fable 5.1 이 보였다가 고르면 Internal error).
  const restartCred = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-cred/restart`, { method: 'POST', headers });
  assert.equal(restartCred.status, 202);
  const restartReq = requests.find((r) => r.op === 'restart');
  assert.ok(restartReq, 'restart 요청이 나가야 한다');
  assert.equal(restartReq.credential_id, claudeToken.id, 'restart 는 세션이 쓰던 계정 그대로 다시 열어야 한다');
  assert.equal(restartReq.account_id, ws.id);
  assert.equal(restartReq.cwd, '/home/parn/repo', '다시 열 때 cwd 도 함께 실어야 한다');

  // manager fetches the decrypted material — only for a bound credential, only as the bound manager
  const fetched = await call(`${base}/api/agent/sessions/credential/${claudeToken.id}?account_id=${ws.id}`, { headers: { 'X-Agent-Key': managerKey } });
  assert.equal(fetched.status, 200, fetched.text);
  assert.equal(fetched.body.provider, 'claude_oauth_token');
  assert.deepEqual(fetched.body.fields, { oauth_token: 'sk-ant-oat-secret' }, 'interior whitespace is stripped before the token reaches the manager');
  assert.equal(fetched.body.fields.oauth_token.includes('\n'), false);
  const unbound = await call(`${base}/api/agent/sessions/credential/${globalClaude.id}?account_id=${ws.id}`, { headers: { 'X-Agent-Key': managerKey } });
  assert.equal(unbound.status, 403, 'a credential that is not bound in CLI settings is not served');
  const otherManager = await call(`${base}/api/agent/sessions/credential/${claudeToken.id}?account_id=${ws.id}`, { headers: { 'X-Agent-Key': strangerKey } });
  assert.equal(otherManager.status, 403, 'another Runtime Host cannot read this binding');
  const noWs = await call(`${base}/api/agent/sessions/credential/${claudeToken.id}`, { headers: { 'X-Agent-Key': managerKey } });
  assert.equal(noWs.status, 400);

  // clearing the binding
  const cleared = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/settings`, { method: 'PUT', headers, body: JSON.stringify({ credential_id: null }) });
  assert.equal(cleared.body.credential, null);
  const afterClear = await call(`${base}/api/agent/sessions/credential/${claudeToken.id}?account_id=${ws.id}`, { headers: { 'X-Agent-Key': managerKey } });
  assert.equal(afterClear.status, 200, 'existing sessions retain their pinned credential after account defaults are cleared');

  // 명시적 restart 는 소유 계정의 **현재** CLI 설정 credential 로 다시 묶는다 — usage limit 에 걸린
  // credential 을 호스트 설정에서 바꾸고 재시작했는데 옛 계정으로 다시 열리던 문제(2026-10-07, Ralf codex).
  // 바뀌는 것은 인증뿐이다: 기본 설정을 바꿔도 세션의 config snapshot 은 그대로다.
  const execRepo = ds.getRepository('AgentSessionExecution');
  const pinnedExec = await execRepo.findOne({ where: { manager_id: managerId, cli: 'claude', session_id: 'sess-cred' } });
  const switched = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/settings`, { method: 'PUT', headers, body: JSON.stringify({ credential_id: globalClaude.id, default_config: { model: 'opus' } }) });
  assert.equal(switched.status, 200, switched.text);
  const restartsBefore = requests.filter((r) => r.op === 'restart').length;
  const restartSwitched = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-cred/restart`, { method: 'POST', headers });
  assert.equal(restartSwitched.status, 202, restartSwitched.text);
  const switchedReq = requests.filter((r) => r.op === 'restart')[restartsBefore];
  assert.equal(switchedReq.credential_id, globalClaude.id, 'restart reopens on the credential now selected in CLI settings');
  assert.deepEqual(switchedReq.config_defaults, JSON.parse(pinnedExec.config_defaults), 'model/mode choices stay pinned to the session');
  const reboundExec = await execRepo.findOne({ where: { manager_id: managerId, cli: 'claude', session_id: 'sess-cred' } });
  assert.equal(reboundExec.credential_id, globalClaude.id, 'the execution snapshot follows, so later prompts reopen on the same login');
  assert.equal(reboundExec.config_defaults, pinnedExec.config_defaults);
  const fetchedNew = await call(`${base}/api/agent/sessions/credential/${globalClaude.id}?account_id=${ws.id}`, { headers: { 'X-Agent-Key': managerKey } });
  assert.equal(fetchedNew.status, 200, 'the manager can fetch the newly bound credential');
  await call(`${base}/api/agent/sessions/${managerId}/claude/sess-cred`, { method: 'PATCH', headers: { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ manager_id: managerId, status: 'ready' }) });
  const promptAfter = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-cred/prompt`, { method: 'POST', headers, body: JSON.stringify({ text: 'continue' }) });
  assert.equal(promptAfter.status, 202, promptAfter.text);
  assert.equal(requests.filter((r) => r.op === 'prompt').at(-1).credential_id, globalClaude.id);

  // 세션 backend 가 원래 credential 을 요구하면 조용히 다른 키로 붙이지 않고 거절한다.
  await execRepo.update({ id: reboundExec.id }, { runtime_profile: JSON.stringify({ id: 'gw', kind: 'claude-backend', credential_ref: globalClaude.id }) });
  await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/settings`, { method: 'PUT', headers, body: JSON.stringify({ credential_id: claudeToken.id }) });
  const mismatched = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-cred/restart`, { method: 'POST', headers });
  assert.equal(mismatched.status, 409);
  assert.equal(mismatched.body.error, 'backend_credential_mismatch');
  assert.equal((await execRepo.findOne({ where: { id: reboundExec.id } })).credential_id, globalClaude.id, 'a refused restart leaves the binding alone');
  await execRepo.update({ id: reboundExec.id }, { runtime_profile: null });

  // 설정을 비우면(호스트 자체 로그인) restart 도 운영자 로그인으로 다시 연다.
  await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/settings`, { method: 'PUT', headers, body: JSON.stringify({ credential_id: null }) });
  const restartOperator = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-cred/restart`, { method: 'POST', headers });
  assert.equal(restartOperator.status, 202, restartOperator.text);
  assert.equal(requests.filter((r) => r.op === 'restart').at(-1).credential_id, null);
  assert.equal((await execRepo.findOne({ where: { id: reboundExec.id } })).credential_id, null);
});

// ─── 유령 상태: 매니저 답(list live_status / history live)과 매니저 재시작이 진행 중 상태를 되돌린다 ──
//
// 증상: 목록·사이드바에 "Needs your approval" 가 떠 있는데 세션에 들어가면 권한 카드가 없고
// prompt 는 409 session_busy. 서버는 세션 상태를 메모리에만 두고 매니저의 마지막 상태 패치에
// 의존하는데, 매니저가 self-update/SIGTERM 으로 재시작하면(systemd 가 cgroup 전체에 신호를
// 보내 세션 프로세스가 먼저 죽는다) 그 패치가 오지 않아 24시간 TTL 동안 유령이 남았다.
test('ghost in-flight state is reconciled with the manager answer and cleared when the manager instance goes away', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const ds = app.get(getDataSourceToken());
  const base = `http://localhost:${port}`;

  const ws = await createAccount(app, getDataSourceToken, 'agent-sessions-ghost');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner-ghost', role: 'admin' });
  const ownerToken = app.get(AuthService).createSession(owner.id);
  const ownerHeaders = { Authorization: `Bearer ${ownerToken}`, 'X-Account-Id': ws.id, 'Content-Type': 'application/json' };
  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder-ghost', type: 'claude' });
  const managerId = agent.manager_agent_id;
  const managerKey = runtimeHostKeyForAgent(agent.id);
  await ds.getRepository('RuntimeHost').update({ id: managerId }, { name: 'rolf' }); // P4c-4: fixture managerId = host id
  const managerHeaders = { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' };
  const heartbeat = (instanceId) => call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      instance_id: instanceId, agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'rolf', plugin_version: 'test',
      cli: 'claude', cli_adapters: ['claude'], acp_session_clis: ['claude'], pid: 4242, started_at: new Date().toISOString(),
    }),
  });
  assert.ok((await heartbeat('inst-ghost-1')).status < 300, 'first manager instance registered');

  const requests = [];
  const onRequest = (payload) => requests.push(payload);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));
  const answered = new Set();
  // 같은 op 의 RPC 가 여러 번 나가므로 아직 답하지 않은 가장 오래된 요청에 답한다.
  const answerNext = async (op, body) => {
    await waitFor(() => requests.some((r) => r.op === op && !answered.has(r.request_id)), `${op} rpc`);
    const req = requests.find((r) => r.op === op && !answered.has(r.request_id));
    answered.add(req.request_id);
    const res = await call(`${base}/api/agent/sessions/rpc/${req.request_id}`, { method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, ...body }) });
    assert.equal(res.status, 200, res.text);
    return req;
  };
  const stream = await openSseStream(port, ownerToken, {});
  t.after(() => stream.close());

  const sid = 'sess-ghost';
  const sessionsUrl = `${base}/api/agent-sessions/hosts/${managerId}/claude/sessions`;
  const row = (liveStatus) => ({
    session_id: sid, cwd: '/home/parn/repo', title: 'Ghost', created_at: null, updated_at: '2026-09-19T00:00:00.000Z', source: 'cli',
    ...(liveStatus ? { live_status: liveStatus } : {}),
  });
  const permissionRow = { id: `${sid}:live:1`, seq: 1, turn_id: 't0', type: 'permission_request', payload: { request_id: 'perm-9', tool_call_id: 't', title: 'Run rm -rf build', options: [{ option_id: 'allow', name: 'Allow', kind: 'allow_once' }] }, created_at: '2026-09-19T00:00:01.000Z' };
  const relayState = async (state, events = []) => {
    const res = await call(`${base}/api/agent/sessions/${managerId}/claude/${sid}/events`, { method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, events, state }) });
    assert.equal(res.status, 200, res.text);
    return res.body.live;
  };

  // 0. prompt → starting, 매니저가 permission 요청을 중계 → awaiting_permission (driver = owner)
  const prompt = await call(`${sessionsUrl}/${sid}/prompt`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'do it' }) });
  assert.equal(prompt.status, 202, prompt.text);
  assert.equal((await relayState({ status: 'awaiting_permission', reason: 'permission' }, [{ ...permissionRow, turn_id: prompt.body.turn_id }])).status, 'awaiting_permission');

  // 1a. list — 매니저도 awaiting_permission 이라고 답하면 그대로
  let listCall = call(sessionsUrl, { headers: ownerHeaders });
  await answerNext('list', { ok: true, result: { sessions: [row('awaiting_permission')] } });
  let list = await listCall;
  assert.equal(list.status, 200, list.text);
  assert.equal(list.body[0].live_status, 'awaiting_permission', 'manager and server agree');

  // 1b. list — 매니저에 그 세션의 프로세스가 없다(재시작됐다) → idle 로 되돌리고 driver 화면에 알린다
  listCall = call(sessionsUrl, { headers: ownerHeaders });
  await answerNext('list', { ok: true, result: { sessions: [row(null)] } });
  list = await listCall;
  assert.equal(list.body[0].live_status, 'idle', 'ghost awaiting_permission is reset when the manager reports no live process');
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.status === 'idle' && d.reason === 'list', 4000);
  // 그리고 prompt 가 409 session_busy 대신 다시 받아들여진다
  const again = await call(`${sessionsUrl}/${sid}/prompt`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'retry' }) });
  assert.equal(again.status, 202, again.text);
  assert.equal(again.body.live.status, 'starting');

  // 1c. starting 은 open 이 아직 진행 중일 수 있으므로 list 가 "없다" 고 해도 grace 동안 지킨다
  listCall = call(sessionsUrl, { headers: ownerHeaders });
  await answerNext('list', { ok: true, result: { sessions: [row(null)] } });
  list = await listCall;
  assert.equal(list.body[0].live_status, 'starting', 'starting survives a list answer inside the open grace window');

  // 2a. history — 매니저 live 가 진실: awaiting_permission + 기록 끝에 재전송된 permission_request 가 그대로 통과한다
  let detailCall = call(`${sessionsUrl}/${sid}`, { headers: ownerHeaders });
  await answerNext('history', {
    ok: true,
    result: {
      session: row(null),
      events: [{ id: `${sid}:1`, seq: 1, turn_id: 't0', type: 'user_prompt', payload: { text: 'do it' }, created_at: '2026-09-19T00:00:00.000Z' }, { ...permissionRow, seq: 2 }],
      truncated: false,
      live: { session_id: sid, cwd: '/home/parn/repo', title: 'Ghost', status: 'awaiting_permission', resume_supported: true },
    },
  });
  let detail = await detailCall;
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.live.status, 'awaiting_permission', 'manager-reported status replaces starting');
  assert.deepEqual(detail.body.events.map((e) => e.type), ['user_prompt', 'permission_request'], 'a replayed pending permission_request passes through history');
  assert.equal(detail.body.events[1].payload.request_id, 'perm-9');

  // 2b. history — live: null (프로세스 없음) 이면 유령 awaiting_permission 을 idle 로
  detailCall = call(`${sessionsUrl}/${sid}`, { headers: ownerHeaders });
  await answerNext('history', { ok: true, result: { session: row(null), events: [], truncated: false, live: null } });
  detail = await detailCall;
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.live.status, 'idle');
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.status === 'idle' && d.reason === 'history', 4000);

  // 3. 매니저 재시작: 같은 identity·hostname 의 새 instance_id 가 옛 인스턴스를 대체하면 그 장비의 진행 중 세션은 idle 로
  assert.equal((await relayState({ status: 'busy', reason: 'turn_started' })).status, 'busy');
  assert.ok((await heartbeat('inst-ghost-2')).status < 300, 'restarted manager instance registered');
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.status === 'idle' && d.reason === 'host_offline', 4000);
  const afterRestart = await call(`${sessionsUrl}/${sid}/prompt`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'after restart' }) });
  assert.equal(afterRestart.status, 202, `no 409 session_busy after the host restarted: ${afterRestart.text}`);
  assert.ok(requests.filter((r) => r.op === 'prompt').length >= 3, 'each accepted prompt reached the manager');

  stream.close();
});

// ─── 상호작용 contract: 세션 설정(모델 등) · slash command · 질문/폼(elicitation) ────────
//
// 매니저가 상태 패치로 config_options / available_commands 를 보내면 스냅샷에 실리고,
// 사용자는 POST config-option / POST elicitation 으로 set_config_option / elicitation op 을 낸다.
// awaiting_input 은 awaiting_permission 과 같은 대기 상태(409 session_busy, 유령 되돌림 대상)다.
test('interactive contract: config options + commands in the snapshot, set_config_option and elicitation ops, awaiting_input semantics', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const ds = app.get(getDataSourceToken());
  const base = `http://localhost:${port}`;

  const ws = await createAccount(app, getDataSourceToken, 'agent-sessions-interactive');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner-interactive', role: 'admin' });
  const ownerToken = app.get(AuthService).createSession(owner.id);
  const ownerHeaders = { Authorization: `Bearer ${ownerToken}`, 'X-Account-Id': ws.id, 'Content-Type': 'application/json' };
  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder-interactive', type: 'claude' });
  const managerId = agent.manager_agent_id;
  const managerKey = runtimeHostKeyForAgent(agent.id);
  await ds.getRepository('RuntimeHost').update({ id: managerId }, { name: 'rolf' }); // P4c-4: fixture managerId = host id
  const managerHeaders = { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' };
  const heartbeat = (instanceId) => call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      instance_id: instanceId, agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'rolf', plugin_version: 'test',
      cli: 'codex', cli_adapters: ['codex', 'claude'], acp_session_clis: ['codex', 'claude'], pid: 4242, started_at: new Date().toISOString(),
    }),
  });
  assert.ok((await heartbeat('inst-interactive-1')).status < 300);

  const requests = [];
  const onRequest = (payload) => requests.push(payload);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));
  const stream = await openSseStream(port, ownerToken, {});
  t.after(() => stream.close());

  const sid = 'codex-thread-77';
  const sessionsUrl = `${base}/api/agent-sessions/hosts/${managerId}/codex/sessions`;
  const relay = async (body) => {
    const res = await call(`${base}/api/agent/sessions/${managerId}/codex/${sid}/events`, { method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, events: [], ...body }) });
    assert.equal(res.status, 200, res.text);
    return res.body;
  };
  const configOptions = [
    { config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'gpt-fast', options: [{ value: 'gpt-fast', name: 'Fast' }, { value: 'gpt-smart', name: 'Smart', description: 'slower', group: 'Premium' }] },
    { config_id: 'fast_mode', name: 'Fast mode', category: 'model_config', type: 'boolean', current_value: false, options: [] },
    { config_id: '', name: 'dropped', category: 'x', type: 'select', current_value: null, options: [] },
  ];

  // 0. prompt(driver) → 매니저가 opened 상태로 설정·명령을 보낸다
  const prompt = await call(`${sessionsUrl}/${sid}/prompt`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'hi' }) });
  assert.equal(prompt.status, 202, prompt.text);
  const opened = await relay({ state: { status: 'ready', reason: 'opened', config_options: configOptions, available_commands: [{ name: 'review', description: 'Review', input_hint: 'focus' }, { name: 'compact', description: 'Compact' }, { name: '', description: 'dropped' }] } });
  assert.deepEqual(opened.live.config_options.map((o) => o.config_id), ['model', 'fast_mode'], 'options without an id are dropped');
  assert.deepEqual(opened.live.config_options[0].options[1], { value: 'gpt-smart', name: 'Smart', description: 'slower', group: 'Premium' });
  assert.deepEqual(opened.live.available_commands, [{ name: 'review', description: 'Review', input_hint: 'focus' }, { name: 'compact', description: 'Compact' }]);
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.config_options?.length === 2, 4000);

  // 1. set_config_option — 선택지 검증 + op payload
  const bad = await call(`${sessionsUrl}/${sid}/config-option`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ config_id: 'model', value: 'nope' }) });
  assert.equal(bad.status, 400, bad.text);
  assert.equal(bad.body.error, 'config_value_invalid');
  const setModel = await call(`${sessionsUrl}/${sid}/config-option`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ config_id: 'model', value: 'gpt-smart' }) });
  assert.equal(setModel.status, 202, setModel.text);
  const setBool = await call(`${sessionsUrl}/${sid}/config-option`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ config_id: 'fast_mode', value: true }) });
  assert.equal(setBool.status, 202, setBool.text);
  const ops = requests.filter((r) => r.op === 'set_config_option');
  assert.deepEqual(ops.map((r) => [r.config_id, r.config_value]), [['model', 'gpt-smart'], ['fast_mode', true]]);
  assert.equal(ops[0].session_id, sid);
  const noValue = await call(`${sessionsUrl}/${sid}/config-option`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ config_id: 'model' }) });
  assert.equal(noValue.status, 400);

  // 2. 질문/폼: awaiting_input 은 prompt 를 막고, 답은 elicitation op 으로 나간다
  const asked = await relay({
    events: [{ id: `${sid}:live:9`, seq: 9, turn_id: prompt.body.turn_id, type: 'elicitation_request', payload: { elicitation_id: 'elic-1', mode: 'form', message: 'Env?', schema: { type: 'object', properties: { env: { type: 'string', enum: ['dev', 'prod'] } }, required: ['env'] } }, created_at: new Date().toISOString() }],
    state: { status: 'awaiting_input', reason: 'elicitation' },
  });
  assert.equal(asked.relayed, 1, 'elicitation_request is an accepted event type');
  assert.equal(asked.live.status, 'awaiting_input');
  await stream.waitFor('agent_session_event', (d) => d?.session_id === sid && d.event?.type === 'elicitation_request', 4000);
  const whileAsked = await call(`${sessionsUrl}/${sid}/prompt`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'again' }) });
  assert.equal(whileAsked.status, 202, 'a pending question does not block the user from writing to the turn');
  assert.equal(whileAsked.body.live.status, 'awaiting_input', 'the question is still pending — the in-turn prompt changes nothing');
  const badAction = await call(`${sessionsUrl}/${sid}/elicitation`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ elicitation_id: 'elic-1', action: 'maybe' }) });
  assert.equal(badAction.status, 400);
  const badContent = await call(`${sessionsUrl}/${sid}/elicitation`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ elicitation_id: 'elic-1', action: 'accept', content: ['not', 'an', 'object'] }) });
  assert.equal(badContent.status, 400);
  const answered = await call(`${sessionsUrl}/${sid}/elicitation`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ elicitation_id: 'elic-1', action: 'accept', content: { env: 'prod' } }) });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.body.status, 'busy', 'answering hands the turn back to the agent');
  const elicitOp = requests.find((r) => r.op === 'elicitation');
  assert.equal(elicitOp.elicitation_id, 'elic-1');
  assert.equal(elicitOp.elicitation_action, 'accept');
  assert.deepEqual(elicitOp.elicitation_content, { env: 'prod' });
  const declined = await call(`${sessionsUrl}/${sid}/elicitation`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ elicitation_id: 'elic-2', action: 'decline' }) });
  assert.equal(declined.status, 200);
  assert.equal(requests.filter((r) => r.op === 'elicitation').at(-1).elicitation_content, null);

  const { AgentSessionsService: AsyncSessionsService } = await import(new URL('../dist/modules/agent-sessions/agent-sessions.service.js', import.meta.url));
  const service = app.get(AsyncSessionsService);
  await relay({ events: [{ id: 'async-question', seq: 12, turn_id: 'async-turn', type: 'elicitation_request', payload: {
    elicitation_id: 'async-1', mode: 'form', async: true, message: 'Summary?', schema: { type: 'object', properties: { q_1: { type: 'string' } }, required: ['q_1'] },
    tool_call_id: 'call_async-1', echo_text: 'Summary?\n- brief\n- detailed',
  } }], state: { status: 'busy', reason: 'async_question' } });
  const mirrored = await stream.waitFor('agent_session_event', d => d?.session_id === sid && d.event?.id === 'async-question', 4000);
  assert.equal(mirrored.data.event.payload.tool_call_id, 'call_async-1');
  assert.equal(mirrored.data.event.payload.echo_text, 'Summary?\n- brief\n- detailed');
  await relay({ events: [{ id: 'async-finished', seq: 13, turn_id: 'async-turn', type: 'turn', payload: { phase: 'finished', stop_reason: 'end_turn' } }], state: { status: 'ready', reason: 'turn_finished' } });
  assert.equal(service.pendingInteractions(managerId, 'codex', sid).find((r) => r.id === 'async-1').async, true, 'a nonblocking question survives the originating turn');
  const asyncAnswered = await call(`${sessionsUrl}/${sid}/elicitation`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ elicitation_id: 'async-1', action: 'accept', content: { q_1: 'brief' } }) });
  assert.equal(asyncAnswered.status, 200);
  assert.equal(service.pendingInteractions(managerId, 'codex', sid).some((r) => r.id === 'async-1'), false);

  // 3. plan / elicitation_decision 도 중계되는 타입이고, history 답의 live 가 설정·명령을 되살린다
  const more = await relay({ events: [
    { id: `${sid}:live:10`, seq: 10, turn_id: prompt.body.turn_id, type: 'plan', payload: { entries: [{ content: 'Deploy', priority: 'high', status: 'in_progress' }] }, created_at: new Date().toISOString() },
    { id: `${sid}:live:11`, seq: 11, turn_id: prompt.body.turn_id, type: 'elicitation_decision', payload: { elicitation_id: 'elic-1', action: 'accept', content: { env: 'prod' }, decided_by: 'user' }, created_at: new Date().toISOString() },
  ] });
  assert.equal(more.relayed, 2);
  const answeredHistory = new Set();
  const detailCall = call(`${sessionsUrl}/${sid}`, { headers: ownerHeaders });
  await waitFor(() => requests.some((r) => r.op === 'history' && !answeredHistory.has(r.request_id)), 'history rpc');
  const historyReq = requests.find((r) => r.op === 'history' && !answeredHistory.has(r.request_id));
  answeredHistory.add(historyReq.request_id);
  await call(`${base}/api/agent/sessions/rpc/${historyReq.request_id}`, { method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, ok: true, result: {
    session: { session_id: sid, cwd: '/home/parn/repo', title: 'Interactive', updated_at: '2026-09-19T00:00:00.000Z', source: 'awb' },
    events: [], truncated: false,
    live: { session_id: sid, status: 'ready', cwd: '/home/parn/repo', title: 'Interactive', resume_supported: true, current_mode: 'agent', available_modes: [{ id: 'agent', name: 'Agent' }, { id: 'read-only', name: 'Read only' }], config_options: [{ ...configOptions[0], current_value: 'gpt-smart' }, { ...configOptions[1], current_value: true }], available_commands: [{ name: 'status', description: 'Status' }] },
  } }) });
  const detail = await detailCall;
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.live.status, 'ready');
  assert.equal(detail.body.live.current_mode, 'agent');
  assert.deepEqual(detail.body.live.available_modes.map((m) => m.id), ['agent', 'read-only']);
  assert.equal(detail.body.live.config_options[0].current_value, 'gpt-smart', 'history live carries the manager-side config state');
  assert.deepEqual(detail.body.live.available_commands.map((c) => c.name), ['status']);

  // 3a2. 계정 정보 — 매니저가 보고한 대로 스냅샷에 실린다(모양이 어긋나면 통째로 null = "모른다")
  const withAuth = await relay({ state: { auth: { source: 'operator', kind: 'account', label: 'Codex Pro', detail: '', account: { email: 'parn@example.com', organization: 'KakaoVX', plan: 'pro' } }, reason: 'auth' } });
  assert.deepEqual(withAuth.live.auth, { source: 'operator', kind: 'account', label: 'Codex Pro', account: { email: 'parn@example.com', organization: 'KakaoVX', plan: 'pro' } }, 'empty detail is dropped, the rest is projected');
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.auth?.label === 'Codex Pro', 4000);
  assert.equal((await relay({ state: { auth: { kind: 'account', label: 'no source' }, reason: 'auth' } })).live.auth, null, 'a payload without a source is not trustworthy — treat it as unknown');
  assert.equal((await relay({ state: { auth: { source: 'credential', kind: 'api_key', label: 'Anthropic API key' }, reason: 'auth' } })).live.auth.source, 'credential');

  // 3a3. 로그인을 받지 못하고 시작한 세션 — 까닭이 화면까지 가고, 로그인을 받은 다음 프로세스가 지운다
  assert.equal(detail.body.live.logins_missing, null, 'a manager that does not know the field reports nothing');
  assert.equal((await relay({ state: { status: 'ready', reason: 'opened', logins_missing: 'HTTP 503, 3 tries' } })).live.logins_missing, 'HTTP 503, 3 tries');
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.logins_missing === 'HTTP 503, 3 tries', 4000);
  assert.equal((await relay({ state: { status: 'ready', reason: 'config' } })).live.logins_missing, 'HTTP 503, 3 tries', 'other state changes keep it');
  assert.equal((await relay({ state: { status: 'ready', reason: 'opened', logins_missing: null } })).live.logins_missing, null);

  // 3b. 프로세스가 없는 세션의 설정 변경은 409 가 아니라 매니저가 열게 한다(starting) — 첫 프롬프트 전에 모델을 고른다
  const idleSid = 'codex-thread-idle';
  const idleSet = await call(`${sessionsUrl}/${idleSid}/config-option`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ config_id: 'model', value: 'gpt-smart' }) });
  assert.equal(idleSet.status, 202, idleSet.text);
  assert.equal(idleSet.body.status, 'starting', 'an idle session is opened for the settings change');
  const idleOp = requests.filter((r) => r.op === 'set_config_option').at(-1);
  assert.equal(idleOp.session_id, idleSid);
  assert.equal(idleOp.config_value, 'gpt-smart');
  const idleMode = await call(`${sessionsUrl}/${idleSid}/mode`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ mode_id: 'read-only' }) });
  assert.equal(idleMode.status, 202, idleMode.text);
  assert.equal(requests.filter((r) => r.op === 'set_mode').at(-1).session_id, idleSid);
  // 턴 중에도 설정을 바꿀 수 있다 — 어댑터가 받아들이고(codex-acp 실측), 계속 묻는 게 번거로워
  // "Approve for me" 로 옮기고 싶은 순간이 바로 그때다. 승인 대기 중에도 마찬가지.
  assert.equal((await relay({ state: { status: 'busy', reason: 'turn_started' } })).live.status, 'busy');
  const busyMode = await call(`${sessionsUrl}/${sid}/mode`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ mode_id: 'read-only' }) });
  assert.equal(busyMode.status, 202, `mid-turn mode change is accepted: ${busyMode.text}`);
  assert.equal(busyMode.body.status, 'busy', 'and it does not disturb the running turn');
  assert.equal(requests.filter((r) => r.op === 'set_mode').at(-1).mode_id, 'read-only');
  assert.equal((await relay({ state: { status: 'awaiting_permission', reason: 'permission' } })).live.status, 'awaiting_permission');
  const waitingModel = await call(`${sessionsUrl}/${sid}/config-option`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ config_id: 'model', value: 'gpt-fast' }) });
  assert.equal(waitingModel.status, 202, `a change while a permission is pending is accepted: ${waitingModel.text}`);
  assert.equal(waitingModel.body.status, 'awaiting_permission', 'the pending approval is untouched');
  assert.equal((await relay({ state: { status: 'ready', reason: 'turn_finished' } })).live.status, 'ready');

  // 4. awaiting_input 도 유령 되돌림 대상이다 — 매니저 재시작이면 idle 로
  assert.equal((await relay({ state: { status: 'awaiting_input', reason: 'elicitation' } })).live.status, 'awaiting_input');
  assert.ok((await heartbeat('inst-interactive-2')).status < 300);
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.status === 'idle' && d.reason === 'host_offline', 4000);

  // 5. 하트비트의 agent_sessions 가 진실이다 — 매 하트비트(30초)마다 서버 메모리를 맞춘다
  const heartbeatWith = (agentSessions) => call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      instance_id: 'inst-interactive-2', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'rolf', plugin_version: 'test',
      cli: 'codex', cli_adapters: ['codex', 'claude'], acp_session_clis: ['codex', 'claude'], pid: 4242, started_at: new Date().toISOString(),
      ...(agentSessions !== undefined ? { agent_sessions: agentSessions } : {}),
    }),
  });
  assert.equal((await relay({ state: { status: 'busy', reason: 'turn_started' } })).live.status, 'busy');
  assert.ok((await heartbeatWith(undefined)).status < 300);
  // 구버전 매니저는 이 필드를 안 보낸다 — 그 하트비트는 상태를 건드리지 않아야 한다(스냅샷으로 확인).
  const stillBusy = await call(`${sessionsUrl}/${sid}/mode`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ mode_id: 'agent' }) });
  assert.equal(stillBusy.status, 202, stillBusy.text);
  assert.equal(stillBusy.body.status, 'busy', 'an old manager that does not report agent_sessions changes nothing');
  assert.ok((await heartbeatWith([])).status < 300, 'heartbeat: no live sessions');
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.status === 'idle' && d.reason === 'heartbeat', 4000);
  assert.ok((await heartbeatWith([{ cli: 'codex', session_id: sid, status: 'awaiting_permission' }])).status < 300, 'heartbeat: waiting for approval');
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.status === 'awaiting_permission' && d.reason === 'heartbeat', 4000);
  const duringHeartbeatWait = await call(`${sessionsUrl}/${sid}/prompt`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'x' }) });
  assert.equal(duringHeartbeatWait.status, 202, duringHeartbeatWait.text);
  assert.equal(duringHeartbeatWait.body.live.status, 'awaiting_permission', 'a heartbeat-reported waiting state survives an in-turn prompt');
  assert.ok((await heartbeatWith([{ cli: 'codex', session_id: sid, status: 'ready' }])).status < 300);
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.status === 'ready' && d.reason === 'heartbeat', 4000);

  // A delayed heartbeat must retain the runner's observation order through the HTTP controller.
  const version = { state_id: 'interactive-process', turn_id: 'interactive-turn' };
  await relay({ state: { status: 'busy', ...version, state_seq: 20 } });
  await heartbeatWith([{ cli: 'codex', session_id: sid, status: 'ready', ...version, state_seq: 21 }]);
  await heartbeatWith([{ cli: 'codex', session_id: sid, status: 'busy', ...version, state_seq: 20 }]);
  const latePatch = await relay({ state: { status: 'busy', ...version, state_seq: 20 } });
  assert.equal(latePatch.live.status, 'ready', 'heartbeat and event patches share the same ordered observation');

  // 5b. 고른 설정은 호스트×CLI 에 기억되고, 이후 open/prompt payload 에 실려 매니저가 다시 건다.
  //     이게 없으면 어댑터 프로세스가 회수될 때마다(유휴/다른 세션 왕복) 사용자의 선택이 사라진다.
  const settingsUrl = `${base}/api/agent-sessions/hosts/${managerId}/codex/settings`;
  // credential 을 한 번도 묶지 않은 호스트에도 선택지 캐시가 남아야 한다 — row 가 없다고 비워 두면
  // 새 세션 모달에 아무 선택기도 뜨지 않는다(그 호스트는 row 자체가 없다).
  const freshWs = await createAccount(app, getDataSourceToken, 'agent-sessions-fresh');
  const freshHeaders = { ...ownerHeaders, 'X-Account-Id': freshWs.id };
  const freshSettings = await call(`${base}/api/agent-sessions/hosts/${managerId}/codex/settings`, { headers: freshHeaders });
  assert.equal(freshSettings.status, 200, freshSettings.text);
  assert.deepEqual(freshSettings.body.known_config_options.map((o) => o.config_id), ['model', 'fast_mode'], 'a account with no settings row still sees what the live session offers');
  assert.deepEqual(freshSettings.body.default_config, { model: 'gpt-fast', fast_mode: true, __mode: 'agent' }, 'an ambient account header does not change the host owner or its defaults');

  const beforeRemember = await call(settingsUrl, { headers: ownerHeaders });
  assert.equal(beforeRemember.status, 200, beforeRemember.text);
  // `__mode` 는 레거시 set_mode 의 예약 키다 — 위 3b 의 mode 변경이 여기 기억됐다(턴 중 409 는 기억되지 않는다).
  // 위에서 고른 값들이 그대로 남아 있다(키마다 마지막 값). `__mode` 는 레거시 set_mode 의 예약 키다.
  assert.deepEqual(beforeRemember.body.default_config, { model: 'gpt-fast', fast_mode: true, __mode: 'agent' }, 'every config-option and mode call was remembered');
  // 캐시는 "마지막으로 어댑터가 말한 전체 목록" 이다(ACP 의 config_option_update 는 항상 전량을 보낸다).
  assert.deepEqual(beforeRemember.body.known_config_options.map((o) => o.config_id), ['model', 'fast_mode'], 'the adapter option list is cached for the new-session modal');
  assert.deepEqual(beforeRemember.body.known_config_options.find((o) => o.config_id === 'model').options.map((o) => o.value), ['gpt-fast', 'gpt-smart'], 'with its choices, so the modal can render a picker before any session exists');
  assert.equal(requests.filter((r) => r.op === 'set_config_option').at(-1).config_defaults.model, 'gpt-fast', 'the op carries the full remembered set');

  // backend(Claude backend profile) — 인스턴스 전역 목록에서 고르고, open payload 에 실린다.
  const backendRow = { id: 'gw', name: 'Gateway', protocol: 'anthropic-compatible', base_url: 'http://gw.local:9000', model: 'claude-gw', credential_ref: null, config: '{}' };
  await ds.getRepository('ClaudeBackendProfile').save(backendRow);
  const withBackends = await call(settingsUrl, { headers: ownerHeaders });
  assert.equal(withBackends.body.supports_backend, false, 'codex 는 Claude backend profile 을 받지 않는다');
  const claudeSettingsUrl = `${base}/api/agent-sessions/hosts/${managerId}/claude/settings`;
  const claudeSettings = await call(claudeSettingsUrl, { headers: ownerHeaders });
  assert.equal(claudeSettings.status, 200, claudeSettings.text);
  assert.equal(claudeSettings.body.supports_backend, true);
  assert.deepEqual(claudeSettings.body.backend_candidates.map((b) => [b.id, b.name, b.model]), [['gw', 'Gateway', 'claude-gw']]);
  assert.equal(claudeSettings.body.backend, null, '고르기 전에는 CLI 기본 엔드포인트');

  const badBackend = await call(claudeSettingsUrl, { method: 'PUT', headers: ownerHeaders, body: JSON.stringify({ credential_id: null, backend_profile_id: 'nope' }) });
  assert.equal(badBackend.status, 404, '없는 프로필은 거부한다');
  const codexBackend = await call(settingsUrl, { method: 'PUT', headers: ownerHeaders, body: JSON.stringify({ credential_id: null, backend_profile_id: 'gw' }) });
  assert.equal(codexBackend.status, 409, 'codex 에는 붙일 수 없다');
  const pinned = await call(claudeSettingsUrl, { method: 'PUT', headers: ownerHeaders, body: JSON.stringify({ credential_id: null, backend_profile_id: 'gw' }) });
  assert.equal(pinned.status, 200, pinned.text);
  assert.deepEqual([pinned.body.backend.id, pinned.body.backend.base_url], ['gw', 'http://gw.local:9000']);

  // 모달이 세션을 열기 전에 고르는 경로 — PUT 은 부분 갱신이고 null 은 키를 지운다
  const putDefaults = await call(settingsUrl, {
    method: 'PUT', headers: ownerHeaders,
    body: JSON.stringify({ credential_id: null, default_config: { mode: 'read-only' } }),
  });
  assert.equal(putDefaults.status, 200, putDefaults.text);
  assert.deepEqual(putDefaults.body.default_config, { model: 'gpt-fast', fast_mode: true, __mode: 'agent', mode: 'read-only' }, 'a partial patch keeps the other remembered values');
  const cleared = await call(settingsUrl, {
    method: 'PUT', headers: ownerHeaders,
    body: JSON.stringify({ credential_id: null, default_config: { fast_mode: null } }),
  });
  assert.equal(cleared.body.default_config.fast_mode, undefined, 'null clears a key (back to the adapter default)');
  const badDefault = await call(settingsUrl, {
    method: 'PUT', headers: ownerHeaders,
    body: JSON.stringify({ credential_id: null, default_config: { mode: { nested: true } } }),
  });
  assert.equal(badDefault.status, 400, 'only strings, booleans and null are storable');

  // 새로 여는 세션의 open payload 에 실린다
  const openWithDefaults = call(`${sessionsUrl}`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ cwd: '/home/parn/repo' }) });
  await waitFor(() => requests.some((r) => r.op === 'open' && r.cwd === '/home/parn/repo'), 'open rpc');
  const openReq = requests.find((r) => r.op === 'open' && r.cwd === '/home/parn/repo');
  assert.deepEqual(openReq.config_defaults, { model: 'gpt-fast', __mode: 'agent', mode: 'read-only' }, 'the manager is told what to restore');
  assert.equal(openReq.runtime_profile, null, 'codex sessions carry no Claude backend profile');

  // claude 세션을 열면 핀한 backend 가 payload 에 실린다 — 고르지 않았으면 null(전역 기본값으로 떨어지지 않는다).
  const claudeOpen = call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ cwd: '/home/parn/repo' }) });
  await waitFor(() => requests.some((r) => r.op === 'open' && r.cli === 'claude'), 'claude open rpc');
  const claudeOpenReq = requests.find((r) => r.op === 'open' && r.cli === 'claude');
  assert.equal(claudeOpenReq.runtime_profile?.id, 'gw');
  assert.equal(claudeOpenReq.runtime_profile?.base_url, 'http://gw.local:9000');
  assert.equal(claudeOpenReq.runtime_profile?.model, 'claude-gw');
  await call(`${base}/api/agent/sessions/rpc/${claudeOpenReq.request_id}`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({ manager_id: managerId, ok: true, result: { session_id: 'claude-backend-1', cwd: '/home/parn/repo', status: 'ready' } }),
  });
  assert.equal((await claudeOpen).status, 201);
  await call(`${base}/api/agent/sessions/rpc/${openReq.request_id}`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({ manager_id: managerId, ok: true, result: { session_id: 'codex-thread-defaults', cwd: '/home/parn/repo', status: 'ready' } }),
  });
  assert.equal((await openWithDefaults).status, 201);

  // 6. 서버가 처음 보는 세션에 매니저가 먼저 말을 걸면 상태는 배치에서 읽는다 — system 행 하나로 busy 유령을 만들지 않는다
  const { AgentSessionsService } = await import(new URL('../dist/modules/agent-sessions/agent-sessions.service.js', import.meta.url));
  const svc = app.get(AgentSessionsService);
  const seed = (sessionId, events, state) => call(`${base}/api/agent/sessions/${managerId}/codex/${sessionId}/events`, {
    method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, events, ...(state ? { state } : {}) }),
  });
  assert.equal((await seed('seed-system', [{ id: 'seed-system:1', seq: 1, turn_id: '', type: 'system', payload: { text: 'Model set to Smart.' }, created_at: new Date().toISOString() }], { config_options: [], reason: 'config_option' })).status, 200);
  assert.equal((await seed('seed-text', [{ id: 'seed-text:1', seq: 1, turn_id: 't9', type: 'text', payload: { text: 'working…' }, created_at: new Date().toISOString() }])).status, 200);
  assert.equal((await seed('seed-done', [{ id: 'seed-done:1', seq: 1, turn_id: 't9', type: 'turn', payload: { phase: 'finished', stop_reason: 'end_turn' }, created_at: new Date().toISOString() }])).status, 200);
  assert.equal(svc['live'].get(`${managerId}/codex/seed-system`).status, 'idle', 'a lone system row (settings change) does not seed a busy ghost');
  assert.equal(svc['live'].get(`${managerId}/codex/seed-text`).status, 'busy', 'turn-only rows (text) seed busy');
  assert.equal(svc['live'].get(`${managerId}/codex/seed-done`).status, 'ready', 'a finished turn seeds ready');

  stream.close();
});

// 세션 모달의 모델 선택지가 "되는 조합 / 안 되는 조합" 으로 갈리던 문제.
//
// 선택지의 출처는 세 단계다: (1) 이 호스트×CLI 로 세션을 열었을 때 캐시한 ACP configOptions,
// (2) 지금 살아 있는 세션의 선택지, (3) 하트비트의 available_models 로 합성한 model 옵션.
// 3번이 없던 동안에는 **한 번도 세션을 연 적 없는 조합**이면 모델을 아예 못 골랐다.
// 여기서 보는 것은 그 마지막 단계와, 그것이 앞 단계를 덮지 않는다는 것이다.
test('세션 CLI 설정: 세션을 연 적 없는 호스트×CLI 도 하트비트가 보고한 모델로 고를 수 있다', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService } = modules;
  const ds = app.get(getDataSourceToken());
  const base = `http://localhost:${port}`;

  const ws = await createAccount(app, getDataSourceToken, 'model-fallback');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner', role: 'admin' });
  const token = app.get(AuthService).createSession(owner.id);
  const headers = { Authorization: `Bearer ${token}`, 'X-Account-Id': ws.id, 'Content-Type': 'application/json' };

  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder', type: 'claude' });
  const managerId = agent.manager_agent_id;
  const managerKey = runtimeHostKeyForAgent(agent.id);
  await ds.getRepository('RuntimeHost').update({ id: managerId }, { name: 'rolf' }); // P4c-4: fixture managerId = host id

  // 매니저가 CLI별 모델 목록을 보고한다. 세션은 아직 한 번도 연 적이 없다.
  await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST',
    headers: { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      instance_id: 'inst-models', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'rolf',
      plugin_version: 'test', cli: 'mixed', cli_adapters: ['claude', 'opencode'],
      acp_session_clis: ['claude', 'opencode'], pid: 1, started_at: new Date().toISOString(),
      available_models: { claude: ['opus', 'sonnet'], opencode: ['opencode/big-pickle'] },
    }),
  });

  const settings = async (cli) => {
    const resp = await call(`${base}/api/agent-sessions/hosts/${managerId}/${cli}/settings`, { headers });
    assert.equal(resp.status, 200, resp.text);
    return resp.body;
  };

  const opencode = await settings('opencode');
  const modelOption = opencode.known_config_options.find((o) => o.category === 'model');
  assert.ok(modelOption, '세션을 연 적 없어도 모델 선택지가 있어야 한다');
  assert.equal(modelOption.config_id, 'model');
  assert.equal(modelOption.type, 'select');
  assert.deepEqual(modelOption.options.map((o) => o.value), ['opencode/big-pickle']);
  // 합성한 값은 "지금 고른 것" 이 아니다 — 세션이 열리면 어댑터가 실제 현재값을 알려준다.
  assert.equal(modelOption.current_value, null);

  const claude = await settings('claude');
  assert.deepEqual(
    claude.known_config_options.find((o) => o.category === 'model').options.map((o) => o.value),
    ['opus', 'sonnet'],
  );

  // 보고된 모델이 없는 CLI 는 빈 선택지 그대로다 — 없는 목록을 지어내지 않는다.
  const unknown = await settings('codex');
  assert.equal(unknown.known_config_options.some((o) => o.category === 'model'), false);
});

// A session adapter report is authoritative; inventory-only IDs cannot enter New session.
test('세션 CLI 설정: ACP 보고가 있으면 하트비트 모델을 덧붙이지 않는다', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService } = modules;
  const ds = app.get(getDataSourceToken());
  const base = `http://localhost:${port}`;

  const ws = await createAccount(app, getDataSourceToken, 'model-union');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner', role: 'admin' });
  const token = app.get(AuthService).createSession(owner.id);
  const headers = { Authorization: `Bearer ${token}`, 'X-Account-Id': ws.id, 'Content-Type': 'application/json' };

  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder', type: 'opencode' });
  const managerId = agent.manager_agent_id;
  const managerKey = runtimeHostKeyForAgent(agent.id);

  // ACP 가 보고한 선택지가 캐시돼 있다(세션을 한 번 연 상태).
  await ds.getRepository('AgentSessionCliSetting').save({
    account_id: ws.id, manager_id: managerId, cli: 'opencode', credential_id: null,
    default_config: '{}', backend_profile_id: null, updated_by: owner.id,
    known_config_options: JSON.stringify([{
      config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'opencode/big-pickle',
      options: [{ value: 'opencode/big-pickle', name: 'Big Pickle' }],
    }]),
  });
  // 그 뒤 호스트가 provider 를 하나 더 로그인해 모델이 늘었다.
  await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST',
    headers: { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      instance_id: 'inst-union', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'ralf',
      plugin_version: 'test', cli: 'mixed', cli_adapters: ['opencode'], acp_session_clis: ['opencode'],
      pid: 1, started_at: new Date().toISOString(),
      available_models: { opencode: ['opencode/big-pickle', 'opencode-go/glm-5.3'] },
      available_models_at: '2026-09-26T00:00:00.000Z',
    }),
  });

  const { HostModelsService } = await import('../dist/modules/agent-manager/host-models.service.js');
  await app.get(HostModelsService).reloadReportedModels();

  const resp = await call(`${base}/api/agent-sessions/hosts/${managerId}/opencode/settings`, { headers });
  assert.equal(resp.status, 200, resp.text);
  const modelOption = resp.body.known_config_options.find((o) => o.category === 'model');
  assert.equal(modelOption.current_value, 'opencode/big-pickle', 'ACP 가 준 현재값은 유지');
  assert.deepEqual(modelOption.options, [
    { value: 'opencode/big-pickle', name: 'Big Pickle' },
  ], 'the exact ACP report is used; inventory-only models are excluded');
});

// OpenCode 는 로그인한 provider 마다 모델을 전부 싣는다. 선택지를 200 개로 자르던 동안 provider 넷인
// ralf(212개)에서 맨 뒤 provider 의 모델이 세션 · 새 세션 · 팀 슬롯 목록에서 함께 사라졌다.
test('세션 설정: provider 가 많은 OpenCode 의 긴 모델 목록을 자르지 않는다', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService } = modules;
  const ds = app.get(getDataSourceToken());
  const base = `http://localhost:${port}`;

  const ws = await createAccount(app, getDataSourceToken, 'opencode-long-models');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner', role: 'admin' });
  const token = app.get(AuthService).createSession(owner.id);
  const headers = { Authorization: `Bearer ${token}`, 'X-Account-Id': ws.id, 'Content-Type': 'application/json' };
  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder', type: 'opencode' });
  const managerId = agent.manager_agent_id;
  const managerHeaders = { 'X-Agent-Key': runtimeHostKeyForAgent(agent.id), 'Content-Type': 'application/json' };
  await ds.getRepository('RuntimeHost').update({ id: managerId }, { name: 'ralf' });
  assert.ok((await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      instance_id: 'inst-long-models', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'ralf',
      plugin_version: 'test', cli: 'opencode', cli_adapters: ['opencode'], acp_session_clis: ['opencode'],
      pid: 1, started_at: new Date().toISOString(),
    }),
  })).status < 300);

  const providers = [['cloudflare-ai-gateway', 74], ['opencode', 80], ['github-copilot', 28], ['opencode-go', 30]];
  const models = providers.flatMap(([provider, count]) =>
    Array.from({ length: count }, (_, i) => ({ value: `${provider}/model-${i}`, name: `${provider}/Model ${i}` })));
  const wanted = 'opencode-go/model-29';
  assert.equal(models.at(-1).value, wanted);

  const sid = 'ses_long_models';
  const prompt = await call(`${base}/api/agent-sessions/hosts/${managerId}/opencode/sessions/${sid}/prompt`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'hi' }),
  });
  assert.equal(prompt.status, 202, prompt.text);
  const relayed = await call(`${base}/api/agent/sessions/${managerId}/opencode/${sid}/events`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({ manager_id: managerId, events: [], state: { status: 'ready', reason: 'opened', config_options: [
      { config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: wanted, options: models },
    ] } }),
  });
  assert.equal(relayed.status, 200, relayed.text);
  const live = relayed.body.live.config_options.find((o) => o.config_id === 'model');
  assert.equal(live.options.length, models.length, 'the session picker keeps every reported model');
  assert.equal(live.options.at(-1).value, wanted);

  // 새 세션 모달 · 팀 슬롯이 읽는 쪽(HostModelsService)에도 같은 목록이 간다.
  const settings = await call(`${base}/api/agent-sessions/hosts/${managerId}/opencode/settings`, { headers });
  assert.equal(settings.status, 200, settings.text);
  const known = settings.body.known_config_options.find((o) => o.category === 'model');
  assert.equal(known.options.length, models.length);
  assert.ok(known.options.some((o) => o.value === wanted));
});

// ─── 서버 재시작: 세션을 읽는 것이 driver 를 되찾는다 ────────────────────────────────
//
// driver 는 메모리에만 있다. 서버가 재시작하면(배포 push 한 번이면 일어난다) 사라지고, 매니저가
// 계속 보내오는 이벤트는 "받을 사람이 없다" 는 이유로 조용히 버려진다 — 서버는 세션을 저장하지
// 않으므로 그 대화는 화면에서 통째로 빈다. 진행 중이던 세션은 busy 라 prompt 가 409 고 Connect 도
// 안 나와서, driver 를 쓰기 동작으로만 잡던 예전 규칙에서는 되찾을 길이 아예 없었다(실측: 끝난
// 작업이 "Working" 인 채로 남고 그 뒤 대화가 하나도 안 보였다). 이제 history 로 읽기만 해도 잡는다.
for (const read of ['history', 'list']) test(`server restart: ${read} reclaims the driver so the live stream resumes`, async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const ds = app.get(getDataSourceToken());
  const base = `http://localhost:${port}`;

  const ws = await createAccount(app, getDataSourceToken, 'agent-sessions-redriver');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner-redriver', role: 'admin' });
  const ownerToken = app.get(AuthService).createSession(owner.id);
  const ownerHeaders = { Authorization: `Bearer ${ownerToken}`, 'X-Account-Id': ws.id, 'Content-Type': 'application/json' };
  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder-redriver', type: 'claude' });
  const managerId = agent.manager_agent_id;
  const managerKey = runtimeHostKeyForAgent(agent.id);
  await ds.getRepository('RuntimeHost').update({ id: managerId }, { name: 'rolf' }); // P4c-4: fixture managerId = host id
  const managerHeaders = { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' };
  assert.ok((await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      instance_id: 'inst-redriver', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'rolf', plugin_version: 'test',
      cli: 'claude', cli_adapters: ['claude'], acp_session_clis: ['claude'], pid: 4243, started_at: new Date().toISOString(),
    }),
  })).status < 300, 'manager registered');

  const requests = [];
  const onRequest = (payload) => requests.push(payload);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));
  const answered = new Set();
  const answerNext = async (op, body) => {
    await waitFor(() => requests.some((r) => r.op === op && !answered.has(r.request_id)), `${op} rpc`);
    const req = requests.find((r) => r.op === op && !answered.has(r.request_id));
    answered.add(req.request_id);
    const res = await call(`${base}/api/agent/sessions/rpc/${req.request_id}`, { method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, ...body }) });
    assert.equal(res.status, 200, res.text);
    return req;
  };
  const stream = await openSseStream(port, ownerToken, {});
  t.after(() => stream.close());

  // 이 앱은 "막 재시작한 서버" 다 — 이 세션에 대해 아무 기억이 없는데 매니저는 턴 도중이다.
  const sid = 'sess-redriver';
  const sessionsUrl = `${base}/api/agent-sessions/hosts/${managerId}/claude/sessions`;
  const relay = async (events, state) => {
    const res = await call(`${base}/api/agent/sessions/${managerId}/claude/${sid}/events`, {
      method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, events, ...(state ? { state } : {}) }),
    });
    assert.equal(res.status, 200, res.text);
    return res.body;
  };
  const textRow = (seq, text) => ({ id: `${sid}:live:${seq}`, seq, turn_id: 't9', type: 'text', payload: { text }, created_at: new Date().toISOString() });

  const orphan = await relay([textRow(1, 'still working')]);
  assert.equal(orphan.relayed, 1, 'the manager can relay into a session the restarted server has never seen');

  // 1. 아직 아무도 driver 가 아니다 — 이 프레임은 갈 곳이 없다.
  assert.equal((await stream.drainOfType('agent_session_event', 300)).length, 0, 'no driver yet, so nothing is delivered');

  // Either a detail view or a sidebar-only list must reattach the authorized viewer.
  const detailCall = call(read === 'history' ? `${sessionsUrl}/${sid}` : sessionsUrl, { headers: ownerHeaders });
  await answerNext(read, {
    ok: true,
    result: read === 'list' ? { sessions: [{ session_id: sid, cwd: '/home/parn/repo', title: 'Long turn', live_status: 'busy' }] } : {
      session: { session_id: sid, cwd: '/home/parn/repo', title: 'Long turn', updated_at: '2026-09-25T02:20:00.000Z', source: 'cli' },
      events: [textRow(1, 'still working')],
      truncated: false,
      live: { session_id: sid, cwd: '/home/parn/repo', title: 'Long turn', status: 'busy', resume_supported: true },
    },
  });
  const detail = await detailCall;
  assert.equal(detail.status, 200, detail.text);
  if (read === 'history') {
    assert.equal(detail.body.live.status, 'busy');
    assert.equal(detail.body.live.driver_user_id, owner.id, '세션을 읽은 사용자가 driver 가 된다');
  } else {
    assert.equal(detail.body[0].live_status, 'busy');
  }

  // 3. 이후 매니저가 중계하는 이벤트·상태가 그 사용자에게 흐른다 — 턴이 끝나면 화면도 따라 끝난다.
  await relay([textRow(2, 'done at last')]);
  await stream.waitFor('agent_session_event', (d) => d?.session_id === sid && d.event?.payload?.text === 'done at last', 4000);
  await relay([{ id: `${sid}:live:3`, seq: 3, turn_id: 't9', type: 'turn', payload: { phase: 'finished', stop_reason: 'end_turn' }, created_at: new Date().toISOString() }], { status: 'ready', reason: 'turn_finished' });
  await stream.waitFor('agent_session_update', (d) => d?.session?.session_id === sid && d.session.status === 'ready', 4000);

  stream.close();
});

// 에이전트가 답에 **경로로** 적은 이미지(`![alt](E:/…png)`) — Codex 데스크톱 앱이 자기 장비 파일로
// 그리는 것을 AWB 는 Runtime Host 매니저에게 `local_image` RPC 로 받아 그린다.
test('local image: 경로를 매니저에 묻고 바이트를 그 mime 으로, 실패는 사유 있는 상태 코드로 돌려준다', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const base = `http://localhost:${port}`;
  const ws = await createAccount(app, getDataSourceToken, 'agent-sessions-local-image');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner-li', role: 'admin' });
  const ownerHeaders = { Authorization: `Bearer ${app.get(AuthService).createSession(owner.id)}`, 'X-Account-Id': ws.id };
  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder-li', type: 'claude' });
  const managerId = agent.manager_agent_id;
  const managerHeaders = { 'X-Agent-Key': runtimeHostKeyForAgent(agent.id), 'Content-Type': 'application/json' };
  const heartbeat = await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      instance_id: 'inst-li-1', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'ralf', plugin_version: 'test',
      cli: 'codex', cli_adapters: ['codex'], acp_session_clis: ['codex'], pid: 4243, started_at: new Date().toISOString(),
    }),
  });
  assert.ok(heartbeat.status < 300, heartbeat.text);

  const requests = [];
  const onRequest = (payload) => requests.push(payload);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));

  const SID = '019d5d74-427c-7d13-b1c4-a54e0081374a';
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const path = 'E:/Repository/txiv/emberdelve/Docs/ui facilities/town_forge_weapons.png';
  // 매니저 응답을 하나 정해 두고 요청을 보낸다 — 응답이 오기 전까지 GET 은 매달려 있다.
  const ask = async (managerBody, { imagePath = path, cwd = 'E:/Repository/txiv' } = {}) => {
    const seen = requests.length;
    const pending = fetch(`${base}/api/agent-sessions/hosts/${managerId}/codex/sessions/${SID}/local-image?${new URLSearchParams({ path: imagePath, cwd })}`, { headers: ownerHeaders });
    await waitFor(() => requests.length > seen, 'local_image request');
    const req = requests[requests.length - 1];
    await call(`${base}/api/agent/sessions/rpc/${req.request_id}`, { method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, ...managerBody }) });
    const res = await pending;
    return { req, res, bytes: Buffer.from(await res.arrayBuffer()) };
  };

  const ok = await ask({ ok: true, result: { base64: PNG.toString('base64'), mime_type: 'image/png', path } });
  assert.deepEqual(
    { op: ok.req.op, session_id: ok.req.session_id, image_path: ok.req.image_path, cwd: ok.req.cwd, manager: ok.req.manager_id },
    { op: 'local_image', session_id: SID, image_path: path, cwd: 'E:/Repository/txiv', manager: managerId },
    '경로(공백 포함)와 cwd 가 그대로 매니저에게 간다',
  );
  assert.equal(ok.res.status, 200);
  assert.equal(ok.res.headers.get('content-type'), 'image/png');
  assert.equal(ok.res.headers.get('cache-control'), 'no-store', '같은 경로는 다시 그려질 수 있다 — 경로로 캐시하지 않는다');
  assert.equal(ok.bytes.equals(PNG), true);

  const svg = await ask({ ok: true, result: { base64: Buffer.from('<svg/>').toString('base64'), mime_type: 'image/svg+xml' } });
  assert.equal(svg.res.headers.get('content-type'), 'application/octet-stream', 'SVG mime 은 그대로 내보내지 않는다(스크립트)');

  const notImage = await ask({ ok: false, error: 'Not an image file', code: 'not_image' });
  assert.equal(notImage.res.status, 415);
  assert.match(JSON.parse(notImage.bytes.toString()).message, /Not an image/);

  const outdated = await ask({ ok: false, error: 'Unknown RPC op local_image', code: 'bad_request' });
  assert.equal(outdated.res.status, 501);
  assert.equal(JSON.parse(outdated.bytes.toString()).error, 'manager_outdated', '구버전 매니저는 업데이트하라고 알려 준다');

  const empty = await call(`${base}/api/agent-sessions/hosts/${managerId}/codex/sessions/${SID}/local-image?path=`, { headers: ownerHeaders });
  assert.equal(empty.status, 400);
});

// 답에 경로로 적은 영상(`![데모](./out/demo.mp4)`)과 3D 모델(`![펜 트레이](./pen-tray.step)`) — 파일 하나가 RPC 응답
// 하나의 상한을 넘기므로 매니저가 조각으로 읽어 주고, 화면이 `Range` 로 이어 받는다. 서버는 조각을 저장하지 않고
// 206 + Content-Range 로 흘려보낸다.
test('local video and 3D model: Range 조각을 매니저에 묻고 206 · Content-Range · ETag 로, 이상한 답과 범위는 사유 있는 상태 코드로', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const base = `http://localhost:${port}`;
  const ws = await createAccount(app, getDataSourceToken, 'agent-sessions-local-video');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner-lv', role: 'admin' });
  const ownerHeaders = { Authorization: `Bearer ${app.get(AuthService).createSession(owner.id)}`, 'X-Account-Id': ws.id };
  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder-lv', type: 'claude' });
  const managerId = agent.manager_agent_id;
  const managerHeaders = { 'X-Agent-Key': runtimeHostKeyForAgent(agent.id), 'Content-Type': 'application/json' };
  const heartbeat = await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      instance_id: 'inst-lv-1', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'ragnar', plugin_version: 'test',
      cli: 'claude', cli_adapters: ['claude'], acp_session_clis: ['claude'], pid: 4244, started_at: new Date().toISOString(),
    }),
  });
  assert.ok(heartbeat.status < 300, heartbeat.text);

  const requests = [];
  const onRequest = (payload) => requests.push(payload);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));

  const SID = '019d5d74-427c-7d13-b1c4-a54e0081375b';
  const path = './out/bohol pool.mp4';
  const urlOf = (endpoint, file) => `${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/${SID}/${endpoint}?${new URLSearchParams({ path: file, cwd: '/home/u/dive' })}`;
  const url = urlOf('local-video', path);
  const MP4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex');
  const chunk = (offset, bytes, extra = {}) => ({
    ok: true,
    result: { base64: bytes.toString('base64'), mime_type: 'video/mp4', size: 100, offset, mtime_ms: 1730000000123, path, ...extra },
  });
  const ask = async (managerBody, range, target = url) => {
    const seen = requests.length;
    const pending = fetch(target, { headers: { ...ownerHeaders, ...(range === undefined ? {} : { Range: range }) } });
    await waitFor(() => requests.length > seen, 'local file request');
    const req = requests[requests.length - 1];
    await call(`${base}/api/agent/sessions/rpc/${req.request_id}`, { method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: managerId, ...managerBody }) });
    const res = await pending;
    return { req, res, bytes: Buffer.from(await res.arrayBuffer()) };
  };

  const first = await ask(chunk(0, MP4), 'bytes=0-');
  assert.deepEqual(
    { op: first.req.op, session_id: first.req.session_id, image_path: first.req.image_path, cwd: first.req.cwd, offset: first.req.offset, length: first.req.length },
    { op: 'local_video', session_id: SID, image_path: path, cwd: '/home/u/dive', offset: 0, length: undefined },
    '끝이 없는 Range 는 길이를 매니저의 조각 상한에 맡긴다',
  );
  assert.equal(first.res.status, 206);
  assert.equal(first.res.headers.get('content-type'), 'video/mp4');
  assert.equal(first.res.headers.get('content-range'), `bytes 0-${MP4.length - 1}/100`);
  assert.equal(first.res.headers.get('accept-ranges'), 'bytes');
  assert.equal(first.res.headers.get('etag'), '"100-1730000000123"', '화면이 조각 사이에 바뀐 파일을 알아채는 값');
  assert.equal(first.res.headers.get('cache-control'), 'no-store');
  assert.ok(first.bytes.equals(MP4));

  const bounded = await ask(chunk(24, Buffer.alloc(10, 1)), 'bytes=24-33');
  assert.deepEqual([bounded.req.offset, bounded.req.length], [24, 10], '끝이 있으면 길이로 넘긴다');
  assert.equal(bounded.res.headers.get('content-range'), 'bytes 24-33/100');

  const noRange = await ask(chunk(0, MP4));
  assert.deepEqual([noRange.req.offset, noRange.res.status], [0, 206], 'Range 가 없으면 처음부터');

  const misaligned = await ask(chunk(8, MP4), 'bytes=0-');
  assert.equal(misaligned.res.status, 422, '요청한 자리에서 시작하지 않는 조각을 이어 붙이면 영상이 깨진다');
  assert.equal(JSON.parse(misaligned.bytes.toString()).error, 'video_chunk_invalid');
  const overflow = await ask(chunk(96, MP4), 'bytes=96-');
  assert.equal(overflow.res.status, 422, '파일 크기를 넘치는 조각');

  const html = await ask(chunk(0, MP4, { mime_type: 'text/html' }), 'bytes=0-');
  assert.equal(html.res.headers.get('content-type'), 'application/octet-stream', '영상 계열이 아닌 mime 은 그대로 내보내지 않는다');

  const notVideo = await ask({ ok: false, error: 'Not a video file (mp4, …): ./out/notes.txt', code: 'not_video' }, 'bytes=0-');
  assert.equal(notVideo.res.status, 415);
  assert.match(JSON.parse(notVideo.bytes.toString()).message, /Not a video file/);
  const outside = await ask({ ok: false, error: 'Range starts at 200, outside the 100-byte file.', code: 'bad_range' }, 'bytes=200-');
  assert.equal(outside.res.status, 416);
  const tooLarge = await ask({ ok: false, error: 'Video is 250MB — over the 200MB cap.', code: 'too_large' }, 'bytes=0-');
  assert.equal(tooLarge.res.status, 413);
  const outdated = await ask({ ok: false, error: 'Unknown RPC op local_video', code: 'bad_request' }, 'bytes=0-');
  assert.equal(outdated.res.status, 501);
  assert.equal(JSON.parse(outdated.bytes.toString()).error, 'manager_outdated', '구버전 매니저는 업데이트하라고 알려 준다');

  // 3D 모델은 같은 길을 `local-model` 로 지난다.
  const modelUrl = urlOf('local-model', './.awb/3d/pen tray.step');
  const STEP = Buffer.from('ISO-10303-21;\nHEADER;\n');
  const model = await ask(chunk(0, STEP, { mime_type: 'model/step' }), 'bytes=0-', modelUrl);
  assert.deepEqual([model.req.op, model.req.image_path, model.req.cwd, model.req.offset], ['local_model', './.awb/3d/pen tray.step', '/home/u/dive', 0]);
  assert.deepEqual([model.res.status, model.res.headers.get('content-type'), model.res.headers.get('etag')], [206, 'model/step', '"100-1730000000123"']);
  assert.ok(model.bytes.equals(STEP));
  const disguised = await ask(chunk(0, STEP, { mime_type: 'video/mp4' }), 'bytes=0-', modelUrl);
  assert.equal(disguised.res.headers.get('content-type'), 'application/octet-stream', '3D 모델 계열이 아닌 mime 은 그대로 내보내지 않는다');
  const notModel = await ask({ ok: false, error: 'Not a 3D model file', code: 'not_model' }, 'bytes=0-', modelUrl);
  assert.equal(notModel.res.status, 415);
  const oldManager = await ask({ ok: false, error: 'Unknown RPC op local_model', code: 'bad_request' }, 'bytes=0-', modelUrl);
  assert.equal(oldManager.res.status, 501);
  assert.match(JSON.parse(oldManager.bytes.toString()).message, /Update the agent manager .* 3D models/);

  // 화면이 쓰지 않는 Range 모양은 매니저까지 가지 않는다.
  const before = requests.length;
  for (const range of ['bytes=-500', 'bytes=0-10,20-30', 'items=0-1', 'bytes=10-5']) {
    const bad = await call(url, { headers: { ...ownerHeaders, Range: range } });
    assert.equal(bad.status, 416, range);
  }
  const empty = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/${SID}/local-video?path=`, { headers: ownerHeaders });
  assert.equal(empty.status, 400);
  assert.equal(requests.length, before, '거절한 요청은 Runtime Host 에 닿지 않는다');
});

// 원격 서버에서 89MB 세션이 한 시간 동안 열리지 않았다 — 매니저의 RPC 응답이 413 으로 버려질 때마다 화면은
// 40초 타임아웃만 봤다. 매니저가 보낼 수 있는 가장 큰 정상 응답(이미지 8MiB → base64 10.7MiB)이 서버의 일반
// JSON 상한(10MB)을 넘었으므로, RPC 응답 경로는 그보다 큰 상한으로 받고 gzip 본문도 푼다.
test('rpc reply: the largest image the manager can send (gzip, over the general 10MB cap) reaches the user; too_large maps to 413', async (t) => {
  const { gzipSync } = await import('node:zlib');
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const base = `http://localhost:${port}`;
  const ws = await createAccount(app, getDataSourceToken, 'agent-sessions-rpc-size');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner-rs', role: 'admin' });
  const ownerHeaders = { Authorization: `Bearer ${app.get(AuthService).createSession(owner.id)}`, 'X-Account-Id': ws.id };
  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder-rs', type: 'claude' });
  const managerId = agent.manager_agent_id;
  const managerKey = runtimeHostKeyForAgent(agent.id);
  const heartbeat = await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      instance_id: 'inst-rs-1', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'ralf', plugin_version: 'test',
      cli: 'claude', cli_adapters: ['claude'], acp_session_clis: ['claude'], pid: 4244, started_at: new Date().toISOString(),
    }),
  });
  assert.ok(heartbeat.status < 300, heartbeat.text);

  const requests = [];
  const onRequest = (payload) => requests.push(payload);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));

  const SID = '11111111-2222-4333-8444-5555555555aa';
  const ask = async (managerBody) => {
    const seen = requests.length;
    const pending = fetch(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/${SID}/image/abc123`, { headers: ownerHeaders });
    await waitFor(() => requests.length > seen, 'image request');
    const req = requests[requests.length - 1];
    const raw = JSON.stringify({ manager_id: managerId, ...managerBody });
    const reply = await call(`${base}/api/agent/sessions/rpc/${req.request_id}`, {
      method: 'POST',
      headers: { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      body: gzipSync(raw),
    });
    const res = await pending;
    return { raw, reply, res, bytes: Buffer.from(await res.arrayBuffer()) };
  };

  const image = Buffer.alloc(8 * 1024 * 1024, 7);
  const big = await ask({ ok: true, result: { base64: image.toString('base64') } });
  assert.ok(Buffer.byteLength(big.raw) > 10 * 1024 * 1024, 'the reply is over the general JSON cap once inflated');
  assert.equal(big.reply.status, 200, big.reply.text);
  assert.equal(big.res.status, 200);
  assert.equal(big.bytes.equals(image), true, 'the bytes arrive intact');

  // A new manager answers in chunks. The browser still gets one binary file.
  const start = requests.length;
  const pending = fetch(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/${SID}/image/def456`, { headers: ownerHeaders })
    .then(async res => ({ status: res.status, bytes: Buffer.from(await res.arrayBuffer()) }));
  const tail = Buffer.from('last five');
  for (const [i, bytes] of [image, tail].entries()) {
    await waitFor(() => requests.length > start + i, 'image chunk');
    const request = requests[start + i];
    assert.equal(request.offset, i * image.length);
    const reply = await call(`${base}/api/agent/sessions/rpc/${request.request_id}`, {
      method: 'POST', headers: { 'X-Agent-Key': managerKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manager_id: managerId, ok: true, result: {
        base64: bytes.toString('base64'), offset: request.offset, size: image.length + tail.length,
      } }),
    });
    assert.equal(reply.status, 200);
  }
  const restored = await pending;
  assert.equal(restored.status, 200);
  assert.ok(restored.bytes.equals(Buffer.concat([image, tail])));

  const tooLarge = await ask({ ok: false, error: 'rejected as too large (HTTP 413)', code: 'too_large' });
  assert.equal(tooLarge.res.status, 413, 'the user sees the reason right away instead of a 30–40s timeout');
});

// prompt 에 이미지를 함께 보내면 바이트가 매니저로 전달된다 — opencode 가 ACP Image 블록으로
// 받아 보는(1.18.34 `promptCapabilities.image` 실측) 네이티브 경로다. 서버는 저장하지 않는다.
test('prompt with images forwards bytes to the manager; bad input is rejected with a reason', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const base = `http://localhost:${port}`;
  const ws = await createAccount(app, getDataSourceToken, 'agent-sessions-prompt-images');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner-pi', role: 'admin' });
  const ownerHeaders = { Authorization: `Bearer ${app.get(AuthService).createSession(owner.id)}`, 'X-Account-Id': ws.id, 'Content-Type': 'application/json' };
  const agent = await createAgent(app, getDataSourceToken, ws.id, { name: 'coder-pi', type: 'claude' });
  const managerId = agent.manager_agent_id;
  const managerHeaders = { 'X-Agent-Key': runtimeHostKeyForAgent(agent.id), 'Content-Type': 'application/json' };
  const heartbeat = await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      instance_id: 'inst-pi-1', agent_id: managerId, host_id: managerId, mode: 'manager', hostname: 'rolf', plugin_version: 'test',
      cli: 'claude', cli_adapters: ['claude'], acp_session_clis: ['claude'], pid: 4244, started_at: new Date().toISOString(),
    }),
  });
  assert.ok(heartbeat.status < 300, heartbeat.text);

  const requests = [];
  const onRequest = (payload) => requests.push(payload);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));

  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const ask = (sid, body) => call(
    `${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/${sid}/prompt`,
    { method: 'POST', headers: ownerHeaders, body: JSON.stringify(body) },
  );

  const ok = await ask('sess-pi-1', { text: 'look at this', images: [{ base64: PNG_B64, mime_type: 'image/png' }] });
  assert.equal(ok.status, 202, ok.text);
  const req = requests.find((r) => r.op === 'prompt');
  assert.deepEqual(req.images, [{ base64: PNG_B64, mime_type: 'image/png' }], '바이트가 그대로 매니저에게 간다');
  assert.equal(req.text, 'look at this');

  const imagesOnly = await ask('sess-pi-2', { text: '  ', images: [{ base64: PNG_B64, mime_type: 'image/jpeg' }] });
  assert.equal(imagesOnly.status, 202, '텍스트 없이 그림만으로도 턴이 열린다');

  const svg = await ask('sess-pi-3', { text: 'x', images: [{ base64: PNG_B64, mime_type: 'image/svg+xml' }] });
  assert.equal(svg.status, 415);
  assert.equal(svg.body.error, 'image_not_supported');

  const empty = await ask('sess-pi-4', { text: '  ' });
  assert.equal(empty.status, 400);

  const tooMany = await ask('sess-pi-5', {
    text: 'x',
    images: Array.from({ length: 6 }, () => ({ base64: PNG_B64, mime_type: 'image/png' })),
  });
  assert.equal(tooMany.status, 413);
  assert.equal(tooMany.body.error, 'too_many_images');

  const mib = 1024 * 1024;
  const maxImage = { base64: Buffer.alloc(20 * mib, 7).toString('base64'), mime_type: 'image/png' };
  const text = '\u0001'.repeat(100_000);
  const large = await ask('sess-pi-large', { text, images: Array(5).fill(maxImage) });
  assert.equal(large.status, 202, large.text);
  assert.equal(requests.at(-1).images.length, 5);
  assert.ok(requests.at(-1).images.every(image => image.base64 === maxImage.base64));
  assert.ok(requests.at(-1).text === text);
  requests.length = 0;

  const oversized = await ask('sess-pi-too-large', {
    images: [...Array(4).fill(maxImage), { ...maxImage, base64: Buffer.alloc(20 * mib + 1).toString('base64') }],
  });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.body.error, 'image_too_large');
  assert.equal(requests.length, 0, 'invalid images are never dispatched');

  const upload = async (...sizes) => {
    const form = new FormData();
    form.append('text', 'first\nsecond');
    for (const size of sizes) form.append('images', new Blob([Buffer.alloc(size, 7)], { type: 'image/png' }), 'image');
    const headers = { ...ownerHeaders };
    delete headers['Content-Type'];
    return call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-pi-files/prompt`,
      { method: 'POST', headers, body: form });
  };
  const single = await upload(100 * mib);
  assert.equal(single.status, 202, single.text);
  assert.equal(requests.at(-1).text, 'first\nsecond');
  assert.equal(Buffer.byteLength(requests.at(-1).images[0].base64, 'base64'), 100 * mib);
  assert.equal(requests.at(-1).images[0].mime_type, 'image/png');
  requests.length = 0;
  assert.equal((await upload(60 * mib, 40 * mib + 1)).status, 413);
  assert.equal(requests.length, 0);

  // Only prompt uploads get this budget, not adjacent session operations.
  const otherRoute = await call(`${base}/api/agent-sessions/hosts/${managerId}/claude/sessions/sess-pi-1/cancel`, {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ images: [maxImage] }),
  });
  assert.equal(otherRoute.status, 413);
  assert.match(otherRoute.body.error, /File too large/);
  assert.equal(requests.length, 0);
});
