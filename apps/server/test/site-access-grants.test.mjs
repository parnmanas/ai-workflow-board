import 'reflect-metadata';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, webcrypto } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { Account, ApiKey, RuntimeHost, SiteAccessEnrollment, SiteActionGrant, SiteTypingRequest, User } from '../dist/entities/index.js';
import { typingIntent } from '../dist/modules/site-access/site-access-protocol.js';

const entities = [Account, User, RuntimeHost, ApiKey, SiteAccessEnrollment, SiteActionGrant, SiteTypingRequest];
const directory = await mkdtemp(join(tmpdir(), 'awb-site-grants-'));
process.env.SQLJS_DB_PATH = join(directory, 'bootstrap.db');
process.env.SQLJS_ONTOLOGY_DB_PATH = join(directory, 'ontology.db');
const { serializeSqljsTransactions } = await import('../dist/db.js');
const { SiteAccessService } = await import('../dist/modules/site-access/site-access.service.js');
let ds, admin, schema, service, signingKey, publicKey;
before(async () => {
  if (process.env.DB_TYPE === 'postgres') {
    const pg = {
      type: 'postgres', host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 5432),
      username: process.env.DB_USER || 'postgres', password: process.env.DB_PASS || '', database: process.env.DB_NAME || 'ai_workflow',
      uuidExtension: 'pgcrypto',
    };
    admin = await new DataSource(pg).initialize();
    schema = 'site_test_' + randomUUID().replaceAll('-', '');
    await admin.query('CREATE SCHEMA "' + schema + '"');
    ds = new DataSource({ ...pg, schema, entities, synchronize: true });
  } else {
    ds = new DataSource({ type: 'sqljs', location: join(directory, 'test.db'), entities, synchronize: true });
  }
  await ds.initialize();
  serializeSqljsTransactions(ds);
  service = new SiteAccessService(ds);
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  signingKey = keys.privateKey;
  publicKey = Buffer.from(await webcrypto.subtle.exportKey('spki', keys.publicKey)).toString('base64url');
});
after(async () => {
  if (ds?.isInitialized) await ds.destroy();
  if (admin?.isInitialized) {
    if (schema) await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.destroy();
  }
  await rm(directory, { recursive: true, force: true });
});

async function sign(canonical) {
  return Buffer.from(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, Buffer.from(canonical))).toString('base64url');
}

async function fixture(operation = 'star_repository') {
  const userId = randomUUID();
  const accountId = randomUUID();
  const hostId = randomUUID();
  const runtimeKeyId = randomUUID();
  const runtimeIdentity = 'rt-0123456789abcdef';
  await ds.manager.insert(User, { id: userId, name: 'Owner', email: userId + '@example.test', status: 'active' });
  await ds.manager.insert(Account, { id: accountId, name: 'Personal', owner_user_id: userId });
  await ds.manager.insert(RuntimeHost, { id: hostId, name: 'Synthetic host', account_id: accountId, is_active: 1 });
  await ds.manager.insert(ApiKey, {
    id: runtimeKeyId, account_id: accountId, host_id: hostId, name: 'runtime:fixture:' + runtimeIdentity,
    key: randomUUID(), scope: 'full', is_active: 1,
  });
  const owner = { userId, accountId };
  const caller = { accountId, hostId, runtimeKeyId, runtimeIdentity };
  const input = { hostId, runtimeKeyId, operation, repoOwner: 'synthetic-owner', repo: 'example', connectionId: randomUUID() };
  async function draft() { return service.prepareGrant(owner, input); }
  async function ready() {
    const challenge = await draft();
    await service.confirmGrant(owner, challenge.id, await sign(challenge.canonical));
    return challenge.id;
  }
  async function pending() {
    const id = await ready();
    await service.requestAction(caller, id);
    return (await service.listPending(owner)).find(row => row.id === id);
  }
  return { owner, caller, input, draft, ready, pending };
}

