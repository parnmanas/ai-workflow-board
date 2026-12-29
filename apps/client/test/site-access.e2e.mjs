import { chromium, expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { AgentSessionRunner } from '../../agent-manager/src/lib/agent-session-runner.ts';
import { AgentSessionStore } from '../../agent-manager/src/lib/agent-session-store.ts';
import { makeLegacyVault } from './helpers/legacy-vault.mjs';
import { startLoginSite } from './helpers/login-site.mjs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { cliCatalog } from '../src/cli/catalog.ts';
import { startSiteRuntime } from './helpers/site-access-runtime.mjs';

const appOrigin = 'https://awb.test';
let directory, runtime;

// Unmatched browser traffic cannot reach the Internet even if the route
// interceptor fails. Only the Node test fixture talks to its loopback app.
test.use({ serviceWorkers: 'block', launchOptions: {
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  args: ['--proxy-server=http://127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'],
} });
test.setTimeout(180_000);
test.beforeAll(async () => {
  test.setTimeout(180_000);
  directory = await mkdtemp(join(tmpdir(), 'awb-site-browser-'));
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

async function runAgent(identity, origin, names, loginId) {
  const cwd = join(directory, identity.id);
  await mkdir(cwd, { recursive: true });
  const outcome = join(cwd, 'outcome');
  const agent = fileURLToPath(new URL('./helpers/login-agent.mjs', import.meta.url));
  const runner = new AgentSessionRunner({ url: runtime.address, apiKey: identity.key }, {
    getManagerId: () => identity.id, sessionHomesDir: join(cwd, 'homes'),
    store: new AgentSessionStore({ indexPath: join(cwd, 'index.json'), claudeHome: cwd, codexHome: cwd }),
    commandResolver: async () => ({ command: process.execPath, args: [agent] }),
    mcpServers: () => [], idleMinutes: 0, requestTimeoutMs: 45_000,
    baseEnv: {
      PATH: process.env.PATH, HOME: cwd, TMPDIR: directory,
      // The isolated agent home has no Playwright browser cache.
      CHROME_PATH: process.env.CHROME_PATH || chromium.executablePath(),
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
      FIXTURE_SITE: origin, FIXTURE_RESULT: outcome, FIXTURE_USERNAME_NAME: names.username, FIXTURE_PASSWORD_NAME: names.password,
      FIXTURE_LOGIN_ID: loginId,
      // Even a parent carrying old values must not give them to an ungranted Host.
      [names.username]: 'stale', [names.password]: 'stale',
    },
  });
  try {
    await runner.handle({ manager_id: identity.id, account_id: runtime.profile.accounts[0].id, op: 'open',
      request_id: randomUUID(), cli: 'claude', session_id: null, cwd,
      driver_user_id: runtime.profile.id, issued_at: new Date().toISOString() });
    return await readFile(outcome, 'utf8');
  } finally { await runner.stopAll('fixture-complete'); }
}

// A new browser of the owner. `inspect` sees every request before it leaves the page.
async function newDevice(browser, inspect) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.addInitScript(token => {
    localStorage.setItem('auth_token', token);
    window.EventSource = class extends EventTarget { close() {} };
  }, runtime.token);
  await context.route('**/*', async route => {
    const req = route.request(), { origin, pathname } = new URL(req.url());
    inspect(req, origin, pathname);
    if (origin !== appOrigin) return route.abort();
    if (pathname.startsWith('/api/site-access/vault')) {
      const res = await fetch(runtime.address + pathname, {
        method: req.method(), headers: { authorization: req.headers().authorization, 'x-account-id': req.headers()['x-account-id'], 'content-type': 'application/json' },
        ...(req.postData() ? { body: req.postData() } : {}),
      });
      return route.fulfill({ status: res.status, json: await res.json() });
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
  return context;
}

test('after the owner browser exits a new granted agent signs in and a sibling host receives no credentials', async ({ browser }) => {
  const localPhrase = randomUUID();
  const login = 'synthetic central login';
  const secret = randomUUID();
  const site = await startLoginSite(directory, login, secret);
  let leaked = false;
  const inspect = (req, origin, pathname) => {
    if (req.postData()?.includes(localPhrase)) leaked = true;
    if (req.postData()?.includes(secret) && (origin !== appOrigin || pathname !== '/api/site-access/vault/logins')) leaked = true;
  };
  const first = await newDevice(browser, inspect), second = await newDevice(browser, inspect);
  try {
    const page = await first.newPage();
    await page.goto(appOrigin + '/settings/password-manager');
    await page.getByRole('button', { name: 'Add login' }).click();
    await page.getByLabel('Website domain').fill(site.origin);
    await page.getByLabel('Username', { exact: true }).fill(login);
    await page.getByLabel('Password', { exact: true }).fill(secret);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText(login, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('awb.personalVault.')))).toEqual([]);
    expect(await runtime.allowedLogins()).toEqual([]);
    const remote = await second.newPage();
    await remote.goto(appOrigin + '/settings/password-manager');
    const row = remote.getByRole('listitem').filter({ hasText: login });
    // The row's Agent access value: the column in the table layout, a labelled line on a card.
    const agentAccess = row.locator('dl', { has: remote.getByText('Agent access', { exact: true }) }).locator('dd');
    await row.getByRole('button', { name: 'Edit', exact: true }).click();
    expect(await remote.getByLabel('Password', { exact: true }).inputValue() === secret).toBe(true);
    await remote.getByRole('button', { name: 'Cancel' }).click();
    await row.getByRole('button', { name: 'Agent access', exact: true }).click();
    const hosts = row.getByRole('group', { name: 'Allow agents on these Runtime Hosts' });
    await expect(hosts.getByRole('checkbox')).toHaveCount(2);
    await hosts.getByLabel('Synthetic runtime', { exact: true }).check();
    await expect(hosts.getByLabel('Sibling runtime', { exact: true })).not.toBeChecked();
    await row.getByRole('button', { name: 'Save' }).click();
    await expect(agentAccess).toHaveText('Synthetic runtime');
    // A second host can be added and later removed without touching the first.
    await row.getByRole('button', { name: 'Agent access', exact: true }).click();
    await hosts.getByLabel('Sibling runtime', { exact: true }).check();
    await row.getByRole('button', { name: 'Save' }).click();
    await expect(agentAccess).toHaveText('Sibling runtime, Synthetic runtime');
    expect(await runtime.deniedLogins()).toHaveLength(1);
    await row.getByRole('button', { name: 'Agent access', exact: true }).click();
    await expect(hosts.getByLabel('Synthetic runtime', { exact: true })).toBeChecked();
    await hosts.getByLabel('Sibling runtime', { exact: true }).uncheck();
    await row.getByRole('button', { name: 'Save' }).click();
    await expect(agentAccess).toHaveText('Synthetic runtime');
    expect(await runtime.deniedLogins()).toEqual([]);
    await second.close();

    const scope = { userId: runtime.profile.id, accountId: runtime.profile.accounts[0].id };
    const previous = makeLegacyVault(appOrigin, scope, localPhrase, [{
      id: randomUUID(), origin: 'https://legacy.example.test', username: '', password: randomUUID(),
    }]);
    await page.evaluate(({ storageKey, backup }) => localStorage.setItem(storageKey, backup), previous);
    const vaultRoute = '**/api/site-access/vault';
    await page.route(vaultRoute, route => route.fulfill({ status: 503, json: {} }));
    await page.goto(appOrigin + '/settings/agent-site-access?view=logins');
    await expect(page).toHaveURL(appOrigin + '/settings/password-manager');
    await page.getByText('Import from a browser vault or encrypted backup', { exact: true }).click();
    const downloading = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download encrypted backup' }).click();
    const download = await downloading;
    expect(await readFile(await download.path(), 'utf8') === previous.backup).toBe(true);
    await expect(page.getByRole('alert')).toContainText('Could not load the AWB vault.');
    await page.unroute(vaultRoute);
    await page.getByRole('button', { name: 'Refresh' }).click();
    for (const [added, skipped] of [[1, 0], [0, 1]]) {
      await page.getByLabel('Vault passphrase', { exact: true }).fill(localPhrase);
      await page.getByRole('button', { name: 'Import logins into AWB' }).click();
      await expect(page.getByRole('status')).toHaveText('Imported ' + added + ' logins. Already saved: ' + skipped + '.');
    }
    // The list names a site by its host; every saved site is HTTPS.
    await expect(page.getByText('legacy.example.test', { exact: true })).toBeVisible();
    expect(await page.evaluate(({ storageKey, backup }) => localStorage.getItem(storageKey) === backup, previous)).toBe(true);
    await first.close();
    await browser.close();
    expect(browser.isConnected()).toBe(false);

    const granted = await runtime.allowedLogins();
    expect(granted).toHaveLength(1);
    expect(granted[0].target).toBe(site.origin);
    expect(granted[0].env.password).toMatch(/^PERSONAL_VAULT_[A-F0-9]{32}_PASSWORD$/);
    expect(JSON.stringify(granted).includes(secret)).toBe(false);
    expect(await runtime.deniedLogins()).toEqual([]);
    for (const oldMode of ['list', 'request', 'poll']) expect(await runtime.allowedLogins(oldMode)).toBeNull();
    expect(await runAgent(runtime.allowed, site.origin, granted[0].env, granted[0].id)).toBe('authenticated');
    expect(await runAgent(runtime.denied, site.origin, granted[0].env, granted[0].id)).toBe('no-credentials');
    expect(site.submissions()).toBe(1);
    expect(leaked).toBe(false);
  } finally {
    await first.close(); await second.close(); await site.close();
  }
});

test('the owner saves a host’s sudo password and its agents learn of it without the value', async ({ playwright }) => {
  const secret = 'sudo ' + randomUUID();
  let leaked = false;
  // The test above closes the shared browser.
  const browser = await playwright.chromium.launch({ args: ['--proxy-server=http://127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND'],
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const device = await newDevice(browser, (req, origin, pathname) => {
      if (req.postData()?.includes(secret) && (origin !== appOrigin || pathname !== '/api/site-access/vault/logins')) leaked = true;
    });
    const page = await device.newPage();
    await page.goto(appOrigin + '/settings/password-manager');
    const hosts = page.getByRole('list', { name: 'Host admin passwords (sudo)' });
    await expect(hosts.getByRole('listitem')).toHaveCount(2);
    const row = hosts.getByRole('listitem').filter({ has: page.getByText('Synthetic runtime', { exact: true }) }).first();
    await page.getByRole('button', { name: 'Add password for Synthetic runtime' }).click();
    await expect(row.getByLabel('Let agents on this host run root commands without asking')).toBeChecked();
    await row.getByLabel('Password', { exact: true }).fill(secret);
    await row.getByRole('button', { name: 'Save', exact: true }).click();
    // Saved at once; no manager is connected here to try it.
    await expect(row.getByRole('alert')).toHaveText('Agent Manager on Synthetic runtime is not connected, so the saved password was not checked.');
    await expect(row.locator('dl', { hasText: 'Agent access' }).locator('dd')).toHaveText('Synthetic runtime');
    const offered = (await runtime.allowedLogins()).find(login => login.kind === 'host');
    expect(offered).toMatchObject({ name: 'Synthetic runtime', this_host: true });
    expect(offered.use).toContain('request_privileged_command');
    expect(JSON.stringify(offered).includes(secret)).toBe(false);
    expect((await runtime.deniedLogins()).some(login => login.kind === 'host')).toBe(false);
    // Owner only again: its agents no longer see it.
    await row.getByRole('button', { name: 'Agent access', exact: true }).click();
    await row.getByRole('group', { name: 'Allow agents on these Runtime Hosts' }).getByLabel('Synthetic runtime', { exact: true }).uncheck();
    await row.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(row.locator('dl', { hasText: 'Agent access' }).locator('dd')).toHaveText('Owner only');
    expect((await runtime.allowedLogins()).some(login => login.kind === 'host')).toBe(false);
    expect(leaked).toBe(false);
  } finally { await browser.close(); }
});
