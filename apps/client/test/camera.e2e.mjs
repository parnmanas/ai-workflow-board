// Camera features in a real Chromium with a fake camera that shows a generated QR code:
//   - the password manager reads an authenticator QR code with the camera or from a screenshot,
//     fills the one-time code setting, and sends only the saved login (never the image)
//   - the session composer takes a photo, lets the person retake or use it, and attaches a JPEG
// Headless Chromium on Linux has no BarcodeDetector, so this runs the jsQR fallback. Secrets are fake.
import { test, expect } from '@playwright/test';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import qrcode from 'qrcode-generator';
import { cliCatalog } from '../src/cli/catalog.ts';

const FAKE_A = 'fake-secret-alpha-01';
const FAKE_B = 'fake-secret-bravo-02';
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const base32 = text => {
  let out = '', bits = 0, value = 0;
  for (const byte of Buffer.from(text)) { value = ((value << 8) | byte) & 0xffff; bits += 8; while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  return bits ? out + BASE32[(value << (5 - bits)) & 31] : out;
};

// Google Authenticator export with two time-based accounts and one counter-based one.
const varint = n => { const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7; } out.push(n); return out; };
const field = (n, bytes) => [...varint(n * 8 + 2), ...varint(bytes.length), ...bytes];
const int = (n, v) => [...varint(n * 8), ...varint(v)];
const account = (secret, name, issuer, type = 2) => field(1, [...field(1, [...Buffer.from(secret)]), ...field(2, [...Buffer.from(name)]),
  ...field(3, [...Buffer.from(issuer)]), ...int(4, 1), ...int(5, 1), ...int(6, type)]);
const MIGRATION = 'otpauth-migration://offline?data=' + encodeURIComponent(Buffer.from([
  ...account(FAKE_A, 'Example:jane@example.com', 'Example'), ...account(FAKE_B, 'bob@example.org', 'Other'),
  ...account(FAKE_A, 'Bank:counter', 'Bank', 1), ...int(2, 1),
]).toString('base64'));
const LINK = `otpauth://totp/Acme:ops%40example.com?secret=${base32(FAKE_B)}&issuer=Acme&digits=8&period=60`;

function matrix(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  return { size: qr.getModuleCount(), dark: (r, c) => qr.isDark(r, c) };
}
/** A grayscale picture of the QR code: 255 white, 0 black, with a quiet zone. */
function luma(text, width, height) {
  const { size, dark } = matrix(text);
  const scale = Math.floor(Math.min(width, height) * 0.8 / (size + 8));
  const left = Math.floor((width - size * scale) / 2), top = Math.floor((height - size * scale) / 2);
  const y = Buffer.alloc(width * height, 255);
  for (let r = 0; r < size; r += 1) for (let c = 0; c < size; c += 1) {
    if (!dark(r, c)) continue;
    for (let dy = 0; dy < scale; dy += 1) y.fill(0, (top + r * scale + dy) * width + left + c * scale, (top + r * scale + dy) * width + left + (c + 1) * scale);
  }
  return y;
}
function y4m(text, width = 640, height = 480) {
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F15:1 Ip A1:1 C420jpeg\nFRAME\n`);
  return Buffer.concat([header, luma(text, width, height), Buffer.alloc(width * height / 2, 128)]);
}
function png(text, width = 900, height = 700) {
  const y = luma(text, width, height);
  const rows = Buffer.alloc((width + 1) * height);
  for (let r = 0; r < height; r += 1) y.copy(rows, r * (width + 1) + 1, r * width, (r + 1) * width);
  const chunk = (type, data) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
    return Buffer.concat([length, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const camera = join(mkdtempSync(join(tmpdir(), 'awb-camera-')), 'qr.y4m');
writeFileSync(camera, y4m(MIGRATION));
test.use({
  permissions: ['camera'],
  launchOptions: {
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${camera}`],
  },
});

const user = { id: 'camera-user', name: 'User', role: 'user', status: 'active', resolved_permissions: ['agent_sessions.use'],
  accounts: [{ id: 'camera-account', name: 'Personal', kind: 'personal', owner_user_id: 'camera-user' }] };
