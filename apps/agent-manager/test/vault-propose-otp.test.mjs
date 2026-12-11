// `vault-propose-otp` hands the owner a one-time code key to approve, through the built binary:
//   - reads the key from a QR picture (PNG screenshot, JPEG photo), a link file or stdin, never argv
//   - picks one account of a Google Authenticator export by issuer, account or number
//   - sends only that account's key, in the request body, with the caller's host key
//   - prints the request ID, the confirmation code and the key's label and settings, never the key
//   - --wait reports what the owner decided
// Every key here is a fake.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import qrcode from 'qrcode-generator';

import { runVaultProposeOtp } from '../dist/lib/vault-propose-otp.js';

const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const LOGIN = '11111111-2222-4333-8444-555555555555';
const PROPOSAL = '99999999-8888-4777-8666-555555555555';
const KEY = 'awb_test_host_key';
const CONFIRM = 'KXTM-PQRW';
const FAKE_A = 'fake-secret-alpha-01', FAKE_B = 'fake-secret-bravo-02', FAKE_C = 'fake-secret-gamma-03';
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const base32 = (text) => {
  let out = '', bits = 0, value = 0;
  for (const byte of Buffer.from(text)) { value = ((value << 8) | byte) & 0xffff; bits += 8; while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  return bits ? out + BASE32[(value << (5 - bits)) & 31] : out;
};

// A Google Authenticator export: two time-based accounts, one counter-based, one SHA256 with 8 digits.
const varint = (n) => { const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7; } out.push(n); return out; };
const field = (n, bytes) => [...varint(n * 8 + 2), ...varint(bytes.length), ...bytes];
const int = (n, v) => [...varint(n * 8), ...varint(v)];
const account = (secret, name, issuer, { type = 2, algorithm = 1, digits = 1 } = {}) => field(1, [...field(1, [...Buffer.from(secret)]),
  ...field(2, [...Buffer.from(name)]), ...field(3, [...Buffer.from(issuer)]), ...int(4, algorithm), ...int(5, digits), ...int(6, type)]);
const MIGRATION = 'otpauth-migration://offline?data=' + encodeURIComponent(Buffer.from([
  ...account(FAKE_A, 'Example:jane@example.com', 'Example'), ...account(FAKE_B, 'Cloudflare:ops@example.org', 'Cloudflare'),
  ...account(FAKE_A, 'Bank:counter', 'Bank', { type: 1 }), ...account(FAKE_C, 'ops@example.org', 'Other', { algorithm: 2, digits: 2 }), ...int(2, 1),
]).toString('base64'));
const LINK = `otpauth://totp/Acme:ops%40example.com?secret=${base32(FAKE_C)}&issuer=Acme&digits=8&period=60&algorithm=SHA512`;
// Nothing the command prints may contain any form of a key or the links that hold them.
const SECRETS = [FAKE_A, FAKE_B, FAKE_C, base32(FAKE_A), base32(FAKE_B), base32(FAKE_C), 'otpauth://totp', 'offline?data', 'secret=', MIGRATION.slice(-40)];

/** RGBA pixels of the QR code on a light background, `scale` pixels per module. */
function picture(text, { scale = 6, width, height, background = 255 } = {}) {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  width ??= (size + 8) * scale; height ??= (size + 8) * scale;
  const left = Math.floor((width - size * scale) / 2), top = Math.floor((height - size * scale) / 2);
  const data = Buffer.alloc(width * height * 4, background);
  // A white card around the code, as on a screen photographed against a grey desk.
  for (let y = top - 4 * scale; y < top + (size + 4) * scale; y += 1) data.fill(255, (y * width + left - 4 * scale) * 4, (y * width + left + (size + 4) * scale) * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  for (let r = 0; r < size; r += 1) for (let c = 0; c < size; c += 1) {
    if (!qr.isDark(r, c)) continue;
    for (let dy = 0; dy < scale; dy += 1) for (let dx = 0; dx < scale; dx += 1) {
      const at = ((top + r * scale + dy) * width + left + c * scale + dx) * 4;
      data[at] = data[at + 1] = data[at + 2] = 0;
    }
  }
  return { data, width, height };
}
const png = (text, options) => { const image = picture(text, options); return PNG.sync.write(Object.assign(new PNG({ width: image.width, height: image.height }), { data: image.data })); };

let replies = {};
const requests = [];
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, key: req.headers['x-agent-key'], body: raw ? JSON.parse(raw) : null });
    const reply = replies[req.url] ?? { status: 404, body: { error: 'Not Found' } };
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(typeof reply.body === 'function' ? reply.body(raw ? JSON.parse(raw) : null) : reply.body));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const home = await mkdtemp(join(tmpdir(), 'awb-propose-otp-'));
after(async () => {
  server.close();
  await rm(home, { recursive: true, force: true });
});

