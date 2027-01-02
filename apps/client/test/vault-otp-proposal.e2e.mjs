// An agent proposes a one-time code (TOTP) key and only the owner's approval on the password
// manager screen saves it. Real pieces end to end: the manager's `vault-propose-otp` command reads
// a QR picture of a Google Authenticator export, the server routes store the proposal, and a real
// Chromium shows it to the owner with the confirmation code the command printed and the code the
// key produces now. The page is also checked at desktop and phone widths. Every key is a fake.
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import qrcode from 'qrcode-generator';
import { build } from 'vite';
import { runVaultProposeOtp } from '../../agent-manager/src/lib/vault-propose-otp.ts';
import { totpCode } from '../../server/src/modules/site-access/totp.ts';
import { cliCatalog } from '../src/cli/catalog.ts';
import { startSiteRuntime } from './helpers/site-access-runtime.mjs';

const appOrigin = 'https://awb.test';
const FAKE_A = 'fake-secret-alpha-01', FAKE_B = 'fake-secret-bravo-02';
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const base32 = text => {
  let out = '', bits = 0, value = 0;
  for (const byte of Buffer.from(text)) { value = ((value << 8) | byte) & 0xffff; bits += 8; while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  return bits ? out + BASE32[(value << (5 - bits)) & 31] : out;
};
// Google Authenticator export with two accounts; the agent picks one by issuer.
const varint = n => { const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7; } out.push(n); return out; };
const field = (n, bytes) => [...varint(n * 8 + 2), ...varint(bytes.length), ...bytes];
const int = (n, v) => [...varint(n * 8), ...varint(v)];
const account = (secret, name, issuer) => field(1, [...field(1, [...Buffer.from(secret)]), ...field(2, [...Buffer.from(name)]),
  ...field(3, [...Buffer.from(issuer)]), ...int(4, 1), ...int(5, 1), ...int(6, 2)]);
const MIGRATION = 'otpauth-migration://offline?data=' + encodeURIComponent(Buffer.from([
  ...account(FAKE_A, 'Example:jane@example.com', 'Example'), ...account(FAKE_B, 'Cloudflare:ops@example.org', 'Cloudflare'), ...int(2, 1),
]).toString('base64'));
const SECRETS = [FAKE_A, FAKE_B, base32(FAKE_A), base32(FAKE_B), 'offline?data'];

