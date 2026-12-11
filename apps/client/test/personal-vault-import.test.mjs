import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, webcrypto } from 'node:crypto';
import { hasLegacyVault, legacyVaultBackup, readLegacyLogins } from '../src/components/legacyVaultImport.ts';
import { generateVaultPassword, normalizeVaultOrigin, parseVaultTotp, vaultTotpCode } from '../src/components/personalVaultLogin.ts';
import { makeLegacyVault } from './helpers/legacy-vault.mjs';

function browser(t) {
  const data = new Map();
  const localStorage = { getItem: key => data.get(key) ?? null }; // No storage writes or web locks available.
  const window = { location: { origin: 'https://awb.test' }, localStorage };
  window.self = window.top = window;
  for (const [name, value] of Object.entries({ window, localStorage, isSecureContext: true, crypto: webcrypto })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  return data;
}

test('read-only migration accepts original records, preserves ciphertext and authenticates the original scope', async t => {
  const data = browser(t);
  const owner = { userId: randomUUID(), accountId: randomUUID() };
  // Legacy versions counted UTF-16 units for the passphrase minimum.
  const phrase = '🌳'.repeat(5);
  const website = { id: randomUUID(), origin: 'https://example.test', username: 'fixture', password: randomUUID() };
  const vpn = { id: randomUUID(), kind: 'vpn', name: 'Fixture VPN', address: 'vpn.test', username: '', password: randomUUID() };
  const { storageKey, backup } = makeLegacyVault(window.location.origin, owner, phrase, [website, vpn]);
  const fromBackup = await readLegacyLogins(owner, phrase, backup);
  assert.equal(fromBackup.length, 2);
  assert.equal(fromBackup[0].kind, 'website');
  assert.ok(fromBackup[0].password === website.password && fromBackup[1].password === vpn.password);
  assert.equal(hasLegacyVault(owner), false);
  data.set(storageKey, backup);
  assert.ok(legacyVaultBackup(owner) === backup);
  assert.equal((await readLegacyLogins(owner, phrase)).length, 2);
  for (const scope of [{ ...owner, userId: randomUUID() }, { ...owner, accountId: randomUUID() }]) {
    await assert.rejects(readLegacyLogins(scope, phrase, backup));
  }
  await assert.rejects(readLegacyLogins(owner, randomUUID()));
  const changed = JSON.parse(backup);
  changed.iv = Buffer.alloc(12).toString('base64url');
  await assert.rejects(readLegacyLogins(owner, phrase, JSON.stringify(changed)));
  window.location.origin = 'https://other.test';
  await assert.rejects(readLegacyLogins(owner, phrase, backup));
  assert.equal(data.size, 1);
  assert.ok(data.get(storageKey) === backup);
});

test('central login form normalizes HTTPS targets and generates a random password', t => {
  browser(t);
  assert.equal(normalizeVaultOrigin(' Example.Test:443/ '), 'https://example.test');
  for (const value of ['http://example.test', 'example.test/login', 'example.test?next=else.test', 'user@example.test', 'example.test#code']) {
    assert.throws(() => normalizeVaultOrigin(value));
  }
  assert.ok(/^[A-Za-z0-9_-]{24}$/.test(generateVaultPassword()));
});

test('one-time code setup accepts printed keys and otpauth links, and the preview matches RFC 6238', async () => {
  assert.deepEqual(parseVaultTotp(' gezd gnbv-gy3t qojq '), { secret: 'GEZDGNBVGY3TQOJQ', digits: 6, period: 30, algorithm: 'SHA1' });
  assert.deepEqual(parseVaultTotp('otpauth://totp/Example:alice%40example.test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Example&algorithm=sha256&digits=8&period=60'),
    { secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', digits: 8, period: 60, algorithm: 'SHA256' });
  for (const bad of ['', '123456', 'GEZDGNBV', 'otpauth://hotp/x?secret=GEZDGNBVGY3TQOJQ', 'otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ&digits=9',
    'otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ&algorithm=MD5', 'otpauth-migration://offline?data=abc']) {
    assert.throws(() => parseVaultTotp(bad), /Invalid TOTP/, bad);
  }
  // RFC 6238 Appendix B, SHA-1 secret "12345678901234567890".
  const config = { secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', digits: 8, period: 30, algorithm: 'SHA1' };
  for (const [time, code] of [[59, '94287082'], [1111111109, '07081804'], [20000000000, '65353130']]) {
    assert.deepEqual(await vaultTotpCode(config, time * 1000), { code, expiresAt: (Math.floor(time / 30) + 1) * 30_000 });
  }
  assert.equal((await vaultTotpCode({ ...config, secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA', algorithm: 'SHA256' }, 59_000)).code, '46119246');
});

test('linked sign-ins get a shareable profile name and read like the other logins', async () => {
  const { suggestVaultProfile, vaultLoginLabel, VAULT_PROFILE_NAME } = await import('../src/components/personalVaultLogin.ts');
  assert.equal(suggestVaultProfile('google', 'Jane.Doe+shop@gmail.com'), 'google-jane-doe-shop');
  assert.equal(suggestVaultProfile('kakao', ''), 'kakao');
  const long = suggestVaultProfile('microsoft', 'x'.repeat(80) + '@example.com');
  assert.ok(long.length <= 63 && VAULT_PROFILE_NAME.test(long));
  for (const name of ['google-jane', 'a', '0-x']) assert.ok(VAULT_PROFILE_NAME.test(name), name);
  for (const name of ['', '-x', 'Google', 'a b', 'a/b', 'x'.repeat(64)]) assert.ok(!VAULT_PROFILE_NAME.test(name), name);
  assert.equal(vaultLoginLabel({ kind: 'federated', origin: 'https://shop.example' }), 'https://shop.example');
  assert.equal(vaultLoginLabel({ kind: 'vpn', name: 'Office VPN' }), 'Office VPN');
});

test('login activity names each step of a sign-in an agent asked the owner for', async () => {
  const { describeVaultActivity } = await import('../src/components/VaultActivity.tsx');
  const entry = (action, extra = {}) => describeVaultActivity({ id: '1', at: '', actor: 'agent', action, fields: [], login_id: null, request_id: null,
    host: null, agent: null, session_id: null, cli: null, command: null, detail: null, ...extra });
  assert.equal(entry('issue', { fields: ['account', 'profile'] }), 'Issued account, browser profile to an agent');
  assert.equal(entry('handoff', { detail: 'Approve the phone prompt' }), 'An agent asked you to finish the sign-in: Approve the phone prompt');
  assert.equal(entry('handoff_done', { actor: 'owner' }), 'You finished the sign-in an agent asked for');
  assert.equal(entry('handoff_cancelled', { actor: 'owner' }), 'You declined an agent’s sign-in request');
  assert.equal(entry('handoff_cancelled', { detail: 'replaced' }), 'A newer sign-in request replaced this one');
  assert.equal(entry('handoff_cancelled', { detail: 'agent' }), 'The agent stopped waiting for the sign-in');
  assert.equal(entry('handoff_expired', { actor: 'system' }), 'Nobody answered the sign-in request in time');
  assert.equal(entry('open_browser', { actor: 'owner', host: { id: 'h', name: 'ralf' } }), 'You opened the sign-in window on ralf');
  assert.equal(entry('denied', { fields: ['handoff'], detail: 'grant_expired' }), 'Refused an agent’s sign-in help request: the login program’s permission expired');
});

test('login activity says whether an edit kept the agent access', async () => {
  const { describeVaultActivity } = await import('../src/components/VaultActivity.tsx');
  const edit = extra => describeVaultActivity({ id: '1', at: '', actor: 'owner', action: 'edit', fields: ['password'], login_id: null, request_id: null,
    host: null, agent: null, session_id: null, cli: null, command: null, detail: null, ...extra });
  assert.equal(edit({ detail: 'hosts_kept' }), 'You changed password · agent access kept');
  assert.equal(edit({ detail: 'hosts_cleared:not_usable_in_env' }), 'You changed password · agent access removed because the login cannot be passed to a program');
  // Owner-only logins and records from before this change say nothing about hosts.
  assert.equal(edit({}), 'You changed password');
});

test('login activity names each step of a one-time code key an agent proposed', async () => {
  const { describeVaultActivity } = await import('../src/components/VaultActivity.tsx');
  const host = { id: 'h', name: 'rolf' };
  const entry = (action, extra = {}) => describeVaultActivity({ id: '1', at: '', actor: 'agent', action, fields: ['otp'], login_id: null, request_id: 'p',
    host, agent: null, session_id: null, cli: null, command: null, detail: null, ...extra });
  assert.equal(entry('otp_proposal'), 'An agent proposed a one-time code key for you to approve');
  assert.equal(entry('otp_proposal_approved', { actor: 'owner' }), 'You approved the one-time code key an agent on rolf proposed');
  assert.equal(entry('otp_proposal_approved', { actor: 'owner', detail: 'unchanged' }), 'You approved a proposed one-time code key; it was already the saved key');
  assert.equal(entry('otp_proposal_declined', { actor: 'owner' }), 'You declined the one-time code key an agent on rolf proposed');
  assert.equal(entry('otp_proposal_expired', { actor: 'system' }), 'Nobody approved the proposed one-time code key in time; it was discarded');
  assert.equal(entry('otp_proposal_cancelled', { detail: 'replaced' }), 'A newer proposal replaced this one-time code key proposal');
  assert.equal(entry('otp_proposal_cancelled', { detail: 'agent' }), 'The agent withdrew its one-time code key proposal');
  assert.equal(entry('otp_proposal_cancelled', { actor: 'owner', detail: 'not_granted' }), 'A one-time code key proposal ended because its host lost this login');
  assert.equal(entry('otp_proposal_cancelled', { actor: 'owner', detail: 'login_removed' }), 'A one-time code key proposal ended because the login was removed');
  // The edit an approval makes says where the key came from, and that the hosts stayed.
  assert.equal(entry('edit', { actor: 'owner', detail: 'hosts_kept' }), 'You changed one-time code · from a key an agent on rolf proposed · agent access kept');
  assert.equal(entry('edit', { actor: 'owner', detail: 'hosts_kept', host: null, request_id: null }), 'You changed one-time code · agent access kept');
  assert.equal(entry('denied', { fields: ['otp_proposal'], detail: 'not_granted' }), 'Refused an agent’s one-time code key proposal: this host is not allowed');
  assert.equal(entry('denied', { fields: ['otp_proposal'], detail: 'too_many_requests' }), 'Refused an agent’s one-time code key proposal: too many proposals from this host in the last hour');
  assert.equal(entry('denied', { fields: ['otp_proposal'], detail: 'too_many_pending' }), 'Refused an agent’s one-time code key proposal: too many proposals are waiting');
});
