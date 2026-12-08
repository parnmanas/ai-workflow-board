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
