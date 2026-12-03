import assert from 'node:assert/strict';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import {
  createVault, exportVaultBackup, generateVaultPassword, hasVault, lockVault, normalizeVaultOrigin,
  readLegacyLogins, restoreVaultBackup, saveVault, signVaultChallenge, unlockVault, vaultStorageKey,
} from '../src/components/personalVault.crypto.ts';

const alice = { userId: 'test-owner', accountId: 'test-account' };
const phrase = 'fictitious long vault phrase';
const entry = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'website', origin: 'https://example.test', username: 'synthetic.user', password: 'synthetic-secret-unique' };
const vpn = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', kind: 'vpn', name: 'Synthetic VPN', address: 'vpn.example.test', username: 'synthetic.user', password: 'synthetic-vpn-secret' };
const code = expected => error => error.code === expected && error.message === expected;

function browser(t) {
  const storage = new Map();
  const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  let queue = Promise.resolve();
  const locks = { request(_key, callback) { const result = queue.then(callback); queue = result.catch(() => {}); return result; } };
  const environment = { window: { location: { origin: 'https://awb.test' }, localStorage }, localStorage, isSecureContext: true, navigator: { locks }, crypto: webcrypto };
  environment.window.self = environment.window;
  environment.window.top = environment.window;
  for (const [key, value] of Object.entries(environment)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  return storage;
}

test('a ten-character passphrase creates, unlocks and restores a vault', async t => {
  const storage = browser(t);
  for (const tooShort of ['가'.repeat(9), '🔑'.repeat(9)]) {
    await assert.rejects(createVault(alice, tooShort), code('invalid'));
    assert.equal(hasVault(alice), false);
  }
  const tenCharacters = '가'.repeat(10);
  const created = await createVault(alice, tenCharacters);
  const backup = exportVaultBackup(alice);
  lockVault(created);
  const reopened = await unlockVault(alice, tenCharacters);
  assert.equal(reopened.publicKey, created.publicKey);
  lockVault(reopened);
  storage.delete(vaultStorageKey(alice));
  const restored = await restoreVaultBackup(alice, backup, tenCharacters);
  assert.equal(restored.publicKey, created.publicKey);
});

test('vaults created under the earlier UTF-16 minimum retain their original passphrases', async t => {
  const storage = browser(t);
  const legacyPhrase = '🔑'.repeat(8); // Previously valid: 16 UTF-16 units.
  // Supply the old key material to the real v1 encryption path to make a legacy backup.
  const originalImport = webcrypto.subtle.importKey.bind(webcrypto.subtle);
  const legacyImport = t.mock.method(webcrypto.subtle, 'importKey', (format, data, algorithm, ...options) =>
    originalImport(format, algorithm === 'PBKDF2' ? new TextEncoder().encode(legacyPhrase) : data, algorithm, ...options));
  const created = await createVault(alice, phrase);
  legacyImport.mock.restore();
  const backup = exportVaultBackup(alice);
  lockVault(created);
  const unlocked = await unlockVault(alice, legacyPhrase);
  assert.equal(unlocked.publicKey, created.publicKey);
  lockVault(unlocked);
  storage.delete(vaultStorageKey(alice));
  assert.equal((await restoreVaultBackup(alice, backup, legacyPhrase)).publicKey, created.publicKey);
});

test('owned vault encrypts records and signing key, locks, restores and signs the exact challenge', async t => {
  const storage = browser(t);
  const session = await createVault(alice, phrase);
  assert.equal(hasVault(alice), true);
  const initial = exportVaultBackup(alice);
  await saveVault(session, [entry]);
  const saved = exportVaultBackup(alice);
  assert.notEqual(JSON.parse(initial).iv, JSON.parse(saved).iv);
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ['ciphertext', 'iv', 'salt', 'v']);
  for (const value of [entry.origin, entry.username, entry.password, phrase, 'privateJwk']) assert.equal(saved.includes(value), false);
  const canonical = 'synthetic action challenge';
  const verifier = await webcrypto.subtle.importKey('spki', Buffer.from(session.publicKey, 'base64url'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const signature = Buffer.from(await signVaultChallenge(session, canonical), 'base64url');
  assert.equal(signature.length, 64);
  assert.equal(await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifier, signature, Buffer.from(canonical)), true);
  assert.equal(await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifier, signature, Buffer.from(canonical + '!')), false);
  lockVault(session);
  assert.deepEqual(session.entries, []);
  await assert.rejects(signVaultChallenge(session, canonical), code('locked'));
  await assert.rejects(saveVault(session, []), code('locked'));
  const reopened = await unlockVault(alice, phrase);
  assert.deepEqual(reopened.entries, [entry]);
  assert.equal(reopened.publicKey, session.publicKey);
  await assert.rejects(restoreVaultBackup(alice, saved, phrase), code('exists'));
  storage.delete(vaultStorageKey(alice));
  const restored = await restoreVaultBackup(alice, saved, phrase);
  assert.deepEqual(restored.entries, [entry]);
  assert.equal(restored.publicKey, reopened.publicKey);
});

