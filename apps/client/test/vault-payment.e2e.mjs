// An agent asks to pay with a saved card, and only the owner's answer on the password manager
// screen releases the card's numbers, once. Real pieces end to end: the owner saves the card in a
// real Chromium, the manager's `vault-pay` and `with-logins` commands ask and use it, and the
// server routes decide. The page is also checked at desktop and phone widths. The card and the
// account are test numbers their networks publish; no such card exists.
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { runVaultPay } from '../../agent-manager/src/lib/vault-pay.ts';
import { runWithLogins } from '../../agent-manager/src/lib/with-logins.ts';
import { cliCatalog } from '../src/cli/catalog.ts';
import { startSiteRuntime } from './helpers/site-access-runtime.mjs';

const appOrigin = 'https://awb.test';
const CARD = '4242424242424242', CVC = '737', ACCOUNT = 'DE89370400440532013000', PASSWORD = 'fake-pay-password-5';
// Writes what a payment program would read, and nothing else, where the test can look.
const PROGRAM = 'require("node:fs").writeFileSync(process.env.FIXTURE_OUT, JSON.stringify(Object.fromEntries('
  + 'Object.entries(process.env).filter(([name]) => /^(PERSONAL_VAULT_|AWB_VAULT_PAYMENT$)/.test(name)))))';