test('owner enrollment starts off, checks current personal owner and blocks late registrations', async () => {
  const { owner, draft } = await fixture();
  assert.equal((await service.status(owner)).enabled, false);
  await assert.rejects(service.status({ accountId: owner.accountId }), /owner_required/);
  await assert.rejects(draft(), /disabled/);
  await assert.rejects(service.activate({ ...owner, userId: randomUUID() }, publicKey, null), /owner_required/);
  await assert.rejects(service.activate(owner, 'invalid', null), /owner_key/);
  await service.activate(owner, publicKey, null);
  await assert.rejects(service.activate(owner, publicKey, null), /stale/);
  const disabled = await service.disable(owner);
  await assert.rejects(service.activate(owner, publicKey, null), /stale/);
  await service.activate(owner, publicKey, disabled.generation);
  await ds.manager.update(User, { id: owner.userId }, { status: 'rejected' });
  await assert.rejects(service.status(owner), /owner_required/);
});

test('manual Naver and Keep destinations cannot use a GitHub connection to obtain a runtime grant', async () => {
  const { owner, caller, input, draft } = await fixture('read_repository');
  await service.activate(owner, publicKey, null);
  const destinations = [
    ['https://mail.naver.com', 'read_naver_mail'],
    ['https://memo.naver.com', 'read_naver_memo'],
    ['https://keep.google.com', 'read_keep_note'],
  ];
  for (const [origin, operation] of destinations) {
    await assert.rejects(service.prepareGrant(owner, { ...input, operation }), /invalid_site_target/);
    await assert.rejects(service.prepareGrant(owner, { ...input, origin }), /invalid_site_target/);
  }
  assert.equal(await ds.manager.countBy(SiteActionGrant, { account_id: owner.accountId }), 0);

  const challenge = await draft();
  const intent = JSON.parse(challenge.canonical);
  for (const [origin] of destinations) {
    const signature = await sign(JSON.stringify({ ...intent, target: { ...intent.target, origin } }));
    await assert.rejects(service.confirmGrant(owner, challenge.id, signature), /invalid_site_signature/);
  }
  assert.deepEqual(await service.listGrants(caller), []);
  assert.equal((await ds.manager.findOneByOrFail(SiteActionGrant, { id: challenge.id })).status, 'draft');
});