const host = { manager_id: 'camera-host', instance_id: 'instance', hostname: 'host', name: 'Host', clis: ['codex'], last_seen_at: new Date().toISOString() };
const live = { manager_id: host.manager_id, manager_name: 'Host', cli: 'codex', session_id: 'camera-session', title: 'Camera', cwd: '/repo',
  status: 'ready', available_modes: [], current_mode: null, config_options: [], available_commands: [], pending_permissions: [],
  pending_elicitations: [], updated_at: new Date().toISOString(), prompt_capabilities: { image: true } };

async function fixture(page) {
  const sent = [];
  const logs = [];
  page.on('console', message => logs.push(message.text()));
  page.on('pageerror', error => logs.push(error.message));
  await page.addInitScript(accountId => {
    localStorage.setItem('auth_token', 'camera-test');
    localStorage.setItem('currentAccountId', accountId);
    window.EventSource = class extends EventTarget { readyState = 1; close() { this.readyState = 2; } };
  }, user.accounts[0].id);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api/, '');
    if (request.method() !== 'GET') sent.push({
      path,
      body: request.postData() ?? '',
      bytes: request.postDataBuffer(),
      contentType: request.headers()['content-type'],
    });
    let body = [];
    if (path === '/auth/me') body = user;
    else if (path === '/auth/setup-status') body = { needs_setup: false };
    else if (path === '/cli-catalog') body = { clis: cliCatalog() };
    else if (path === '/accounts') body = user.accounts;
    else if (path === '/site-access/vault') body = { logins: [], hosts: [] };
    else if (path === '/site-access/vault/handoffs') body = { handoffs: [] };
    else if (path === '/site-access/vault/otp-proposals') body = { proposals: [] };
    else if (path === '/site-access/vault/payments') body = { payments: [] };
    else if (path === '/site-access/vault/logins') body = { ok: true };
    else if (path === '/agent-sessions/hosts') body = [host];
    else if (path.endsWith('/camera-session/usage-limits')) body = { events: [] };
    else if (path.endsWith('/sessions/camera-session')) body = { session: live, live, events: [], next_before: null };
    else if (path.endsWith('/camera-session/prompt')) body = { turn_id: 'camera-turn', live };
    else if (path.endsWith('/sessions')) body = [live];
    else if (path === '/voice/config') body = { stt: { ready: false }, tts: { ready: false }, wake: { ready: false } };
    else if (path === '/voice/operators') body = { operators: [] };
    else if (path.endsWith('/models')) body = { models: [] };
    else if (path.includes('/unread') || path.includes('/counts')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return { sent, logs };
}

