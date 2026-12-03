import { test, expect } from '@playwright/test';
import { cliCatalog } from '../src/cli/catalog.ts';

const defaultOwner = {
  id: 'owner', name: '저장', status: 'active', role: 'user',
  resolved_permissions: ['agent_sessions.use', 'business.manage', 'marketing.manage'],
  accounts: [{ id: 'personal', name: 'Settings', kind: 'personal', owner_user_id: 'owner' }],
};

async function fixture(page, signedIn = false, profile = defaultOwner) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(authenticated => {
    if (authenticated) localStorage.setItem('auth_token', 'i18n-test');
    window.EventSource = class extends EventTarget { readyState = 1; close() {} };
  }, signedIn);
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, '');
    let body = [];
    if (path === '/auth/setup-status') body = { needs_setup: false };
    else if (path === '/auth/oauth/providers') body = { google: false };
    else if (path === '/auth/me') body = profile;
    else if (path === '/site-access/vault') body = { logins: [], hosts: [] };
    else if (path === '/site-access') body = {
      userId: profile.id, accountId: route.request().headers()['x-account-id'],
      enabled: false, publicKey: null, generation: null, grants: [], pending: [], runtimeKeys: [],
    };
    else if (path === '/cli-catalog') body = { clis: cliCatalog() };
    else if (path === '/voice/config') body = { stt: { ready: false }, tts: { ready: false }, wake: { ready: false } };
    else if (path === '/voice/operators') body = { operators: [] };
    else if (path === '/marketing/inbox') body = { summary: { total: 0 }, campaigns: [] };
    else if (path === '/projects') body = [{ id: 'p1', account_id: 'personal', name: '설정 / Settings / 日本語', description: '사용자가 작성한 내용', repo_url: 'https://example.com/repo.git', default_branch: 'main', host_folders: [] }];
    else if (path.includes('/unread') || path.endsWith('counts') || path.includes('/mentions')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return errors;
}

test('MCP connection status shows renewal and recent failures for the selected account', async ({ page }) => {
  const first = 'personal';
  const second = 'second-account';
  const errors = await fixture(page, true, {
    ...defaultOwner,
    accounts: [...defaultOwner.accounts, { id: second, name: 'Other account' }],
  });
  let renewed = false;
  const queries = [];
  await page.route('**/api/mcp-oauth/connections', route => {
    const account = route.request().headers()['x-account-id'];
    queries.push(account);
    const at = '2026-11-01T01:00:00Z';
    const connection = { id: 'test-grant', client_name: 'Fixture app', scope: 'awb.read', expires_at: at };
    return route.fulfill({ json: account === first ? {
      endpoint: null,
      connections: [
        { ...connection, renewable: true, refresh_status: renewed ? 'rotated' : 'issued' },
        { ...connection, id: 'second-grant', client_name: 'Single-use app', refresh_status: 'access_only' },
      ],
      recent_failures: [
        { at, client_name: 'Disconnected app', reason: 'refresh_reused' },
        { at, client_name: 'Expired app', reason: 'access_expired_without_refresh' },
      ],
    } : { endpoint: null, connections: [] } });
  });
  await page.goto('/settings/mcp');
  await page.getByTestId('app-sidebar').getByTestId('language-select').selectOption('ko');
  await expect(page.getByText(/아직 갱신에 성공한 기록이 없습니다/)).toBeVisible();
  await expect(page.getByText('이 연결에는 갱신 권한이 없습니다.')).toBeVisible();
  await expect(page.getByText(/갱신 요청이 겹치거나 재시도될 때/)).toBeVisible();
  await expect(page.getByText(/갱신 권한이 없는 상태에서 액세스 토큰이 만료/)).toBeVisible();
  await expect(page.locator('time[datetime="2026-11-01T01:00:00Z"]')).toHaveCount(2);
  renewed = true;
  await page.getByRole('button', { name: '연결 상태 새로고침' }).click();
  await expect(page.getByText('앱이 액세스 토큰을 갱신한 기록이 있습니다.')).toBeVisible();
  await expect(page.getByText(/아직 갱신에 성공한 기록이 없습니다/)).toHaveCount(0);
  expect(queries.every(account => account === first)).toBe(true);

  await page.evaluate(account => sessionStorage.setItem('awb.activeAccountId', account), second);
  await page.reload();
  await expect(page.getByText('이 계정에 연결된 앱이 없습니다.')).toBeVisible();
  await expect(page.getByText('Fixture app')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '최근 연결 실패' })).toHaveCount(0);
  expect(queries.at(-1)).toBe(second);
  expect(errors).toEqual([]);
});