test('grant and per-change signature bind exact connection, repo, runtime, operation, expiry and purpose', async () => {
  const { owner, caller, input, draft } = await fixture();
  const foreign = await fixture();
  await service.activate(owner, publicKey, null);
  for (const bad of [{ repoOwner: 'https://other.invalid' }, { repo: '../elsewhere' }, { repo: 'a%2Fb' },
    { hostId: null }, { password: 'synthetic-only' }, { operation: 'arbitrary' }]) {
    await assert.rejects(service.prepareGrant(owner, { ...input, ...bad }), /invalid_site_target/);
  }
  await assert.rejects(service.prepareGrant(owner, { ...input, runtimeKeyId: foreign.caller.runtimeKeyId }), /unavailable/);
  const d = await draft();
  const canonical = JSON.parse(d.canonical);
  assert.equal(canonical.target.origin, 'https://api.github.com');
  assert.equal(canonical.path, '/user/starred/synthetic-owner/example');
  assert.equal(canonical.body, null);
  for (const [field, other] of Object.entries({
    connectionId: randomUUID(), repo: 'switched', runtimeIdentity: 'rt-fedcba9876543210',
    runtimeKeyId: randomUUID(), operation: 'read_repository',
  })) {
    const altered = JSON.stringify({ ...canonical, target: { ...canonical.target, [field]: other } });
    await assert.rejects(service.confirmGrant(owner, d.id, await sign(altered)), /invalid_site_signature/);
  }
  const signature = await sign(d.canonical);
  await service.confirmGrant(owner, d.id, signature);
  const list = await service.listGrants(caller);
  assert.deepEqual(Object.keys(list.find(r => r.id === d.id)).sort(), ['expiresAt', 'id', 'operation', 'repo', 'repoOwner'].sort());
  const sibling = { ...caller, runtimeKeyId: randomUUID() };
  await ds.manager.insert(ApiKey, {
    id: sibling.runtimeKeyId, account_id: caller.accountId, host_id: caller.hostId,
    name: 'runtime:second:' + caller.runtimeIdentity, key: randomUUID(), scope: 'full', is_active: 1,
  });
  assert.deepEqual(await service.listGrants(sibling), []);
  await assert.rejects(service.poll(sibling, d.id), /not_found/);
  for (const switchId of [{ runtimeKeyId: randomUUID() }, { hostId: randomUUID() }, { runtimeIdentity: 'rt-fedcba9876543210' }]) {
    await assert.rejects(service.requestAction({ ...caller, ...switchId }, d.id), /not_found/);
  }
  await service.activate(foreign.owner, publicKey, null);
  await assert.rejects(service.requestAction(foreign.caller, d.id), /not_found/);
  await service.requestAction(caller, d.id);
  assert.deepEqual(await service.poll(caller, d.id), { id: d.id, status: 'pending' });
  await assert.rejects(service.reserve(owner, d.id), /invalid_site_signature/);
  await assert.rejects(service.reserve(owner, d.id, signature), /invalid_site_signature/);
  const [pending] = await service.listPending(owner);
  const keyStatus = (await service.status(owner)).runtimeKeys[0];
  assert.deepEqual(Object.keys(keyStatus).sort(), ['id', 'hostId', 'runtimeIdentity', 'scope'].sort());
  const changeSignature = await sign(pending.canonical);
  const concurrent = await Promise.allSettled(Array.from({ length: 8 }, () => service.reserve(owner, d.id, changeSignature)));
  const fulfilled = concurrent.filter(r => r.status === 'fulfilled');
  assert.equal(fulfilled.length, 1);
  const reservation = fulfilled[0].value;
  assert.deepEqual(reservation.target, pending.target);
  await assert.rejects(service.complete(owner, d.id, 'wrong', { outcome: 'success' }), /receipt/);
  await assert.rejects(service.complete(owner, d.id, reservation.receipt, { outcome: 'success', extra: 'synthetic' }), /invalid_site_result/);
  await service.complete(owner, d.id, reservation.receipt, { outcome: 'success' });
  assert.deepEqual((await service.poll(caller, d.id)).result, { outcome: 'success' });
  assert.equal((await service.requestAction(caller, d.id)).status, 'completed');
});

