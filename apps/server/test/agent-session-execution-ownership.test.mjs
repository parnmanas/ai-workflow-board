// A native CLI session keeps its original execution account and settings even
// when the page's account or the defaults for future sessions change — with one
// exception: Restart takes the owning account's current CLI login unless the
// user explicitly chose a session credential in the menu. Explicit choices
// survive future restarts (docs/agent-sessions.md "실행 고정").
// Runs through the real HTTP/DB stack on either sql.js or PostgreSQL; only the
// manager's native CLI adapter is mocked with its normal reverse-RPC protocol.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { AgentSessionsService } from '../dist/modules/agent-sessions/agent-sessions.service.js';

process.env.AGENT_DEV_MODE = 'false';
process.env.ENCRYPTION_KEY ||= 'isolated-agent-session-execution-test-key';

async function call(url, init = {}) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* preserve non-JSON failure text */ }
  return { status: response.status, body, text, headers: response.headers };
}

const configOptions = [{
  config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'model-original',
  options: ['model-original', 'model-explicit'].map(value => ({ value, name: value })),
}];

test('native execution pins ownership, credential and runtime settings across ambient accounts and reboot', async (t) => {
  let boot = await bootApp({ port: 0 });
  let removeManagerMock = () => {};
  t.after(async () => {
    removeManagerMock();
    if (boot) await closeTestApp(boot.app);
  });
  const { getDataSourceToken, AuthService, activityEvents } = boot.modules;
  let ds = boot.app.get(getDataSourceToken());
  let base = `http://127.0.0.1:${boot.port}`;
  const accountA = await createAccount(boot.app, getDataSourceToken, 'execution-A');
  const accountB = await createAccount(boot.app, getDataSourceToken, 'execution-B');
  const owner = await createUser(boot.app, getDataSourceToken, { name: 'execution-owner', role: 'user' });
  const otherUser = await createUser(boot.app, getDataSourceToken, { name: 'execution-other', role: 'user' });
  for (const user of [owner, otherUser]) {
    await ds.getRepository('User').update(user.id, { permissions: JSON.stringify(['agent_sessions.use']) });
  }
  let ownerToken = boot.app.get(AuthService).createSession(owner.id);
  let otherToken = boot.app.get(AuthService).createSession(otherUser.id);
  const headers = (accountId, token = ownerToken) => ({
    Authorization: `Bearer ${token}`, 'X-Account-Id': accountId, 'Content-Type': 'application/json',
  });
  const manager = await createAgent(boot.app, getDataSourceToken, accountA.id, { name: 'execution-host', type: 'claude' });
  const foreignManager = await createAgent(boot.app, getDataSourceToken, accountB.id, { name: 'foreign-host', type: 'claude' });
  const managerId = manager.manager_agent_id;
  const managerHeaders = { 'X-Agent-Key': runtimeHostKeyForAgent(manager.id), 'Content-Type': 'application/json' };
  const cliPath = `/api/agent-sessions/hosts/${managerId}/claude`;
  // ':' is a valid native ID character and is percent-encoded by the client.
  // Account lookup must use the decoded ID before any read or control request.
  const nativeId = `native:pinned:${randomUUID()}`;
  const sessionPath = `${cliPath}/sessions/${encodeURIComponent(nativeId)}`;
  const requests = [];
  const rpcFailures = [];
  let nextNewSessionId = null;
  let listedSessions = [];

  function installManagerMock() {
    const listener = payload => {
      if (payload.manager_id !== managerId) return;
      requests.push(structuredClone(payload));
      if (!payload.request_id) return;
      const returnedId = payload.op === 'new_conversation' ? nextNewSessionId : payload.session_id || nextNewSessionId;
      const result = payload.op === 'open' || payload.op === 'new_conversation'
        ? { session_id: returnedId, cwd: '/tmp/execution-fixture', title: 'Pinned native session', status: 'ready', config_options: configOptions }
        : payload.op === 'history'
          ? { session: { session_id: returnedId, cwd: '/tmp/execution-fixture', title: 'Pinned native session', source: 'cli' }, events: [] }
          : { sessions: listedSessions };
      void call(`${base}/api/agent/sessions/rpc/${payload.request_id}`, {
        method: 'POST', headers: managerHeaders,
        body: JSON.stringify({ manager_id: managerId, ok: true, result }),
      }).then(response => {
        if (response.status !== 200) rpcFailures.push(response.text);
      }).catch(error => rpcFailures.push(String(error)));
    };
    activityEvents.on('agent_session_request', listener);
    removeManagerMock = () => activityEvents.removeListener('agent_session_request', listener);
  }
  const artifactsOption = { config_id: '__claude_artifacts', name: 'Claude artifacts', type: 'select', current_value: 'on',
    options: [{ value: 'on', name: 'On (default)' }, { value: 'off', name: 'Off' }] };
  async function heartbeat({ artifacts = true } = {}) {
    const response = await call(`${base}/api/agent/instance-heartbeat`, {
      method: 'POST', headers: managerHeaders,
      body: JSON.stringify({
        instance_id: `execution-test-${managerId}`, agent_id: managerId, host_id: managerId,
        mode: 'manager', hostname: 'execution-host', plugin_version: 'test', cli: 'claude',
        session_launch_options: { claude: [{ config_id: '__permission_mode', name: 'Permissions', type: 'select', options: [{ value: 'bypassPermissions', name: 'Skip permissions', description: 'Skip tool approval prompts.' }] }, { config_id: '__git_workflow', name: 'Git workflow', type: 'select', options: [{ value: 'main', name: 'Main' }, { value: 'worktree', name: 'Worktree' }] }, ...(artifacts ? [artifactsOption] : [])] },
        cli_adapters: ['claude'], acp_session_clis: ['claude'], pid: 4242, started_at: new Date().toISOString(),
      }),
    });
    assert.ok(response.status < 300, response.text);
  }
  async function ready() {
    const response = await call(`${base}/api/agent/sessions/${managerId}/claude/${nativeId}`, {
      method: 'PATCH', headers: managerHeaders,
      body: JSON.stringify({ manager_id: managerId, status: 'ready', config_options: configOptions }),
    });
    assert.equal(response.status, 200, response.text);
  }
  async function setDefaults(accountId, credential, profile, defaultConfig, expectedStatus = 200) {
    const response = await call(`${base}${cliPath}/settings`, {
      method: 'PUT', headers: headers(accountId),
      body: JSON.stringify({ credential_id: credential.id, backend_profile_id: profile.id, default_config: defaultConfig }),
    });
    assert.equal(response.status, expectedStatus, response.text);
    return response.body;
  }
  async function send(op, body = {}, ambientAccount = accountB.id) {
    const before = requests.length;
    const response = await call(`${base}${sessionPath}/${op}`, {
      method: 'POST', headers: headers(ambientAccount), body: JSON.stringify(body),
    });
    assert.equal(response.status, 202, response.text);
    const expectedOp = op === 'config-option' ? 'set_config_option' : op === 'mode' ? 'set_mode' : op;
    const request = requests.slice(before).find(item => item.op === expectedOp);
    assert.ok(request, `${op} reaches the native manager`);
    return request;
  }
  const { encrypt } = await import('../dist/services/encryption.service.js');
  async function credential(accountId, name) {
    const repo = ds.getRepository('Credential');
    return repo.save(repo.create({
      account_id: accountId, name, description: '', provider: 'claude_api_key',
      encrypted_data: encrypt(JSON.stringify({ api_key: `sk-fixture-${name}` })),
    }));
  }
  async function profile(name) {
    const repo = ds.getRepository('ClaudeBackendProfile');
    return repo.save(repo.create({
      id: `execution-${name}-${randomUUID()}`, name: `execution-${name}-${randomUUID()}`,
      protocol: 'anthropic-compatible', base_url: `https://${name}.fixture.invalid`, model: `backend-${name}`, config: '{}',
    }));
  }
  const originalCredential = await credential(accountA.id, 'original-A');
  const replacementCredential = await credential(accountA.id, 'replacement-A');
  const ambientCredential = await credential(accountB.id, 'ambient-B');
  const originalProfile = await profile('original');
  const replacementProfile = await profile('replacement');
  const ambientProfile = await profile('ambient');
  const originalConfig = { model: 'model-original', reasoning: 'high', approvals: true };
  let originalRuntime;
  // The credential the snapshot currently holds — it changes only when a restart rebinds it.
  let pinnedCredential = originalCredential;
  function assertPinned(request, expectedConfig = originalConfig) {
    assert.equal(request.account_id, accountA.id, 'native execution resolves its owning account');
    assert.equal(request.credential_id, pinnedCredential.id, 'existing session keeps its snapshot credential');
    assert.deepEqual(request.config_defaults, expectedConfig, 'defaults for future sessions cannot silently reconfigure this session');
    assert.deepEqual(request.runtime_profile, originalRuntime, 'runtime endpoint is a snapshot rather than a mutable profile reference');
  }
  installManagerMock();
  await heartbeat();

  await t.test('opening a known native session persists its original execution snapshot', async () => {
    await setDefaults(accountA.id, originalCredential, originalProfile, originalConfig);
    await setDefaults(accountB.id, ambientCredential, ambientProfile, { model: 'model-ambient', reasoning: 'low', approvals: false }, 404);
    const before = requests.length;
    const response = await call(`${base}${cliPath}/sessions`, {
      method: 'POST', headers: headers(accountA.id), body: JSON.stringify({ session_id: nativeId, cwd: '/tmp/execution-fixture' }),
    });
    assert.equal(response.status, 201, response.text);
    const request = requests.slice(before).find(item => item.op === 'open');
    assert.ok(request);
    originalRuntime = request.runtime_profile;
    assert.equal(originalRuntime.id, originalProfile.id);
    assert.equal(originalRuntime.base_url, originalProfile.base_url);
    assertPinned(request);
    const stored = await ds.getRepository('AgentSessionExecution').findOneBy({ manager_id: managerId, cli: 'claude', session_id: nativeId });
    assert.equal(stored.account_id, accountA.id);
    assert.equal(stored.credential_id, originalCredential.id);
    assert.deepEqual(JSON.parse(stored.config_defaults), originalConfig);
    assert.deepEqual(JSON.parse(stored.runtime_profile), originalRuntime);
  });

  await t.test('legacy Claude reset prompts cannot rotate a native ID or create a working turn', async () => {
    const before = requests.length;
    for (const text of ['/clear', ' /NEW', '/reset\nextra text']) {
      const response = await call(`${base}${sessionPath}/prompt`, { method: 'POST', headers: headers(accountA.id),
        body: JSON.stringify({ text }) });
      assert.equal(response.status, 409, response.text);
      assert.match(response.text, /new_conversation_required/);
    }
    assert.equal(requests.length, before);
    for (const text of ['/clear/file', '[AWB session message]\n/clear']) {
      assert.equal((await send('prompt', { text })).text, text);
      await ready();
    }
  });

  await t.test('changed account defaults and an ambient account do not alter prompt; restart rebinds only the credential', async () => {
    await setDefaults(accountA.id, replacementCredential, replacementProfile, { model: 'model-replacement', reasoning: 'low', approvals: false });
    // Editing the catalog entry itself must also leave the execution unchanged.
    await ds.getRepository('ClaudeBackendProfile').update(originalProfile.id, { base_url: 'https://edited.fixture.invalid', model: 'backend-edited' });
    assertPinned(await send('prompt', { text: 'Continue with the original execution' }));
    const busy = await call(`${base}${sessionPath}/new-conversation`, { method: 'POST', headers: headers(accountA.id) });
    assert.equal(busy.status, 409, busy.text);
    assert.ok(!requests.some(r => r.op === 'new_conversation'));
    // Until a restart, the manager can still fetch the credential referenced only by the snapshot.
    const pinnedSecret = await call(`${base}/api/agent/sessions/credential/${originalCredential.id}?account_id=${accountA.id}`, { headers: managerHeaders });
    assert.equal(pinnedSecret.status, 200, pinnedSecret.text);
    assert.equal(pinnedSecret.body.fields.api_key, 'sk-fixture-original-A');
    await ready();
    // Restart takes the owner's current CLI login — from the owning account (A), not the ambient one (B) —
    // while model/mode choices and the backend endpoint stay as they were.
    pinnedCredential = replacementCredential;
    assertPinned(await send('restart'));
    const stored = await ds.getRepository('AgentSessionExecution').findOneBy({ manager_id: managerId, cli: 'claude', session_id: nativeId });
    assert.equal(stored.credential_id, replacementCredential.id, 'the snapshot follows, so later prompts reopen on the same login');
    await ready();
    const defaults = await call(`${base}${cliPath}/settings`, { headers: headers(accountA.id) });
    assert.equal(defaults.status, 200, defaults.text);
    assert.equal(defaults.body.credential.id, replacementCredential.id);
    assert.equal(defaults.body.backend.id, replacementProfile.id);
    assert.equal(defaults.body.default_config.model, 'model-replacement');
  });

  await t.test('reopening an existing native ID from another ambient account resolves the original owner', async () => {
    const before = requests.length;
    const response = await call(`${base}${cliPath}/sessions`, {
      method: 'POST', headers: headers(accountB.id), body: JSON.stringify({ session_id: nativeId }),
    });
    assert.equal(response.status, 201, response.text);
    assertPinned(requests.slice(before).find(item => item.op === 'open'));
  });

  await t.test('a native manager obtains the bound secret, and not the one a restart released', async () => {
    const released = await call(`${base}/api/agent/sessions/credential/${originalCredential.id}?account_id=${accountA.id}`, { headers: managerHeaders });
    assert.equal(released.status, 403, 'nothing references the old credential after the rebind');
    const path = `/api/agent/sessions/credential/${pinnedCredential.id}`;
    const own = await call(`${base}${path}?account_id=${accountA.id}`, { headers: managerHeaders });
    assert.equal(own.status, 200, own.text);
    assert.equal(own.body.fields.api_key, 'sk-fixture-replacement-A');
    assert.equal(own.headers.get('cache-control'), 'no-store');
    const wrongAccount = await call(`${base}${path}?account_id=${accountB.id}`, { headers: managerHeaders });
    assert.equal(wrongAccount.status, 403, wrongAccount.text);
    const wrongHost = await call(`${base}${path}?account_id=${accountA.id}`, {
      headers: { 'X-Agent-Key': runtimeHostKeyForAgent(foreignManager.id) },
    });
    assert.equal(wrongHost.status, 403, wrongHost.text);
    const stored = await ds.getRepository('AgentSessionExecution').findOneBy({ manager_id: managerId, cli: 'claude', session_id: nativeId });
    assert.ok(!JSON.stringify(stored).includes('sk-fixture-'), 'execution rows contain secret references, never decrypted secret material');
  });

  await t.test('explicit session configuration changes its snapshot while preserving credential and endpoint', async () => {
    const config = { ...originalConfig, model: 'model-explicit' };
    const request = await send('config-option', { config_id: 'model', value: 'model-explicit' });
    assertPinned(request, config);
    assert.equal(request.config_value, 'model-explicit');
    assertPinned(await send('mode', { mode_id: 'agent' }), { ...config, __mode: 'agent' });
    await ready();
    assertPinned(await send('prompt', { text: 'Use the model explicitly selected for this native session' }), { ...config, __mode: 'agent' });
    assertPinned(await send('restart'), { ...config, __mode: 'agent' });
    await ready();
    const settingsA = await call(`${base}${cliPath}/settings`, { headers: headers(accountA.id) });
    const settingsB = await call(`${base}${cliPath}/settings`, { headers: headers(accountB.id) });
    assert.equal(settingsA.body.credential.id, replacementCredential.id);
    assert.equal(settingsA.body.default_config.model, 'model-explicit');
    assert.equal(settingsA.body.default_config.reasoning, 'low', 'explicit model update preserves other future-session defaults');
    assert.equal(settingsB.body.credential.id, replacementCredential.id);
    assert.equal(settingsB.body.default_config.model, 'model-explicit', 'the host owner determines settings even when an accessible ambient account differs');
    assert.equal(await ds.getRepository('AgentSessionCliSetting').countBy({ manager_id: managerId, account_id: accountB.id }), 0, 'a host never gains defaults owned by a different account');
  });

  await t.test('a newly created native session uses current defaults without changing older sessions', async () => {
    nextNewSessionId = `native-new-${randomUUID()}`;
    const before = requests.length;
    const response = await call(`${base}${cliPath}/sessions`, {
      method: 'POST', headers: headers(accountA.id), body: JSON.stringify({ cwd: '/tmp/execution-fixture' }),
    });
    assert.equal(response.status, 201, response.text);
    assert.equal(response.body.session_id, nextNewSessionId);
    const request = requests.slice(before).find(item => item.op === 'open');
    assert.equal(request.credential_id, replacementCredential.id);
    assert.equal(request.runtime_profile.id, replacementProfile.id);
    assert.equal(request.config_defaults.model, 'model-explicit');
    assert.equal(request.config_defaults.reasoning, 'low');
    const newSnapshot = await ds.getRepository('AgentSessionExecution').findOneBy({ manager_id: managerId, cli: 'claude', session_id: nextNewSessionId });
    assert.equal(newSnapshot.account_id, accountA.id);
    assert.equal(newSnapshot.credential_id, replacementCredential.id);
    assertPinned(await send('restart'), { ...originalConfig, model: 'model-explicit', __mode: 'agent' });
  });

  await t.test('launch metadata and per-session overrides survive HTTP and pin without changing defaults', async () => {
    const before = await call(`${base}${cliPath}/settings`, { headers: headers(accountA.id) });
    assert.equal(before.body.launch_options[0].config_id, '__permission_mode');
    assert.equal(before.body.launch_options[0].options[0].description, 'Skip tool approval prompts.');
    nextNewSessionId = `overrides-${randomUUID()}`;
    assert.equal(before.body.launch_options.at(-1).current_value, 'on', 'the menu shows what a session without a choice gets');
    const overrides = { __permission_mode: 'bypassPermissions', __git_workflow: 'worktree', __claude_artifacts: 'off', model: 'model-explicit', reasoning: null };
    const response = await call(`${base}${cliPath}/sessions`, {
      method: 'POST', headers: headers(accountA.id), body: JSON.stringify({ cwd: '/tmp/execution-fixture', config_overrides: overrides }),
    });
    assert.equal(response.status, 201, response.text);
    const sent = requests.filter(r => r.op === 'open').at(-1);
    assert.equal(sent.config_defaults.__permission_mode, 'bypassPermissions');
    assert.equal(sent.config_defaults.__git_workflow, 'worktree');
    assert.equal(sent.config_defaults.__claude_artifacts, 'off');
    assert.equal(sent.config_defaults.reasoning, undefined);
    const saved = await ds.getRepository('AgentSessionExecution').findOneByOrFail({ manager_id: managerId, cli: 'claude', session_id: nextNewSessionId });
    assert.deepEqual(JSON.parse(saved.config_defaults), sent.config_defaults);
    const after = await call(`${base}${cliPath}/settings`, { headers: headers(accountA.id) });
    assert.deepEqual(after.body.default_config, before.body.default_config);
    const invalid = await call(`${base}${cliPath}/sessions`, {
      method: 'POST', headers: headers(accountA.id), body: JSON.stringify({ cwd: '/tmp/execution-fixture', config_overrides: { __permission_mode: 'made-up' } }),
    });
    assert.equal(invalid.status, 400);
    const resumeOverride = await call(`${base}${cliPath}/sessions`, {
      method: 'POST', headers: headers(accountA.id), body: JSON.stringify({ session_id: nextNewSessionId, config_overrides: overrides }),
    });
    assert.equal(resumeOverride.status, 400);
    // An older manager starts sessions without artifacts anyway, so the saved choice never blocks the session.
    await heartbeat({ artifacts: false });
    const resumed = await call(`${base}${cliPath}/sessions`, {
      method: 'POST', headers: headers(accountA.id), body: JSON.stringify({ session_id: nextNewSessionId }),
    });
    assert.equal(resumed.status, 201, resumed.text);
    const refused = await call(`${base}${cliPath}/sessions`, {
      method: 'POST', headers: headers(accountA.id), body: JSON.stringify({ cwd: '/tmp/execution-fixture', config_overrides: { __claude_artifacts: 'on' } }),
    });
    assert.equal(refused.status, 400, 'a host that does not offer the option is not asked for it');
    await heartbeat();
  });

  await t.test('database snapshot survives a complete server reboot with no live session cache', async () => {
    const paused = async () => (await ds.getRepository('AgentSessionExecution').findOneByOrFail({
      manager_id: managerId, cli: 'claude', session_id: nativeId,
    })).session_check_paused;
    assert.equal(await paused(), false);
    await send('cancel');
    assert.equal(await paused(), true, 'an explicit cancel pauses scheduled continuation');
    await ready();
    await send('prompt', { text: 'Continue again' });
    assert.equal(await paused(), false);
    const strangerStop = await call(`${base}${sessionPath}/close`, { method: 'POST', headers: headers(accountB.id, otherToken) });
    assert.equal(strangerStop.status, 403, strangerStop.text);
    assert.equal(await paused(), false);
    const stop = await call(`${base}${sessionPath}/close`, { method: 'POST', headers: headers(accountA.id) });
    assert.equal(stop.status, 200, stop.text);
    assert.equal(await paused(), true);
    removeManagerMock();
    await closeTestApp(boot.app);
    boot = null;
    boot = await bootApp({ port: 0 });
    ds = boot.app.get(getDataSourceToken());
    base = `http://127.0.0.1:${boot.port}`;
    ownerToken = boot.app.get(AuthService).createSession(owner.id);
    otherToken = boot.app.get(AuthService).createSession(otherUser.id);
    installManagerMock();
    await heartbeat();
    assert.equal(await paused(), true, 'a closed session retains its exclusion after restart');
    await boot.app.get(AgentSessionsService).promptOnBehalf(accountA.id, owner.id, managerId, 'claude', nativeId, '[AWB session message] test');
    assert.equal(await paused(), true, 'an automated prompt cannot reactivate a stopped session');
    await ready();
    const empty = await call(`${base}${sessionPath}/prompt`, { method: 'POST', headers: headers(accountA.id), body: JSON.stringify({ text: '' }) });
    assert.equal(empty.status, 400, empty.text);
    assert.equal(await paused(), true, 'rejected input leaves the stop in effect');
    assertPinned(await send('prompt', { text: 'Continue after server restart' }), { ...originalConfig, model: 'model-explicit', __mode: 'agent' });
    assert.equal(await paused(), false, 'an authenticated user prompt reactivates scheduled continuation');
    assertPinned(await send('restart'), { ...originalConfig, model: 'model-explicit', __mode: 'agent' });
    const response = await call(`${base}/api/agent/sessions/credential/${pinnedCredential.id}?account_id=${accountA.id}`, { headers: managerHeaders });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.fields.api_key, 'sk-fixture-replacement-A');
    const denied = await call(`${base}${sessionPath}/restart`, {
      method: 'POST', headers: headers(accountB.id, otherToken), body: '{}',
    });
    assert.equal(denied.status, 403, denied.text);
  });
  await t.test('session menu settings are read-only and reject invalid or stale changes before stopping the process', async () => {
    const repo = ds.getRepository('AgentSessionExecution');
    const read = () => call(`${base}${sessionPath}/settings`, { headers: headers(accountA.id) });
    const initial = await read();
    assert.equal(initial.status, 200, initial.text);
    assert.equal(initial.body.credential_id, replacementCredential.id);
    assert.ok(!initial.body.candidates.some((c) => c.id === ambientCredential.id));
    assert.ok(initial.body.launch_options.every((o) => o.config_id !== '__git_workflow'));
    assert.ok(!JSON.stringify(initial.body).includes('sk-fixture-'));
    const untouchedId = `menu-only-${randomUUID()}`;
    const untouched = await call(`${base}${cliPath}/sessions/${untouchedId}/settings`, { headers: headers(accountA.id) });
    assert.equal(untouched.status, 200, untouched.text);
    assert.equal(await repo.findOneBy({ session_id: untouchedId }), null, 'opening the menu does not claim a native session');
    const before = await repo.findOneBy({ session_id: nativeId });
    for (const patch of [
      { credential_id: ambientCredential.id },
      { credential_id: 'missing' },
      { credential_id: randomUUID() },
      { credential_id: 123 },
      { backend_profile_id: 'missing' },
      { config_overrides: { __permission_mode: 'unsupported' } },
      { config_overrides: { __git_workflow: 'worktree' } },
      { config_overrides: { model: 'model-original' } },
    ]) {
      const count = requests.length;
      const result = await call(`${base}${sessionPath}/restart`, { method: 'POST', headers: headers(accountA.id),
        body: JSON.stringify({ ...patch, expected_revision: initial.body.revision }) });
      assert.ok(result.status >= 400 && result.status < 500, result.text);
      assert.equal(requests.length, count, 'a rejected setting must not restart the process');
      assert.deepEqual(await repo.findOneBy({ session_id: nativeId }), before, 'a rejected setting must not change the saved binding');
    }
    const denied = await call(`${base}${sessionPath}/settings`, { headers: headers(accountB.id, otherToken) });
    assert.equal(denied.status, 403, denied.text);
    await send('config-option', { config_id: 'model', value: 'model-original' });
    const count = requests.length;
    const stale = await call(`${base}${sessionPath}/restart`, { method: 'POST', headers: headers(accountA.id),
      body: JSON.stringify({ credential_id: originalCredential.id, expected_revision: initial.body.revision }) });
    assert.equal(stale.status, 409, stale.text);
    assert.equal(requests.length, count);
  });

  await t.test('session-specific login, backend and launch settings restart the same session and survive later default changes', async () => {
    const current = await call(`${base}${sessionPath}/settings`, { headers: headers(accountA.id) });
    const hostBefore = await call(`${base}${cliPath}/settings`, { headers: headers(accountA.id) });
    const sent = await send('restart', { expected_revision: current.body.revision, credential_id: originalCredential.id,
      backend_profile_id: replacementProfile.id, config_overrides: { __permission_mode: 'bypassPermissions' } });
    assert.equal(sent.session_id, nativeId);
    assert.equal(sent.credential_id, originalCredential.id);
    assert.equal(sent.runtime_profile.id, replacementProfile.id);
    assert.equal(sent.config_defaults.__permission_mode, 'bypassPermissions');
    assert.equal(sent.config_defaults.__mode, undefined);
    assert.equal(sent.config_defaults.model, 'model-original');
    const hostAfter = await call(`${base}${cliPath}/settings`, { headers: headers(accountA.id) });
    assert.deepEqual(hostAfter.body, hostBefore.body, 'editing a session does not change the Host defaults');
    const saved = await ds.getRepository('AgentSessionExecution').findOneBy({ session_id: nativeId });
    assert.equal(saved.credential_override, true);
    assert.equal((await send('restart')).credential_id, originalCredential.id, 'plain restart preserves the explicit session login');
    const latest = await call(`${base}${sessionPath}/settings`, { headers: headers(accountA.id) });
    assert.equal(latest.body.credential_id, originalCredential.id);
    assert.equal(latest.body.backend.id, replacementProfile.id);
    assert.notEqual(latest.body.revision, current.body.revision);
    await ready();
    nextNewSessionId = `fresh-${randomUUID()}`;
    const freshUrl = `${base}${sessionPath}/new-conversation`;
    const denied = await call(freshUrl, { method: 'POST', headers: headers(accountB.id, otherToken) });
    assert.equal(denied.status, 403, denied.text);
    assert.ok(!requests.some(r => r.op === 'new_conversation'));
    const fresh = await call(freshUrl, { method: 'POST', headers: headers(accountB.id),
      body: JSON.stringify({ title: 'Fresh', cwd: '/ignored', config_overrides: { model: 'ignored' } }) });
    assert.equal(fresh.status, 201, fresh.text);
    assert.equal(fresh.body.session_id, nextNewSessionId);
    const fork = requests.find(r => r.op === 'new_conversation');
    assert.deepEqual([fork.session_id, fork.account_id, fork.credential_id, fork.cwd, fork.title], [nativeId, accountA.id, sent.credential_id, '', 'Fresh']);
    assert.deepEqual(fork.config_defaults, sent.config_defaults);
    assert.deepEqual(fork.runtime_profile, sent.runtime_profile);
    const freshExecution = await ds.getRepository('AgentSessionExecution').findOneByOrFail({ session_id: nextNewSessionId });
    assert.equal(freshExecution.credential_override, true);
    const cleared = await send('restart', { expected_revision: latest.body.revision, credential_id: null, backend_profile_id: null,
      config_overrides: { __permission_mode: null } });
    assert.equal(cleared.credential_id, null);
    assert.equal(cleared.runtime_profile, null);
    assert.equal(cleared.config_defaults.__permission_mode, undefined);
    assert.equal((await send('restart')).credential_id, null, 'explicit Host login is not replaced by the default credential');
  });
  assert.deepEqual(rpcFailures, [], 'all mocked manager RPC responses were accepted');
});