for (const width of [1280, 390]) {
  test(`the password manager scans a Google Authenticator export with the camera at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    const { sent, logs } = await fixture(page);
    await page.goto('/settings/password-manager');
    await page.getByRole('button', { name: 'Add login' }).click();
    await page.getByLabel('Website domain').fill('example.com');
    await page.getByLabel('Password', { exact: true }).fill('fixture-password');
    await page.getByRole('button', { name: 'Scan QR code' }).click();
    const dialog = page.getByRole('dialog', { name: 'Scan QR code' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Camera preview')).toBeVisible();

    // The export holds three accounts; the counter-based one cannot be chosen.
    const choices = page.getByRole('group', { name: 'Accounts in this QR code' });
    await expect(choices).toContainText('This QR code holds 3 accounts', { timeout: 20_000 });
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => document.querySelectorAll('video').length)).toBe(0);
    await expect(choices.getByRole('radio', { name: /Bank · counter/ })).toBeDisabled();
    await choices.getByRole('radio', { name: 'Other · bob@example.org' }).check();
    await choices.getByRole('button', { name: 'Use this account' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Read one-time codes for Other · bob@example.org' })).toBeVisible();
    await expect(page.getByText(/Current code \d{3} \d{3}/)).toBeVisible();
    await expect(page.getByLabel('Username')).toHaveValue('bob@example.org');
    if (width === 390) await page.screenshot({ path: test.info().outputPath('vault-qr-mobile.png'), fullPage: true });

    await page.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => sent.find(item => item.path === '/site-access/vault/logins')).toBeTruthy();
    const saved = JSON.parse(sent.find(item => item.path === '/site-access/vault/logins').body).entries[0];
    expect(saved.totp).toEqual({ secret: base32(FAKE_B), digits: 6, period: 30, algorithm: 'SHA1' });
    expect(saved.username).toBe('bob@example.org');
    // Only the login itself leaves the browser; the secret is in no log line.
    const secret = new RegExp(base32(FAKE_A) + '|' + base32(FAKE_B) + '|otpauth', 'i');
    expect(sent.filter(item => secret.test(item.body)).map(item => item.path)).toEqual(['/site-access/vault/logins']);
    expect(sent.filter(item => /image\/|base64|iVBOR|\/9j\//.test(item.body))).toEqual([]);
    expect(logs.join('\n')).not.toMatch(new RegExp(base32(FAKE_A) + '|' + base32(FAKE_B) + '|otpauth'));
  });
}

test('the password manager reads a QR screenshot and explains codes it cannot keep', async ({ page }) => {
  const { sent, logs } = await fixture(page);
  await page.goto('/settings/password-manager');
  await page.getByRole('button', { name: 'Add login' }).click();
  const picker = page.locator('input[type="file"][aria-label="Read QR image"]');
  await picker.setInputFiles({ name: 'hotp.png', mimeType: 'image/png', buffer: png(`otpauth://hotp/Acme:ops?secret=${base32(FAKE_A)}&counter=1`) });
  await expect(page.getByRole('alert')).toHaveText(/counter-based \(HOTP\)/);
  await picker.setInputFiles({ name: 'link.png', mimeType: 'image/png', buffer: png('https://example.com/not-a-code') });
  await expect(page.getByRole('alert')).toHaveText(/not an authenticator setup code/);
  await picker.setInputFiles({ name: 'link.png', mimeType: 'image/png', buffer: png(LINK) });
  await expect(page.getByRole('status').filter({ hasText: 'Read one-time codes for Acme · ops@example.com' })).toBeVisible();
  await expect(page.getByText(/Current code \d{4} \d{4}/)).toBeVisible();
  expect(sent.filter(item => !item.path.startsWith('/voice/'))).toEqual([]);
  expect(logs.join('\n')).not.toMatch(new RegExp(base32(FAKE_A) + '|' + base32(FAKE_B) + '|otpauth'));
});

for (const width of [1280, 390]) {
  test(`a session takes a photo, retakes it and attaches a JPEG at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    const { sent } = await fixture(page);
    await page.goto(`/sessions/${host.manager_id}/codex/${live.session_id}`);
    await page.getByRole('button', { name: 'Add to prompt' }).click();
    await expect(page.getByRole('menu', { name: 'Add to prompt' })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath(`composer-menu-${width}.png`) });
    await page.getByRole('menuitem', { name: 'Take a photo' }).click();
    const dialog = page.getByRole('dialog', { name: 'Take a photo' });
    const shutter = dialog.getByRole('button', { name: 'Take photo' });
    await expect(shutter).toBeEnabled({ timeout: 20_000 });
    await shutter.click();
    await expect(dialog.getByRole('img', { name: 'Photo to attach' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Retake' }).click();
    await expect(shutter).toBeEnabled();
    await shutter.click();
    if (width === 390) await page.screenshot({ path: test.info().outputPath('session-photo-mobile.png') });
    await dialog.getByRole('button', { name: 'Use photo' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => document.querySelectorAll('video').length)).toBe(0);
    await expect(page.getByRole('button', { name: /Remove image camera-\d{8}-\d{6}\.jpg/ })).toBeVisible();
    await page.locator('.awb-composer-input').fill('What does this show?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => sent.find(item => item.path.endsWith('/prompt'))).toBeTruthy();
    const request = sent.find(item => item.path.endsWith('/prompt'));
    expect(request.contentType).toMatch(/^multipart\/form-data; boundary=/);
    // 바이너리를 문자열로 바꾸면 JPEG가 손상되므로 원본 바이트로 multipart를 읽는다.
    const prompt = await new Response(request.bytes, {
      headers: { 'content-type': request.contentType },
    }).formData();
    const images = prompt.getAll('images');
    expect(prompt.get('text')).toBe('What does this show?');
    expect(images).toHaveLength(1);
    expect(images[0].type).toBe('image/jpeg');
    const bytes = Buffer.from(await images[0].arrayBuffer());
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(bytes.length).toBeLessThan(8 * 1024 * 1024);
  });
}