test('concurrent reservations and retries issue only one dispatch receipt; bounded read results', async () => {
  const { owner, caller, ready } = await fixture('read_repository');
  await service.activate(owner, publicKey, null);
  const id = await ready();
  await Promise.all(Array.from({ length: 8 }, () => service.requestAction(caller, id)));
  const pending = await service.listPending(owner);
  assert.equal(pending.length, 1);
  assert.equal(JSON.parse(pending[0].canonical).purpose, 'read');
  await assert.rejects(service.reserve(owner, id), /invalid_site_signature/);
  const signature = await sign(pending[0].canonical);
  const reservations = await Promise.allSettled(Array.from({ length: 8 }, () => service.reserve(owner, id, signature)));
  const winners = reservations.filter(r => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.ok(Date.parse(winners[0].value.dispatchExpiresAt) <= Date.parse(pending[0].expiresAt));
  const receipt = winners[0].value.receipt;
  const result = { outcome: 'success', private: false, archived: true, stars: 12 };
  for (const bad of [{ ...result, stars: -1 }, { ...result, extra: 'text' }, { outcome: 'success' }]) {
    await assert.rejects(service.complete(owner, id, receipt, bad), /invalid_site_result/);
  }
  const completed = await Promise.allSettled([service.complete(owner, id, receipt, result), service.complete(owner, id, receipt, result)]);
  assert.equal(completed.filter(r => r.status === 'fulfilled').length, 1);
  assert.deepEqual((await service.poll(caller, id)).result, result);
  assert.deepEqual((await service.status(owner)).grants.find(grant => grant.id === id).result, result);
});

test('unexpired task rows are capped per owner and the sweeper removes only expired metadata', async () => {
  const { owner, draft } = await fixture();
  await service.activate(owner, publicKey, null);
  const first = await draft();
  const row = await ds.manager.findOneByOrFail(SiteActionGrant, { id: first.id });
  await ds.manager.insert(SiteActionGrant, Array.from({ length: 99 }, () => ({ ...row, id: randomUUID() })));
  await assert.rejects(draft(), /site_grant_limit/);
  await ds.manager.update(SiteActionGrant, first.id, { expires_at: new Date(0) });
  assert.ok(await service.purgeExpired() >= 1);
  assert.equal(await ds.manager.countBy(SiteActionGrant, { account_id: owner.accountId }), 99);
  assert.ok((await draft()).id);
  await service.disable(owner);
  assert.equal(await ds.manager.countBy(SiteActionGrant, { account_id: owner.accountId }), 0);
});

test('expiry, disabled runtime keys, revocation and re-enrollment fail closed', async () => {
  const { owner, caller, draft, ready, pending } = await fixture();
  await service.activate(owner, publicKey, null);
  const oldDraft = await draft();
  await ds.manager.update(SiteActionGrant, oldDraft.id, { created_at: new Date(Date.now() - 120_001) });
  await assert.rejects(service.confirmGrant(owner, oldDraft.id, await sign(oldDraft.canonical)), /available/);
  const expired = await ready();
  await ds.manager.update(SiteActionGrant, expired, { expires_at: new Date(0) });
  await assert.rejects(service.requestAction(caller, expired), /available/);
  const first = await pending();
  const authorization = await sign(first.canonical);
  await ds.manager.update(ApiKey, caller.runtimeKeyId, { is_active: 0 });
  await assert.rejects(service.reserve(owner, first.id, authorization), /unavailable/);
  await ds.manager.update(ApiKey, caller.runtimeKeyId, { is_active: 1 });
  await ds.manager.update(SiteActionGrant, first.id, { approval_expires_at: new Date(0) });
  await assert.rejects(service.reserve(owner, first.id, authorization), /available/);
  const second = await pending();
  await service.revoke(owner, second.id);
  await assert.rejects(service.reserve(owner, second.id, await sign(second.canonical)), /available/);
  const third = await pending();
  const generation = (await service.disable(owner)).generation;
  await assert.rejects(service.reserve(owner, third.id, await sign(third.canonical)), /disabled/);
  await service.activate(owner, publicKey, generation);
  await assert.rejects(service.reserve(owner, third.id, await sign(third.canonical)), /not_found/);
  const fresh = await pending();
  await assert.rejects(service.reserve(owner, fresh.id, await sign(third.canonical)), /invalid_site_signature/);
});

test('a failed transaction issues no reservation and rolls back its partial update', async () => {
  const { owner, caller, pending } = await fixture('read_repository');
  await service.activate(owner, publicKey, null);
  const task = await pending();
  const signature = await sign(task.canonical);
  const fault = {
    afterUpdate(event) {
      if (event.metadata.name === 'SiteActionGrant' && event.entity?.status === 'reserved') throw new Error('synthetic rollback');
    },
  };
  ds.subscribers.push(fault);
  try { await assert.rejects(service.reserve(owner, task.id, signature), /synthetic rollback/); }
  finally { ds.subscribers.splice(ds.subscribers.indexOf(fault), 1); }
  assert.equal((await service.poll(caller, task.id)).status, 'pending');
  assert.ok((await service.reserve(owner, task.id, signature)).receipt);
  assert.equal((await service.poll(caller, task.id)).status, 'reserved');
});

test('a failed SQL.js durable checkpoint withholds the receipt and cannot dispatch on retry', {
  skip: process.env.DB_TYPE === 'postgres',
}, async () => {
  const { owner, caller, pending } = await fixture('read_repository');
  await service.activate(owner, publicKey, null);
  const task = await pending();
  const save = ds.sqljsManager.saveDatabase;
  ds.sqljsManager.saveDatabase = async () => { throw new Error('synthetic checkpoint failure'); };
  try { await assert.rejects(service.reserve(owner, task.id, await sign(task.canonical)), /synthetic checkpoint failure/); }
  finally { ds.sqljsManager.saveDatabase = save; }
  assert.equal((await service.poll(caller, task.id)).status, 'reserved');
  await assert.rejects(service.reserve(owner, task.id), /no_longer_available/);
});

// ── Typing a vault login into a host window ──────────────────────────────

const hostKey = async () => Buffer.from(await webcrypto.subtle.exportKey('spki',
  (await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])).publicKey)).toString('base64url');
