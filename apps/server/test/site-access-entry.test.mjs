import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, createHash } from 'node:crypto';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { ApiKeyService } from '../dist/services/api-key.service.js';
import { mcpRequestPreview } from '../dist/modules/mcp/shared/request-preview.js';
import { SiteActivation } from '../dist/modules/site-access/site-activation.js';

test('site action diagnostics omit even rejected arguments and client-selected RPC IDs', () => {
  const request = {
    id: 'fixture-secret',
    method: 'tools/call',
    params: { name: 'site_action', arguments: { token: 'fixture-secret' } },
  };
  for (const value of [request, [request]]) assert.ok(!mcpRequestPreview(value).includes('fixture-secret'));
});

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    sign: (canonical) =>
      sign('sha256', Buffer.from(canonical), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  };
}

test('activation binds one session, account, key and challenge and limits password attempts', async () => {
  const enrollment = new SiteActivation(),
    owner = { userId: randomUUID(), accountId: randomUUID() },
    key = signer();
  const begin = () => enrollment.begin(owner, 'session A', key.publicKey, null).canonical;
  let text = begin(),
    comparisons = 0;
  const wrong = async () => {
    comparisons++;
    return false;
  };
  const confirm = (session, who, signature) => enrollment.confirm(who, session, text, signature, 'fixture', wrong);
  await assert.rejects(confirm('session B', owner, key.sign(text)));
  await assert.rejects(confirm('session A', { ...owner, accountId: randomUUID() }, key.sign(text)));
  text = begin();
  await assert.rejects(confirm('session A', owner, signer().sign(text)));
  for (let i = 0; i < 6; i++) {
    text = begin();
    await assert.rejects(
      confirm('session A', owner, key.sign(text)),
      (e) => e.getStatus() === (i === 5 ? 429 : 403),
    );
    await assert.rejects(confirm('session A', owner, key.sign(text)), (e) => e.getStatus() === 403);
  }
  assert.equal(comparisons, 5);
});

