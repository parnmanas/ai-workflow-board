import { openSseStream } from './helpers/sse-listener.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAgent, createUser, createAccount, runtimeHostKeyForAgent, createApiKey } from './helpers/fixtures.mjs';

process.env.AGENT_DEV_MODE = 'false';

test('session retention is owner-scoped, preserves overrides and pins, and previews before the first run', async t => {
  const { app, port, modules: { getDataSourceToken, AuthService } } = await bootApp();
  t.after(() => closeTestApp(app));
  const { SessionCleanupService, sessionGuards } = await import('../dist/modules/agent-sessions/session-cleanup.service.js');
  const { AgentSessionsService } = await import('../dist/modules/agent-sessions/agent-sessions.service.js');
  const ds = app.get(getDataSourceToken());
  const service = app.get(SessionCleanupService);
  const user = await createUser(app, getDataSourceToken);
  const stranger = await createUser(app, getDataSourceToken);
  const account = await createAccount(app, getDataSourceToken, 'cleanup', { ownerUserId: user.id });
  const other = await createAccount(app, getDataSourceToken, 'other', { ownerUserId: stranger.id });
  const host = await createAgent(app, getDataSourceToken, account.id, { type: 'manager' });
  const manager_id = host.id;
  const send = async (body, as = user) => fetch('http://localhost:' + port + '/api/agent-sessions/cleanup', {
    method: 'POST', body: JSON.stringify(body), headers: {
      'X-Account-Id': account.id, 'Content-Type': 'application/json', Authorization: 'Bearer ' + app.get(AuthService).createSession(as.id),
    },
  });
  const execute = args => service.execute(account.id, user.id, args);
  assert.equal((await send({ action: 'get' }, stranger)).status, 403);
  assert.deepEqual((await (await send({ action: 'get' })).json()).effective, { enabled: true, days: 10, trash_days: 7 });
  await assert.rejects(service.execute(other.id, stranger.id, { action: 'run', manager_id }), { status: 403 });
  const policy = { enabled: false, days: 365, trash_days: 0 };
  for (const invalid of [{ days: 0 }, { days: 366 }, { trash_days: -1 }, { enabled: 'false' }]) {
    assert.equal((await send({ action: 'set', policy: { ...policy, ...invalid } })).status, 400);
  }
  await execute({ action: 'set', policy });
  assert.deepEqual((await execute({ action: 'get', manager_id })).effective, policy);
  assert.deepEqual(await service.execute(account.id, user.id, { action: 'run', manager_id }, true), {});
  const baseUrl = 'http://localhost:' + port;
  const hostKey = runtimeHostKeyForAgent(host.id);
  const client = new McpClient({ baseUrl, apiKey: hostKey });
  t.after(() => client.close());
  const restricted = await createApiKey(app, getDataSourceToken, null, { accountId: account.id, hostId: host.id, scope: 'read' });
  const denied = new McpClient({ baseUrl, apiKey: restricted.raw_key });
  t.after(() => denied.close());
  assert.equal((await denied.callTool('get_session_cleanup', { manager_id })).isError, true);
  assert.equal((await client.callTool('get_session_cleanup', { manager_id })).effective.days, 365);
  const headers = { 'X-Agent-Key': hostKey, 'Content-Type': 'application/json' };
  assert.ok((await fetch(baseUrl + '/api/agent/instance-heartbeat', { method: 'POST', headers, body: JSON.stringify({
    instance_id: 'retention', agent_id: host.id, host_id: host.id, mode: 'manager', hostname: 'fixture', manager_capabilities: ['session_cleanup'],
    cli: 'codex', cli_adapters: ['codex'], acp_session_clis: ['codex'], pid: 1234, started_at: new Date().toISOString(),
  }) })).ok);
  const stream = await openSseStream(port, hostKey);
  t.after(() => stream.close());
  const preflight = client.callTool('preview_session_cleanup', { manager_id });
  const request = (await stream.waitFor('agent_session_request', e => e.payload?.op === 'session_cleanup')).data.payload;
  assert.equal(request.session_cleanup.action, 'preview');
  assert.equal(request.session_cleanup.days, 365);
  const reply = key => fetch(baseUrl + '/api/agent/sessions/rpc/' + request.request_id, {
    method: 'POST', headers: { ...headers, 'X-Agent-Key': key }, body: JSON.stringify({ manager_id, ok: true, result: { count: 42 } }),
  });
  assert.equal((await reply(restricted.raw_key)).status, 404);
  assert.equal((await reply(hostKey)).status, 200);
  assert.equal((await preflight).count, 42);
  const override = { enabled: true, days: 1, trash_days: 14 };
  await execute({ action: 'set', manager_id, policy: override });
  const ref = { cli: 'claude', manager_id };
  const pin = { action: 'pin', ...ref, session_id: 'saved' };
  assert.equal((await execute({ ...pin, pinned: true })).pinned, true);
  assert.equal((await execute(pin)).pinned, true);
  await ds.getRepository('SystemSetting').save({ key: 'operator.sessions', value: JSON.stringify([{ ...ref, session_id: 'operator' }]) });
  for (const status of ['queued','pending','sent']) await ds.getRepository('AgentSessionPromptProposal').insert({
    account_id: account.id, user_id: user.id, operator_id: 'op', operator_name: 'Ops', ...ref, session_id: status, text: 'work', status,
  });
  await ds.getRepository('AgentSessionExecution').insert({ ...ref, account_id: other.id, session_id: 'foreign' });
  const guards = await sessionGuards(ds, account.id, manager_id);
  for (const [id, reason] of [['saved','pinned'], ['operator','operator'], ['queued','pending'], ['pending','pending'], ['foreign','owner']]) {
    assert.ok(guards.some(r => r.session_id === id && r.reason === reason));
  }
  assert.ok(!guards.some(r => r.session_id === 'sent'));
  const commands = [];
  t.mock.method(app.get(AgentSessionsService), 'sessionCleanup', async (_a, _u, id, cmd) => {
    assert.equal(id, manager_id);
    commands.push(cmd);
    return { items: [{ cli: 'claude', session_id: 'old' }], count: 1, size_bytes: 100, skipped: {}, at: new Date().toISOString() };
  });
  await execute({ action: 'run', manager_id });
  assert.deepEqual(commands.map(c => c.action), ['preview','run']);
  assert.deepEqual(commands[1].candidates, ['claude:old']);
  assert.equal(commands[1].days, 1);
  const saved = await execute({ action: 'get', manager_id });
  assert.deepEqual(saved.override, override);
  assert.equal(saved.first_preview.count, 1);
  assert.equal(saved.first_preview.items, undefined);
  assert.equal((await execute({ action: 'set', manager_id, policy: null })).effective.days, 365);
  assert.equal((await execute({ ...pin, pinned: false })).pinned, false);
});