const sealedFixture = () => Buffer.from(webcrypto.getRandomValues(new Uint8Array(140))).toString('base64url');
async function typingFixture() {
  const { owner, caller } = await fixture();
  const host = { accountId: caller.accountId, hostId: caller.hostId };
  const ask = async (note = 'Synthetic sign-in') => service.requestTyping(host, { hostKey: await hostKey(), windowTitle: 'Synthetic window', note });
  const approve = async (id, field = 'username_password', sealed = sealedFixture(), change = {}) => {
    const row = await ds.manager.findOneByOrFail(SiteTypingRequest, { id });
    return service.approveTyping(owner, id, { field, sealed, signature: await sign(typingIntent(Object.assign(row, change), field, sealed)) });
  };
  return { owner, host, ask, approve };
}

test('a host typing request needs enrollment, an active host and a well-formed one-use key', async () => {
  const { owner, host, ask } = await typingFixture();
  await assert.rejects(ask(), /disabled/);
  await service.activate(owner, publicKey, null);
  await assert.rejects(service.requestTyping(host, { hostKey: 'invalid', windowTitle: 'w', note: '' }), /owner_key/);
  await assert.rejects(service.requestTyping({ ...host, hostId: randomUUID() }, { hostKey: await hostKey(), windowTitle: 'w', note: '' }), /runtime_unavailable/);
  const shown = await service.requestTyping(host, { hostKey: await hostKey(), windowTitle: ' Sign\u0000 in\n' + 'x'.repeat(400), note: 'line\r\nbreak' });
  const [listed] = (await service.status(owner)).typing;
  assert.equal(listed.id, shown.id);
  assert.equal(listed.windowTitle.length, 200);
  assert.equal(/[\u0000-\u001f]/.test(listed.windowTitle + listed.note), false);
  assert.equal(listed.note, 'line break');
  assert.equal(listed.hostName, 'Synthetic host');
  // A newer request from the same host replaces the unanswered one.
  const next = await ask();
  assert.deepEqual((await service.status(owner)).typing.map(row => row.id), [next.id]);
  assert.equal((await service.collectTyping(host, shown.id)).status, 'rejected');
  await ds.manager.update(RuntimeHost, { id: host.hostId }, { is_active: 0 });
  await assert.rejects(ask(), /runtime_unavailable/);
  assert.deepEqual((await service.status(owner)).typing, []);
});