// Minimal env so this test never sees the real session's config.
function baseEnv(extra = {}) {
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home, AWB_URL: url, AWB_API_KEY: KEY, ...extra };
  if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
  return env;
}
function run(args, { env = baseEnv(), stdin } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [main, 'vault-propose-otp', ...args], { env, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin ?? '');
  });
}
const noSecrets = (result) => {
  for (const secret of SECRETS) assert.ok(!(result.stdout + result.stderr).includes(secret), 'the command printed part of a key or link');
};
// The server answers with the label and settings it stored, never the key.
const accepted = { status: 200, body: (body) => ({
  id: PROPOSAL, status: 'pending', confirmation_code: CONFIRM, expires_at: new Date(Date.now() + 600_000).toISOString(), login: body.login,
  issuer: body.issuer ?? '', account: body.account ?? '', algorithm: body.totp.algorithm, digits: body.totp.digits, period: body.totp.period, replaces_existing: false,
}) };
const file = async (name, content) => { const path = join(home, name); await writeFile(path, content); return path; };

test('proposes one account of an export read from a QR screenshot and prints no key', async () => {
  requests.length = 0;
  replies = { '/api/agent-manager/vault/otp-proposals': accepted };
  const image = await file('export.png', png(MIGRATION));

  // --list names the accounts and sends nothing.
  const listed = await run(['--list', '--qr', image]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(listed.stdout.trim().split('\n').slice(1).map(line => line.split('\t')), [
    ['1', 'Example', 'jane@example.com', 'SHA1, 6 digits, 30 s'], ['2', 'Cloudflare', 'ops@example.org', 'SHA1, 6 digits, 30 s'],
    ['3', 'Bank', 'counter', 'cannot be kept (hotp)'], ['4', 'Other', 'ops@example.org', 'SHA256, 8 digits, 30 s'],
  ]);
  noSecrets(listed);
  assert.equal(requests.length, 0);

  // Several accounts and no choice: nothing is sent, the accounts are listed.
  const vague = await run(['--login', LOGIN, '--qr', image, '--account', 'ops@example.org']);
  assert.equal(vague.code, 2);
  assert.match(vague.stderr, /several accounts match/);
  assert.match(vague.stderr, /2\tCloudflare\tops@example.org/);
  noSecrets(vague);
  assert.equal((await run(['--login', LOGIN, '--qr', image, '--issuer', 'Nobody'])).code, 2);
  assert.equal(requests.length, 0);

  const result = await run(['--login', LOGIN, '--qr', image, '--issuer', 'cloudflare'],
    { env: baseEnv({ AWB_SESSION_ID: 'session-fixture', AWB_SESSION_CLI: 'claude' }) });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], { method: 'POST', url: '/api/agent-manager/vault/otp-proposals', key: KEY, body: {
    login: LOGIN, totp: { secret: base32(FAKE_B), digits: 6, period: 30, algorithm: 'SHA1' }, issuer: 'Cloudflare', account: 'ops@example.org',
    session_id: 'session-fixture', cli: 'claude' } });
  assert.match(result.stdout, new RegExp(`^request: ${PROPOSAL}\\nconfirmation code: ${CONFIRM}\\nlogin: ${LOGIN}\\nissuer: Cloudflare\\naccount: ops@example.org\\nalgorithm: SHA1\\ndigits: 6\\nperiod: 30 s\\nexpires: \\S+\\n$`));
  assert.match(result.stderr, /nothing is saved yet/);
  noSecrets(result);

  // By number, as JSON.
  const fourth = await run(['--login', LOGIN, '--qr', image, '--index', '4', '--json']);
  assert.equal(fourth.code, 0, fourth.stderr);
  assert.deepEqual(requests[1].body.totp, { secret: base32(FAKE_C), digits: 8, period: 30, algorithm: 'SHA256' });
  const report = JSON.parse(fourth.stdout);
  assert.deepEqual(Object.keys(report).sort(), ['account', 'algorithm', 'confirmation_code', 'digits', 'expires_at', 'issuer', 'login', 'period', 'replaces_existing', 'request']);
  assert.deepEqual([report.request, report.confirmation_code, report.issuer, report.digits], [PROPOSAL, CONFIRM, 'Other', 8]);
  noSecrets(fourth);

  // Counter-based codes are refused here, before anything is sent.
  const counter = await run(['--login', LOGIN, '--qr', image, '--index', '3']);
  assert.equal(counter.code, 1);
  assert.match(counter.stderr, /counter-based/);
  assert.equal(requests.length, 2);
});

test('reads a large phone photo (JPEG) of the QR code', async () => {
  requests.length = 0;
  replies = { '/api/agent-manager/vault/otp-proposals': accepted };
  const shot = picture(MIGRATION, { scale: 14, width: 3200, height: 2400, background: 150 });
  const photo = await file('photo.jpg', jpeg.encode(shot, 80).data);
  const result = await run(['--login', LOGIN, '--qr', photo, '--issuer', 'Example']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests[0].body.totp, { secret: base32(FAKE_A), digits: 6, period: 30, algorithm: 'SHA1' });
  assert.equal(requests[0].body.account, 'jane@example.com');
  noSecrets(result);
});