/** A grayscale PNG of the QR code, as a screenshot of the authenticator's export screen. */
function png(text, scale = 6) {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const size = qr.getModuleCount(), edge = (size + 8) * scale;
  const rows = Buffer.alloc((edge + 1) * edge, 255);
  for (let r = 0; r < edge; r += 1) rows[r * (edge + 1)] = 0;
  for (let r = 0; r < size; r += 1) for (let c = 0; c < size; c += 1) {
    if (!qr.isDark(r, c)) continue;
    for (let dy = 0; dy < scale; dy += 1) rows.fill(0, ((r + 4) * scale + dy) * (edge + 1) + 1 + (c + 4) * scale, ((r + 4) * scale + dy) * (edge + 1) + 1 + (c + 5) * scale);
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
    return Buffer.concat([length, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(edge, 0); ihdr.writeUInt32BE(edge, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

let directory, runtime;
// Unmatched browser traffic cannot reach the Internet even if the route interceptor fails.
test.use({ serviceWorkers: 'block', launchOptions: {
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  args: ['--proxy-server=http://127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'],
} });
test.setTimeout(180_000);
test.beforeAll(async () => {
  test.setTimeout(180_000);
  directory = await mkdtemp(join(tmpdir(), 'awb-otp-proposal-'));
  const client = fileURLToPath(new URL('../', import.meta.url));
  const prepared = await Promise.allSettled([
    build({ root: client, configFile: join(client, 'vite.config.ts'), envDir: directory, envPrefix: [], publicDir: false,
      logLevel: 'silent', build: { outDir: join(directory, 'client') } }),
    startSiteRuntime(directory).then(fixture => { runtime = fixture; }),
  ]);
  for (const result of prepared) if (result.status === 'rejected') throw result.reason;
});
test.afterAll(async () => {
  try { await runtime?.close(); } finally { if (directory) await rm(directory, { recursive: true, force: true }); }
});

test('the owner approves a one-time code key an agent proposed from a QR picture, on desktop and phone widths', async ({ browser }) => {
  const scope = { authorization: 'Bearer ' + runtime.token, 'x-account-id': runtime.profile.accounts[0].id, 'content-type': 'application/json' };
  const owner = async (path, body) => (await fetch(runtime.address + '/api/site-access/vault' + path,
    { method: body === undefined ? 'GET' : 'POST', headers: scope, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json();
  // The owner's saved logins, as on a real page: several kinds, all allowed on one host.
  const entries = [
    { id: randomUUID(), kind: 'website', origin: 'https://dash.cloudflare.test', username: 'ops@example.org', password: 'fake-password-1' },
    { id: randomUUID(), kind: 'website', origin: 'https://accounts.google.test', username: 'jane@gmail.example', password: 'fake-password-2',
      totp: { secret: base32(FAKE_A) }, profile: 'google-jane' },
    { id: randomUUID(), kind: 'vpn', name: 'Office VPN with a long descriptive name', address: 'vpn.office.example.test', username: 'jane.doe', password: 'fake-password-3' },
    { id: randomUUID(), kind: 'federated', origin: 'https://shop.example.test', provider: 'google', account: 'jane@gmail.example', profile: 'google-jane' },
  ];
  await owner('/logins', { entries });
  for (const login of (await owner('')).logins) await owner('/logins/' + login.id + '/host', { revision: login.revision, hostIds: [runtime.allowed.id] });
  // One host has its admin password saved, the other has none.
  await owner('/logins', { entries: [{ id: runtime.allowed.id, kind: 'host', username: 'ops', password: 'fake-password-4' }], hostIds: [runtime.allowed.id] });
  const target = (await owner('')).logins.find(login => login.origin === 'https://dash.cloudflare.test');

  // The agent on the allowed host proposes from the picture; a sibling host is refused.
  const picture = join(directory, 'authenticator-export.png');
  await writeFile(picture, png(MIGRATION));
  async function propose(identity, args) {
    const output = { stdout: '', stderr: '' };
    const code = await runVaultProposeOtp(['--login', target.id, '--qr', picture, ...args], {
      env: { AWB_URL: runtime.address, AWB_API_KEY: identity.key, AWB_SESSION_ID: 'session-fixture', AWB_SESSION_CLI: 'claude' },
      stdout: text => { output.stdout += text; }, stderr: line => { output.stderr += line + '\n'; } });
    for (const secret of SECRETS) expect(output.stdout + output.stderr).not.toContain(secret);
    return { code, ...output };
  }
  const refused = await propose(runtime.denied, ['--issuer', 'Cloudflare']);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain('not_granted');
  const proposed = await propose(runtime.allowed, ['--issuer', 'Cloudflare', '--json']);
  expect(proposed.code, proposed.stderr).toBe(0);
  const report = JSON.parse(proposed.stdout);
  expect(report.confirmation_code).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
  expect([report.issuer, report.account, report.digits]).toEqual(['Cloudflare', 'ops@example.org', 6]);
  expect((await owner('')).logins.find(login => login.id === target.id).otp).toBe(false);

  let leaked = false;
  // VAULT_COLOR_SCHEME=dark takes the screenshots in the dark theme.
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 },
    ...(process.env.VAULT_COLOR_SCHEME ? { colorScheme: process.env.VAULT_COLOR_SCHEME } : {}) });
  await context.addInitScript(token => {
    localStorage.setItem('auth_token', token);
    window.EventSource = class extends EventTarget { close() {} };
  }, runtime.token);
  await context.route('**/*', async route => {
    const req = route.request(), { origin, pathname } = new URL(req.url());
    if (origin !== appOrigin) return route.abort();
    if (pathname.startsWith('/api/site-access/vault')) {
      const res = await fetch(runtime.address + pathname, {
        method: req.method(), headers: { authorization: req.headers().authorization, 'x-account-id': req.headers()['x-account-id'], 'content-type': 'application/json' },
        ...(req.postData() ? { body: req.postData() } : {}),
      });
      const text = await res.text();
      // The proposed key never reaches the owner's browser before approval; the list has only codes.
      if (pathname.includes('/otp-proposals') && SECRETS.some(secret => text.includes(secret))) leaked = true;
      return route.fulfill({ status: res.status, contentType: 'application/json', body: text });
    }
    if (pathname.startsWith('/api/')) {
      const data = { '/api/auth/me': runtime.profile, '/api/cli-catalog': { clis: cliCatalog() }, '/api/voice/config': { stt: {}, tts: {}, wake: {} } };
      return route.fulfill({ json: data[pathname] ?? (/(counts|unread|mentions)/.test(pathname) ? { count: 0, items: [], perRoom: {}, perTicket: {} } : []) });
    }
    if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: await readFile(join(directory, 'client/index.html')) });
    if (pathname.startsWith('/assets/') && /^[-\w.]+$/.test(basename(pathname))) return route.fulfill({
      contentType: pathname.endsWith('.css') ? 'text/css' : 'application/javascript', body: await readFile(join(directory, 'client/assets', basename(pathname))),
    });
    return route.fulfill({ status: 404 });
  });
  const shots = process.env.VAULT_SCREENSHOT_DIR;
  try {
    const page = await context.newPage();
    await page.goto(appOrigin + '/settings/password-manager');
    const panel = page.getByRole('region', { name: 'One-time code key to approve' });
    const card = panel.getByRole('listitem', { name: 'One-time code key for https://dash.cloudflare.test' });
    await expect(card).toBeVisible();
    await expect(card).toContainText('Proposed by an agent on Synthetic runtime');
    await expect(card).toContainText('Cloudflare · ops@example.org');
    // The same confirmation code the command printed, and the code the proposed key produces now.
    await expect(card.locator('code').first()).toHaveText(report.confirmation_code);
    const shown = await card.locator('code').nth(1).innerText();
    const codes = [-30_000, 0, 30_000].map(offset => totpCode({ secret: base32(FAKE_B), digits: 6, period: 30, algorithm: 'SHA1' }, Date.now() + offset).code);
    expect(codes).toContain(shown);
    await expect(card.getByText(/Changes in \d+ s\./)).toBeVisible();
    await expect(card.getByRole('note')).toHaveCount(0);

    // The whole page stays in order at both widths: nothing runs off the side, no control overlaps another.
    // The app shell switches to its phone layout from a media-query listener after the resize, so the
    // measurement repeats until that switch has rendered (CI measured the desktop shell at 390 px).
    for (const [name, width, height] of [['desktop-1280', 1280, 900], ['phone-390', 390, 844]]) {
      await page.setViewportSize({ width, height });
      await expect(card).toBeVisible();
      await expect.poll(() => page.evaluate(() => {
        const overflow = [...document.querySelectorAll('.personal-vault-card *')].filter(node => {
          const box = node.getBoundingClientRect();
          return box.width > 0 && (box.right > window.innerWidth + 1 || box.left < -1);
        }).length;
        // A closed <details> still gives the buttons inside it a box, where they would be if it were open.
        const buttons = [...document.querySelectorAll('.personal-vault-card button')].filter(node => node.checkVisibility())
          .map(node => node.getBoundingClientRect()).filter(box => box.width > 0);
        const overlapping = buttons.some((a, i) => buttons.some((b, j) => j > i && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1));
        // Saved logins and host passwords are tables on the wide card: every row's cells start under their
        // column heading. On the narrow card each row is a card that labels its own values.
        const tables = [...document.querySelectorAll('.personal-vault-table')].map(table => {
          const head = table.querySelector('.personal-vault-table-head');
          const wide = getComputedStyle(head).display !== 'none';
          const columns = wide ? [...head.children].map(cell => cell.getBoundingClientRect().left) : [];
          // A host without a password is one line, its name and a button, and has no columns.
          const rows = [...table.querySelectorAll('.personal-vault-login:not([data-empty])')];
          return { wide, rows: rows.length, empty: table.querySelectorAll('.personal-vault-login[data-empty]').length,
            aligned: rows.every(row => [...row.children].slice(0, columns.length).every((cell, i) => Math.abs(cell.getBoundingClientRect().left - columns[i]) <= 1)) };
        });
        const labelled = [...document.querySelectorAll('.personal-vault-field dt')].every(label => label.getBoundingClientRect().width > 1);
        return { overflow, overlapping, sideways: document.documentElement.scrollWidth > window.innerWidth + 1, tables, labelled };
      }), { message: name }).toEqual({ overflow: 0, overlapping: false, sideways: false, labelled: width < 1000,
        tables: [[4, 0], [1, 1]].map(([rows, empty]) => ({ wide: width > 1000, rows, empty, aligned: true })) });
      if (shots) {
        // The page scrolls inside the app shell, so a tall window shows all of it.
        await page.setViewportSize({ width, height: 2200 });
        await page.screenshot({ path: join(shots, `password-manager-${name}.png`) });
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 });

    // Approving saves the key through the owner's edit; the host keeps the login.
    await card.getByRole('button', { name: 'Approve and save key' }).click();
    await expect(page.getByRole('status')).toHaveText('Saved the one-time code key on https://dash.cloudflare.test. Its agent access is unchanged.');
    await expect(panel).toHaveCount(0);
    const row = page.getByRole('listitem').filter({ hasText: 'dash.cloudflare.test' });
    await expect(row.getByText('One-time codes set')).toBeVisible();
    await expect(row.locator('dl', { has: page.getByText('Agent access', { exact: true }) }).locator('dd')).toHaveText('Synthetic runtime');
    if (shots) await page.screenshot({ path: join(shots, 'password-manager-approved-1280.png'), fullPage: true });
    // Less frequent actions sit in the row's ⋯ menu.
    await row.getByRole('button', { name: 'More actions for dash.cloudflare.test' }).click();
    await page.getByRole('menuitem', { name: 'Login activity' }).click();
    await expect(row.getByText('You changed one-time code · from a key an agent on Synthetic runtime proposed · agent access kept')).toBeVisible();
    await expect(row.getByText('You approved the one-time code key an agent on Synthetic runtime proposed')).toBeVisible();
    await expect(row.getByText('An agent proposed a one-time code key for you to approve')).toBeVisible();
    if (shots) await page.screenshot({ path: join(shots, 'password-manager-activity-1280.png'), fullPage: true });

    // The agent now gets codes from the approved key, the way it gets any login's codes.
    const agent = async (path, body) => (await fetch(runtime.address + '/api/agent-manager/vault/' + path,
      { method: 'POST', headers: { 'x-agent-key': runtime.allowed.key, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    const issued = await agent('logins', { logins: [target.id] });
    const { code } = await agent('otp', { token: issued.token, login: target.id });
    expect([-30_000, 0, 30_000].map(offset => totpCode({ secret: base32(FAKE_B), digits: 6, period: 30, algorithm: 'SHA1' }, Date.now() + offset).code)).toContain(code);

    // A second proposal would replace that key: the screen says so, and declining keeps it.
    const again = await propose(runtime.allowed, ['--issuer', 'Example', '--json']);
    expect(again.code, again.stderr).toBe(0);
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    const second = panel.getByRole('listitem', { name: 'One-time code key for https://dash.cloudflare.test' });
    await expect(second.locator('code').first()).toHaveText(JSON.parse(again.stdout).confirmation_code);
    await expect(second.getByRole('note')).toHaveText('This login already has one-time codes. Approving replaces its key.');
    if (shots) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: join(shots, 'password-manager-replace-390.png'), fullPage: true });
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    await second.getByRole('button', { name: 'Decline proposal' }).click();
    await expect(panel).toHaveCount(0);
    const still = await agent('otp', { token: issued.token, login: target.id });
    expect([-30_000, 0, 30_000].map(offset => totpCode({ secret: base32(FAKE_B), digits: 6, period: 30, algorithm: 'SHA1' }, Date.now() + offset).code)).toContain(still.code);

    // The ⋯ menu holds a login's less frequent actions; one with a browser profile also opens its sign-in window.
    await row.getByRole('button', { name: 'More actions for dash.cloudflare.test' }).click();
    await expect(page.getByRole('menuitem')).toHaveText([/Login activity$/, /Remove$/]);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'More actions for dash.cloudflare.test' })).toBeFocused();
    const google = page.getByRole('listitem').filter({ hasText: 'accounts.google.test' });
    await google.getByRole('button', { name: 'More actions for accounts.google.test' }).click();
    await expect(page.getByRole('menuitem')).toHaveText([/Open sign-in window$/, /Login activity$/, /Remove$/]);
    await page.getByRole('menuitem', { name: 'Remove' }).click();
    await expect(google.getByText('Remove this saved login?')).toBeVisible();
    await google.getByRole('button', { name: 'Cancel' }).click();
    await expect(google.getByText('Remove this saved login?')).toHaveCount(0);
    expect((await owner('')).logins).toHaveLength(entries.length + 1); // with the host password
    expect(leaked).toBe(false);
  } finally {
    await context.close();
  }
});