test('the owner signs the exact host key, window, field and ciphertext; the host collects it once', async () => {
  const { owner, host, ask, approve } = await typingFixture();
  await service.activate(owner, publicKey, null);
  const { id } = await ask();
  assert.equal((await service.collectTyping(host, id)).status, 'pending');
  const sealed = sealedFixture();
  for (const change of [{ host_key: await hostKey() }, { window_title: 'Other window' }, { note: 'Other' }, { host_id: randomUUID() }, { id: randomUUID() }]) {
    await assert.rejects(approve(id, 'password', sealed, change), /signature/);
  }
  const row = await ds.manager.findOneByOrFail(SiteTypingRequest, { id });
  const signature = await sign(typingIntent(row, 'password', sealed));
  await assert.rejects(service.approveTyping(owner, id, { field: 'username', sealed, signature }), /signature/);
  await assert.rejects(service.approveTyping(owner, id, { field: 'password', sealed: sealedFixture(), signature }), /signature/);
  await assert.rejects(service.approveTyping(owner, id, { field: 'everything', sealed, signature }), /typing_request/);
  await assert.rejects(service.approveTyping(owner, id, { field: 'password', sealed: 'short', signature }), /typing_request/);
  await assert.rejects(service.approveTyping({ ...owner, userId: randomUUID() }, id, { field: 'password', sealed, signature }), /owner_required/);
  assert.equal((await service.approveTyping(owner, id, { field: 'password', sealed, signature })).status, 'sealed');
  await assert.rejects(service.approveTyping(owner, id, { field: 'password', sealed, signature }), /no_longer_available/);
  assert.deepEqual((await service.status(owner)).typing, []);
  await assert.rejects(service.collectTyping({ ...host, hostId: randomUUID() }, id), /not_found|runtime_unavailable/);
  await assert.rejects(service.reportTyping(host, id, 'success'), /no_longer_available/);
  const [first, second] = await Promise.allSettled([service.collectTyping(host, id), service.collectTyping(host, id)]);
  const collected = [first, second].filter(result => result.status === 'fulfilled' && result.value.status === 'approved');
  assert.equal(collected.length, 1);
  assert.deepEqual(collected[0].value, { id, status: 'approved', field: 'password', sealed });
  assert.equal((await ds.manager.findOne(SiteTypingRequest, { where: { id }, select: ['id', 'sealed'] })).sealed, null);
  assert.equal((await service.collectTyping(host, id)).status, 'delivered');
  await assert.rejects(service.reportTyping(host, id, 'unknown'), /invalid_site_result/);
  await service.reportTyping(host, id, 'success');
  await assert.rejects(service.reportTyping(host, id, 'failed'), /no_longer_available/);
  assert.deepEqual(await service.collectTyping(host, id), { id, status: 'completed', outcome: 'success' });
});

test('rejection, expiry, disabling and cleanup leave no typing ciphertext to collect', async () => {
  const { owner, host, ask, approve } = await typingFixture();
  await service.activate(owner, publicKey, null);
  const rejected = await ask();
  await service.rejectTyping(owner, rejected.id);
  await assert.rejects(approve(rejected.id), /no_longer_available/);
  assert.equal((await service.collectTyping(host, rejected.id)).status, 'rejected');
  const withdrawn = await ask();
  await approve(withdrawn.id);
  await service.rejectTyping(owner, withdrawn.id);
  assert.equal((await service.collectTyping(host, withdrawn.id)).status, 'rejected');
  assert.equal((await ds.manager.findOne(SiteTypingRequest, { where: { id: withdrawn.id }, select: ['id', 'sealed'] })).sealed, null);
  const late = await ask();
  await ds.manager.update(SiteTypingRequest, { id: late.id }, { expires_at: new Date(Date.now() - 1000) });
  await assert.rejects(approve(late.id), /no_longer_available/);
  assert.equal((await service.collectTyping(host, late.id)).status, 'expired');
  assert.deepEqual((await service.status(owner)).typing, []);
  await ds.manager.update(SiteTypingRequest, { id: late.id }, { expires_at: new Date(Date.now() - 11 * 60_000) });
  await service.purgeExpired();
  assert.equal(await ds.manager.countBy(SiteTypingRequest, { id: late.id }), 0);
  const open = await ask();
  await approve(open.id);
  await service.disable(owner);
  assert.equal(await ds.manager.countBy(SiteTypingRequest, { account_id: owner.accountId }), 0);
  await assert.rejects(service.collectTyping(host, open.id), /disabled/);
});
