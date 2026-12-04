import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { ApiKeyService } from '../dist/services/api-key.service.js';
import { encrypt } from '../dist/services/encryption.service.js';
import { mcpRequestPreview } from '../dist/modules/mcp/shared/request-preview.js';
import { PersonalVaultService } from '../dist/modules/site-access/personal-vault.service.js';
import { PersonalVaultLoginHosts1760000000096 } from '../dist/database/migrations/1760000000096-PersonalVaultLoginHosts.js';

process.env.ENCRYPTION_KEY = 'synthetic-site-vault-key';

test('site action diagnostics omit even rejected arguments and client-selected RPC IDs', () => {
  const request = {
    id: 'fixture-secret',
    method: 'tools/call',
    params: { name: 'site_action', arguments: { token: 'fixture-secret' } },
  };
  for (const value of [request, [request]]) assert.ok(!mcpRequestPreview(value).includes('fixture-secret'));
});

async function connectHost(base, apiKey) {
  let sessionId, sequence = 0;
  const rpc = async (method, params) => {
    const response = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
    });
    if (!response.ok) return null;
    sessionId = response.headers.get('mcp-session-id') ?? sessionId;
    const body = await response.text();
    const line = body.split('\n').find(line => line.startsWith('data: '));
    return JSON.parse(line ? line.slice(6) : body).result;
  };
  await rpc('initialize', { protocolVersion: '2025-03-26',
    capabilities: { experimental: { 'awb/schemaVersion': { version: 2 } } }, clientInfo: { name: 'test-host', version: '1' } });
  assert.ok(sessionId);
  return async (mode = 'logins') => {
    const result = await rpc('tools/call', { name: 'site_action', arguments: { mode } });
    return !result || result.isError ? null : JSON.parse(result.content[0].text);
  };
}