test('takes a link from a file or stdin, and never from the command line', async () => {
  requests.length = 0;
  replies = { '/api/agent-manager/vault/otp-proposals': accepted };
  const expected = { secret: base32(FAKE_C), digits: 8, period: 60, algorithm: 'SHA512' };
  const fromFile = await run(['--login', LOGIN, '--uri-file', await file('link.txt', LINK + '\n')]);
  assert.equal(fromFile.code, 0, fromFile.stderr);
  const piped = await run(['--login', LOGIN], { stdin: LINK });
  assert.equal(piped.code, 0, piped.stderr);
  // A picture piped in is read the same way.
  const pipedPicture = await run(['--login', LOGIN], { stdin: png(LINK) });
  assert.equal(pipedPicture.code, 0, pipedPicture.stderr);
  for (const request of requests) assert.deepEqual([request.body.totp, request.body.issuer, request.body.account], [expected, 'Acme', 'ops@example.com']);
  assert.equal(requests.length, 3);
  for (const result of [fromFile, piped, pipedPicture]) noSecrets(result);

  // A link given as an argument is refused, not echoed, and nothing is sent.
  requests.length = 0;
  for (const args of [['--login', LOGIN, LINK], ['--login', LOGIN, '--uri', LINK]]) {
    const typed = await run(args);
    assert.equal(typed.code, 2);
    assert.match(typed.stderr, /Never put the link or key on the command line/);
    noSecrets(typed);
  }
  // No input at all, an unreadable file, a picture without a code, text that is not a code.
  assert.equal((await run(['--login', LOGIN])).code, 2);
  assert.equal((await run(['--login', 'not-an-id'], { stdin: LINK })).code, 2);
  const missing = await run(['--login', LOGIN, '--qr', join(home, 'missing.png')]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /could not read the input \(ENOENT\)/);
  const blank = await run(['--login', LOGIN, '--qr', await file('blank.png', PNG.sync.write(Object.assign(new PNG({ width: 64, height: 64 }), { data: Buffer.alloc(64 * 64 * 4, 255) })))]);
  assert.equal(blank.code, 1);
  assert.match(blank.stderr, /no QR code was found/);
  const web = await run(['--login', LOGIN], { stdin: 'https://example.com/?secret=' + base32(FAKE_A) });
  assert.equal(web.code, 1);
  assert.match(web.stderr, /not an authenticator code/);
  noSecrets(web);
  const damaged = await run(['--login', LOGIN], { stdin: 'otpauth-migration://offline?data=' + base32(FAKE_A) });
  assert.equal(damaged.code, 1);
  noSecrets(damaged);
  assert.equal(requests.length, 0);
});

test('reports a refusal without the key, and --wait reports the owner’s decision', async () => {
  requests.length = 0;
  replies = { '/api/agent-manager/vault/otp-proposals': { status: 403, body: { error: 'vault_otp_proposal_refused', reason: 'not_granted' } } };
  const refused = await run(['--login', LOGIN], { stdin: LINK });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /the key was not proposed \(HTTP 403 vault_otp_proposal_refused: not_granted\)/);
  assert.equal(refused.stdout, '');
  noSecrets(refused);

  const unreachable = await run(['--login', LOGIN], { stdin: LINK, env: baseEnv({ AWB_URL: 'http://127.0.0.1:1' }) });
  assert.equal(unreachable.code, 1);
  noSecrets(unreachable);
  const unpaired = await run(['--login', LOGIN], { stdin: LINK, env: baseEnv({ AWB_URL: '', AWB_API_KEY: '' }) });
  assert.equal(unpaired.code, 1);
  assert.match(unpaired.stderr, /no AWB_URL\/AWB_API_KEY/);

  // Waiting, in process so the poll is short. The owner's decision comes from the server only.
  for (const [status, code, words] of [['approved', 0, /the owner approved/], ['declined', 1, /the owner declined/],
    ['cancelled', 1, /withdrawn, replaced/], ['expired', 1, /nobody approved in time/]]) {
    let polls = 0;
    replies = {
      '/api/agent-manager/vault/otp-proposals': accepted,
      ['/api/agent-manager/vault/otp-proposals/' + PROPOSAL]: { status: 200, body: () => ({ id: PROPOSAL, status: (polls += 1) < 3 ? 'pending' : status }) },
    };
    const output = { stdout: '', stderr: '' };
    const exit = await runVaultProposeOtp(['--login', LOGIN, '--wait'], { env: baseEnv(), pollMs: 20, stdin: async () => Buffer.from(LINK),
      stdout: (text) => { output.stdout += text; }, stderr: (line) => { output.stderr += line + '\n'; } });
    assert.equal(exit, code, output.stderr);
    assert.match(output.stderr, words);
    assert.match(output.stdout, new RegExp('confirmation code: ' + CONFIRM));
    assert.equal(polls, 3);
    noSecrets(output);
  }
});