test('English default, four selectable languages, persisted preference and preserved login draft on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const errors = await fixture(page);
  await page.goto('/');
  const selector = page.getByTestId('language-select');
  await expect(page.getByRole('heading', { name: 'Welcome Back' })).toBeVisible();
  await expect(selector).toHaveValue('en');
  await page.locator('input[type=email]').fill('draft@example.com');
  for (const [locale, heading, lang] of [['ko', '다시 오신 것을 환영합니다', 'ko'], ['ja', 'おかえりなさい', 'ja'], ['zh-CN', '欢迎回来', 'zh-Hans'], ['en', 'Welcome Back', 'en']]) {
    await selector.selectOption(locale);
    await expect(page.getByRole('heading', { name: heading })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.locator('input[type=email]')).toHaveValue('draft@example.com');
    await expect(selector).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await selector.selectOption('ja');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await page.reload();
  await expect(selector).toHaveValue('ja');
  await expect(page.getByRole('heading', { name: 'おかえりなさい' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('authenticated navigation switches live while user names and project content retain their original language', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors = await fixture(page, true);
  await page.goto('/projects');
  const sidebar = page.getByTestId('app-sidebar');
  await expect(page.getByText('설정 / Settings / 日本語', { exact: true })).toBeVisible();
  for (const [locale, tickets] of [['ko', '티켓'], ['ja', 'チケット'], ['zh-CN', '工单'], ['en', 'Tickets']]) {
    await sidebar.getByTestId('language-select').selectOption(locale);
    await expect(sidebar.getByText(tickets, { exact: true })).toBeVisible();
    await expect(sidebar.getByText('저장', { exact: true })).toBeVisible();
    await expect(page.getByText('설정 / Settings / 日本語', { exact: true })).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test.describe('Personal password manager', () => {
  test.use({ serviceWorkers: 'block' });

  test.beforeEach(async ({ context, baseURL }) => {
    // Static assets come from the test frontend. All AWB API calls use fixture(),
    // and the settings page's independent APK release check also stays offline.
    const appOrigin = new URL(baseURL).origin;
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== appOrigin || url.pathname.startsWith('/mcp')) return route.abort();
      return route.fallback();
    });
  });

  for (const [owner, width] of [['a', 1440], ['b', 390]]) {
    test(`owner ${owner} opens the account vault from the ${width}px settings menu`, async ({ page }) => {
      const accountId = `account-${owner}`;
      const mobile = width === 390;
      await page.setViewportSize({ width, height: 844 });
      const unexpectedRequests = [];
      page.on('request', request => {
        const url = new URL(request.url());
        const isApi = url.pathname.startsWith('/api/');
        const privateApi = isApi && !(request.method() === 'GET' && url.pathname === '/api/site-access/vault') && /(?:credential|password|vault|reference|\/(?:items?|refs?)(?:\/|$))/i.test(url.pathname);
        const sendsReference = ['fetch', 'xhr', 'ping'].includes(request.resourceType())
          && /bitwarden\.(?:com|eu)|other\.invalid|malformed/i.test(request.url() + (request.postData() || ''));
        if (privateApi || sendsReference || /(^|\.)bitwarden\.(com|eu)$/.test(url.hostname) || url.hostname === 'other.invalid') {
          unexpectedRequests.push(request.url());
        }
      });
      const errors = await fixture(page, true, {
        ...defaultOwner, id: `owner-${owner}`, name: `Owner ${owner}`, resolved_permissions: [],
        accounts: [{ id: accountId, name: `Personal ${owner}`, kind: 'personal', owner_user_id: `owner-${owner}` }],
      });
      // Simulate leftover account selection from another synthetic sign-in.
      await page.addInitScript(() => localStorage.setItem('currentAccountId', 'other-owner-account'));
      await page.goto('/library');
      if (mobile) await page.getByRole('button', { name: 'Open navigation' }).click();
      const sidebar = page.getByTestId('app-sidebar');
      await expect(sidebar.getByRole('button', { name: 'Personal password manager', exact: true })).toBeVisible();
      await sidebar.getByTestId('language-select').selectOption('ko');
      const settings = sidebar.getByRole('region', { name: '설정', exact: true });
      const title = '개인 비밀번호 관리자';
      const credentials = settings.getByRole('button', { name: '인증 정보', exact: true });
      await expect(credentials.locator('xpath=following-sibling::*[1]')).toHaveAccessibleName(title);
      const menuItem = settings.getByRole('button', { name: title, exact: true });
      await menuItem.click();
      await expect(page).toHaveURL(/\/settings\/password-manager$/);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      expect(await page.evaluate(() => localStorage.getItem('currentAccountId'))).toBe(accountId);
      const panel = page.getByRole('region', { name: 'AWB 계정 보관함', exact: true });
      const setup = panel.getByRole('button', { name: '로그인 추가' });
      await expect(setup).toBeVisible();
      await expect(panel).toContainText('AWB 서버에 암호화해 저장');
      await expect(page.getByRole('heading', { name: 'Bitwarden', exact: true })).toHaveCount(0);
      await expect(page.locator('a[href*="bitwarden."]')).toHaveCount(0);
      if (mobile) {
        await expect(page.getByRole('button', { name: '개방형 탐색' })).toHaveAttribute('aria-expanded', 'false');
      } else {
        await expect(menuItem).toHaveAttribute('aria-current', 'page');
        await settings.getByRole('button', { name: '설정 개요', exact: true }).click();
        await page.getByRole('region', { name: '계정', exact: true }).getByRole('button', { name: new RegExp(title) }).click();
        await expect(page).toHaveURL(/\/settings\/password-manager$/);
        await expect(setup).toBeVisible();
      }

      await page.goto('/settings/password-manager?redirect=https%3A%2F%2Fother.invalid%2Fitem&item=malformed%2Fid#https://other.invalid');
      await expect(setup).toBeVisible();
      await expect(panel).not.toContainText(/other\.invalid|malformed/);
      expect(unexpectedRequests).toEqual([]);
      expect(errors).toEqual([]);
    });
  }

  const phrase = 'fixture-10';
  async function openVaultSetup(page) {
    await fixture(page, true);
    await page.goto('/settings/agent-site-access?view=logins');
    const panel = page.getByRole('region', { name: 'On-device vault' });
    await panel.getByRole('button', { name: 'Set up local vault' }).click();
    return panel;
  }

  test('activation rejects a nine-character passphrase and a mismatched confirmation', async ({ page }) => {
    const panel = await openVaultSetup(page);
    const passphrase = panel.getByLabel('Vault passphrase', { exact: true });
    const confirmation = panel.getByLabel('Confirm vault passphrase');
    await passphrase.fill('fixture-9');
    await confirmation.fill('fixture-9');
    await panel.getByRole('button', { name: 'Activate vault' }).click();
    expect(await passphrase.evaluate(input => input.validity.tooShort)).toBe(true);
    expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('awb.personalVault.')))).toBe(false);
    await passphrase.fill(phrase);
    await confirmation.fill(phrase + '-different');
    await panel.getByRole('button', { name: 'Activate vault' }).click();
    await expect(panel.getByRole('alert')).toHaveText('The two passphrases must match.');
  });

  async function activate(page) {
    const panel = await openVaultSetup(page);
    await panel.getByLabel('Vault passphrase', { exact: true }).fill(phrase);
    await panel.getByLabel('Confirm vault passphrase').fill(phrase);
    await panel.getByRole('button', { name: 'Activate vault' }).click();
    await expect(panel.getByRole('button', { name: 'Lock vault' })).toBeVisible();
    return panel;
  }

  test('local vault activates separately, encrypts, restores and removes an owner login', async ({ page }) => {
    const password = 'only-in-this-test-5k63';
    const username = 'synthetic-user-8v92';
    const domain = 'synthetic-account.example';
    const exposed = [];
    await page.addInitScript(() => {
      window.fixtureClipboard = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        async writeText(value) { window.fixtureClipboard.push(value); },
      } });
    });
    page.context().on('request', request => {
      const bytes = request.url() + (request.postData() || '');
      if ([phrase, password, username, domain].some(value => bytes.includes(value))) exposed.push(request.method());
    });
    const panel = await activate(page);
    await panel.getByRole('button', { name: 'Add login' }).click();
    const site = panel.getByLabel('Website domain');
    const secret = panel.getByLabel('Password', { exact: true });
    await site.fill('https://other.invalid/path?redirect=unsafe');
    await panel.getByLabel('Username', { exact: true }).fill(username);
    await expect(secret).toHaveAttribute('type', 'password');
    await panel.getByRole('button', { name: 'Generate password' }).click();
    expect((await secret.inputValue()).length).toBeGreaterThanOrEqual(20);
    await secret.fill(password);
    await panel.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(panel.getByRole('alert')).toHaveText('Enter a domain or HTTPS origin without a path, query or fragment.');
    await site.fill(domain);
    await panel.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(panel.getByText(username, { exact: true })).toBeVisible();
    await expect(panel.getByText('https://' + domain, { exact: true })).toBeVisible();
    const vault = await page.evaluate(() => Object.entries(localStorage).find(([key]) => key.startsWith('awb.personalVault.v1.')));
    expect(vault).toBeDefined();
    for (const value of [phrase, password, username, domain]) expect(vault[1].includes(value)).toBe(false);

    await panel.getByRole('button', { name: 'Edit', exact: true }).click();
    await panel.getByRole('button', { name: 'Show password' }).click();
    await expect(secret).toHaveAttribute('type', 'text');
    expect(await secret.inputValue() === password).toBe(true);
    expect(await page.evaluate(() => window.fixtureClipboard.length)).toBe(0);
    await panel.getByRole('button', { name: 'Copy password to clipboard' }).click();
    await expect(panel.getByRole('status')).toHaveText('Password copied to the system clipboard.');
    expect(await page.evaluate(expected => window.fixtureClipboard.length === 1 && window.fixtureClipboard[0] === expected, password)).toBe(true);
    await panel.getByRole('button', { name: 'Hide password' }).click();
    await panel.getByLabel('Username', { exact: true }).fill('updated-fixture');
    await panel.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(panel.getByText('updated-fixture', { exact: true })).toBeVisible();

    const downloaded = page.waitForEvent('download');
    await panel.getByRole('button', { name: 'Download encrypted backup' }).click();
    const download = await downloaded;
    const stream = await download.createReadStream();
    const parts = [];
    for await (const chunk of stream) parts.push(chunk);
    const backup = Buffer.concat(parts);
    for (const value of [phrase, password, domain, 'updated-fixture']) expect(backup.includes(value)).toBe(false);

    // Emulate a fresh browser's empty vault, keeping this synthetic account signed in.
    await page.evaluate(key => localStorage.removeItem(key), vault[0]);
    await page.reload();
    await panel.getByRole('button', { name: 'Restore encrypted backup' }).click();
    await panel.getByLabel('AWB encrypted backup').setInputFiles({ name: 'fixture.json', mimeType: 'application/json', buffer: backup });
    await panel.getByLabel('Vault passphrase', { exact: true }).fill(phrase);
    await panel.getByRole('button', { name: 'Restore encrypted backup' }).click();
    await expect(panel.getByText('updated-fixture', { exact: true })).toBeVisible();
    await panel.getByRole('button', { name: 'Remove', exact: true }).click();
    await panel.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(panel.getByText('updated-fixture', { exact: true })).toHaveCount(0);
    expect(exposed).toEqual([]);
  });

  test('Android backup download passes the encrypted envelope to the native file bridge', async ({ page }) => {
    await page.addInitScript(() => {
      window.fixtureFiles = [];
      window.AwbAndroid = {
        onmessage: null,
        postMessage(raw) {
          const msg = JSON.parse(raw);
          if (msg.type.startsWith('file.') || msg.type === 'download.url') window.fixtureFiles.push(msg);
          const result = msg.type === 'file.begin' ? { transfer: 'synthetic-file' } : {};
          this.onmessage({ data: JSON.stringify({ id: msg.id, ok: true, result }) });
        },
      };
    });
    const panel = await activate(page);
    const password = 'synthetic-android-secret';
    const username = 'synthetic-android-user';
    await panel.getByRole('button', { name: 'Add login' }).click();
    await panel.getByLabel('Website domain').fill('android-fixture.example');
    await panel.getByLabel('Username', { exact: true }).fill(username);
    await panel.getByLabel('Password', { exact: true }).fill(password);
    await panel.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(panel.getByText(username, { exact: true })).toBeVisible();
    await panel.getByRole('button', { name: 'Download encrypted backup' }).click();
    await expect.poll(() => page.evaluate(() => window.fixtureFiles.at(-1)?.type)).toBe('file.end');
    const { files, encrypted } = await page.evaluate(() => ({
      files: window.fixtureFiles,
      encrypted: Object.entries(localStorage).find(([key]) => key.startsWith('awb.personalVault.v1.'))[1],
    }));
    expect(files.map(msg => msg.type)).toEqual(['file.begin', 'file.chunk', 'file.end']);
    expect(files[0]).toMatchObject({ name: 'awb-encrypted-vault.json', mime: 'application/json' });
    const bytes = Buffer.from(files[1].base64, 'base64');
    expect(bytes.toString() === encrypted).toBe(true);
    expect(Object.keys(JSON.parse(encrypted)).sort()).toEqual(['ciphertext', 'iv', 'salt', 'v']);
    for (const value of [phrase, password, username, 'android-fixture.example']) expect(bytes.includes(value)).toBe(false);
  });

  test('local vault locks on idle, hidden page and changes in another tab', async ({ page }) => {
    await page.clock.install();
    const panel = await activate(page);
    const unlock = panel.getByRole('button', { name: 'Unlock vault' });
    async function unlockAgain() {
      await expect(unlock).toBeVisible();
      await panel.getByLabel('Vault passphrase', { exact: true }).fill(phrase);
      await unlock.click();
      await expect(panel.getByRole('button', { name: 'Lock vault' })).toBeVisible();
    }
    await page.clock.fastForward(5 * 60 * 1000 + 1000);
    await unlockAgain();
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.hidden;
    });
    await unlockAgain();
    await page.evaluate(() => {
      const key = Object.keys(localStorage).find(key => key.startsWith('awb.personalVault.v1.'));
      window.dispatchEvent(new StorageEvent('storage', { key }));
    });
    await unlockAgain();
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'currentAccountId', newValue: 'different-fixture' })));
    await expect(panel.getByRole('alert')).toContainText('Your AWB account or server changed.');
    await expect(unlock).toHaveCount(0);
  });

  test('only an attested personal owner can activate a local vault', async ({ page }) => {
    await fixture(page, true);
    let account;
    await page.route('**/api/auth/me', route => route.fulfill({ json: { ...defaultOwner, accounts: [account] } }));
    for (const meta of [{}, { kind: 'organization', owner_user_id: 'owner' }, { kind: 'personal', owner_user_id: 'another-user' }]) {
      account = { id: 'personal', name: 'Fixture account', ...meta };
      await page.goto('/settings/agent-site-access?view=logins');
      await expect(page.getByText('Switch to your personal account to use the password manager.')).toBeVisible();
      await expect(page.getByRole('region', { name: 'On-device vault' })).toHaveCount(0);
      await expect(page.locator('a[href*="bitwarden."]')).toHaveCount(0);
    }
  });

  test('an explicit lock closes the same vault in another tab', async ({ page, context }) => {
    // Model two visible windows while Playwright switches between them. The
    // previous test exercises the independent visibility and inactivity locks.
    await context.addInitScript(() => {
      Object.defineProperty(document, 'hidden', { get: () => false });
      window.addEventListener('blur', event => event.stopImmediatePropagation(), true);
    });
    const first = await activate(page);
    const secondPage = await context.newPage();
    await fixture(secondPage, true);
    await secondPage.goto('/settings/agent-site-access?view=logins');
    const second = secondPage.getByRole('region', { name: 'On-device vault' });
    await second.getByLabel('Vault passphrase', { exact: true }).fill(phrase);
    await second.getByRole('button', { name: 'Unlock vault' }).click();
    await expect(second.getByRole('button', { name: 'Lock vault' })).toBeVisible();
    await expect(first.getByRole('button', { name: 'Lock vault' })).toBeVisible();
    await first.getByRole('button', { name: 'Lock vault' }).click();
    await expect(first.getByRole('button', { name: 'Unlock vault' })).toBeVisible();
    await expect(second.getByRole('button', { name: 'Unlock vault' })).toBeVisible();
    expect(await secondPage.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('awb.lock.')))).toEqual([]);
  });

  test('opening the vault requires a fresh successful personal ownership check', async ({ page }) => {
    await fixture(page, true);
    await page.goto('/settings/agent-site-access?view=logins');
    const panel = page.getByRole('region', { name: 'On-device vault' });
    await panel.getByRole('button', { name: 'Set up local vault' }).click();
    const inaccessible = { ...defaultOwner, accounts: [{ ...defaultOwner.accounts[0], owner_user_id: 'another-owner' }] };
    let profile = inaccessible;
    await page.route('**/api/auth/me', route => profile ? route.fulfill({ json: profile }) : route.abort());
    async function create() {
      await panel.getByLabel('Vault passphrase', { exact: true }).fill(phrase);
      await panel.getByLabel('Confirm vault passphrase').fill(phrase);
      await panel.getByRole('button', { name: 'Activate vault' }).click();
    }
    await create();
    await expect(panel.getByRole('alert')).toHaveText(/Connect to AWB/);
    expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('awb.personalVault.')))).toBe(false);
    profile = defaultOwner;
    await create();
    await panel.getByRole('button', { name: 'Lock vault' }).click();
    for (const unavailable of [null, inaccessible]) {
      profile = unavailable;
      await panel.getByLabel('Vault passphrase', { exact: true }).fill(phrase);
      await panel.getByRole('button', { name: 'Unlock vault' }).click();
      await expect(panel.getByRole('alert')).toHaveText(/Connect to AWB/);
      await expect(panel.getByRole('heading', { name: 'Saved logins' })).toHaveCount(0);
    }
  });

  test('navigation locks the vault and another owner cannot restore its backup even with the passphrase', async ({ page }) => {
    const panel = await activate(page);
    const encrypted = await page.evaluate(() => {
      const key = Object.keys(localStorage).find(key => key.startsWith('awb.personalVault.v1.'));
      return localStorage.getItem(key);
    });
    const sidebar = page.getByTestId('app-sidebar');
    await sidebar.getByRole('button', { name: 'Library', exact: true }).click();
    await expect(panel).toHaveCount(0);
    await sidebar.getByRole('button', { name: 'Personal password manager', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'AWB account vault' })).toBeVisible();
    await page.goto('/settings/agent-site-access?view=logins');
    const unlock = panel.getByRole('button', { name: 'Unlock vault' });
    await expect(unlock).toBeVisible();
    await panel.getByLabel('Vault passphrase', { exact: true }).fill('incorrect synthetic phrase');
    await unlock.click();
    await expect(panel.getByRole('alert')).toHaveText('The passphrase, vault or backup could not be verified for this account.');
    let profile = {
      ...defaultOwner, id: 'other', accounts: [{ id: 'other-personal', name: 'Other', owner_user_id: 'other', kind: 'personal' }],
    };
    await page.route('**/api/auth/me', route => route.fulfill({ json: profile }));
    await page.reload();
    await expect(unlock).toHaveCount(0);
    await panel.getByRole('button', { name: 'Restore encrypted backup' }).click();
    await panel.getByLabel('AWB encrypted backup').setInputFiles({ name: 'fixture.json', mimeType: 'application/json', buffer: Buffer.from(encrypted) });
    await panel.getByLabel('Vault passphrase', { exact: true }).fill(phrase);
    await panel.getByRole('button', { name: 'Restore encrypted backup' }).click();
    await expect(panel.getByRole('alert')).toHaveText('The passphrase, vault or backup could not be verified for this account.');
    await expect(panel.getByRole('button', { name: 'Lock vault' })).toHaveCount(0);
    profile = defaultOwner;
    await page.reload();
    await expect(unlock).toBeVisible();
  });

  for (const [state, signedIn, heading] of [
    ['signed-out visitor', false, 'Welcome Back'],
    ['user without an owned account', true, 'Account Approved'],
  ]) {
    test(`a ${state} cannot reach the vault panel`, async ({ page }) => {
      const errors = await fixture(page, signedIn, { ...defaultOwner, accounts: [] });
      await page.goto('/settings/password-manager');
      await expect(page.getByRole('heading', { name: heading })).toBeVisible();
      await expect(page.getByRole('region', { name: 'On-device vault' })).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }
});
