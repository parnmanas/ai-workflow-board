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
  // The spawn env never carries personal logins; a login program requests them.
  const env = async key => {
    const res = await fetch(base + '/api/agent-manager/agent-env', { headers: { 'X-Agent-Key': key } });
    assert.equal(res.status, 200);
    const vars = (await res.json()).env;
    assert.ok(!Object.keys(vars).some(name => name.startsWith('PERSONAL_VAULT_')));
    return vars;
  };
  // What a login program gets when it asks for one login: its env, or nothing when refused.
  const issued = async (key, id) => {
    await env(key);
    const res = await fetch(base + '/api/agent-manager/vault/logins', { method: 'POST',
      headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ logins: [id] }) });
    if (res.status === 403 || res.status === 401) return {};
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control'), /no-store/);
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
  assert.equal((await issued(granted.key, existing.id))[existingEnv], undefined);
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
  assert.ok((await issued(granted.key, existing.id))[existingEnv] === original.password);
  assert.ok(!(existingEnv in await issued(sibling.key, existing.id)));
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
  assert.deepEqual(Object.keys(item).sort(), ['id','kind','name','address','username','hostIds','revision','otp'].sort());
  assert.equal(item.otp, false);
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
  const vars = await issued(granted.key, item.id);
  const pwName = 'PERSONAL_VAULT_' + item.id.replaceAll('-', '').toUpperCase() + '_PASSWORD';
  assert.ok(!(pwName in vars));
  // Several hosts in the same account receive the login; duplicates collapse.
  assert.equal((await call(path + '/host', { ...rev, hostIds: [granted.host.id, sibling.host.id, granted.host.id] })).status, 201);
  let current = (await call()).body.logins.find(r => r.id === item.id);
  assert.deepEqual([...current.hostIds].sort(), [granted.host.id, sibling.host.id].sort());
  assert.notEqual(current.revision, item.revision);
  for (const key of [granted.key, sibling.key]) assert.ok((await issued(key, item.id))[pwName] === login.password);
  for (const key of [granted.reader, sibling.reader, outsider.key, foreign.key]) assert.equal((await issued(key, item.id))[pwName], undefined);
  assert.ok((await siblingList()).some(row => row.id === item.id));
  assert.deepEqual(await (await connectHost(base, outsider.key))(), []);
  // The key must belong to the authenticated host, even when both hosts are granted.
  const vault = new PersonalVaultService(ds);
  assert.deepEqual(await vault.agentMetadata(alice.account.id, granted.host.id, sibling.keyId), []);
  assert.equal((await vault.agentMetadata(alice.account.id, granted.host.id, granted.keyId)).filter(row => row.id === item.id).length, 1);
  // An inactive host loses access without affecting the other granted host.
  await ds.getRepository('RuntimeHost').update(sibling.host.id, { is_active: 0 });
  assert.deepEqual(await vault.agentMetadata(alice.account.id, sibling.host.id, sibling.keyId), []);
  assert.ok((await issued(granted.key, item.id))[pwName] === login.password);
  await ds.getRepository('RuntimeHost').update(sibling.host.id, { is_active: 1 });
  assert.equal((await call(path + '/remove', rev)).status, 409);
  // Replacing the set revokes hosts that are no longer selected.
  assert.equal((await call(path + '/host', { revision: current.revision, hostIds: [sibling.host.id] })).status, 201);
  assert.equal((await issued(granted.key, item.id))[pwName], undefined);
  assert.ok((await issued(sibling.key, item.id))[pwName] === login.password);
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.equal((await call(path + '/host', { revision: current.revision, hostIds: [] })).status, 201);
  for (const key of [granted.key, sibling.key]) assert.equal((await issued(key, item.id))[pwName], undefined);
  assert.equal(await grants.countBy({ login_id: item.id }), 0);
  // The single-host body from earlier clients still works.
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.equal((await call(path + '/host', { revision: current.revision, hostId: granted.host.id })).status, 201);
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.deepEqual(current.hostIds, [granted.host.id]);
  assert.equal((await call(path + '/host', { revision: current.revision, hostId: null })).status, 201);
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.deepEqual(current.hostIds, []);
  // Editing the login keeps every host grant; agents get the new values.
  await call(path + '/host', { revision: current.revision, hostIds: [granted.host.id, sibling.host.id] });
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.equal(current.hostIds.length, 2);
  const rotated = { ...login, username: 'rotated-user', password: 'rotated fixture' };
  const edited = await call(path + '/edit', { revision: current.revision, entry: rotated });
  assert.equal(edited.status, 201);
  assert.deepEqual(edited.body, { saved: true });
  for (const key of [granted.key, sibling.key]) assert.equal((await issued(key, item.id))[pwName], 'rotated fixture');
  assert.equal(await grants.countBy({ login_id: item.id }), 2);
  assert.equal((await vault.agentMetadata(alice.account.id, granted.host.id, granted.keyId)).filter(row => row.id === item.id).length, 1);
  assert.ok((await siblingList()).some(row => row.id === item.id));
  assert.deepEqual((await call('/logins', { entries: [login] })).body, { added: 0, skipped: 1 });
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.deepEqual([...current.hostIds].sort(), [granted.host.id, sibling.host.id].sort());
  assert.equal((await call(path + '/reveal', { revision: current.revision })).body.password, 'rotated fixture');
  const edits = async () => (await call('/logs?login=' + item.id)).body.entries.filter(entry => entry.action === 'edit');
  const kept = (await edits()).find(entry => entry.detail === 'hosts_kept');
  assert.deepEqual(kept.fields, ['password', 'username']);
  // Only an edit that no process can receive clears the grants, and says so.
  const unusable = { ...rotated, password: 'fixture' + String.fromCharCode(0) + 'secret' };
  const clearing = await call(path + '/edit', { revision: current.revision, entry: unusable });
  assert.equal(clearing.status, 201);
  assert.deepEqual(clearing.body, { saved: true, hostsCleared: 'not_usable_in_env' });
  assert.equal(await grants.countBy({ login_id: item.id }), 0);
  for (const key of [granted.key, sibling.key]) assert.equal((await issued(key, item.id))[pwName], undefined);
  assert.deepEqual((await edits()).find(entry => entry.detail === 'hosts_cleared:not_usable_in_env')?.fields, ['password']);
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.deepEqual(current.hostIds, []);
  // A usable login again stays owner only until the owner allows hosts.
  assert.deepEqual((await call(path + '/edit', { revision: current.revision, entry: rotated })).body, { saved: true });
  current = (await call()).body.logins.find(r => r.id === item.id);
  assert.deepEqual(current.hostIds, []);
  // Removing the login removes its grants.
  await call(path + '/host', { revision: current.revision, hostIds: [granted.host.id, sibling.host.id] });
  current = (await call()).body.logins.find(r => r.id === item.id);
  await call(path + '/remove', { revision: current.revision });
  assert.equal((await call(path + '/reveal', { revision: current.revision })).status, 404);
  assert.equal(await grants.countBy({ login_id: item.id }), 0);
  for (const key of [granted.key, sibling.key]) assert.equal((await issued(key, item.id))[pwName], undefined);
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

