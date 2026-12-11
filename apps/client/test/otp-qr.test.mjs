// Authenticator QR codes read in the browser (src/components/otpQr.ts):
//   - otpauth://totp/ links keep issuer, account and every setting the vault accepts
//   - otpauth-migration://offline (Google Authenticator export) can hold several accounts
//   - HOTP, MD5 and other settings the vault cannot keep are named, not silently dropped
//   - errors never carry the scanned text (it holds the secret)
// Every secret below is made up for the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { base32Encode, OtpQrError, otpKeyUri, parseOtpQr } from '../src/components/otpQr.ts';
import { parseVaultTotp } from '../src/components/personalVaultLogin.ts';

const FAKE = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const fakeBytes = Uint8Array.from('fake-secret-0123456789', c => c.charCodeAt(0));

// Minimal protobuf writer for MigrationPayload / OtpParameters.
const varint = n => { const out = []; while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); } out.push(n); return out; };
const bytesField = (number, bytes) => [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
const intField = (number, value) => [...varint(number * 8), ...varint(value)];
const text = value => [...new TextEncoder().encode(value)];
function otpParameters({ secret = fakeBytes, name, issuer, algorithm = 1, digits = 1, type = 2, counter }) {
  return [
    ...bytesField(1, [...secret]), ...bytesField(2, text(name)), ...(issuer !== undefined ? bytesField(3, text(issuer)) : []),
    ...intField(4, algorithm), ...intField(5, digits), ...intField(6, type), ...(counter !== undefined ? intField(7, counter) : []),
  ];
}
function migration(accounts, { encode = encodeURIComponent } = {}) {
  const payload = [...accounts.flatMap(a => bytesField(1, otpParameters(a))), ...intField(2, 1), ...intField(3, 1), ...intField(4, 0), ...intField(5, 7)];
  return 'otpauth-migration://offline?data=' + encode(Buffer.from(payload).toString('base64'));
}

test('an otpauth://totp link keeps issuer, account and the settings the vault accepts', () => {
  const [account] = parseOtpQr(`otpauth://totp/Example%20Co:jane%40example.com?secret=${FAKE.toLowerCase()}&issuer=Example%20Co&algorithm=sha256&digits=8&period=60`);
  assert.deepEqual(account, { issuer: 'Example Co', account: 'jane@example.com', totp: { secret: FAKE, digits: 8, period: 60, algorithm: 'SHA256' } });

  // Defaults, a label without issuer, and an issuer parameter that wins over the label prefix.
  assert.deepEqual(parseOtpQr(`otpauth://totp/jane?secret=${FAKE}`)[0], { issuer: '', account: 'jane', totp: { secret: FAKE, digits: 6, period: 30, algorithm: 'SHA1' } });
  assert.equal(parseOtpQr(`otpauth://totp/Old:jane?secret=${FAKE}&issuer=New`)[0].issuer, 'New');
  assert.equal(parseOtpQr(`OTPAUTH://TOTP/Acme:jane?secret=${FAKE}`)[0].issuer, 'Acme');
});

test('the link built from a scanned account is what the setup-key field already accepts', () => {
  for (const uri of [
    `otpauth://totp/Example%20Co:jane%40example.com?secret=${FAKE}&issuer=Example%20Co&algorithm=SHA512&digits=7&period=45`,
    `otpauth://totp/?secret=${FAKE}`,
  ]) {
    const [account] = parseOtpQr(uri);
    const rebuilt = otpKeyUri(account, account.totp);
    assert.deepEqual(parseVaultTotp(rebuilt), account.totp);
    assert.deepEqual(parseOtpQr(rebuilt)[0], account);
  }
});

test('HOTP and settings the vault cannot keep are reported per account', () => {
  assert.deepEqual(parseOtpQr(`otpauth://hotp/Acme:jane?secret=${FAKE}&counter=3`), [{ issuer: 'Acme', account: 'jane', problem: 'hotp' }]);
  for (const query of ['algorithm=MD5', 'digits=10', 'period=5', 'period=abc']) {
    assert.equal(parseOtpQr(`otpauth://totp/Acme:jane?secret=${FAKE}&${query}`)[0].problem, 'unsupported', query);
  }
  assert.equal(parseOtpQr('otpauth://totp/Acme:jane?secret=ABCDEFG')[0].problem, 'unsupported');
});

test('a Google Authenticator export lists every account with its issuer', () => {
  const accounts = parseOtpQr(migration([
    { name: 'Example Co:jane@example.com', issuer: 'Example Co' },
    { name: 'bob@example.org', issuer: 'Other', algorithm: 2, digits: 2 },
    { name: 'Legacy:old', issuer: '' },
    { name: 'Counter', issuer: 'Bank', type: 1, counter: 5 },
    { name: 'Weak', issuer: 'MD5 Inc', algorithm: 4 },
  ]));
  const secret = base32Encode(fakeBytes);
  assert.deepEqual(accounts, [
    { issuer: 'Example Co', account: 'jane@example.com', totp: { secret, digits: 6, period: 30, algorithm: 'SHA1' } },
    { issuer: 'Other', account: 'bob@example.org', totp: { secret, digits: 8, period: 30, algorithm: 'SHA256' } },
    { issuer: 'Legacy', account: 'old', totp: { secret, digits: 6, period: 30, algorithm: 'SHA1' } },
    { issuer: 'Bank', account: 'Counter', problem: 'hotp' },
    { issuer: 'MD5 Inc', account: 'Weak', problem: 'unsupported' },
  ]);
  // An unescaped "+" in the data turns into a space in query parsing; it still decodes.
  const raw = migration([{ name: 'a', issuer: 'b', secret: Uint8Array.from({ length: 20 }, (_, i) => 250 - i) }], { encode: value => value });
  assert.match(raw, /[+/]/);
  assert.equal(parseOtpQr(raw)[0].totp.secret, base32Encode(Uint8Array.from({ length: 20 }, (_, i) => 250 - i)));
  // A secret too short for the vault (under 80 bits).
  assert.equal(parseOtpQr(migration([{ name: 'short', secret: Uint8Array.of(1, 2, 3) }]))[0].problem, 'unsupported');
});

test('base32 matches the RFC 4648 test vectors', () => {
  const enc = s => base32Encode(new TextEncoder().encode(s));
  assert.deepEqual(['', 'f', 'fo', 'foo', 'foob', 'fooba', 'foobar'].map(enc), ['', 'MY', 'MZXQ', 'MZXW6', 'MZXW6YQ', 'MZXW6YTB', 'MZXW6YTBOI']);
});

test('other QR codes and damaged ones are refused without echoing what was scanned', () => {
  const problem = input => { try { parseOtpQr(input); return null; } catch (error) { assert.ok(error instanceof OtpQrError); assert.doesNotMatch(error.message, /FAKE|JBSW|secret/i); return error.problem; } };
  assert.equal(problem('https://example.com/login'), 'not_otp');
  assert.equal(problem('hello'), 'not_otp');
  assert.equal(problem(`otpauth://steam/x?secret=${FAKE}`), 'invalid');
  assert.equal(problem('otpauth://totp/x'), 'invalid');
  assert.equal(problem('otpauth-migration://offline'), 'invalid');
  assert.equal(problem('otpauth-migration://offline?data=%%%'), 'invalid');
  assert.equal(problem('otpauth-migration://offline?data=' + encodeURIComponent(Buffer.from([0x0a, 0x50, 0x01]).toString('base64'))), 'invalid');
  assert.equal(problem('otpauth-migration://online?data=AAAA'), 'invalid');
  assert.equal(problem(`otpauth://totp/x?secret=${'A'.repeat(9000)}`), 'invalid');
});