test('lock synchronously cancels the session and removes access to entries before notifying its consumers', async t => {
  browser(t);
  const session = await createVault(alice, phrase);
  await saveVault(session, [entry]);
  const other = await unlockVault(alice, phrase);
  let notifications = 0;
  session.signal.addEventListener('abort', () => {
    notifications++;
    assert.deepEqual(session.entries, []);
  });
  lockVault(session);
  assert.equal(session.signal.aborted, true);
  assert.equal(notifications, 1);
  assert.equal(other.signal.aborted, false);
  lockVault(session);
  assert.equal(notifications, 1);
  lockVault(other);
});

test('tampering, wrong passphrase and different owner/account/server cannot open backups or mutate storage', async t => {
  const storage = browser(t);
  const session = await createVault(alice, phrase);
  lockVault(session);
  const key = vaultStorageKey(alice);
  const saved = storage.get(key);
  await assert.rejects(unlockVault(alice, 'wrong synthetic passphrase'), code('unlock'));
  for (const other of [{ ...alice, userId: 'other-owner' }, { ...alice, accountId: 'other-account' }]) {
    await assert.rejects(restoreVaultBackup(other, saved, phrase), code('unlock'));
    assert.equal(hasVault(other), false);
  }
  storage.set('awb.serverUrl', 'https://other-awb.test');
  await assert.rejects(restoreVaultBackup(alice, saved, phrase), code('unlock'));
  assert.equal(hasVault(alice), false);
  storage.delete('awb.serverUrl');
  const parsed = JSON.parse(saved);
  const bytes = Buffer.from(parsed.ciphertext, 'base64url'); bytes[0] ^= 128;
  storage.set(key, JSON.stringify({ ...parsed, ciphertext: bytes.toString('base64url') }));
  await assert.rejects(unlockVault(alice, phrase), code('unlock'));
  storage.set(key, JSON.stringify({ ...parsed, comment: 'extra' }));
  assert.throws(() => exportVaultBackup(alice), code('corrupt'));
  await assert.rejects(unlockVault(alice, phrase), code('corrupt'));
  await assert.rejects(createVault(alice, phrase), code('exists'));
});

test('concurrent writes require expected ciphertext under a Web Lock and interrupted sessions cannot save', async t => {
  const storage = browser(t);
  const first = await createVault(alice, phrase);
  const second = await unlockVault(alice, phrase);
  const concurrent = await Promise.allSettled([saveVault(first, [entry]), saveVault(second, [{ ...entry, username: 'other' }])]);
  const winner = concurrent[0].status === 'fulfilled' ? first : second;
  const stale = winner === first ? second : first;
  assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(concurrent.find(result => result.status === 'rejected').reason.code, 'conflict');
  await assert.rejects(signVaultChallenge(stale, 'fixture'), code('conflict'));
  const previous = storage.get(vaultStorageKey(alice));
  const pending = saveVault(winner, []);
  lockVault(winner);
  await assert.rejects(pending, code('locked'));
  assert.equal(storage.get(vaultStorageKey(alice)), previous);
  const latest = await unlockVault(alice, phrase);
  await assert.rejects(saveVault(latest, [{ ...entry, origin: 'https://example.test/redirect?next=x' }]), code('invalid'));
  await assert.rejects(saveVault(latest, [entry, entry]), code('invalid'));
  assert.equal(storage.get(vaultStorageKey(alice)), previous);
});

test('origins and browser capabilities are validated; generated passwords draw from a uniform 64-symbol alphabet', async t => {
  browser(t);
  assert.equal(normalizeVaultOrigin(' EXAMPLE.Test:443/ '), entry.origin);
  for (const invalid of ['https://user@example.test', '//external.test', 'http://example.test', 'javascript:alert(1)',
    'example.test/login', 'example.test?redirect=https://else.test', 'example.test#frag', 'example.test\\login',
    '.example.test', 'example..test', '-bad.test', 'bad_.test', 'example.test/%2e%2e']) {
    assert.throws(() => normalizeVaultOrigin(invalid), code('invalid'));
  }
  assert.match(generateVaultPassword(), /^[A-Za-z0-9_-]{24}$/);
  await assert.rejects(createVault(alice, ''), code('invalid'));
  await assert.rejects(createVault(alice, ' '.repeat(20)), code('invalid'));
  window.top = {};
  await assert.rejects(createVault(alice, phrase), code('unsupported'));
  await assert.rejects(unlockVault(alice, phrase), code('unsupported'));
  window.top = window;
  delete globalThis.navigator.locks;
  await assert.rejects(createVault(alice, phrase), code('unsupported'));
});

