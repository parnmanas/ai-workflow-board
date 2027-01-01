import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { openSseStream } from './helpers/sse-listener.mjs';
import { AgentSessionsService } from '../dist/modules/agent-sessions/agent-sessions.service.js';
import { SessionOpenService } from '../dist/modules/agent-sessions/session-open.service.js';

process.env.AGENT_DEV_MODE = 'false';

// What a codex adapter reports on open: model, reasoning effort and an approval mode.
const CONFIG_OPTIONS = [
  { config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'saved-model',
    options: [{ value: 'saved-model', name: 'Saved Model' }, { value: 'fast-model', name: 'Fast Model 5.2' }] },
  { config_id: 'reasoning_effort', name: 'Reasoning', category: 'thought_level', type: 'select', current_value: 'medium',
    options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  { config_id: 'approval', name: 'Approval', category: 'mode', type: 'select', current_value: 'auto',
    options: [{ value: 'auto', name: 'Auto' }, { value: 'read-only', name: 'Read only' }] },
];

test('MCP open_session uses native open RPC, owner settings, and same-account execution boundaries', async (t) => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const { getDataSourceToken, activityEvents, AuthService } = modules;
  const ds = app.get(getDataSourceToken());
  const sessions = app.get(AgentSessionsService);
  const base = `http://localhost:${port}`;
  const account = await createAccount(app, getDataSourceToken, 'session-open');
  const foreign = await createAccount(app, getDataSourceToken, 'foreign');
  const owner = await createUser(app, getDataSourceToken, { name: 'owner', role: 'admin' });
  const other = await createUser(app, getDataSourceToken, { name: 'other', role: 'admin' });
  await ds.getRepository('Account').update(account.id, { owner_user_id: owner.id });
  await ds.getRepository('Account').update(foreign.id, { owner_user_id: other.id });
  const hosts = new Map();
  async function host(accountId, name, connected = true) {
    const row = await createAgent(app, getDataSourceToken, accountId, { name, type: 'manager' });
    const key = runtimeHostKeyForAgent(row.id);
    hosts.set(row.id, { ...row, key });
    if (connected) {
      const response = await fetch(`${base}/api/agent/instance-heartbeat`, {
        method: 'POST', headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ instance_id: `inst-${row.id}`, agent_id: row.id, host_id: row.id, mode: 'manager',
          hostname: name, plugin_version: 'test', cli: 'codex', cli_adapters: ['codex'], acp_session_clis: ['codex'],
          pid: 4242, started_at: new Date().toISOString() }),
      });
      assert.ok(response.ok, await response.text());
      const stream = await openSseStream(port, key);
      t.after(() => stream.close());
    }
    return { ...row, key };
  }
  const first = await host(account.id, 'first');
  const second = await host(account.id, 'second');
  const outsider = await host(foreign.id, 'outsider');
  const offline = await host(account.id, 'offline', false);
  function mcp(h, options = {}) {
    const client = new McpClient({ baseUrl: base, apiKey: options.key || h.key,
      clientInfo: { name: 'claude-agent-acp', version: 'test' }, extraHeaders: {
        ...(options.session ? { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': options.session } : {}),
        ...(options.compact ? { 'X-AWB-Tool-Profile': 'compact' } : {}),
      } });
    t.after(() => client.close());
    return client;
  }
  const client = mcp(first);
  const events = [];
  const rpcErrors = [];
  let nextError = null;
  let missing = null;
  let inspectOpening;
  const respond = async (p) => {
    if (!hosts.has(p.manager_id)) return;
    events.push(p);
    if (p.op !== 'open') return;
    if (inspectOpening) await inspectOpening(p).catch(e => rpcErrors.push(e));
    const error = nextError;
    nextError = null;
    const reply = error ? { ok: false, error: error.message, code: error.code } : { ok: true, result: {
      session_id: p.session_id || `created-${events.length}`, cwd: p.cwd || '/repo', title: p.title || 'Native session', status: 'ready',
      config_options: CONFIG_OPTIONS, ...(missing ? { logins_missing: missing } : {}),
    } };
    void fetch(`${base}/api/agent/sessions/rpc/${p.request_id}`, {
      method: 'POST', headers: { 'X-Agent-Key': hosts.get(p.manager_id).key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manager_id: p.manager_id, ...reply }),
    }).then(async r => { if (!r.ok) throw new Error(await r.text()); }).catch(e => rpcErrors.push(e));
  };
  activityEvents.on('agent_session_request', respond);
  t.after(() => activityEvents.removeListener('agent_session_request', respond));
  const open = (args, c = client) => c.callTool('open_session', { cli: 'codex', ...args });
  const denied = (result, code) => {
    assert.equal(result.isError, true, JSON.stringify(result));
    if (code) assert.equal(result.error?.code, code, JSON.stringify(result));
  };
  let source;
  let target;

  await t.test('new sessions inherit saved settings and emit the ordinary owner UI update', async () => {
    await sessions.setCliSettings(account.id, owner.id, first.id, 'codex', null, { model: 'saved-model' });
    const stream = await openSseStream(port, app.get(AuthService).createSession(owner.id));
    t.after(() => stream.close());
    source = await open({ cwd: '/repo', title: 'MCP created', force: true, config_overrides: { __permission_mode: 'bypassPermissions' } });
    assert.equal(source.status, 'ready', JSON.stringify(source));
    assert.equal(source.manager_id, first.id);
    assert.equal(source.title, 'MCP created');
    assert.equal(source.path, `/sessions/${first.id}/codex/${source.session_id}`);
    const request = events.at(-1);
    assert.equal(request.op, 'open');
    assert.equal(request.account_id, account.id);
    assert.equal(request.driver_user_id, owner.id);
    assert.equal(request.force, false);
    assert.deepEqual(request.config_defaults, { model: 'saved-model' });
    assert.equal(request.text, undefined, 'opening does not submit a prompt or assert user approval');
    const pinned = await ds.getRepository('AgentSessionExecution').findOneBy({ manager_id: first.id, cli: 'codex', session_id: source.session_id });
    assert.equal(pinned.account_id, account.id);
    const update = await stream.waitFor('agent_session_update', p => p.session?.session_id === source.session_id && p.reason === 'opened');
    assert.equal(update.data.session.driver_user_id, owner.id);
  });

  await t.test('compact MCP can open another same-account Host; native sender can message it', async () => {
    const native = mcp(first, { session: source.session_id, compact: true });
    target = await open({ manager_id: second.id, cwd: '/another', title: 'Recipient' }, native);
    assert.equal(target.manager_id, second.id, JSON.stringify(target));
    const sent = await native.callTool('send_session_message', { manager_id: target.manager_id, cli: target.cli,
      session_id: target.session_id, content: 'Please inspect this task.' });
    assert.equal(sent.status, 'submitted', JSON.stringify(sent));
    assert.equal(events.at(-1).op, 'prompt');
    assert.equal(events.at(-1).session_id, target.session_id);
  });

  await t.test('resume preserves pinned settings even after account defaults change', async () => {
    await sessions.setCliSettings(account.id, owner.id, first.id, 'codex', null, { model: 'new-default' });
    const resumed = await open({ session_id: source.session_id });
    assert.equal(resumed.session_id, source.session_id);
    assert.deepEqual(events.at(-1).config_defaults, { model: 'saved-model' });
  });

  await t.test('agents change model and effort for one session only, never the saved defaults or the permission mode', async () => {
    const settings = (args, c = client) => c.callTool('update_session_settings', { cli: 'codex', session_id: source.session_id, ...args });
    const before = events.length;
    // Display names and loose spelling match the offered choices; the model is changed before the effort.
    const changed = await settings({ model: 'fast model 5.2', effort: 'HIGH' });
    assert.deepEqual(changed.applied, [
      { setting: 'model', value: 'fast-model', label: 'Fast Model 5.2' },
      { setting: 'effort', value: 'high', label: 'High' },
    ], JSON.stringify(changed));
    const sent = events.slice(before);
    assert.deepEqual(sent.map(e => [e.op, e.config_id, e.config_value]), [
      ['set_config_option', 'model', 'fast-model'], ['set_config_option', 'reasoning_effort', 'high'],
    ]);
    assert.equal(sent[1].driver_user_id, owner.id);
    assert.equal(sent[1].config_defaults.model, 'fast-model', 'the session keeps both choices when its process is respawned');
    const pinned = await ds.getRepository('AgentSessionExecution').findOneBy({ manager_id: first.id, cli: 'codex', session_id: source.session_id });
    assert.deepEqual({ model: JSON.parse(pinned.config_defaults).model, effort: JSON.parse(pinned.config_defaults).reasoning_effort },
      { model: 'fast-model', effort: 'high' });
    const saved = await sessions.getCliSettings(account.id, first.id, 'codex');
    assert.equal(saved.default_config.model, 'new-default', 'new sessions still start with what the user saved');
    assert.equal(saved.default_config.reasoning_effort, undefined);

    const unknown = await settings({ model: 'imaginary' });
    denied(unknown, 'config_value_invalid');
    assert.match(unknown.error.error, /fast-model \(Fast Model 5\.2\)/, 'the error lists what can be chosen');
    denied(await settings({}), 'setting_required');
    // The tool has no way to name the permission mode, and extra fields are dropped.
    const sneaky = await settings({ effort: 'low', approval: 'read-only', config_id: 'approval' });
    assert.deepEqual(sneaky.applied.map(a => a.setting), ['effort']);
    assert.ok(!events.some(e => e.config_id === 'approval'));
  });

  await t.test('an effort is checked against the model the same call switches to, and nothing is applied when it is refused', async () => {
    // The host lists each model's levels (here on the heartbeat, as opencode does; claude/codex probes carry them per model).
    const beat = await fetch(`${base}/api/agent/instance-heartbeat`, {
      method: 'POST', headers: { 'X-Agent-Key': first.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ instance_id: `inst-${first.id}`, agent_id: first.id, host_id: first.id, mode: 'manager',
        hostname: 'first', plugin_version: 'test', cli: 'codex', cli_adapters: ['codex'], acp_session_clis: ['codex'],
        pid: 4242, started_at: new Date().toISOString(),
        available_model_efforts: { codex: { 'saved-model': ['low', 'medium', 'high'], 'fast-model': ['low', 'xhigh'] } } }),
    });
    assert.ok(beat.ok, await beat.text());
    const settings = (args) => client.callTool('update_session_settings', { cli: 'codex', session_id: source.session_id, ...args });
    const before = events.length;
    // The live session still shows saved-model's levels (low/medium/high) — xhigh is fast-model's.
    const changed = await settings({ model: 'fast-model', effort: 'xhigh' });
    assert.deepEqual(changed.applied?.map((a) => [a.setting, a.value]), [['model', 'fast-model'], ['effort', 'xhigh']], JSON.stringify(changed));
    assert.deepEqual(events.slice(before).map((e) => [e.op, e.config_id, e.config_value]), [
      ['set_config_option', 'model', 'fast-model'], ['set_config_option', 'reasoning_effort', 'xhigh'],
    ]);
    const mid = events.length;
    const refused = await settings({ model: 'fast-model', effort: 'medium' });
    denied(refused, 'config_value_invalid');
    assert.match(refused.error.error, /Choose one of: low \(Low\), xhigh\./, 'the choices of the model it would switch to');
    assert.equal(events.length, mid, 'a refused effort leaves the model unchanged too');
  });

  await t.test('open_session applies model and effort to the new session and still returns it when a value is refused', async () => {
    const opened = await open({ cwd: '/settings', model: 'fast-model', effort: 'low' });
    assert.equal(opened.status, 'ready', JSON.stringify(opened));
    assert.deepEqual(opened.settings, [
      { setting: 'model', value: 'fast-model', label: 'Fast Model 5.2' }, { setting: 'effort', value: 'low', label: 'Low' },
    ]);
    assert.deepEqual(events.slice(-2).map(e => [e.op, e.session_id, e.config_value]), [
      ['set_config_option', opened.session_id, 'fast-model'], ['set_config_option', opened.session_id, 'low'],
    ]);
    // A respawn (manager update, idle reclaim) reopens with the pinned launch settings, so the choice must be stored there.
    const pinned = await ds.getRepository('AgentSessionExecution').findOneBy({ manager_id: first.id, cli: 'codex', session_id: opened.session_id });
    assert.equal(JSON.parse(pinned.config_defaults).model, 'fast-model');
    assert.equal(JSON.parse(pinned.config_defaults).reasoning_effort, 'low');
    const refused = await open({ cwd: '/settings-2', effort: 'ultra' });
    assert.equal(refused.isError, undefined, JSON.stringify(refused));
    assert.ok(refused.session_id, 'the session that did open is still reported');
    assert.equal(refused.settings_error.code, 'config_value_invalid');
    assert.equal((await sessions.getCliSettings(account.id, first.id, 'codex')).default_config.model, 'new-default');
  });

  await t.test('New session inside a session starts from that session\'s launch settings, not the Host defaults', async () => {
    const pinnedOf = async (id) => JSON.parse((await ds.getRepository('AgentSessionExecution')
      .findOneBy({ manager_id: first.id, cli: 'codex', session_id: id })).config_defaults);
    const sourceConfig = await pinnedOf(source.session_id);
    assert.equal(sourceConfig.model, 'fast-model');
    const like = await sessions.openSession(account.id, owner.id, first.id, 'codex', { cwd: '/repo', settings_from: source.session_id });
    assert.deepEqual(events.at(-1).config_defaults, sourceConfig, 'the open request carries the source session settings');
    assert.deepEqual(await pinnedOf(like.session_id), sourceConfig);
    // What the form changed is applied on top; the rest still comes from the source session.
    const tweaked = await sessions.openSession(account.id, owner.id, first.id, 'codex', {
      cwd: '/repo', settings_from: source.session_id, config_overrides: { reasoning_effort: 'low' }, credential_id: null,
    });
    assert.deepEqual(await pinnedOf(tweaked.session_id), { ...sourceConfig, reasoning_effort: 'low' });
    const row = await ds.getRepository('AgentSessionExecution').findOneBy({ manager_id: first.id, cli: 'codex', session_id: tweaked.session_id });
    assert.equal(row.credential_override, true, 'a login picked in the form stays with that session');
    assert.equal((await sessions.getCliSettings(account.id, first.id, 'codex')).default_config.model, 'new-default', 'Host defaults are untouched');
    const rejects = async (input, code) => assert.rejects(
      sessions.openSession(account.id, owner.id, first.id, 'codex', { cwd: '/repo', ...input }), (e) => e.code === code);
    await rejects({ credential_id: null }, 'credential_id_requires_settings_from');
    await rejects({ settings_from: source.session_id, credential_id: 'not-a-uuid' }, 'credential_invalid');
    await rejects({ settings_from: source.session_id, session_id: source.session_id }, 'settings_from_new_session_only');
    await ds.getRepository('AgentSessionExecution').update({ manager_id: first.id, session_id: source.session_id }, { account_id: foreign.id });
    await rejects({ settings_from: source.session_id }, 'account_access_denied');
    await ds.getRepository('AgentSessionExecution').update({ manager_id: first.id, session_id: source.session_id }, { account_id: account.id });
  });

  await t.test('credential selection uses visible compatible logins, scopes the launch grant and never changes defaults', async () => {
    const repo = ds.getRepository('Credential');
    const credential = (account_id, name, provider = 'codex_subscription') => repo.save(repo.create({
      account_id, name, provider, encrypted_data: '{"auth_json":"private-fixture"}',
    }));
    const a = await credential(account.id, 'Login.One');
    const b = await credential(null, 'Login.Two', 'codex_api_key');
    const wrong = await credential(account.id, 'Claude', 'claude_oauth_token');
    const outside = await credential(foreign.id, 'Other account');
    const dup = await credential(null, 'Login.One');
    const auth = async (host, id) => (await fetch(base + '/api/agent/sessions/credential/' + id + '?account_id=' + account.id,
      { headers: { 'X-Agent-Key': host.key } })).status;
    const before = events.length;
    const rejected = await open({ cwd: '/repo', credential: 'unknown' });
    denied(rejected, 'credential_invalid');
    assert.match(rejected.error.error, /Login.One/);
    assert.doesNotMatch(JSON.stringify(rejected), /Other account|Claude|private-fixture|auth_json/);
    denied(await open({ cwd: '/repo', credential: 'Login.One' }), 'credential_ambiguous');
    denied(await open({ cwd: '/repo', credential: outside.id }), 'credential_invalid');
    denied(await open({ cwd: '/repo', credential: wrong.id }), 'credential_invalid');
    assert.equal(events.length, before);
    await repo.delete(dup.id);
    assert.equal(await auth(first, a.id), 403);
    inspectOpening = async req => {
      assert.equal(req.credential_id, a.id);
      assert.equal(await auth(first, a.id), 200, 'login available before the adapter returns an id');
      assert.equal(await auth(first, b.id), 403, 'no other login on that host');
      assert.equal(await auth(second, a.id), 403, 'no other host');
    };
    nextError = { code: 'manager_error', message: 'adapter failed' };
    denied(await open({ cwd: '/repo', credential: a.id }), 'manager_error');
    assert.equal(await auth(first, a.id), 403, 'failed launch revoked the grant');
    const made = await open({ cwd: '/repo', credential: a.name, model: 'fast-model' }, mcp(first, { session: source.session_id }));
    inspectOpening = null;
    assert.equal(made.credential?.id, a.id, JSON.stringify(made));
    assert.doesNotMatch(JSON.stringify(made), /private-fixture|auth_json|encrypted_data/);
    assert.equal(await auth(first, a.id), 200);
    const change = patch => client.callTool('update_session_settings', { cli: 'codex', session_id: made.session_id, ...patch });
    const updated = await change({ credential: b.id, effort: 'high' });
    assert.deepEqual(updated.applied?.map(a => a.setting), ['credential', 'effort'], JSON.stringify(updated));
    assert.equal(events.at(-1).credential_id, b.id);
    const binding = () => ds.getRepository('AgentSessionExecution').findOneBy({ session_id: made.session_id });
    assert.equal((await binding()).credential_override, true);
    assert.equal((await binding()).credential_id, b.id);
    const partial = await change({ credential: b.id, model: 'not-offered' });
    assert.equal(partial.settings_error.code, 'config_value_invalid');
    assert.equal(partial.applied[0].value, b.id);
    denied(await change({ credential: outside.name }), 'credential_invalid');
    assert.equal((await binding()).credential_id, b.id);
    const rebound = await open({ session_id: made.session_id, credential: a.name });
    assert.equal(rebound.session_id, made.session_id);
    assert.equal((await binding()).credential_id, a.id);
    assert.equal((await sessions.getCliSettings(account.id, first.id, 'codex')).credential_id, null);
    assert.equal((await open({ cwd: '/repo' })).status, 'ready');
    assert.equal(events.at(-1).credential_id, null);
    await sessions.prompt(account.id, owner.id, first.id, 'codex', made.session_id, 'do not interrupt');
    denied(await change({ credential: b.id }), 'session_busy');
    assert.equal((await binding()).credential_id, a.id);
  });

  await t.test('operator login selection requires the operator user turn, including pending references', async () => {
    const response = await fetch(base + '/api/voice/operators', {
      method: 'POST', headers: { Authorization: 'Bearer ' + app.get(AuthService).createSession(owner.id),
        'X-Account-Id': account.id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test operator', manager_id: first.id, cli: 'codex', session_id: source.session_id }),
    });
    assert.equal(response.status, 201);
    const op = mcp(first, { session: source.session_id });
    const options = { cwd: '/operator', credential: 'Login.Two' };
    const change = () => op.callTool('update_session_settings', { cli: 'codex', session_id: 'other-session', credential: 'Login.One' });
    denied(await open(options, op), 'not_user_turn');
    denied(await change(), 'not_user_turn');
    denied(await open(options, mcp(first, { session: 'pending-unknown' })), 'session_unidentified');
    const prompt = await sessions.prompt(account.id, owner.id, first.id, 'codex', source.session_id, 'switch login', undefined, { userPrompt: true });
    sessions.relayEvents(first.id, 'codex', source.session_id, [
      { type: 'turn', payload: { phase: 'started' }, turn_id: prompt.turn_id },
    ], { status: 'busy', reason: 'turn_started' });
    await new Promise(resolve => setTimeout(resolve, 60));
    const made = await open(options, op);
    assert.equal(made.credential?.name, options.credential, JSON.stringify(made));
    assert.equal((await change()).applied?.[0].label, 'Login.One');
    sessions.relayEvents(first.id, 'codex', source.session_id, [
      { type: 'turn', payload: { phase: 'finished', stop_reason: 'end_turn' }, turn_id: prompt.turn_id },
    ], { status: 'ready', reason: 'turn_finished' });
    await new Promise(resolve => setTimeout(resolve, 60));
    denied(await change(), 'not_user_turn');
  });

  await t.test('bad inputs, offline or unsupported Hosts and cross-account targets cannot dispatch', async () => {
    const before = events.length;
    denied(await open({}), 'cwd_required');
    denied(await open({ cwd: '/repo', manager_id: outsider.id }), 'account_access_denied');
    denied(await open({ cwd: '/repo', manager_id: offline.id }), 'host_offline');
    denied(await open({ cwd: '/repo', cli: 'claude' }), 'cli_unsupported');
    denied(await open({ session_id: '../bad' }));
    assert.equal(events.length, before);
  });

  await t.test('owner permissions/status and current Host ownership are rechecked', async () => {
    const before = events.length;
    await ds.getRepository('User').update(owner.id, { role: 'user', permissions: '[]' });
    denied(await open({ cwd: '/repo' }), 'session_permission_required');
    await ds.getRepository('User').update(owner.id, { permissions: '["agent_sessions.use"]' });
    assert.equal((await open({ session_id: source.session_id })).status, 'ready');
    await ds.getRepository('User').update(owner.id, { status: 'rejected' });
    denied(await open({ cwd: '/repo' }), 'account_owner_required');
    await ds.getRepository('User').update(owner.id, { role: 'admin', status: 'active' });
    await ds.getRepository('RuntimeHost').update(first.id, { account_id: foreign.id });
    try {
      await assert.rejects(open({ cwd: '/repo' }), /API key rejected/);
      await assert.rejects(app.get(SessionOpenService).open(
        { source: 'db', scope: 'full', agentId: first.id, accountId: account.id }, { cli: 'codex', cwd: '/repo' },
      ), e => e.code === 'account_access_denied');
    } finally {
      await ds.getRepository('RuntimeHost').update(first.id, { account_id: account.id });
    }
    await ds.getRepository('RuntimeHost').update(second.id, { account_id: foreign.id });
    denied(await open({ cwd: '/repo', manager_id: second.id }), 'account_access_denied');
    await ds.getRepository('RuntimeHost').update(second.id, { account_id: account.id });
    assert.equal(events.length, before + 1);
  });

  await t.test('read-only/runtime keys and missing caller cannot open', async () => {
    const before = events.length;
    const read = await createApiKey(app, getDataSourceToken, first.id, { accountId: account.id, scope: 'read' });
    denied(await open({ cwd: '/repo' }, mcp(first, { key: read.raw_key })));
    const runtime = await createApiKey(app, getDataSourceToken, first.id, { accountId: account.id });
    await ds.getRepository('ApiKey').update(runtime.id, { name: 'runtime:worker:rt-1234567890123456' });
    denied(await open({ cwd: '/repo' }, mcp(first, { key: runtime.raw_key })), 'host_key_required');
    await assert.rejects(app.get(SessionOpenService).open(undefined, { cli: 'codex', cwd: '/repo' }), e => e.code === 'unauthorized');
    assert.equal(events.length, before);
  });

  await t.test('foreign pinned sessions and another driver cannot be adopted', async () => {
    await ds.getRepository('AgentSessionExecution').update({ manager_id: first.id, session_id: source.session_id }, { account_id: foreign.id });
    denied(await open({ session_id: source.session_id }), 'account_access_denied');
    await ds.getRepository('AgentSessionExecution').update({ manager_id: first.id, session_id: source.session_id }, { account_id: account.id });
    await sessions.prompt(account.id, other.id, first.id, 'codex', source.session_id, 'another driver');
    const before = events.length;
    denied(await open({ session_id: source.session_id }), 'session_driver_mismatch');
    denied(await client.callTool('update_session_settings', { cli: 'codex', session_id: source.session_id, model: 'saved-model' }), 'session_driver_mismatch');
    assert.equal(events.length, before);
  });

  await t.test('a session that started without its logins says so to the agent that opened it', async () => {
    missing = 'no answer within 5s, 3 tries';
    const made = await open({ cwd: '/without-logins' });
    missing = null;
    assert.equal(made.status, 'ready', JSON.stringify(made));
    assert.equal(made.logins_missing, 'no answer within 5s, 3 tries');
    assert.equal(events.at(-1).require_logins, undefined, 'only unattended runs refuse to start');
    assert.equal('logins_missing' in await open({ cwd: '/with-logins' }), false);
  });

  await t.test('native lock errors propagate and never retry with force', async () => {
    nextError = { code: 'session_locked', message: 'Already open in another CLI' };
    const before = events.length;
    const result = await open({ cwd: '/locked' });
    denied(result, 'session_locked');
    assert.equal(events.length, before + 1);
    assert.equal(events.at(-1).force, false);
  });
  assert.deepEqual(rpcErrors, []);
});