test('HTTP owner enrollment and fresh star approval are separate from the authenticated MCP runtime', async (t) => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken()),
    auth = app.get(modules.AuthService);
  const key = signer(),
    password = 'test-only enrollment password';
  const save = (name, props) => ds.getRepository(name).save(ds.getRepository(name).create(props));
  const makeUser = (name, role, password_hash = '') =>
    save('User', { name, email: name + '@example.test', role, status: 'active', password_hash });
  const owner = await makeUser('site-owner', 'user', await auth.hashPassword(password));
  const other = await makeUser('site-admin', 'admin');
  const account = await save('Account', { kind: 'personal', owner_user_id: owner.id, name: 'Test vault account' });
  const otherAccount = await save('Account', {
    kind: 'personal',
    owner_user_id: other.id,
    name: 'Test other account',
  });
  const token = auth.createSession(owner.id),
    otherToken = auth.createSession(other.id);
  const host = await save('RuntimeHost', { name: 'Test host', account_id: account.id, is_active: 1 });
  const keys = app.get(ApiKeyService);
  const runtime = await keys.createApiKey({
    name: 'runtime:fixture:rt-0123456789abcdef',
    host_id: host.id,
    scope: 'write',
    account_id: account.id,
  });
  const base = 'http://127.0.0.1:' + port;
  const ownerApi = async (path, data, authToken = token, accountId = account.id) => {
    const r = await fetch(base + '/api/site-access' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + authToken,
        'Content-Type': 'application/json',
        'X-Account-Id': accountId,
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: r.status, data: await r.json() };
  };
  const wrongType = await fetch(base + '/api/site-access/activate', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'fixture',
  });
  assert.equal(wrongType.status, 415);
  assert.match(wrongType.headers.get('cache-control'), /no-store/);
  assert.equal((await ownerApi('/activate', { unexpected: 'x'.repeat(10000) })).status, 413);
  assert.equal((await ownerApi('', undefined, '')).status, 401);
  assert.equal((await ownerApi('', undefined, otherToken)).status, 403);
  assert.equal((await ownerApi('', undefined, runtime.raw_key)).status, 401);
  assert.equal((await ownerApi('', undefined)).data.enabled, false);
  const start = async (authToken = token, accountId = account.id) =>
    (await ownerApi('/activation', { publicKey: key.publicKey }, authToken, accountId)).data.canonical;
  const activate = (canonical, pass = password, authToken = token, accountId = account.id) =>
    ownerApi('/activate', { canonical, password: pass, signature: key.sign(canonical) }, authToken, accountId);
  assert.equal(
    (await activate(await start(otherToken, otherAccount.id), password, otherToken, otherAccount.id)).status,
    403,
  );
  const stale = await start();
  assert.equal((await activate(stale, 'invalid')).status, 403);
  assert.equal((await activate(stale)).status, 403);
  const canonical = await start();
  assert.equal((await activate(canonical)).status, 201);
  assert.equal((await activate(canonical)).status, 403);
  const spec = {
    connectionId: randomUUID(),
    repoOwner: 'synthetic',
    repo: 'demo',
    hostId: host.id,
    runtimeKeyId: runtime.apiKey.id,
    operation: 'star_repository',
  };
  assert.equal((await ownerApi('/grants', { ...spec, token: 'rejected synthetic field' })).status, 400);
  const draft = (await ownerApi('/grants', spec)).data;
  assert.equal(
    (await ownerApi('/grants/' + draft.id + '/confirm', { signature: key.sign(draft.canonical) })).status,
    201,
  );

  let sessionId;
  const rpc = async (id, method, params) => {
    const response = await fetch(base + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + runtime.raw_key,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    sessionId = response.headers.get('mcp-session-id') ?? sessionId;
    const text = await response.text(),
      line = text.split('\n').find((l) => l.startsWith('data: '));
    return JSON.parse(line ? line.slice(6) : text);
  };
  await rpc(1, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: { experimental: { 'awb/schemaVersion': { version: 2 } } },
    clientInfo: { name: 'site-fixture', version: '1.0' },
  });
  assert.ok(sessionId);
  const call = async (id, args) => {
    const wire = await rpc(id, 'tools/call', { name: 'site_action', arguments: args });
    assert.equal(wire.result?.isError ?? false, false);
    return JSON.parse(wire.result.content[0].text);
  };
  const list = await call(2, { mode: 'list' });
  assert.equal(list[0].id, draft.id);
  assert.equal(JSON.stringify(list).includes(spec.connectionId), false);
  assert.equal((await call(3, { mode: 'request', id: draft.id })).status, 'pending');
  const path = '/actions/' + draft.id;
  assert.ok((await ownerApi(path + '/reserve', {})).status >= 400);
  assert.ok((await ownerApi(path + '/reserve', { signature: key.sign(draft.canonical) })).status >= 400);
  const pending = (await ownerApi('')).data.pending[0];
  const signed = { signature: key.sign(pending.canonical) };
  const reserved = await ownerApi(path + '/reserve', signed);
  assert.equal(reserved.status, 201);
  assert.equal((await ownerApi(path + '/reserve', signed)).status, 409);
  assert.equal(
    (
      await ownerApi(path + '/complete', {
        receipt: reserved.data.receipt,
        result: { outcome: 'success', body: 'unexpected' },
      })
    ).status,
    400,
  );
  assert.equal(
    (await ownerApi(path + '/complete', { receipt: reserved.data.receipt, result: { outcome: 'success' } })).status,
    201,
  );
  assert.deepEqual((await call(4, { mode: 'poll', id: draft.id })).result, { outcome: 'success' });

  // Typing a vault login into a host window: the host key asks and collects, the owner session approves.
  // The test harness boots with agent dev mode, which skips key validation. Host routes are checked with it off.
  const devMode = process.env.AGENT_DEV_MODE;
  process.env.AGENT_DEV_MODE = 'false';
  t.after(() => { process.env.AGENT_DEV_MODE = devMode; });
  const hostApi = async (path, data, agentKey = runtime.raw_key) => {
    const r = await fetch(base + '/api/site-access/host' + path, {
      method: 'POST',
      headers: { 'X-Agent-Key': agentKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return { status: r.status, data: await r.json() };
  };
  const hostKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64url');
  const ask = { hostKey, windowTitle: 'Synthetic sign-in window', note: 'Synthetic note' };
  assert.equal((await hostApi('/typing', ask, token)).status, 401);
  const reader = await keys.createApiKey({ name: 'fixture-reader', host_id: host.id, scope: 'read', account_id: account.id });
  assert.equal((await hostApi('/typing', ask, reader.raw_key)).status, 403);
  assert.equal((await hostApi('/typing', { ...ask, password: 'rejected synthetic field' })).status, 400);
  const asked = await hostApi('/typing', ask);
  assert.equal(asked.status, 201);
  assert.ok([401, 403].includes((await ownerApi('/typing/' + asked.data.id + '/approve', {}, runtime.raw_key)).status));
  const [shown] = (await ownerApi('')).data.typing;
  assert.deepEqual(
    { id: shown.id, hostId: shown.hostId, hostName: shown.hostName, hostKey: shown.hostKey, windowTitle: shown.windowTitle, note: shown.note },
    { id: asked.data.id, hostId: host.id, hostName: 'Test host', ...ask },
  );
  const sealed = Buffer.alloc(140, 7).toString('base64url');
  const intent = JSON.stringify({
    protocol: 'awb-site-access-v1', purpose: 'type', id: shown.id, generation: shown.generation,
    userId: owner.id, accountId: account.id, expiresAt: shown.expiresAt,
    hostId: shown.hostId, hostKey: shown.hostKey, windowTitle: shown.windowTitle, note: shown.note,
    field: 'username_password', sealed: createHash('sha256').update(sealed).digest('base64url'),
  });
  const approval = { field: 'username_password', sealed, signature: key.sign(intent) };
  assert.equal((await ownerApi('/typing/' + shown.id + '/approve', { ...approval, field: 'password' })).status, 403);
  assert.equal((await ownerApi('/typing/' + shown.id + '/approve', approval)).status, 201);
  assert.deepEqual((await hostApi('/typing/' + shown.id + '/collect', {})).data, { id: shown.id, status: 'approved', field: 'username_password', sealed });
  assert.equal((await hostApi('/typing/' + shown.id + '/collect', {})).data.status, 'delivered');
  assert.equal((await hostApi('/typing/' + shown.id + '/result', { outcome: 'success' })).status, 201);
  assert.equal((await hostApi('/typing/' + shown.id + '/collect', {})).data.outcome, 'success');

  await ownerApi('/disable', {});
  assert.equal((await ownerApi('')).data.enabled, false);
});