function base32(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '', out = '';
  for (const byte of Buffer.from(text)) bits += byte.toString(2).padStart(8, '0');
  for (let i = 0; i < bits.length; i += 5) out += alphabet[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}

test('TOTP codes match the RFC 6238 reference values and accept printed setup keys', async () => {
  const { totpCode, normalizeTotpSecret, totpInput } = await import('../dist/modules/site-access/totp.js');
  const secrets = {
    SHA1: base32('12345678901234567890'),
    SHA256: base32('12345678901234567890123456789012'),
    SHA512: base32('1234567890123456789012345678901234567890123456789012345678901234'),
  };
  const vectors = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1234567890, '89005924', '91819424', '93441116'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [time, sha1, sha256, sha512] of vectors) {
    for (const [algorithm, expected] of [['SHA1', sha1], ['SHA256', sha256], ['SHA512', sha512]]) {
      const { code, expiresAt } = totpCode({ secret: secrets[algorithm], digits: 8, period: 30, algorithm }, time * 1000);
      assert.equal(code, expected, `${algorithm} at ${time}`);
      assert.equal(expiresAt.getTime(), (Math.floor(time / 30) + 1) * 30_000);
    }
  }
  assert.equal(normalizeTotpSecret('gezd gnbv-gy3t qojq=='), 'GEZDGNBVGY3TQOJQ');
  assert.deepEqual(totpInput.parse({ secret: 'gezd gnbv gy3t qojq' }), { secret: 'GEZDGNBVGY3TQOJQ', digits: 6, period: 30, algorithm: 'SHA1' });
  for (const secret of ['GEZDGNBV', 'GEZDGNBVGY3TQOJ1', '']) assert.equal(totpInput.safeParse({ secret }).success, false, secret);
});