test('only one creation wins and quota failures leave the last durable snapshot usable', async t => {
  const storage = browser(t);
  const attempts = await Promise.allSettled([createVault(alice, phrase), createVault(alice, phrase)]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'exists');
  const { value: session } = attempts.find(result => result.status === 'fulfilled');
  const initial = storage.get(vaultStorageKey(alice));
  window.localStorage.setItem = () => { throw new DOMException('synthetic quota exceeded', 'QuotaExceededError'); };
  await assert.rejects(saveVault(session, [entry]), code('storage'));
  assert.deepEqual(session.entries, []);
  assert.equal(storage.get(vaultStorageKey(alice)), initial);
  assert.equal((await unlockVault(alice, phrase)).publicKey, session.publicKey);
});

test('VPN, application and directory accounts round-trip while website logins keep the original record', async t => {
  const storage = browser(t);
  const session = await createVault(alice, phrase);
  const app = { ...vpn, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', kind: 'app', name: 'Synthetic Browser', address: '' };
  const directory = { ...vpn, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', kind: 'directory', name: '  Synthetic LDAP ', address: ' ldaps://ldap.example.test:636/dc=example ' };
  // A record without a kind is the first format: it is read as a website login.
  const { kind: _website, ...legacy } = entry;
  await saveVault(session, [legacy, vpn, app, directory]);
  const expected = [entry, vpn, app, { ...directory, name: 'Synthetic LDAP', address: 'ldaps://ldap.example.test:636/dc=example' }];
  assert.deepEqual(session.entries, expected);
  const backup = exportVaultBackup(alice);
  for (const value of [vpn.name, vpn.address, vpn.password, 'directory']) assert.equal(backup.includes(value), false);
  lockVault(session);
  assert.deepEqual((await unlockVault(alice, phrase)).entries, expected);
  storage.delete(vaultStorageKey(alice));
  const restored = await restoreVaultBackup(alice, backup, phrase);
  assert.deepEqual(restored.entries, expected);

  // The plaintext written for a website login has exactly the first format's fields.
  const originalEncrypt = webcrypto.subtle.encrypt.bind(webcrypto.subtle);
  let plaintext;
  const capture = t.mock.method(webcrypto.subtle, 'encrypt', (algorithm, key, data) => {
    plaintext = JSON.parse(Buffer.from(data).toString());
    return originalEncrypt(algorithm, key, data);
  });
  await saveVault(restored, [entry, vpn]);
  capture.mock.restore();
  assert.deepEqual(plaintext.entries, [legacy, vpn]);

  const previous = storage.get(vaultStorageKey(alice));
  for (const invalid of [
    { ...vpn, kind: 'ssh' }, { ...vpn, name: ' ' }, { ...vpn, name: 'x'.repeat(201) }, { ...vpn, address: 'line\nbreak' },
    { ...vpn, origin: 'https://example.test' }, { ...entry, name: 'extra' }, { ...vpn, password: '' }, { ...vpn, address: undefined },
  ]) await assert.rejects(saveVault(restored, [invalid]), code('invalid'));
  assert.equal(storage.get(vaultStorageKey(alice)), previous);
});

test('import reads only logins from the original account and never installs a backup', async t => {
  const storage = browser(t);
  const session = await createVault(alice, phrase);
  await saveVault(session, [entry, vpn]);
  lockVault(session);
  const backup = exportVaultBackup(alice);
  assert.deepEqual(await readLegacyLogins(alice, phrase), [entry, vpn]);
  assert.equal(exportVaultBackup(alice), backup);
  storage.delete(vaultStorageKey(alice));
  await assert.rejects(readLegacyLogins(alice, 'incorrect passphrase', backup), code('unlock'));
  await assert.rejects(readLegacyLogins({ ...alice, accountId: 'other' }, phrase, backup), code('unlock'));
  assert.deepEqual(await readLegacyLogins(alice, phrase, backup), [entry, vpn]);
  assert.equal(hasVault(alice), false);
});