let directory, runtime;
// Unmatched browser traffic cannot reach the Internet even if the route interceptor fails.
test.use({ serviceWorkers: 'block', launchOptions: {
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  args: ['--proxy-server=http://127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'],
} });
test.setTimeout(180_000);
test.beforeAll(async () => {
  test.setTimeout(180_000);
  directory = await mkdtemp(join(tmpdir(), 'awb-vault-payment-'));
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

test('the owner saves a card, and an agent pays with it only after the owner approves that payment', async ({ browser }) => {
  const scope = { authorization: 'Bearer ' + runtime.token, 'x-account-id': runtime.profile.accounts[0].id, 'content-type': 'application/json' };
  const owner = async (path, body) => (await fetch(runtime.address + '/api/site-access/vault' + path,
    { method: body === undefined ? 'GET' : 'POST', headers: scope, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json();
  const agentEnv = identity => ({ AWB_URL: runtime.address, AWB_API_KEY: identity.key, AWB_SESSION_ID: 'session-fixture', AWB_SESSION_CLI: 'claude' });
  /** `awb-agent-manager vault-pay …` as an agent on that host runs it. */
  async function pay(identity, args) {
    const output = { stdout: '', stderr: '' };
    const code = await runVaultPay(args, { env: agentEnv(identity), stdout: text => { output.stdout += text; }, stderr: line => { output.stderr += line + '\n'; } });
    for (const secret of [CARD, ACCOUNT, PASSWORD]) expect(output.stdout + output.stderr).not.toContain(secret);
    return { code, ...output };
  }
  /** `awb-agent-manager with-logins --login … [--payment …] -- <program>`: what the program received, or why it did not run. */
  async function use(identity, login, payment) {
    const out = join(directory, 'program-' + randomUUID() + '.json');
    let stderr = '';
    const code = await runWithLogins(['--login', login, ...(payment ? ['--payment', payment] : []), '--', process.execPath, '-e', PROGRAM],
      { env: { ...agentEnv(identity), PATH: process.env.PATH, FIXTURE_OUT: out }, stderr: line => { stderr += line + '\n'; } });
    return { code, stderr, env: code === 0 ? JSON.parse(await readFile(out, 'utf8')) : null };
  }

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
      // The number leaves the owner's browser once, when it is saved.
      if (req.postData()?.includes(CARD) && pathname !== '/api/site-access/vault/logins') leaked = true;
      const res = await fetch(runtime.address + pathname, {
        method: req.method(), headers: { authorization: req.headers().authorization, 'x-account-id': req.headers()['x-account-id'], 'content-type': 'application/json' },
        ...(req.postData() ? { body: req.postData() } : {}),
      });
      const text = await res.text();
      // No list brings it back: neither the saved cards, nor the payments, nor the activity. (Nothing
      // is opened for editing here, so no answer carries a secret field at all.)
      if ([CARD, ACCOUNT, PASSWORD].some(secret => text.includes(secret)) || /"(number|cvc|pin|password)"\s*:/.test(text)) leaked = true;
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
    // The owner's other saved things, as on a real page: logins of several kinds, a bank account, one
    // host's admin password, and a payment account marked "ask me before each use".
    await owner('/logins', { entries: [
      { id: randomUUID(), kind: 'website', origin: 'https://dash.cloudflare.test', username: 'ops@example.org', password: 'fake-password-1' },
      { id: randomUUID(), kind: 'vpn', name: 'Office VPN with a long descriptive name', address: 'vpn.office.example.test', username: 'jane.doe', password: 'fake-password-2' },
      { id: randomUUID(), kind: 'federated', origin: 'https://shop.example.test', provider: 'google', account: 'jane@gmail.example', profile: 'google-jane' },
      { id: randomUUID(), kind: 'website', origin: 'https://pay.example.test', username: 'jane@example.org', password: PASSWORD, ask: true },
      { id: randomUUID(), kind: 'bank', name: 'Household account', bank: 'Example Bank', holder: 'Jane Doe', number: ACCOUNT },
    ] });
    await owner('/logins', { entries: [{ id: runtime.allowed.id, kind: 'host', username: 'ops', password: 'fake-password-4' }], hostIds: [runtime.allowed.id] });
    for (const login of (await owner('')).logins.filter(row => row.kind !== 'host')) {
      await owner('/logins/' + login.id + '/host', { revision: login.revision, hostIds: [runtime.allowed.id] });
    }

    const page = await context.newPage();
    await page.goto(appOrigin + '/settings/password-manager');
    const methods = page.getByRole('region', { name: 'Cards and bank accounts' });
    await methods.getByRole('button', { name: 'Add card or account' }).click();
    await methods.getByLabel('Name', { exact: true }).fill('Travel card');
    await methods.getByLabel('Card number', { exact: true }).fill('4242 4242 4242 4242');
    await methods.getByLabel('Expiry date (MM/YY)', { exact: true }).fill('04/31');
    await methods.getByLabel('Security code (optional)', { exact: true }).fill(CVC);
    await methods.getByLabel('Name on the card (optional)', { exact: true }).fill('JANE DOE');
    await methods.getByText('Billing address (optional)', { exact: true }).click();
    await methods.getByLabel('Postal code', { exact: true }).fill('04524');
    await methods.getByLabel('Country', { exact: true }).fill('KR');
    if (shots) await page.screenshot({ path: join(shots, 'vault-card-form-1280.png'), fullPage: true });
    await methods.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(methods.getByRole('status')).toHaveText('Saved. Choose Agent access to let agents on a host ask to pay with it.');
    const row = methods.getByRole('listitem').filter({ hasText: 'Travel card' });
    const access = row.locator('dl', { has: page.getByText('Agent access', { exact: true }) }).locator('dd');
    await expect(row.getByText('Visa', { exact: true })).toBeVisible();
    await expect(row.locator('dl', { has: page.getByText('Number', { exact: true }) }).locator('dd')).toContainText('4242');
    await expect(row.getByText('Expires 04/31')).toBeVisible();
    await expect(row.getByText('Security code saved')).toBeVisible();
    await expect(access).toHaveText('Owner only');
    const card = (await owner('')).logins.find(login => login.kind === 'card');
    expect(card).toMatchObject({ name: 'Travel card', last4: '4242', brand: 'visa', hasCvc: true, hostIds: [] });
    const request = ['request', '--login', card.id, '--amount', '12.99', '--currency', 'usd', '--merchant', 'Example Books'];

    // A card of the owner only: no agent can even ask.
    const early = await pay(runtime.allowed, request);
    expect(early.code).toBe(1);
    expect(early.stderr).toContain('may not use that card');
    await row.getByRole('button', { name: 'Agent access', exact: true }).click();
    await row.getByRole('group', { name: 'Let agents on these Runtime Hosts ask to use it' }).getByLabel('Synthetic runtime', { exact: true }).check();
    await row.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(access).toHaveText('Synthetic runtime (asks each time)');
    // The agent learns which card it is and how to ask, never the number.
    const offered = (await runtime.allowedLogins()).find(login => login.id === card.id);
    expect(offered).toMatchObject({ kind: 'card', name: 'Travel card', brand: 'visa', last4: '4242', approval: 'each_use' });
    expect(JSON.stringify(await runtime.allowedLogins())).not.toContain(CARD);
    expect((await runtime.deniedLogins()).some(login => login.id === card.id)).toBe(false);

    // The grant releases nothing: an agent on that host asks, and a sibling host cannot.
    expect((await use(runtime.allowed, card.id)).stderr).toContain('its owner approves each use');
    expect((await pay(runtime.denied, request)).stderr).toContain('may not use that card');
    const asked = await pay(runtime.allowed, [...request, '--purpose', 'A paperback', '--url', 'https://shop.example.test/checkout', '--json']);
    expect(asked.code, asked.stderr).toBe(0);
    const payment = JSON.parse(asked.stdout);
    expect(payment).toMatchObject({ status: 'pending', login: card.id, amount: '12.99', currency: 'USD', merchant: 'Example Books' });
    const unapproved = await use(runtime.allowed, card.id, payment.request);
    expect([unapproved.code, unapproved.env]).toEqual([1, null]);
    expect(unapproved.stderr).toContain('the owner has not approved that payment yet');

    // The owner sees what is asked, by whom and with which card.
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Payments to approve' });
    const item = panel.getByRole('listitem', { name: 'Payment of $12.99 to Example Books' });
    await expect(item).toContainText('With Travel card · Visa •••• 4242');
    await expect(item).toContainText('Asked by an agent on Synthetic runtime');
    await expect(item).toContainText('For: A paperback');
    await expect(item).toContainText('Checkout page: https://shop.example.test/checkout');

    // The whole page stays in order at both widths: nothing runs off the side, no control overlaps another.
    // The app shell switches to its phone layout from a media-query listener after the resize, so the
    // measurement repeats until that switch has rendered.
    for (const [name, width, height] of [['desktop-1280', 1280, 900], ['phone-390', 390, 844]]) {
      await page.setViewportSize({ width, height });
      await expect(item).toBeVisible();
      await expect.poll(() => page.evaluate(() => {
        const overflow = [...document.querySelectorAll('.personal-vault-card *')].filter(node => {
          const box = node.getBoundingClientRect();
          return box.width > 0 && (box.right > window.innerWidth + 1 || box.left < -1);
        }).length;
        // A closed <details> still gives the buttons inside it a box, where they would be if it were open.
        const buttons = [...document.querySelectorAll('.personal-vault-card button')].filter(node => node.checkVisibility())
          .map(node => node.getBoundingClientRect()).filter(box => box.width > 0);
        const overlapping = buttons.some((a, i) => buttons.some((b, j) => j > i && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1));
        // Logins, cards and host passwords are tables on the wide card: every row's cells start under their
        // column heading. On the narrow card each row is a card that labels its own values.
        const tables = [...document.querySelectorAll('.personal-vault-table')].map(table => {
          const head = table.querySelector('.personal-vault-table-head');
          const wide = getComputedStyle(head).display !== 'none';
          const columns = wide ? [...head.children].map(cell => cell.getBoundingClientRect().left) : [];
          const rows = [...table.querySelectorAll('.personal-vault-login:not([data-empty])')];
          return { wide, rows: rows.length, empty: table.querySelectorAll('.personal-vault-login[data-empty]').length,
            aligned: rows.every(line => [...line.children].slice(0, columns.length).every((cell, i) => Math.abs(cell.getBoundingClientRect().left - columns[i]) <= 1)) };
        });
        const labelled = [...document.querySelectorAll('.personal-vault-field dt')].every(label => label.getBoundingClientRect().width > 1);
        return { overflow, overlapping, sideways: document.documentElement.scrollWidth > window.innerWidth + 1, tables, labelled };
      }), { message: name }).toEqual({ overflow: 0, overlapping: false, sideways: false, labelled: width < 1000,
        // Four logins, the card and the bank account, and one of the two hosts with a saved password.
        tables: [[4, 0], [2, 0], [1, 1]].map(([rows, empty]) => ({ wide: width > 1000, rows, empty, aligned: true })) });
      if (shots) {
        // The page scrolls inside the app shell, so a tall window shows all of it.
        await page.setViewportSize({ width, height: 2600 });
        await page.screenshot({ path: join(shots, `vault-payment-${name}.png`) });
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 });

    // One approval, for the host that asked: the program gets the numbers once.
    await item.getByRole('button', { name: 'Approve payment' }).click();
    await expect(panel.getByRole('status')).toHaveText('Approved. The agent can use it once, within 15 minutes.');
    await expect(item.getByRole('button', { name: 'Take back approval' })).toBeVisible();
    await expect(item.getByRole('button', { name: 'Approve payment' })).toHaveCount(0);
    if (shots) await page.screenshot({ path: join(shots, 'vault-payment-approved-1280.png'), fullPage: true });
    expect((await use(runtime.denied, card.id, payment.request)).env).toBeNull();
    const used = await use(runtime.allowed, card.id, payment.request);
    expect(used.code, used.stderr).toBe(0);
    const name = 'PERSONAL_VAULT_' + card.id.replace(/-/g, '').toUpperCase() + '_';
    expect(used.env).toEqual({ [name + 'CARD_NUMBER']: CARD, [name + 'CARD_EXP_MONTH']: '04', [name + 'CARD_EXP_YEAR']: '2031', [name + 'CARD_CVC']: CVC,
      [name + 'CARD_HOLDER']: 'JANE DOE', [name + 'BILLING_POSTAL']: '04524', [name + 'BILLING_COUNTRY']: 'KR', AWB_VAULT_PAYMENT: payment.request });
    const twice = await use(runtime.allowed, card.id, payment.request);
    expect([twice.code, twice.env]).toEqual([1, null]);
    expect(twice.stderr).toContain('that approval was already used');

    // Until the agent says what came of it, the owner can record it from the statement.
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(item.getByRole('note')).toContainText('It has not reported the result yet.');
    await expect(item.getByRole('button', { name: 'Mark not paid' })).toBeVisible();
    if (shots) await page.screenshot({ path: join(shots, 'vault-payment-issued-1280.png'), fullPage: true });
    const reported = await pay(runtime.allowed, ['result', '--request', payment.request, '--outcome', 'paid', '--reference', 'ORDER-1001']);
    expect(reported.code, reported.stderr).toBe(0);
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(panel).toHaveCount(0);
    await methods.getByRole('button', { name: 'Payment history' }).click();
    const ended = methods.getByRole('region', { name: 'Payment history' }).getByRole('listitem');
    await expect(ended).toHaveCount(1);
    await expect(ended).toContainText('$12.99 · Example Books');
    await expect(ended).toContainText('Paid');
    await expect(ended).toContainText('Reference ORDER-1001');
    await expect(ended).toContainText('reported by the agent');
    if (shots) await page.screenshot({ path: join(shots, 'vault-payment-history-1280.png'), fullPage: true });
    await methods.getByRole('button', { name: 'Payment history' }).click();

    // The card's activity tells the whole story, without a number in it.
    await row.getByRole('button', { name: 'More actions for Travel card' }).click();
    await page.getByRole('menuitem', { name: 'Login activity' }).click();
    for (const line of ['You saved this card or account', 'You let agents on Synthetic runtime ask to pay with it', 'An agent asked you to approve a payment',
      'You approved the payment an agent on Synthetic runtime asked for', 'Issued number, expiry date, security code, holder name, billing address to an agent',
      'Released nothing to an agent: the approval was already used', 'The agent reported the payment as paid']) {
      await expect(row.getByText(line, { exact: true }).first()).toBeVisible();
    }
    if (shots) await page.screenshot({ path: join(shots, 'vault-payment-activity-1280.png'), fullPage: true });
    await row.getByRole('button', { name: 'Close' }).click();

    // A payment account marked "ask me before each use" follows the same rule; declining releases nothing.
    const paypal = (await owner('')).logins.find(login => login.origin === 'https://pay.example.test');
    const site = page.getByRole('list', { name: 'Saved logins' }).getByRole('listitem').filter({ hasText: 'pay.example.test' });
    await expect(site.getByText('You approve each use')).toBeVisible();
    expect((await use(runtime.allowed, paypal.id)).stderr).toContain('its owner approves each use');
    const second = await pay(runtime.allowed, ['request', '--login', paypal.id, '--amount', '15000', '--currency', 'KRW', '--merchant', 'Example Pay', '--json']);
    expect(second.code, second.stderr).toBe(0);
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    const other = panel.getByRole('listitem', { name: 'Payment of ₩15,000 to Example Pay' });
    await expect(other).toContainText('With https://pay.example.test');
    if (shots) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: join(shots, 'vault-payment-login-390.png'), fullPage: true });
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    await other.getByRole('button', { name: 'Decline', exact: true }).click();
    await expect(panel).toHaveCount(0);
    const answer = await pay(runtime.allowed, ['status', '--request', JSON.parse(second.stdout).request, '--json']);
    expect(JSON.parse(answer.stdout).status).toBe('declined');
    const refused = await use(runtime.allowed, paypal.id, JSON.parse(second.stdout).request);
    expect([refused.code, refused.env]).toEqual([1, null]);
    expect(refused.stderr).toContain('the owner declined that payment');
    expect(leaked).toBe(false);
  } finally {
    await context.close();
  }
});
