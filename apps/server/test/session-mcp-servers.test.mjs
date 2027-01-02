// Settings → Session MCP servers over HTTP, and the way of a definition to a host (docs/session-mcp-servers.md). Pinned:
//   1. Values are stored encrypted and never come back in clear to the settings page; the host gets them in clear with
//      its own key, only for its own account and only the servers meant for it.
//   2. Another account sees, changes and checks nothing of it — not even an administrator.
//   3. A check is answered by each host itself. Only the id of the server travels to it, and only that host can answer.
//
// Run: node --test test/session-mcp-servers.test.mjs (needs dist)

import assert from 'node:assert/strict';
import test from 'node:test';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { openSseStream } from './helpers/sse-listener.mjs';

// Dev mode would skip the check of the host keys.
process.env.AGENT_DEV_MODE = 'false';

const TOKEN = 'Bearer abcdefghijkl';

test('an account\'s MCP servers: kept secret, given to its own hosts, checked by them', async (t) => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const { activityEvents, AuthService, getDataSourceToken } = modules;
  const { EVENT_TYPES } = await import('../dist/modules/events/event-registry.js');
  const ds = app.get(getDataSourceToken());
  const base = `http://127.0.0.1:${port}`;

  const owner = await createUser(app, getDataSourceToken, { name: 'mcp-owner', role: 'user' });
  const admin = await createUser(app, getDataSourceToken, { name: 'mcp-admin', role: 'admin' });
  const mine = await createAccount(app, getDataSourceToken, 'mcp', { ownerUserId: owner.id });
  const theirs = await createAccount(app, getDataSourceToken, 'mcp-other', { ownerUserId: admin.id });

  const as = (user, account) => async (method, path = '', body) => {
    const response = await fetch(`${base}/api/session-mcp-servers${path}`, {
      method,
      headers: { Authorization: `Bearer ${app.get(AuthService).createSession(user.id)}`, 'Content-Type': 'application/json', 'X-Account-Id': account.id },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
  };
  const me = as(owner, mine);
  const other = as(admin, theirs);

  /** A host; `capabilities` null = it never connected. */
  async function host(account, name, capabilities) {
    const row = await createAgent(app, getDataSourceToken, account.id, { name, type: 'manager' });
    const key = runtimeHostKeyForAgent(row.id);
    if (capabilities) {
      const response = await fetch(`${base}/api/agent/instance-heartbeat`, {
        method: 'POST', headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instance_id: `inst-${row.id}`, agent_id: row.id, host_id: row.id, mode: 'manager', hostname: `${name}.local`, plugin_version: 'test',
          cli: 'claude', cli_adapters: ['claude'], acp_session_clis: ['claude'], manager_capabilities: capabilities, pid: 1, started_at: new Date().toISOString(),
        }),
      });
      assert.ok(response.ok, await response.text());
      const stream = await openSseStream(port, key);
      t.after(() => stream.close());
    }
    return { ...row, key };
  }
  const alpha = await host(mine, 'alpha', ['account_mcp']);
  const beta = await host(mine, 'beta', ['account_mcp']);
  const old = await host(mine, 'old', ['cli_memory']);
  const off = await host(mine, 'off', null);
  const outsider = await host(theirs, 'outsider', ['account_mcp']);
  const agentEnv = async (h, query = '') => {
    const response = await fetch(`${base}/api/agent-manager/agent-env${query}`, { headers: { 'X-Agent-Key': h.key } });
    return { status: response.status, body: await response.json() };
  };

  // ── saving ──
  assert.equal((await me('GET')).status, 403, 'a command runs on the hosts, so it takes the permission to use sessions there');
  await ds.getRepository('User').update(owner.id, { permissions: JSON.stringify(['agent_sessions.use']) });
  assert.deepEqual((await me('GET')).body.servers, []);
  const created = await me('POST', '', { name: 'Shelf', transport: 'http', url: 'https://mcp.example.test/mcp', headers: [{ name: 'Authorization', value: TOKEN }] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const shelf = created.body;
  assert.deepEqual([shelf.name, shelf.enabled, shelf.host_ids, shelf.headers], ['shelf', true, null, [{ name: 'Authorization', value: 'Bear••••ijkl' }]]);
  assert.equal(created.cache, 'no-store');
  const local = (await me('POST', '', { name: 'local', transport: 'stdio', command: 'uv', args: ['run', 'x.py'], env: { KEY: 'local-secret' }, host_ids: [beta.id] })).body;
  const stored = await ds.getRepository('AccountMcpServer').find();
  assert.equal(stored.length, 2);
  for (const secret of ['abcdefgh', 'local-secret', 'mcp.example.test']) assert.ok(!JSON.stringify(stored).includes(secret), `${secret} is encrypted`);

  const overview = await me('GET');
  assert.deepEqual(overview.body.servers.map((s) => [s.name, s.host_ids]), [['local', [beta.id]], ['shelf', null]]);
  assert.ok(!/abcdefgh|local-secret/.test(JSON.stringify(overview.body)));
  assert.deepEqual(new Map(overview.body.hosts.map((h) => [h.id, [h.online, h.supported]])), new Map([
    [alpha.id, [true, true]], [beta.id, [true, true]], [off.id, [false, null]], [old.id, [true, false]],
  ]));

  const refusals = [
    [{ name: 'shelf', transport: 'http', url: 'https://x.test' }, 409, 'name_taken'],
    [{ name: 'awb', transport: 'http', url: 'https://x.test' }, 400, 'name_reserved'],
    [{ name: 'x', transport: 'http', url: 'nowhere' }, 400, 'url_invalid'],
    [{ name: 'x', transport: 'http', url: 'https://x.test', headers: [{ name: 'A B', value: 'v' }] }, 400, 'header_invalid', 'A B'],
    [{ name: 'x', transport: 'http', url: 'https://x.test', host_ids: [] }, 400, 'hosts_required'],
    [{ name: 'x', transport: 'http', url: 'https://x.test', host_ids: [outsider.id] }, 400, 'host_unknown'],
  ];
  for (const [body, status, code, field = null] of refusals) {
    const result = await me('POST', '', body);
    assert.deepEqual([result.status, result.body.code, result.body.field], [status, code, field]);
    assert.ok(result.body.message.length > 10);
  }

  // ── to the hosts ──
  const given = async (h) => (await agentEnv(h)).body.mcp_servers;
  assert.deepEqual(await given(alpha), [{ id: shelf.id, name: 'shelf', transport: 'http', url: 'https://mcp.example.test/mcp', headers: { Authorization: TOKEN } }]);
  assert.deepEqual((await given(beta)).map((s) => [s.name, s.env ?? null]), [['local', { KEY: 'local-secret' }], ['shelf', null]]);
  assert.deepEqual(await given(outsider), []);
  assert.equal((await agentEnv(outsider, `?account_id=${mine.id}`)).status, 403);

  // ── changing ──
  // The page sends back what it was shown: the hidden value stays.
  const renamed = await me('PATCH', `/${shelf.id}`, { name: 'book-shelf', url: 'https://mcp.example.test/v2/mcp', headers: shelf.headers });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.deepEqual((await given(alpha)).map((s) => [s.name, s.url, s.headers.Authorization]), [['book-shelf', 'https://mcp.example.test/v2/mcp', TOKEN]]);
  const moved = await me('PATCH', `/${shelf.id}`, { url: 'https://elsewhere.test/mcp' });
  assert.deepEqual([moved.status, moved.body.code, moved.body.field], [400, 'value_moved', 'Authorization']);
  assert.equal((await me('PATCH', `/${shelf.id}`, { name: 'local' })).body.code, 'name_taken');
  await me('PATCH', `/${shelf.id}`, { enabled: false });
  assert.deepEqual(await given(alpha), [], 'a server that is off reaches nobody');
  assert.equal((await me('POST', `/${shelf.id}/check`)).body.code, 'turned_off');
  await me('PATCH', `/${shelf.id}`, { enabled: true });

  // ── another account ──
  assert.deepEqual((await other('GET')).body.servers, []);
  for (const stranger of [other, as(admin, mine)]) {
    for (const [method, path, body] of [['PATCH', `/${shelf.id}`, { enabled: false }], ['POST', `/${shelf.id}/check`], ['DELETE', `/${shelf.id}`]]) {
      const { status } = await stranger(method, path, body);
      assert.ok(status === 403 || status === 404, `${method} ${path}: ${status}`);
    }
  }
  assert.equal((await as(admin, mine)('GET')).status, 403, 'an administrator does not read it either');

  // ── checking ──
  const asked = [];
  const onWire = EVENT_TYPES.find((definition) => definition.eventType === 'agent_session_request');
  const answer = (request, key, servers) => fetch(`${base}/api/agent/sessions/rpc/${request.request_id}`, {
    method: 'POST', headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ manager_id: request.manager_id, ok: true, result: { servers } }),
  });
  const failures = [];
  const respond = (event) => {
    const request = onWire.map(event).payload;
    if (request.op !== 'mcp_check') return;
    asked.push(request);
    void (async () => {
      const [id] = request.mcp_check.server_ids;
      if (request.manager_id === alpha.id) {
        const forged = await answer(request, outsider.key, [{ id, ok: true, tools: ['forged'] }]);
        assert.equal(forged.ok, false, 'another account\'s host cannot answer');
        await answer(request, alpha.key, [{ id, ok: true, tools: ['find_sprites', 7] }]);
      } else {
        await answer(request, beta.key, [{ id, ok: false, tools: [], code: 'unauthorized', detail: 'HTTP 401' }]);
      }
    })().catch((error) => failures.push(error));
  };
  activityEvents.on('agent_session_request', respond);
  t.after(() => activityEvents.removeListener('agent_session_request', respond));

  const checked = await me('POST', `/${shelf.id}/check`);
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.deepEqual(failures, []);
  const byHost = new Map(checked.body.hosts.map((h) => [h.host_id, [h.status, h.tools, h.code, h.detail]]));
  assert.deepEqual(byHost, new Map([
    [alpha.id, ['ok', ['find_sprites'], null, '']],
    [beta.id, ['failed', [], 'unauthorized', 'HTTP 401']],
    [off.id, ['offline', [], null, '']],
    [old.id, ['update_needed', [], null, '']],
  ]));
  assert.deepEqual(asked.map((request) => request.manager_id).sort(), [alpha.id, beta.id].sort(), 'only hosts that can answer are asked');
  for (const request of asked) {
    assert.deepEqual(request.mcp_check, { server_ids: [shelf.id] });
    assert.doesNotMatch(JSON.stringify(request), /abcdefgh|example\.test/, 'neither address nor token travels in the event');
  }

  // A server meant for one host is checked there only, and a host that says nothing about it is a failure.
  asked.length = 0;
  activityEvents.removeListener('agent_session_request', respond);
  const silentAbout = (event) => {
    const request = onWire.map(event).payload;
    if (request.op === 'mcp_check') { asked.push(request); void answer(request, beta.key, []); }
  };
  activityEvents.on('agent_session_request', silentAbout);
  t.after(() => activityEvents.removeListener('agent_session_request', silentAbout));
  assert.deepEqual((await me('POST', `/${local.id}/check`)).body.hosts.map((h) => [h.host_id, h.status, h.code]), [[beta.id, 'failed', 'not_delivered']]);

  // ── a row that cannot be read, and removing ──
  await ds.getRepository('AccountMcpServer').update({ id: local.id }, { encrypted_data: 'damaged' });
  const damaged = await agentEnv(beta);
  assert.deepEqual(damaged.body.mcp_servers.map((s) => s.name), ['book-shelf'], 'the others still arrive');
  assert.deepEqual(damaged.body.skipped.map((s) => s.name), ['local']);
  assert.equal((await me('GET')).body.servers.find((s) => s.name === 'local').unreadable, true);
  const reentered = await me('PATCH', `/${local.id}`, { transport: 'stdio', command: 'uv', args: [], env: [{ name: 'KEY', value: 'again' }] });
  assert.deepEqual([reentered.status, reentered.body.unreadable], [200, false]);
  assert.equal((await me('DELETE', `/${shelf.id}`)).status, 200);
  assert.equal((await me('DELETE', `/${shelf.id}`)).status, 404);
  assert.deepEqual(await given(alpha), []);
});