test('agents get logins and one-time codes only on request, and the owner sees every use', async (t) => {
  const { totpCode } = await import('../dist/modules/site-access/totp.js');
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken()), auth = app.get(modules.AuthService), keys = app.get(ApiKeyService);
  const previous = process.env.AGENT_DEV_MODE;
  process.env.AGENT_DEV_MODE = 'false';
  t.after(() => { process.env.AGENT_DEV_MODE = previous; });
  const save = (entity, values) => ds.getRepository(entity).save(ds.getRepository(entity).create(values));
  const personal = async name => {
    const user = await save('User', { name, email: name + '@example.test', status: 'active', role: 'user' });
    const account = await save('Account', { name, kind: 'personal', owner_user_id: user.id });
    return { user, account, token: auth.createSession(user.id) };
  };
  const alice = await personal('otp-owner'), bob = await personal('otp-other');
  const host = async (account, name) => {
    const row = await save('RuntimeHost', { name, account_id: account.id, is_active: 1 });
    return { host: row, key: (await keys.createApiKey({ name: 'runtime:Payment bot:rt-0123456789abcdef', host_id: row.id, account_id: account.id, scope: 'full' })).raw_key };
  };
  const granted = await host(alice.account, 'otp-granted'), other = await host(alice.account, 'otp-other-host');
  const base = 'http://127.0.0.1:' + port;
  const call = async (path = '', data, token = alice.token, account = alice.account.id) => {
    const res = await fetch(base + '/api/site-access/vault' + path, { method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'X-Account-Id': account, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: res.status, body: await res.json() };
  };
  const agent = async (path, key, data) => {
    const res = await fetch(base + '/api/agent-manager/vault/' + path, { method: 'POST',
      headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    return { status: res.status, body: await res.json() };
  };

  const secret = base32('12345678901234567890');
  const withOtp = { id: randomUUID(), kind: 'website', origin: 'https://pay.example.test', username: 'otp-user', password: 'otp-password',
    totp: { secret: secret.toLowerCase().match(/.{1,4}/g).join(' ') } };
  const plain = { id: randomUUID(), kind: 'vpn', name: 'Company VPN', address: 'vpn.example.test', username: 'vpn-user', password: 'vpn-password' };
  assert.equal((await call('/logins', { entries: [{ ...withOtp, totp: { secret: 'not-base32!' } }] })).status, 400);
  assert.equal((await call('/logins', { entries: [withOtp, plain] })).status, 201);
  const listed = (await call()).body.logins;
  const otpRow = listed.find(row => row.username === 'otp-user'), plainRow = listed.find(row => row.username === 'vpn-user');
  assert.equal(otpRow.otp, true);
  assert.equal(plainRow.otp, false);
  assert.ok(!JSON.stringify(listed).includes(secret));
  // The owner's edit form gets the normalized setup key back.
  assert.deepEqual((await call('/logins/' + otpRow.id + '/reveal', { revision: otpRow.revision })).body,
    { password: 'otp-password', totp: { secret, digits: 6, period: 30, algorithm: 'SHA1' } });
  for (const row of [otpRow, plainRow]) {
    assert.equal((await call('/logins/' + row.id + '/host', { revision: row.revision, hostIds: [granted.host.id] })).status, 201);
  }

  // Nothing at spawn.
  const spawnEnv = await fetch(base + '/api/agent-manager/agent-env', { headers: { 'X-Agent-Key': granted.key } });
  assert.ok(!Object.keys((await spawnEnv.json()).env).some(name => name.startsWith('PERSONAL_VAULT_')));

  // One request for two granted logins.
  const context = { session_id: 'session-fixture', cli: 'claude', command: 'node pay-login.mjs', reason: 'payment page sign-in' };
  const issue = await agent('logins', granted.key, { logins: [otpRow.id, plainRow.id], ...context });
  assert.equal(issue.status, 200);
  const prefix = id => 'PERSONAL_VAULT_' + id.replaceAll('-', '').toUpperCase();
  assert.equal(issue.body.env[prefix(otpRow.id) + '_PASSWORD'], 'otp-password');
  assert.equal(issue.body.env[prefix(plainRow.id) + '_USERNAME'], 'vpn-user');
  assert.deepEqual(issue.body.logins.map(row => [row.id, row.otp]).sort(), [[otpRow.id, true], [plainRow.id, false]].sort());
  assert.ok(!JSON.stringify(issue.body).includes(secret));
  const token = issue.body.token;

  // A request that includes a login this host was not granted issues nothing.
  const stranger = randomUUID();
  const mixed = await agent('logins', granted.key, { logins: [plainRow.id, stranger] });
  assert.equal(mixed.status, 403);
  assert.deepEqual(mixed.body.denied, [stranger]);
  assert.ok(!JSON.stringify(mixed.body).includes('vpn-password'));
  assert.equal((await agent('logins', other.key, { logins: [otpRow.id] })).status, 403);
  assert.equal((await agent('logins', granted.key, { logins: [] })).status, 400);

  // The program that received the login asks for the code when the site does.
  const before = totpCode({ secret, digits: 6, period: 30, algorithm: 'SHA1' }).code;
  const otp = await agent('otp', granted.key, { token, login: otpRow.id });
  const after = totpCode({ secret, digits: 6, period: 30, algorithm: 'SHA1' }).code;
  assert.equal(otp.status, 200);
  assert.ok([before, after].includes(otp.body.code));
  assert.ok(Date.parse(otp.body.expires_at) > Date.now());
  const refused = async (key, body, reason) => {
    const res = await agent('otp', key, body);
    assert.equal(res.status, 403, reason);
    assert.equal(res.body.reason, reason);
  };
  await refused(granted.key, { token, login: plainRow.id }, 'no_otp');
  await refused(granted.key, { token: 'x'.repeat(43), login: otpRow.id }, 'grant_invalid');
  await refused(other.key, { token, login: otpRow.id }, 'grant_invalid');
  // Revoking the host stops codes for a token issued before.
  const regrant = (await call()).body.logins.find(row => row.id === otpRow.id);
  await call('/logins/' + otpRow.id + '/host', { revision: regrant.revision, hostIds: [] });
  await refused(granted.key, { token, login: otpRow.id }, 'not_granted');
  const restored = (await call()).body.logins.find(row => row.id === otpRow.id);
  await call('/logins/' + otpRow.id + '/host', { revision: restored.revision, hostIds: [granted.host.id] });
  assert.equal((await agent('otp', granted.key, { token, login: otpRow.id })).status, 200);
  // Changing the password and the setup key keeps the host: the same program gets
  // codes from the new key, and a new with-logins run gets the new password.
  const newSecret = base32('ABCDEFGHIJKLMNOPQRST');
  const rekey = (await call()).body.logins.find(row => row.id === otpRow.id);
  assert.deepEqual((await call('/logins/' + otpRow.id + '/edit', { revision: rekey.revision,
    entry: { ...withOtp, password: 'otp-password-2', totp: { secret: newSecret } } })).body, { saved: true });
  assert.deepEqual((await call()).body.logins.find(row => row.id === otpRow.id).hostIds, [granted.host.id]);
  const newBefore = totpCode({ secret: newSecret, digits: 6, period: 30, algorithm: 'SHA1' }).code;
  const rekeyed = await agent('otp', granted.key, { token, login: otpRow.id });
  const newAfter = totpCode({ secret: newSecret, digits: 6, period: 30, algorithm: 'SHA1' }).code;
  assert.equal(rekeyed.status, 200);
  assert.ok([newBefore, newAfter].includes(rekeyed.body.code));
  const reissue = await agent('logins', granted.key, { logins: [otpRow.id], ...context });
  assert.equal(reissue.status, 200);
  assert.equal(reissue.body.env[prefix(otpRow.id) + '_PASSWORD'], 'otp-password-2');
  await ds.getRepository('PersonalVaultAccessLog').update({ request_id: issue.body.request_id, action: 'issue' }, { token_expires_at: new Date(0) });
  await refused(granted.key, { token, login: otpRow.id }, 'grant_expired');

  // The owner's log: every agent use and refusal, plus the owner's own changes.
  const logs = await call('/logs');
  assert.equal(logs.status, 200);
  const entries = logs.body.entries;
  const text = JSON.stringify(entries);
  for (const value of [secret, 'otp-password', 'vpn-password', 'otp-user', 'pay.example.test', token, otp.body.code]) {
    assert.ok(!text.includes(value), 'log leaks ' + value);
  }
  assert.ok(!entries.some(entry => 'token_hash' in entry));
  const issueEntry = entries.find(entry => entry.action === 'issue' && entry.login_id === otpRow.id);
  assert.deepEqual(issueEntry.fields, ['username', 'password']);
  assert.deepEqual(issueEntry.host, { id: granted.host.id, name: 'otp-granted' });
  assert.equal(issueEntry.agent, 'Payment bot');
  assert.equal(issueEntry.actor, 'agent');
  assert.deepEqual([issueEntry.session_id, issueEntry.cli, issueEntry.command, issueEntry.detail],
    ['session-fixture', 'claude', 'node pay-login.mjs', 'payment page sign-in']);
  const otpEntries = entries.filter(entry => entry.action === 'otp');
  assert.equal(otpEntries.length, 3);
  assert.ok(otpEntries.every(entry => entry.request_id === issue.body.request_id && entry.session_id === 'session-fixture'));
  const denied = entries.filter(entry => entry.action === 'denied');
  assert.deepEqual(denied.map(entry => entry.detail).sort(),
    ['grant_expired', 'grant_invalid', 'grant_invalid', 'no_otp', 'not_granted', 'not_granted', 'not_granted'].sort());
  assert.ok(denied.some(entry => entry.login_id === stranger));
  // The refused mixed request issued nothing, not even its granted login.
  const mixedRequest = denied.find(entry => entry.login_id === stranger).request_id;
  assert.ok(!entries.some(entry => entry.action === 'issue' && entry.request_id === mixedRequest));
  const owner = entries.filter(entry => entry.actor === 'owner').map(entry => entry.action);
  for (const action of ['create', 'reveal', 'access']) assert.ok(owner.includes(action), action);
  const access = entries.find(entry => entry.action === 'access' && entry.login_id === plainRow.id);
  assert.deepEqual(access.hosts, ['otp-granted']);
  // Newest first, and one login's history on request.
  assert.deepEqual(entries.map(entry => Date.parse(entry.at)), [...entries.map(entry => Date.parse(entry.at))].sort((a, b) => b - a));
  const onlyPlain = (await call('/logs?login=' + plainRow.id)).body.entries;
  assert.ok(onlyPlain.length > 0 && onlyPlain.every(entry => entry.login_id === plainRow.id));
  assert.equal((await call('/logs?login=not-a-uuid')).status, 400);
  assert.equal((await call('/logs', undefined, bob.token, bob.account.id)).body.entries.length, 0);
  assert.equal((await call('/logs', undefined, bob.token, alice.account.id)).status, 403);

  // Editing records what changed, never the values.
  const current = (await call()).body.logins.find(row => row.id === plainRow.id);
  await call('/logins/' + plainRow.id + '/edit', { revision: current.revision, entry: { ...plain, password: 'rotated-vpn' } });
  const edit = (await call('/logs?login=' + plainRow.id)).body.entries.find(entry => entry.action === 'edit');
  assert.deepEqual(edit.fields, ['password']);
  assert.ok(!JSON.stringify(edit).includes('rotated-vpn'));
});

test('linked sign-ins keep a browser profile, and an agent can ask its owner to finish a sign-in', async (t) => {
  const { activityEvents } = await import('../dist/services/activity.service.js');
  const { AgentManagerCommandService } = await import('../dist/modules/agent-manager/agent-manager-command.service.js');
  const { CommandLedgerService } = await import('../dist/modules/agent-manager/command-ledger.service.js');
  const { EVENT_TYPES } = await import('../dist/modules/events/event-registry.js');
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken()), auth = app.get(modules.AuthService), keys = app.get(ApiKeyService);
  const previous = process.env.AGENT_DEV_MODE;
  process.env.AGENT_DEV_MODE = 'false';
  t.after(() => { process.env.AGENT_DEV_MODE = previous; });
  const save = (entity, values) => ds.getRepository(entity).save(ds.getRepository(entity).create(values));
  const personal = async name => {
    const user = await save('User', { name, email: name + '@example.test', status: 'active', role: 'user' });
    const account = await save('Account', { name, kind: 'personal', owner_user_id: user.id });
    return { user, account, token: auth.createSession(user.id) };
  };
  const alice = await personal('linked-owner'), bob = await personal('linked-other');
  const host = async (account, name) => {
    const row = await save('RuntimeHost', { name, account_id: account.id, is_active: 1 });
    return { host: row, key: (await keys.createApiKey({ name: 'runtime:Shop bot:rt-0123456789abcdef', host_id: row.id, account_id: account.id, scope: 'full' })).raw_key };
  };
  const desk = await host(alice.account, 'linked-desk'), other = await host(alice.account, 'linked-other-host');
  const base = 'http://127.0.0.1:' + port;
  const call = async (path = '', data, token = alice.token, account = alice.account.id) => {
    const res = await fetch(base + '/api/site-access/vault' + path, { method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'X-Account-Id': account, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: res.status, body: await res.json() };
  };
  const agent = async (path, key, data) => {
    const res = await fetch(base + '/api/agent-manager/vault/' + path, { method: data === undefined ? 'GET' : 'POST',
      headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: res.status, body: await res.json() };
  };
  const events = [];
  const onHandoff = event => events.push(event);
  activityEvents.on('vault_handoff', onHandoff);
  t.after(() => activityEvents.off('vault_handoff', onHandoff));

  const google = { id: randomUUID(), kind: 'website', origin: 'https://accounts.google.com', username: 'jane@gmail.example', password: 'google-password', profile: 'google-jane' };
  const shop = { id: randomUUID(), kind: 'federated', origin: 'https://shop.example.test', provider: 'google', account: 'jane@gmail.example', profile: 'google-jane' };
  assert.equal((await call('/logins', { entries: [{ ...shop, password: 'nope' }] })).status, 400);
  assert.equal((await call('/logins', { entries: [{ ...shop, profile: 'Bad Name' }] })).status, 400);
  assert.equal((await call('/logins', { entries: [{ ...shop, profile: undefined }] })).status, 400);
  assert.equal((await call('/logins', { entries: [google, shop] })).status, 201);
  let listed = (await call()).body.logins;
  const googleRow = listed.find(row => row.kind === 'website'), shopRow = listed.find(row => row.kind === 'federated');
  assert.equal(googleRow.profile, 'google-jane');
  assert.ok(!('password' in googleRow));
  // Name the provider account's login on the linked sign-in.
  assert.equal((await call('/logins/' + shopRow.id + '/edit', { revision: shopRow.revision, entry: { ...shop, providerLogin: googleRow.id } })).status, 201);
  listed = (await call()).body.logins;
  const linked = listed.find(row => row.id === shopRow.id);
  assert.deepEqual({ kind: linked.kind, provider: linked.provider, account: linked.account, profile: linked.profile, providerLogin: linked.providerLogin, otp: linked.otp },
    { kind: 'federated', provider: 'google', account: 'jane@gmail.example', profile: 'google-jane', providerLogin: googleRow.id, otp: false });
  // Nothing secret to reveal, so nothing is recorded as revealed.
  assert.deepEqual((await call('/logins/' + shopRow.id + '/reveal', { revision: linked.revision })).body, {});
  assert.equal((await call('/logins/' + shopRow.id + '/host', { revision: linked.revision, hostIds: [desk.host.id] })).status, 201);

  // The agent sees the profile, and the provider login only once this host may use it too.
  let metadata = await connectHost(base, desk.key);
  let shopMeta = (await metadata()).find(row => row.id === shopRow.id);
  assert.equal(shopMeta.profile, 'google-jane');
  assert.equal(shopMeta.provider, 'google');
  assert.equal(shopMeta.provider_login, null);
  assert.equal(shopMeta.run, `awb-agent-manager with-logins --login ${shopRow.id} -- <command>`);
  assert.match(shopMeta.handoff_command, /^awb-agent-manager vault-handoff --login /);
  assert.ok(!('otp_command' in shopMeta));
  const prefix = id => 'PERSONAL_VAULT_' + id.replaceAll('-', '').toUpperCase();
  assert.deepEqual(shopMeta.env, { account: prefix(shopRow.id) + '_ACCOUNT', profile_dir: prefix(shopRow.id) + '_PROFILE_DIR' });
  const googleNow = (await call()).body.logins.find(row => row.id === googleRow.id);
  await call('/logins/' + googleRow.id + '/host', { revision: googleNow.revision, hostIds: [desk.host.id] });
  shopMeta = (await (await connectHost(base, desk.key))()).find(row => row.id === shopRow.id);
  assert.equal(shopMeta.provider_login, googleRow.id);
  assert.equal(shopMeta.run, `awb-agent-manager with-logins --login ${shopRow.id} --login ${googleRow.id} -- <command>`);

  // Issue: the account and the profile name; the manager fills in the directory.
  const context = { session_id: 'session-linked', cli: 'codex', command: 'node shop.mjs', reason: 'order history' };
  const issue = await agent('logins', desk.key, { logins: [shopRow.id, googleRow.id], ...context });
  assert.equal(issue.status, 200);
  assert.equal(issue.body.env[prefix(shopRow.id) + '_ACCOUNT'], 'jane@gmail.example');
  assert.ok(!Object.keys(issue.body.env).some(name => name.endsWith('_PROFILE_DIR')));
  assert.deepEqual(issue.body.logins.find(row => row.id === shopRow.id),
    { id: shopRow.id, kind: 'federated', env: shopMeta.env, otp: false, profile: 'google-jane', origin: 'https://shop.example.test' });
  assert.equal(issue.body.logins.find(row => row.id === googleRow.id).profile, 'google-jane');
  const token = issue.body.token;

  // Sign-in help: refused without this program's grant, or from another host's key.
  const refusedHandoff = async (key, body, reason) => {
    const res = await agent('handoffs', key, body);
    assert.equal(res.status, 403, reason);
    assert.deepEqual(res.body, { error: 'vault_handoff_refused', reason });
  };
  await refusedHandoff(desk.key, { token: 'x'.repeat(43), login: shopRow.id }, 'grant_invalid');
  await refusedHandoff(other.key, { token, login: shopRow.id }, 'grant_invalid');
  assert.equal((await agent('handoffs', desk.key, { token, login: shopRow.id, url: 'http://shop.example.test/login' })).status, 400);
  assert.equal(events.length, 0);

  const first = await agent('handoffs', desk.key, { token, login: shopRow.id, message: 'Google wants the password again' });
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'pending');
  assert.equal(first.body.url, 'https://shop.example.test');
  assert.ok(Date.parse(first.body.expires_at) - Date.now() > 9 * 60_000);
  assert.deepEqual(events.at(-1), { user_id: alice.user.id, account_id: alice.account.id, handoff_id: first.body.id, login_id: shopRow.id,
    status: 'pending', title: 'linked-desk: https://shop.example.test', body: 'Google wants the password again', timestamp: events.at(-1).timestamp });
  // Only the owner's own stream carries it.
  const definition = EVENT_TYPES.find(entry => entry.eventType === 'vault_handoff');
  const envelope = definition.map(events.at(-1));
  assert.equal(definition.filter(envelope, { type: 'user', userId: alice.user.id }), true);
  assert.equal(definition.filter(envelope, { type: 'user', userId: bob.user.id }), false);
  assert.equal(definition.filter(envelope, { type: 'agent', agentId: desk.host.id }), false);

  // A second request from the same program replaces the first.
  const second = await agent('handoffs', desk.key, { token, login: shopRow.id, url: 'https://accounts.google.com/signin', message: 'Approve the phone prompt', timeout_seconds: 120 });
  assert.equal(second.status, 200);
  assert.equal(second.body.url, 'https://accounts.google.com/signin');
  assert.equal((await agent('handoffs/' + first.body.id, desk.key)).body.status, 'cancelled');
  assert.equal((await agent('handoffs/' + second.body.id, other.key)).status, 404);
  const pending = (await call('/handoffs')).body.handoffs;
  assert.equal(pending.length, 1);
  assert.deepEqual({ id: pending[0].id, login: pending[0].login_id, host: pending[0].host, agent: pending[0].agent, session: pending[0].session_id, message: pending[0].message },
    { id: second.body.id, login: shopRow.id, host: { id: desk.host.id, name: 'linked-desk' }, agent: 'Shop bot', session: 'session-linked', message: 'Approve the phone prompt' });
  assert.equal((await call('/handoffs', undefined, bob.token, bob.account.id)).body.handoffs.length, 0);
  assert.equal((await call('/handoffs/' + second.body.id + '/done', {}, bob.token, bob.account.id)).status, 404);

  // The owner finishes; the waiting program sees it.
  assert.equal((await call('/handoffs/' + second.body.id + '/done', {})).status, 201);
  assert.equal((await agent('handoffs/' + second.body.id, desk.key)).body.status, 'done');
  assert.deepEqual((await call('/handoffs/' + second.body.id + '/cancel', {})).body, { id: second.body.id, status: 'done', changed: false });
  assert.equal(events.at(-1).status, 'done');

  // Unanswered requests expire, and a program can stop waiting.
  const third = await agent('handoffs', desk.key, { token, login: googleRow.id });
  assert.equal(third.body.url, 'https://accounts.google.com');
  await ds.getRepository('PersonalVaultHandoff').update({ id: third.body.id }, { expires_at: new Date(Date.now() - 1000) });
  assert.equal((await call('/handoffs')).body.handoffs.length, 0);
  assert.equal((await agent('handoffs/' + third.body.id, desk.key)).body.status, 'expired');
  const fourth = await agent('handoffs', desk.key, { token, login: googleRow.id });
  assert.equal((await agent('handoffs/' + fourth.body.id + '/cancel', desk.key, {})).body.status, 'cancelled');
  await ds.getRepository('PersonalVaultAccessLog').update({ request_id: issue.body.request_id, action: 'issue' }, { token_expires_at: new Date(0) });
  await refusedHandoff(desk.key, { token, login: shopRow.id }, 'grant_expired');

  // Opening the sign-in window goes to that host's manager and waits for its answer.
  const commands = app.get(AgentManagerCommandService), ledger = app.get(CommandLedgerService);
  const instance = { instance_id: 'linked-instance', agent_id: desk.host.id, host_id: desk.host.id, account_id: alice.account.id, mode: 'manager' };
  let online = false;
  t.mock.method(commands, 'resolveLiveManagerInstance', id => online && id === desk.host.id ? instance : null);
  const sent = [];
  let answer = { status: 'ok', detail: 'opened browser profile google-jane (pid 4242)' };
  const onCommand = payload => {
    if (payload.command !== 'open_browser_profile') return;
    sent.push(payload);
    if (answer) ledger.recordOutcome(ledger.consume(payload.command_id), answer.status, answer.detail);
  };
  activityEvents.on('agent_manager_command', onCommand);
  t.after(() => activityEvents.off('agent_manager_command', onCommand));
  const shopNow = (await call()).body.logins.find(row => row.id === shopRow.id);
  const open = body => call('/logins/' + shopRow.id + '/open-browser', { revision: shopNow.revision, hostId: desk.host.id, ...body });
  assert.deepEqual((await open()).body, { status: 'offline' });
  assert.equal(sent.length, 0);
  online = true;
  const opened = await open();
  assert.equal(opened.status, 201);
  assert.deepEqual({ status: opened.body.status, detail: opened.body.detail }, { status: 'opened', detail: answer.detail });
  assert.deepEqual(sent.at(-1).args, { account_id: alice.account.id, login_id: shopRow.id, profile: 'google-jane', url: 'https://shop.example.test' });
  answer = { status: 'error', detail: 'no Chrome, Chromium or Edge found on this host; install one or set AWB_BROWSER' };
  assert.deepEqual((await open()).body.status, 'failed');
  assert.equal((await open({ hostId: randomUUID() })).status, 404);
  assert.equal((await call('/logins/' + shopRow.id + '/open-browser', { revision: shopNow.revision, hostId: desk.host.id }, bob.token, bob.account.id)).status, 404);
  // A login without a profile has no window to open.
  const plain = { id: randomUUID(), kind: 'vpn', name: 'VPN', address: '', username: 'u', password: 'p' };
  await call('/logins', { entries: [plain] });
  const plainRow = (await call()).body.logins.find(row => row.kind === 'vpn');
  assert.equal((await call('/logins/' + plainRow.id + '/open-browser', { revision: plainRow.revision, hostId: desk.host.id })).status, 400);

  // Every step is in the owner's log, without values or messages leaking anything secret.
  const entries = (await call('/logs')).body.entries;
  const text = JSON.stringify(entries);
  for (const value of ['google-password', token]) assert.ok(!text.includes(value), 'log leaks ' + value);
  const actions = entries.map(entry => `${entry.actor}:${entry.action}${entry.detail && entry.action.startsWith('handoff_') ? ':' + entry.detail : ''}`);
  for (const action of ['agent:handoff', 'agent:handoff_cancelled:replaced', 'owner:handoff_done', 'system:handoff_expired', 'agent:handoff_cancelled:agent', 'owner:open_browser']) {
    assert.ok(actions.includes(action), action);
  }
  const issued = entries.find(entry => entry.action === 'issue' && entry.login_id === shopRow.id);
  assert.deepEqual(issued.fields, ['account', 'profile']);
  assert.deepEqual(entries.find(entry => entry.action === 'issue' && entry.login_id === googleRow.id).fields, ['username', 'password', 'profile']);
  const asked = entries.find(entry => entry.action === 'handoff' && entry.detail === 'Approve the phone prompt');
  assert.deepEqual([asked.session_id, asked.request_id, asked.host.name], ['session-linked', issue.body.request_id, 'linked-desk']);
  const window = entries.find(entry => entry.action === 'open_browser');
  assert.deepEqual([window.host.name, window.detail], ['linked-desk', 'google-jane']);
  assert.ok(entries.some(entry => entry.action === 'denied' && entry.fields.includes('handoff') && entry.detail === 'grant_expired'));
  assert.ok(!entries.some(entry => entry.action === 'reveal' && entry.login_id === shopRow.id));
  assert.equal(entries.filter(entry => entry.action === 'open_browser').length, 2);
});

test('an agent proposes a one-time code key and only the owner’s approval saves it, once', async (t) => {
  const { totpCode } = await import('../dist/modules/site-access/totp.js');
  const { activityEvents } = await import('../dist/services/activity.service.js');
  const { EVENT_TYPES } = await import('../dist/modules/events/event-registry.js');
  const { VAULT_OTP_PROPOSAL_HOURLY_LIMIT, VAULT_OTP_PROPOSAL_PENDING_LIMIT } = await import('../dist/modules/site-access/personal-vault.service.js');
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken()), auth = app.get(modules.AuthService), keys = app.get(ApiKeyService);
  const previous = process.env.AGENT_DEV_MODE;
  process.env.AGENT_DEV_MODE = 'false';
  t.after(() => { process.env.AGENT_DEV_MODE = previous; });
  const save = (entity, values) => ds.getRepository(entity).save(ds.getRepository(entity).create(values));
  const personal = async name => {
    const user = await save('User', { name, email: name + '@example.test', status: 'active', role: 'user' });
    const account = await save('Account', { name, kind: 'personal', owner_user_id: user.id });
    return { user, account, token: auth.createSession(user.id) };
  };
  const alice = await personal('proposal-owner'), bob = await personal('proposal-other');
  const host = async (account, name) => {
    const row = await save('RuntimeHost', { name, account_id: account.id, is_active: 1 });
    const issue = async scope => (await keys.createApiKey({ name: 'runtime:Setup bot:rt-0123456789abcdef', host_id: row.id, account_id: account.id, scope })).raw_key;
    return { host: row, key: await issue('full'), reader: await issue('read') };
  };
  const desk = await host(alice.account, 'proposal-desk'), other = await host(alice.account, 'proposal-other-host');
  const foreign = await host(bob.account, 'proposal-foreign');
  const base = 'http://127.0.0.1:' + port;
  const call = async (path = '', data, token = alice.token, account = alice.account.id) => {
    const res = await fetch(base + '/api/site-access/vault' + path, { method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'X-Account-Id': account, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: res.status, body: await res.json() };
  };
  const agent = async (path, key, data) => {
    const res = await fetch(base + '/api/agent-manager/vault/' + path, { method: data === undefined ? 'GET' : 'POST',
      headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    assert.match(res.headers.get('cache-control') ?? 'no-store', /no-store/);
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const events = [];
  const onProposal = event => events.push(event);
  activityEvents.on('vault_otp_proposal', onProposal);
  t.after(() => activityEvents.off('vault_otp_proposal', onProposal));

  const oldSecret = base32('OLD-KEY-0123456789AB'), secret = base32('PROPOSED-KEY-0123456'), thirdSecret = base32('THIRD-KEY-0123456789');
  const site = { id: randomUUID(), kind: 'website', origin: 'https://dash.example.test', username: 'ops@example.test', password: 'site-password' };
  const keyed = { id: randomUUID(), kind: 'app', name: 'Keyed app', address: '', username: 'keyed', password: 'keyed-password', totp: { secret: oldSecret } };
  const linked = { id: randomUUID(), kind: 'federated', origin: 'https://shop.example.test', provider: 'google', account: 'jane@gmail.example', profile: 'google-jane' };
  assert.equal((await call('/logins', { entries: [site, keyed, linked] })).status, 201);
  const row = async entry => (await call()).body.logins.find(login => login.kind === entry.kind);
  for (const entry of [site, keyed, linked]) {
    const saved = await row(entry);
    assert.equal((await call('/logins/' + saved.id + '/host', { revision: saved.revision, hostIds: [desk.host.id] })).status, 201);
  }
  const siteRow = await row(site), keyedRow = await row(keyed), linkedRow = await row(linked);
  const proposals = ds.getRepository('PersonalVaultOtpProposal');
  const propose = (key, login, extra = {}) => agent('otp-proposals', key,
    { login, totp: { secret }, issuer: 'Dash', account: 'ops@example.test', session_id: 'session-setup', cli: 'claude', ...extra });
  const leaked = value => { const text = JSON.stringify(value); return [secret, oldSecret, thirdSecret, 'site-password'].some(part => text.includes(part)); };

  // Only a write/full key of a host that has the login may propose; nothing is stored otherwise.
  for (const [key, status, reason] of [[other.key, 403, 'not_granted'], [foreign.key, 403, 'not_granted'], [desk.reader, 403, undefined]]) {
    const refused = await propose(key, siteRow.id);
    assert.equal(refused.status, status);
    assert.equal(refused.body.reason, reason);
    assert.ok(!leaked(refused.body));
  }
  assert.equal((await propose(desk.key, randomUUID())).body.reason, 'not_granted');
  // A linked sign-in has no one-time codes of its own.
  assert.equal((await propose(desk.key, linkedRow.id)).body.reason, 'no_otp_field');
  for (const body of [{ totp: { secret: 'not-base32!' } }, { totp: { secret, digits: 9 } }, { totp: undefined }, { unknown: true }, { login: 'nope' }]) {
    const invalid = await propose(desk.key, siteRow.id, body);
    assert.equal(invalid.status, 400);
    assert.ok(!leaked(invalid.body));
  }
  assert.equal(await proposals.count(), 0);
  assert.equal(events.length, 0);

  // A proposal answers with what the agent tells the owner, never the key, and changes nothing.
  const first = await propose(desk.key, siteRow.id);
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body).sort(),
    ['account', 'algorithm', 'confirmation_code', 'digits', 'expires_at', 'id', 'issuer', 'login', 'period', 'replaces_existing', 'status']);
  assert.match(first.body.confirmation_code, /^[A-HJKMNP-TV-Z]{4}-[A-HJKMNP-TV-Z]{4}$/);
  assert.deepEqual([first.body.status, first.body.login, first.body.issuer, first.body.account, first.body.algorithm, first.body.digits, first.body.period, first.body.replaces_existing],
    ['pending', siteRow.id, 'Dash', 'ops@example.test', 'SHA1', 6, 30, false]);
  const ttl = Date.parse(first.body.expires_at) - Date.now();
  assert.ok(ttl > 9 * 60_000 && ttl <= 10 * 60_000);
  assert.ok(!leaked(first.body));
  const stored = await proposals.findOneByOrFail({ id: first.body.id });
  assert.ok(stored.encrypted_data.startsWith('enc:'));
  assert.ok(!leaked(stored));
  assert.equal((await row(site)).otp, false);
  assert.equal((await row(site)).revision, siteRow.revision);
  assert.deepEqual(events.at(-1), { user_id: alice.user.id, account_id: alice.account.id, proposal_id: first.body.id, login_id: siteRow.id,
    status: 'pending', title: 'proposal-desk: https://dash.example.test', timestamp: events.at(-1).timestamp });
  // Only the owner's own stream carries it.
  const definition = EVENT_TYPES.find(entry => entry.eventType === 'vault_otp_proposal');
  const envelope = definition.map(events.at(-1));
  assert.equal(definition.filter(envelope, { type: 'user', userId: alice.user.id }), true);
  assert.equal(definition.filter(envelope, { type: 'user', userId: bob.user.id }), false);
  assert.equal(definition.filter(envelope, { type: 'agent', agentId: desk.host.id }), false);

  // The owner sees the host, the label, the same confirmation code and the key's current code.
  const codeNow = () => totpCode({ secret, digits: 6, period: 30, algorithm: 'SHA1' }).code;
  const before = codeNow();
  let pending = (await call('/otp-proposals')).body.proposals;
  const after = codeNow();
  assert.equal(pending.length, 1);
  assert.deepEqual([pending[0].id, pending[0].login_id, pending[0].host, pending[0].agent, pending[0].session_id, pending[0].cli, pending[0].issuer, pending[0].account,
    pending[0].algorithm, pending[0].digits, pending[0].period, pending[0].confirmation_code, pending[0].replaces_existing],
  [first.body.id, siteRow.id, { id: desk.host.id, name: 'proposal-desk' }, 'Setup bot', 'session-setup', 'claude', 'Dash', 'ops@example.test',
    'SHA1', 6, 30, first.body.confirmation_code, false]);
  assert.ok([before, after].includes(pending[0].current_code));
  assert.ok(Date.parse(pending[0].current_code_expires_at) > Date.now() - 1000);
  assert.ok(!leaked(pending));
  assert.deepEqual((await call('/otp-proposals', undefined, bob.token, bob.account.id)).body.proposals, []);
  assert.equal((await call('/otp-proposals', undefined, bob.token, alice.account.id)).status, 403);

  // No agent route approves, and a host key is not the owner.
  assert.equal((await agent(`otp-proposals/${first.body.id}/approve`, desk.key, {})).status, 404);
  for (const headers of [{ 'X-Agent-Key': desk.key }, { Authorization: 'Bearer ' + desk.key }]) {
    const res = await fetch(`${base}/api/site-access/vault/otp-proposals/${first.body.id}/approve`, { method: 'POST',
      headers: { ...headers, 'X-Account-Id': alice.account.id, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
  }
  assert.equal((await call(`/otp-proposals/${first.body.id}/approve`, {}, bob.token, bob.account.id)).status, 404);
  assert.equal((await call(`/otp-proposals/${first.body.id}/accept`, {})).status, 400);
  assert.equal((await agent('otp-proposals/' + first.body.id, other.key)).status, 404);
  assert.equal((await agent('otp-proposals/' + first.body.id, desk.key)).body.status, 'pending');
  assert.equal((await row(site)).otp, false);

  // A newer proposal from the same host for the same login replaces the waiting one.
  const second = await propose(desk.key, siteRow.id);
  assert.equal(second.status, 200);
  assert.notEqual(second.body.confirmation_code, first.body.confirmation_code);
  assert.equal((await agent('otp-proposals/' + first.body.id, desk.key)).body.status, 'cancelled');
  assert.equal((await proposals.findOneByOrFail({ id: first.body.id })).encrypted_data, '');
  assert.deepEqual((await call(`/otp-proposals/${first.body.id}/approve`, {})).body, { id: first.body.id, status: 'cancelled', changed: false });
  pending = (await call('/otp-proposals')).body.proposals;
  assert.deepEqual(pending.map(entry => entry.id), [second.body.id]);

  // Approval saves the key through the owner's edit: hosts stay, agents get codes from it.
  const approved = await call(`/otp-proposals/${second.body.id}/approve`, {});
  assert.deepEqual(approved.body, { id: second.body.id, status: 'approved', changed: true });
  const siteNow = await row(site);
  assert.equal(siteNow.otp, true);
  assert.notEqual(siteNow.revision, siteRow.revision);
  assert.deepEqual(siteNow.hostIds, [desk.host.id]);
  assert.deepEqual((await call('/logins/' + siteRow.id + '/reveal', { revision: siteNow.revision })).body,
    { password: 'site-password', totp: { secret, digits: 6, period: 30, algorithm: 'SHA1' } });
  const issue = await agent('logins', desk.key, { logins: [siteRow.id] });
  assert.equal(issue.status, 200);
  const otpBefore = codeNow();
  const otp = await agent('otp', desk.key, { token: issue.body.token, login: siteRow.id });
  assert.ok([otpBefore, codeNow()].includes(otp.body.code));
  // Used once: a second answer changes nothing, and the key is gone from the proposal.
  assert.deepEqual((await call(`/otp-proposals/${second.body.id}/approve`, {})).body, { id: second.body.id, status: 'approved', changed: false });
  assert.deepEqual((await call(`/otp-proposals/${second.body.id}/decline`, {})).body, { id: second.body.id, status: 'approved', changed: false });
  assert.equal((await agent('otp-proposals/' + second.body.id, desk.key)).body.status, 'approved');
  assert.deepEqual((await agent(`otp-proposals/${second.body.id}/cancel`, desk.key, {})).body, { id: second.body.id, status: 'approved' });
  assert.equal((await proposals.findOneByOrFail({ id: second.body.id })).encrypted_data, '');
  assert.deepEqual((await call('/otp-proposals')).body.proposals, []);
  assert.equal((await row(site)).revision, siteNow.revision);

  // Declined: the login keeps the key it had, and the owner was told it would be replaced.
  const third = await propose(desk.key, keyedRow.id, { totp: { secret: thirdSecret, digits: 8, period: 60, algorithm: 'SHA256' } });
  assert.equal(third.body.replaces_existing, true);
  assert.equal((await call('/otp-proposals')).body.proposals[0].replaces_existing, true);
  assert.deepEqual((await call(`/otp-proposals/${third.body.id}/decline`, {})).body, { id: third.body.id, status: 'declined', changed: true });
  assert.deepEqual((await call(`/otp-proposals/${third.body.id}/approve`, {})).body, { id: third.body.id, status: 'declined', changed: false });
  assert.equal((await proposals.findOneByOrFail({ id: third.body.id })).encrypted_data, '');
  const keyedNow = await row(keyed);
  assert.equal(keyedNow.revision, keyedRow.revision);
  assert.equal((await call('/logins/' + keyedRow.id + '/reveal', { revision: keyedNow.revision })).body.totp.secret, oldSecret);

  // Expired: approving does nothing, the key is discarded, and the sweep finds one nobody looked at.
  const fourth = await propose(desk.key, keyedRow.id, { totp: { secret: thirdSecret } });
  await proposals.update({ id: fourth.body.id }, { expires_at: new Date(Date.now() - 1000) });
  assert.deepEqual((await call(`/otp-proposals/${fourth.body.id}/approve`, {})).body, { id: fourth.body.id, status: 'expired', changed: false });
  assert.equal((await agent('otp-proposals/' + fourth.body.id, desk.key)).body.status, 'expired');
  const fifth = await propose(desk.key, keyedRow.id, { totp: { secret: thirdSecret } });
  await proposals.update({ id: fifth.body.id }, { expires_at: new Date(Date.now() - 1000) });
  // The sweep, the owner's screen and the agent's poll may all notice at once; it still expires once.
  await Promise.all([
    app.get(PersonalVaultService).sweepOtpProposals(), app.get(PersonalVaultService).sweepOtpProposals(),
    call('/otp-proposals'), agent('otp-proposals/' + fifth.body.id, desk.key),
  ]);
  for (const id of [fourth.body.id, fifth.body.id]) {
    assert.deepEqual([(await proposals.findOneByOrFail({ id })).status, (await proposals.findOneByOrFail({ id })).encrypted_data], ['expired', '']);
    assert.equal(await ds.getRepository('PersonalVaultAccessLog').countBy({ request_id: id, action: 'otp_proposal_expired' }), 1);
  }
  assert.equal(events.filter(event => event.status === 'expired').length, 2);

  // The agent withdraws; and a host that loses the login loses its waiting proposal.
  const sixth = await propose(desk.key, keyedRow.id, { totp: { secret: thirdSecret } });
  assert.deepEqual((await agent(`otp-proposals/${sixth.body.id}/cancel`, desk.key, {})).body, { id: sixth.body.id, status: 'cancelled' });
  const seventh = await propose(desk.key, keyedRow.id, { totp: { secret: thirdSecret } });
  assert.equal((await call('/logins/' + keyedRow.id + '/host', { revision: keyedNow.revision, hostIds: [other.host.id] })).status, 201);
  assert.equal((await agent('otp-proposals/' + seventh.body.id, desk.key)).body.status, 'cancelled');
  assert.deepEqual((await call(`/otp-proposals/${seventh.body.id}/approve`, {})).body, { id: seventh.body.id, status: 'cancelled', changed: false });
  assert.equal((await propose(desk.key, keyedRow.id)).body.reason, 'not_granted');
  // Removing a login ends a proposal for it.
  const eighth = await propose(other.key, keyedRow.id, { totp: { secret: thirdSecret } });
  assert.equal(eighth.status, 200);
  const keyedLast = await row(keyed);
  assert.equal((await call('/logins/' + keyedRow.id + '/remove', { revision: keyedLast.revision })).status, 201);
  assert.equal((await agent('otp-proposals/' + eighth.body.id, other.key)).body.status, 'cancelled');
  assert.equal(await proposals.countBy({ status: 'pending' }), 0);
  assert.equal((await call('/logins/' + siteRow.id + '/reveal', { revision: siteNow.revision })).body.totp.secret, secret);

  // Every step is in the owner's log, and no key is.
  const entries = (await call('/logs')).body.entries;
  assert.ok(!leaked(entries));
  assert.ok(!leaked(await ds.getRepository('PersonalVaultAccessLog').find()));
  const actions = entries.map(entry => `${entry.actor}:${entry.action}${entry.detail ? ':' + entry.detail : ''}`);
  for (const action of ['agent:otp_proposal', 'agent:otp_proposal_cancelled:replaced', 'owner:otp_proposal_approved', 'owner:otp_proposal_declined',
    'system:otp_proposal_expired', 'agent:otp_proposal_cancelled:agent', 'owner:otp_proposal_cancelled:not_granted', 'owner:otp_proposal_cancelled:login_removed',
    'agent:denied:not_granted', 'agent:denied:no_otp_field']) {
    assert.ok(actions.includes(action), action);
  }
  assert.equal(actions.filter(action => action === 'system:otp_proposal_expired').length, 2);
  const proposed = entries.find(entry => entry.action === 'otp_proposal' && entry.request_id === second.body.id);
  assert.deepEqual([proposed.host, proposed.agent, proposed.session_id, proposed.cli, proposed.login_id, proposed.fields],
    [{ id: desk.host.id, name: 'proposal-desk' }, 'Setup bot', 'session-setup', 'claude', siteRow.id, ['otp']]);
  // The edit names where the key came from, and that the hosts stayed.
  const edit = entries.find(entry => entry.action === 'edit' && entry.login_id === siteRow.id);
  assert.deepEqual([edit.actor, edit.fields, edit.detail, edit.host, edit.agent, edit.request_id, edit.session_id],
    ['owner', ['otp'], 'hosts_kept', { id: desk.host.id, name: 'proposal-desk' }, 'Setup bot', second.body.id, 'session-setup']);
  assert.equal(entries.filter(entry => entry.action === 'edit').length, 1);
  assert.ok(entries.some(entry => entry.action === 'denied' && entry.fields.includes('otp_proposal')));

  // One host cannot flood the owner: past the hourly limit it is refused, with nothing stored.
  const made = await ds.getRepository('PersonalVaultAccessLog').countBy({ action: 'otp_proposal', host_id: desk.host.id });
  assert.ok(made < VAULT_OTP_PROPOSAL_HOURLY_LIMIT && VAULT_OTP_PROPOSAL_PENDING_LIMIT > 0);
  for (let count = made; count < VAULT_OTP_PROPOSAL_HOURLY_LIMIT; count += 1) assert.equal((await propose(desk.key, siteRow.id)).status, 200);
  const flooded = await propose(desk.key, siteRow.id);
  assert.deepEqual([flooded.status, flooded.body.reason], [403, 'too_many_requests']);
  assert.equal(await proposals.countBy({ status: 'pending' }), 1);
  // Older proposals no longer count once an hour has passed.
  await ds.getRepository('PersonalVaultAccessLog').update({ action: 'otp_proposal', host_id: desk.host.id }, { created_at: new Date(Date.now() - 3_700_000) });
  assert.equal((await propose(desk.key, siteRow.id)).status, 200);
});