test('central logins follow the owner across sessions and reach only the granted runtime hosts', async (t) => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken()), auth = app.get(modules.AuthService), keys = app.get(ApiKeyService);
  const previous = process.env.AGENT_DEV_MODE;
  process.env.AGENT_DEV_MODE = 'false';
  t.after(() => { process.env.AGENT_DEV_MODE = previous; });
  const save = (entity, values) => ds.getRepository(entity).save(ds.getRepository(entity).create(values));
  const personal = async (name, role) => {
    const user = await save('User', { name, email: name + '@example.test', status: 'active', role });
    const account = await save('Account', { name, kind: 'personal', owner_user_id: user.id });
    return { user, account, token: auth.createSession(user.id) };
  };
  const alice = await personal('central-owner', 'user'), bob = await personal('central-other', 'admin');
  const makeHost = async (account, name) => {
    const host = await save('RuntimeHost', { name, account_id: account.id, is_active: 1 });
    const issue = async scope => await keys.createApiKey({ name, host_id: host.id, account_id: account.id, scope });
    const full = await issue('full');
    return { host, key: full.raw_key, keyId: full.apiKey.id, reader: (await issue('read')).raw_key };
  };
  const granted = await makeHost(alice.account, 'central-granted'), sibling = await makeHost(alice.account, 'central-sibling');
  const outsider = await makeHost(alice.account, 'central-outsider');
  const foreign = await makeHost(bob.account, 'central-foreign');
  const grants = ds.getRepository('PersonalVaultLoginHost');
  const base = 'http://127.0.0.1:' + port;
  const call = async (path = '', data, token = alice.token, account = alice.account.id) => {
    const res = await fetch(base + '/api/site-access/vault' + path, { method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'X-Account-Id': account, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    assert.match(res.headers.get('cache-control'), /no-store/);
    return { status: res.status, body: await res.json() };
  };
  const env = async key => {
    const res = await fetch(base + '/api/agent-manager/agent-env', { headers: { 'X-Agent-Key': key } });
    assert.equal(res.status, 200);
    return (await res.json()).env;
  };
  for (const path of ['', '/activate', '/grants', '/host/typing', '/host/typing/' + randomUUID() + '/collect']) {
    const retired = await fetch(base + '/api/site-access' + path, { method: path ? 'POST' : 'GET' });
    assert.equal(retired.status, 410);
    assert.match(retired.headers.get('cache-control'), /no-store/);
  }
  for (const name of ['SiteAccessEnrollment', 'SiteActionGrant', 'SiteTypingRequest']) {
    assert.equal(ds.hasMetadata(name), false);
  }
  // A row in the format shipped with the first central vault already has an owner
  // and a single-host grant in agent_host_id. Startup and import must preserve its
  // ciphertext, IDs and grant; the grant moves to the per-host table.
  const original = { id: randomUUID(), kind: 'website', origin: 'https://existing.test', username: 'fixture', password: randomUUID() };
  const existing = await save('PersonalVaultLogin', {
    account_id: alice.account.id, user_id: alice.user.id, source_id: original.id, revision: randomUUID(),
    encrypted_data: encrypt(JSON.stringify(original)), agent_host_id: granted.host.id,
  });
  // An owner-only legacy row stays owner-only.
  const ownerOnly = { ...original, id: randomUUID(), origin: 'https://owner-only.test' };
  const ownerOnlyRow = await save('PersonalVaultLogin', {
    account_id: alice.account.id, user_id: alice.user.id, source_id: ownerOnly.id, revision: randomUUID(),
    encrypted_data: encrypt(JSON.stringify(ownerOnly)), agent_host_id: null,
  });
  await ds.synchronize();
  const existingEnv = 'PERSONAL_VAULT_' + existing.id.replaceAll('-', '').toUpperCase() + '_PASSWORD';
  // The runtime reads only the per-host table, never the legacy column.
  assert.equal((await env(granted.key))[existingEnv], undefined);
  const runner = ds.createQueryRunner();
  try {
    const migration = new PersonalVaultLoginHosts1760000000096();
    await migration.up(runner);
    await migration.up(runner);
    // A replay after a grant already exists in the new table never duplicates it.
    await ds.getRepository('PersonalVaultLogin').update(existing.id, { agent_host_id: granted.host.id });
    await migration.up(runner);
  } finally { await runner.release(); }
  assert.deepEqual((await grants.find()).map(row => [row.login_id, row.account_id, row.host_id]),
    [[existing.id, alice.account.id, granted.host.id]]);
  assert.deepEqual((await call('/logins', { entries: [original] })).body, { added: 0, skipped: 1 });
  const stored = await ds.getRepository('PersonalVaultLogin').findOneByOrFail({ id: existing.id });
  assert.ok(stored.encrypted_data === existing.encrypted_data && stored.revision === existing.revision);
  assert.equal(stored.agent_host_id, null);
  assert.equal((await ds.getRepository('PersonalVaultLogin').findOneByOrFail({ id: ownerOnlyRow.id })).agent_host_id, null);
  assert.deepEqual((await call()).body.logins.map(row => [row.id, row.hostIds]).sort(),
    [[existing.id, [granted.host.id]], [ownerOnlyRow.id, []]].sort());
  await call('/logins/' + ownerOnlyRow.id + '/remove', { revision: ownerOnlyRow.revision });
  assert.ok((await env(granted.key))[existingEnv] === original.password);
  assert.ok(!(existingEnv in await env(sibling.key)));
  const allowedList = await connectHost(base, granted.key), siblingList = await connectHost(base, sibling.key);
  const items = await allowedList();
  assert.deepEqual(items.map(row => row.id), [existing.id]);
  assert.ok(!JSON.stringify(items).includes(original.password));
  assert.deepEqual(await siblingList(), []);
  assert.equal(await allowedList('request'), null);


  const login = { id: randomUUID(), kind: 'vpn', name: 'Synthetic VPN', address: 'vpn.example.test', username: 'synthetic-user', password: 'synthetic password' };
  const large = Array.from({ length: 12 }, () => ({ ...login, id: randomUUID(), password: 'x'.repeat(2000) }));
  assert.equal((await call('', undefined, bob.token)).status, 403);
  assert.equal((await call('', undefined, granted.key)).status, 401);
  assert.equal((await call('/logins', { entries: [login, { ...login, id: 'invalid' }] })).status, 400);
  assert.deepEqual((await call()).body.logins.map(row => row.id), [existing.id]);
  const imports = await Promise.all([call('/logins', { entries: [login, ...large] }), call('/logins', { entries: [login] })]);
  assert.ok(imports.every(r => r.status === 201));
  assert.equal(imports.reduce((n, r) => n + r.body.added, 0), large.length + 1);
  const view = (await call('', undefined, auth.createSession(alice.user.id))).body;
  const store = ds.getRepository('PersonalVaultLogin');
  const dbRow = await store.findOneByOrFail({ source_id: login.id });
  assert.ok(dbRow.encrypted_data.startsWith('enc:'));
  for (const v of [login.name, login.address, login.username, login.password]) assert.ok(!JSON.stringify(dbRow).includes(v));
  const item = view.logins.find(r => r.id === dbRow.id);
  assert.deepEqual(Object.keys(item).sort(), ['id','kind','name','address','username','hostIds','revision'].sort());
  assert.deepEqual(item.hostIds, []);
  assert.ok(!view.hosts.some(h => h.id === foreign.host.id));
  const binary = { ...login, id: randomUUID(), password: 'fixture' + String.fromCharCode(0) + 'secret' };
  await call('/logins', { entries: [binary] });
  const binaryRow = await store.findOneByOrFail({ source_id: binary.id });
  const binaryPath = '/logins/' + binaryRow.id + '/host';
  assert.equal((await call(binaryPath, { revision: binaryRow.revision, hostIds: [granted.host.id] })).status, 400);
  assert.equal((await call(binaryPath, { revision: binaryRow.revision, hostId: granted.host.id })).status, 400);
  // Owner only needs no environment check.
  assert.equal((await call(binaryPath, { revision: binaryRow.revision, hostIds: [] })).status, 201);
  const path = '/logins/' + item.id;
  const secondSession = auth.createSession(alice.user.id);
  const rev = { revision: item.revision };
  assert.ok((await call(path + '/reveal', rev, secondSession)).body.password === login.password);
  assert.equal((await call(path + '/reveal', rev, bob.token, bob.account.id)).status, 404);
  // One host outside the account rejects the whole set.
  assert.equal((await call(path + '/host', { ...rev, hostIds: [granted.host.id, foreign.host.id] })).status, 404);
  assert.equal((await call(path + '/host', { ...rev, hostIds: [granted.host.id, 'invalid'] })).status, 400);
  assert.equal((await call(path + '/host', { ...rev, hostIds: [granted.host.id], hostId: granted.host.id })).status, 400);
  assert.equal((await call(path + '/host', { ...rev, hostIds: Array.from({ length: 51 }, () => randomUUID()) })).status, 400);
  assert.equal(await grants.countBy({ login_id: item.id }), 0);
  const vars = await env(granted.key);
  const pwName = 'PERSONAL_VAULT_' + item.id.replaceAll('-', '').toUpperCase() + '_PASSWORD';
  assert.ok(!(pwName in vars));
  // Several hosts in the same account receive the login; duplicates collapse.
  assert.equal((await call(path + '/host', { ...rev, hostIds: [granted.host.id, sibling.host.id, granted.host.id] })).status, 201);
  let current = (await call()).body.logins.find(r => r.id === item.id);
  assert.deepEqual([...current.hostIds].sort(), [granted.host.id, sibling.host.id].sort());
  assert.notEqual(current.revision, item.revision);
  for (const key of [granted.key, sibling.key]) assert.ok((await env(key))[pwName] === login.password);
  for (const key of [granted.reader, sibling.reader, outsider.key, foreign.key]) assert.equal((await env(key))[pwName], undefined);
  assert.ok((await siblingList()).some(row => row.id === item.id));
  assert.deepEqual(await (await connectHost(base, outsider.key))(), []);
  // The key must belong to the authenticated host, even when both hosts are granted.
  const vault = new PersonalVaultService(ds);
  assert.deepEqual(await vault.agentMetadata(alice.account.id, granted.host.id, sibling.keyId), []);
  assert.equal((await vault.agentMetadata(alice.account.id, granted.host.id, granted.keyId)).filter(row => row.id === item.id).length, 1);
  // An inactive host loses access without affecting the other granted host.
  await ds.getRepository('RuntimeHost').update(sibling.host.id, { is_active: 0 });
  assert.deepEqual(await vault.agentMetadata(alice.account.id, sibling.host.id, sibling.keyId), []);
  assert.ok((await env(granted.key))[pwName] === login.password);
  await ds.getRepository('RuntimeHost').update(sibling.host.id, { is_active: 1 });
  assert.equal((await call(path + '/remove', rev)).status, 409);
  // Replacing the set revokes hosts that are no longer selected.
  assert.equal((await call(path + '/host', { revision: current.revision, hostIds: [sibling.host.id] })).status, 201);
  assert.equal((await env(granted.key))[pwName], undefined);
  assert.ok((await env(sibling.key))[pwName] === login.password);
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.equal((await call(path + '/host', { revision: current.revision, hostIds: [] })).status, 201);
  for (const key of [granted.key, sibling.key]) assert.equal((await env(key))[pwName], undefined);
  assert.equal(await grants.countBy({ login_id: item.id }), 0);
  // The single-host body from earlier clients still works.
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.equal((await call(path + '/host', { revision: current.revision, hostId: granted.host.id })).status, 201);
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.deepEqual(current.hostIds, [granted.host.id]);
  assert.equal((await call(path + '/host', { revision: current.revision, hostId: null })).status, 201);
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.deepEqual(current.hostIds, []);
  // Editing the login clears every host grant.
  await call(path + '/host', { revision: current.revision, hostIds: [granted.host.id, sibling.host.id] });
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.equal(current.hostIds.length, 2);
  assert.equal((await call(path + '/edit', { revision: current.revision, entry: { ...login, password: 'rotated fixture' } })).status, 201);
  for (const key of [granted.key, sibling.key]) assert.equal((await env(key))[pwName], undefined);
  assert.equal(await grants.countBy({ login_id: item.id }), 0);
  assert.deepEqual((await call('/logins', { entries: [login] })).body, { added: 0, skipped: 1 });
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.deepEqual(current.hostIds, []);
  assert.equal((await call(path + '/reveal', { revision: current.revision })).body.password, 'rotated fixture');
  // Removing the login removes its grants.
  await call(path + '/host', { revision: current.revision, hostIds: [granted.host.id, sibling.host.id] });
  current = (await call()).body.logins.find(r => r.id === item.id);
  await call(path + '/remove', { revision: current.revision });
  assert.equal((await call(path + '/reveal', { revision: current.revision })).status, 404);
  assert.equal(await grants.countBy({ login_id: item.id }), 0);
  for (const key of [granted.key, sibling.key]) assert.equal((await env(key))[pwName], undefined);
  // A previously opened MCP session cannot keep metadata after the grant's
  // owner, host or key stops authorizing it.
  async function nothingGranted() {
    const listings = await allowedList();
    assert.ok(listings === null || listings.length === 0);
  }
  await ds.getRepository('User').update(alice.user.id, { status: 'disabled' });
  await nothingGranted();
  await ds.getRepository('User').update(alice.user.id, { status: 'active' });
  await ds.getRepository('RuntimeHost').update(granted.host.id, { is_active: 0 });
  await nothingGranted();
  await ds.getRepository('RuntimeHost').update(granted.host.id, { is_active: 1 });
  await ds.getRepository('ApiKey').update({ key: keys.hashKey(granted.key) }, { expires_at: new Date(0) });
  await nothingGranted();
  const expired = await fetch(base + '/api/agent-manager/agent-env', { headers: { 'X-Agent-Key': granted.key } });
  assert.equal(expired.status, 401);

});
