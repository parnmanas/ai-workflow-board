import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { agentCredentialEnvFor } from '../../agent-manager/src/lib/agent-env-credentials.ts';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { cliCatalog } from '../src/cli/catalog.ts';
import { startSiteRuntime } from './helpers/site-access-runtime.mjs';
import { createTypingKey, openSealedLogin } from '../../agent-manager/src/lib/host-mcp/vault-typing.ts';

const appOrigin = 'https://awb.test';
const github = 'https://api.github.com';
const login = 'fixture-person';
const repoOwner = 'fixture-org';
const repo = 'fixture-repository';
const token = 'github_pat_' + 'x'.repeat(82);
const phrase = 'synthetic vault passphrase only';
let directory, runtime;

// Unmatched browser traffic cannot reach the Internet even if the route
// interceptor fails. Only the Node test fixture talks to its loopback app.
test.use({ serviceWorkers: 'block', launchOptions: {
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  args: ['--proxy-server=http://127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'],
} });
test.setTimeout(180_000);
test.beforeAll(async () => {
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

test('owner activates, grants, approves, revokes and sees bounded MCP results through the production provider worker', async ({ page, context }) => {
  page.setDefaultTimeout(12_000);
  const providerRequests = [], siteRequests = [], redirectedTo = [], workerScripts = [], errors = [];
  let redirect = false, providerLogin = login, leaked = false;
  page.on('pageerror', error => errors.push(error.name));
  await page.addInitScript(token => {
    localStorage.setItem('auth_token', token);
    window.EventSource = class extends EventTarget { close() {} };
  }, runtime.token);
  await context.route('**/*', async route => {
    const req = route.request();
    const { origin, pathname } = new URL(req.url());
    const payload = req.postData() || '';
    const packet = [payload, req.url(), JSON.stringify(req.headers())];
    if (origin !== github && [phrase, token, login].some(value => packet.some(part => part.includes(value)))) leaked = true;
    // A login approved for typing on a host leaves this page only as ciphertext.
    if (['synthetic-vpn-password', 'synthetic.vpn.user'].some(value => packet.some(part => part.includes(value)))) leaked = true;
    if (origin !== appOrigin && packet.some(part => part.includes(runtime.token))) leaked = true;
    if (packet.some(part => part.includes(runtime.password)) && (origin !== appOrigin || pathname !== '/api/site-access/activate')) leaked = true;
    if (origin === github) {
      const cors = { 'access-control-allow-origin': appOrigin, 'access-control-allow-methods': 'GET,PUT,OPTIONS',
        'access-control-allow-headers': 'Accept,Authorization,X-GitHub-Api-Version' };
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      providerRequests.push([req.method(), pathname]);
      if ((await req.allHeaders()).authorization !== 'Bearer ' + token) return route.fulfill({ status: 401, headers: cors });
      if (pathname === '/user' && req.method() === 'GET') return route.fulfill({ headers: cors, json: { login: providerLogin } });
      if (redirect) return route.fulfill({ status: 307, headers: { ...cors, location: 'https://other.invalid/untrusted' } });
      if (pathname === '/repos/' + repoOwner + '/' + repo && req.method() === 'GET') return route.fulfill({ headers: cors,
        json: { full_name: repoOwner+'/'+repo, stargazers_count: 9, private: true, archived: false, description: 'untrusted text', temp_clone_token: 'synthetic hidden material' } });
      if (pathname === '/user/starred/' + repoOwner + '/' + repo && req.method() === 'PUT') return route.fulfill({ status: 204, headers: cors });
      return route.fulfill({ status: 404, headers: cors });
    }
    if (origin !== appOrigin) {
      if (origin === 'https://other.invalid') redirectedTo.push(pathname);
      return route.abort();
    }
    if (pathname.startsWith('/api/')) {
      if (pathname.startsWith('/api/site-access')) {
        siteRequests.push(pathname);
        const res = await fetch(runtime.address + pathname, { method: req.method(), redirect: 'error', headers: {
          authorization: req.headers().authorization || '', 'x-account-id': req.headers()['x-account-id'] || '', 'content-type': 'application/json',
        }, ...(payload ? { body: payload } : {}) });
        return route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() });
      }
      const result = {
        '/api/auth/me': runtime.profile, '/api/cli-catalog': { clis: cliCatalog() },
        '/api/voice/config': { stt: {}, tts: {}, wake: {} }, '/api/voice/operators': { operators: [] },
      }[pathname] ?? (/(counts|unread|mentions)/.test(pathname) ? { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} } : []);
      return route.fulfill({ json: result });
    }
    const worker = runtime.isSiteProviderWorker(pathname);
    if (worker) workerScripts.push(pathname);
    const headers = { 'content-security-policy': worker ? runtime.workerCsp : runtime.pageCsp };
    if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', headers, body: await readFile(join(directory, 'client/index.html')) });
    if (pathname.startsWith('/assets/') && /^[-\w.]+$/.test(basename(pathname))) {
      return route.fulfill({ contentType: pathname.endsWith('.css') ? 'text/css' : 'application/javascript', headers,
        body: await readFile(join(directory, 'client/assets', basename(pathname))) });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto(appOrigin + '/settings');
  await page.getByTestId('app-sidebar').getByRole('button', { name: 'Personal password manager' }).click();
  await expect(page).toHaveURL(appOrigin + '/settings/password-manager');
  const canPageCallProvider = await page.evaluate(async () => {
    try { await fetch('https://api.github.com/fixture-policy-probe'); return true; }
    catch { return false; }
  });
  expect(canPageCallProvider).toBe(false);
  expect(providerRequests).toEqual([]);
  await expect(page.getByRole('heading', { name: 'AWB account vault' })).toBeVisible();
  await page.goto(appOrigin + '/settings/agent-site-access?view=logins');
  await page.getByRole('button', { name: 'Set up local vault' }).click();
  await page.getByLabel('Vault passphrase', { exact: true }).fill(phrase);
  await page.getByLabel('Confirm vault passphrase').fill(phrase);
  await page.getByRole('button', { name: 'Activate vault', exact: true }).click();
  const access = page.getByRole('region', { name: 'Agent site access' });
  await expect(access).toHaveCount(0);
  await page.getByRole('button', { name: 'Add login', exact: true }).click();
  await page.getByLabel('Website domain').fill('example.test');
  await page.getByLabel('Password', { exact: true }).fill('synthetic-site-password');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('https://example.test', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add login', exact: true }).click();
  await page.getByLabel('Website domain').fill('github.com');
  await page.getByLabel('Username', { exact: true }).fill(login);
  await page.getByLabel('Password', { exact: true }).fill(token);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(login, { exact: true })).toBeVisible();
  // A VPN account has no web origin: it is saved by name and never offered as a GitHub token.
  await page.getByRole('button', { name: 'Add login', exact: true }).click();
  await page.getByLabel('Type').selectOption('vpn');
  await expect(page.getByLabel('Website domain')).toHaveCount(0);
  await page.getByLabel('Name', { exact: true }).fill('Synthetic VPN');
  await page.getByLabel('Server or address (optional)').fill('vpn.example.test');
  await page.getByLabel('Username', { exact: true }).fill('synthetic.vpn.user');
  await page.getByLabel('Password', { exact: true }).fill('synthetic-vpn-password');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Synthetic VPN', { exact: true })).toBeVisible();
  await expect(page.getByText('VPN · vpn.example.test', { exact: true })).toBeVisible();
  await expect(page.locator('a[href*="mail.naver.com"], a[href*="memo.naver.com"], a[href*="keep.google.com"]')).toHaveCount(0);
  expect(siteRequests.filter(path => path !== '/api/site-access/vault')).toEqual([]);
  expect(providerRequests).toEqual([]);
  expect(await runtime.call('list')).toBeNull();
  await page.goto(appOrigin + '/settings');
  await page.getByRole('button', { name: /Agent site access/ }).click();
  await expect(page).toHaveURL(appOrigin + '/settings/agent-site-access');
  await page.getByLabel('Vault passphrase', { exact: true }).fill(phrase);
  await page.getByRole('button', { name: 'Unlock vault', exact: true }).click();
  await expect(access).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Saved logins' })).toHaveCount(0);
  await access.getByLabel('AWB sign-in password').fill('intentionally wrong synthetic password');
  await access.getByRole('button', { name: 'Activate agent site access' }).click();
  await expect(access.getByRole('alert')).toBeVisible();
  await expect(access.getByLabel('GitHub token entry')).toHaveCount(0);
  await access.getByLabel('AWB sign-in password').fill(runtime.password);
  await access.getByRole('button', { name: 'Activate agent site access' }).click();

  // A host asks to type a login into its focused window. The owner sees the host and window,
  // chooses the VPN account and approves; only the requesting host key can open what is relayed.
  const typing = page.getByRole('region', { name: 'Sign-in requests from your hosts' });
  await expect(typing).toContainText('No sign-in request is waiting.');
  const hostKey = await createTypingKey();
  const asked = await runtime.typing.request({ hostKey: hostKey.publicKey, windowTitle: 'Synthetic Browser - Sign in', note: 'Synthetic VPN sign-in' });
  const request = typing.getByRole('form', { name: 'Sign-in request from Synthetic runtime' });
  await expect(request).toBeVisible({ timeout: 16_000 });
  await expect(request).toContainText('Synthetic Browser - Sign in');
  await expect(request).toContainText('Synthetic VPN sign-in');
  const approveTyping = request.getByRole('button', { name: 'Approve and type on this host' });
  await expect(approveTyping).toBeDisabled();
  await request.getByLabel('Login to type').selectOption({ label: 'https://example.test' });
  await expect(request.getByRole('alert')).toHaveText('This login has no username. Choose Password only.');
  await request.getByLabel('Login to type').selectOption({ label: 'Synthetic VPN · synthetic.vpn.user' });
  expect((await runtime.typing.collect(asked.id)).status).toBe('pending');
  await approveTyping.click();
  await expect(request).toHaveCount(0, { timeout: 16_000 });
  const collected = await runtime.typing.collect(asked.id);
  expect(collected.status).toBe('approved');
  expect(await openSealedLogin(hostKey.privateKey, asked.id, collected.sealed)).toEqual({
    field: 'username_password', username: 'synthetic.vpn.user', password: 'synthetic-vpn-password',
  });
  await expect(openSealedLogin((await createTypingKey()).privateKey, asked.id, collected.sealed)).rejects.toThrow();
  expect((await runtime.typing.collect(asked.id)).status).toBe('delivered');
  await runtime.typing.report(asked.id, 'success');
  const declined = await runtime.typing.request({ hostKey: (await createTypingKey()).publicKey, windowTitle: 'Synthetic Browser - Sign in', note: '' });
  await expect(request).toBeVisible({ timeout: 16_000 });
  await request.getByRole('button', { name: 'Decline request' }).click();
  await expect(request).toHaveCount(0, { timeout: 16_000 });
  expect((await runtime.typing.collect(declined.id)).status).toBe('rejected');

  await access.getByLabel('GitHub token entry').selectOption({ label: login });
  await access.getByLabel('Runtime identity').selectOption(runtime.keyId);
  await access.getByLabel('GitHub repository owner').fill(repoOwner);
  await access.getByLabel('Repository name').fill(repo);
  const seen = new Set();
  async function grant(operation) {
    await access.getByLabel('Allowed operation').selectOption(operation);
    await access.getByRole('button', { name: 'Allow one request for 10 minutes' }).click();
    let granted;
    await expect.poll(async () => {
      granted = (await runtime.call('list')).find(row => !seen.has(row.id) && row.operation === operation);
      return !!granted;
    }).toBe(true);
    seen.add(granted.id);
    return granted.id;
  }
  const changes = () => providerRequests.filter(([method]) => method === 'PUT').length;
  const approve = access.getByRole('button', { name: 'Approve and add this star' });
  const poll = id => runtime.call('poll', id);
  const read = await grant('read_repository');
  expect((await runtime.call('request', read)).status).toBe('pending');
  const unsigned = await fetch(runtime.address + '/api/site-access/actions/' + read + '/reserve', {
    method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer ' + runtime.token, 'x-account-id': runtime.profile.accounts[0].id, 'content-type': 'application/json' }, body: '{}',
  });
  expect(unsigned.status).toBe(400);
  await expect.poll(async () => (await poll(read))?.result, { timeout: 18_000 }).toEqual({ outcome: 'success', stars: 9, private: true, archived: false });
  expect(providerRequests).toEqual([['GET', '/user'], ['GET', '/repos/' + repoOwner + '/' + repo]]);

  providerLogin = 'another-synthetic-user';
  const mismatch = await grant('read_repository');
  expect((await runtime.call('request', mismatch)).status).toBe('pending');
  await expect.poll(async () => (await poll(mismatch))?.result, { timeout: 18_000 }).toEqual({ outcome: 'failed' });
  expect(providerRequests.slice(2)).toEqual([['GET', '/user']]);
  providerLogin = login;

  for (const result of ['success', 'unknown']) {
    const star = await grant('star_repository');
    expect((await runtime.call('request', star)).status).toBe('pending');
    await expect(approve).toBeVisible({ timeout: 16_000 });
    const approval = access.locator('section').filter({ has: page.getByRole('button', { name: 'Approve and add this star' }) });
    await expect(approval.getByRole('heading')).toContainText(repoOwner + '/' + repo);
    await expect(approval).toContainText(login);
    const before = changes();
    expect(before).toBe(result === 'success' ? 0 : 1);
    expect((await poll(star)).status).toBe('pending');
    redirect = result === 'unknown';
    await approve.click();
    await expect.poll(async () => (await poll(star))?.result, { timeout: 10_000 }).toEqual({ outcome: result });
    expect(changes()).toBe(before + 1);
    expect((await runtime.call('request', star)).status).toBe('completed');
  }
  redirect = false;
  const revoked = await grant('star_repository');
  expect((await runtime.call('request', revoked)).status).toBe('pending');
  await expect(approve).toBeVisible({ timeout: 16_000 });
  await access.getByRole('button', { name: 'Revoke permission' }).click();
  await expect.poll(() => poll(revoked)).toBeNull();
  const expired = await grant('read_repository');
  await runtime.expire(expired);
  expect(await runtime.call('request', expired)).toBeNull();
  expect(changes()).toBe(2);
  await access.getByRole('button', { name: 'Disable access and revoke grants' }).click();
  await expect(access.getByRole('button', { name: 'Activate agent site access' })).toBeVisible();
  expect(await runtime.call('list')).toBeNull();
  expect(workerScripts.length).toBeGreaterThanOrEqual(3);
  expect(new Set(workerScripts).size).toBe(1);
  expect(redirectedTo).toEqual([]);
  expect(leaked).toBe(false);
  expect(errors).toEqual([]);
});

test('central logins work across browsers and grants survive closing the owner browser', async ({ browser }) => {
  const localPhrase = 'private browser fixture phrase';
  const login = 'synthetic central login';
  const secret = 'fixture-only-central-secret';
  let leaked = false;
  async function newDevice() {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.addInitScript(token => {
      localStorage.setItem('auth_token', token);
      window.EventSource = class extends EventTarget { close() {} };
    }, runtime.token);
    await context.route('**/*', async route => {
      const req = route.request(), { origin, pathname } = new URL(req.url());
      if (req.postData()?.includes(localPhrase)) leaked = true;
      if (req.postData()?.includes(secret) && (origin !== appOrigin || pathname !== '/api/site-access/vault/logins')) leaked = true;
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

  const first = await newDevice(), second = await newDevice();
  try {
    const page = await first.newPage();
    await page.goto(appOrigin + '/settings/password-manager');
    await page.getByRole('button', { name: 'Add login' }).click();
    await page.getByLabel('Website domain').fill('central.example.test');
    await page.getByLabel('Username', { exact: true }).fill(login);
    await page.getByLabel('Password', { exact: true }).fill(secret);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText(login, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('awb.personalVault.')))).toEqual([]);
    expect(await runtime.call('logins')).toEqual([]);
    const remote = await second.newPage();
    await remote.goto(appOrigin + '/settings/password-manager');
    const row = remote.getByRole('listitem').filter({ hasText: login });
    await row.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(remote.getByLabel('Password', { exact: true })).toHaveValue(secret);
    await remote.getByRole('button', { name: 'Cancel' }).click();
    await row.getByRole('button', { name: 'Agent access', exact: true }).click();
    await row.getByLabel('Allow agents on this Runtime Host').selectOption({ label: 'Synthetic runtime' });
    await row.getByRole('button', { name: 'Save' }).click();
    await expect(row.getByText('Agent access on Synthetic runtime')).toBeVisible();
    await second.close();

    // Simulate a pre-upgrade vault on the first device; the original encrypted
    // snapshot must still be usable if import fails or is retried.
    await page.goto(appOrigin + '/settings/agent-site-access?view=logins');
    await page.getByRole('button', { name: 'Set up local vault' }).click();
    await page.getByLabel('Vault passphrase', { exact: true }).fill(localPhrase);
    await page.getByLabel('Confirm vault passphrase').fill(localPhrase);
    await page.getByRole('button', { name: 'Activate vault' }).click();
    await page.getByRole('button', { name: 'Add login' }).click();
    await page.getByLabel('Website domain').fill('legacy.example.test');
    await page.getByLabel('Password', { exact: true }).fill('legacy fixture password');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('https://legacy.example.test', { exact: true })).toBeVisible();
    await page.goto(appOrigin + '/settings/password-manager');
    await page.getByText('Import from a browser vault or encrypted backup', { exact: true }).click();
    for (const [added, skipped] of [[1, 0], [0, 1]]) {
      await page.getByLabel('Vault passphrase', { exact: true }).fill(localPhrase);
      await page.getByRole('button', { name: 'Import logins into AWB' }).click();
      await expect(page.getByRole('status')).toHaveText('Imported ' + added + ' logins. Already saved: ' + skipped + '.');
    }
    await expect(page.getByText('https://legacy.example.test', { exact: true })).toBeVisible();
    await first.close();
    const granted = await runtime.call('logins');
    expect(granted).toHaveLength(1);
    expect(granted[0].target).toBe('https://central.example.test');
    expect(granted[0].env.password).toMatch(/^PERSONAL_VAULT_[A-F0-9]{32}_PASSWORD$/);
    expect(JSON.stringify(granted)).not.toContain(secret);
    const injected = await agentCredentialEnvFor({ url: runtime.address, apiKey: runtime.managerKey }, runtime.profile.accounts[0].id, [], 'fixture');
    const result = spawnSync(process.execPath, ['-e',
      "const s = process.env[process.argv[1]]; process.exit(s && require('node:crypto').createHash('sha256').update(s).digest('hex') === process.argv[2] ? 0 : 1)",
      granted[0].env.password, createHash('sha256').update(secret).digest('hex'),
    ], { env: injected });
    expect(result.status).toBe(0);
    expect(leaked).toBe(false);
  } finally { await first.close(); await second.close(); }
});
