import { test, expect } from '@playwright/test';
import { cliCatalog } from '../src/cli/catalog.ts';

const defaultOwner = {
  id: 'owner', name: '저장', status: 'active', role: 'user',
  resolved_permissions: ['agent_sessions.use', 'business.manage', 'marketing.manage'],
  accounts: [{ id: 'personal', name: 'Settings' }],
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

  const destinations = [
    'https://vault.bitwarden.com/',
    'https://vault.bitwarden.eu/',
    'https://bitwarden.com/help/auto-fill-browser/',
  ];

  async function expectVaultLinks(panel) {
    await expect(panel).toBeVisible();
    const links = panel.getByRole('link');
    await expect(links).toHaveCount(destinations.length);
    const hrefs = await links.evaluateAll(nodes => nodes.map(node => node.getAttribute('href')));
    expect(hrefs.sort()).toEqual([...destinations].sort());
    for (const link of await links.all()) {
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', /\bnoopener\b/);
      await expect(link).toHaveAttribute('rel', /\bnoreferrer\b/);
    }
    await expect(panel.locator('form, input, textarea, select, [contenteditable="true"]')).toHaveCount(0);
  }

  for (const [owner, width] of [['a', 1440], ['b', 390]]) {
    test(`owner ${owner} opens the password manager from the ${width}px sidebar and untrusted URLs cannot replace vault links`, async ({ page, context }) => {
      const accountId = `account-${owner}`;
      const mobile = width === 390;
      await page.setViewportSize({ width, height: 844 });
      const unexpectedRequests = [];
      page.on('request', request => {
        const url = new URL(request.url());
        const isApi = url.pathname.startsWith('/api/');
        const privateApi = isApi && /(?:credential|password|vault|reference|\/(?:items?|refs?)(?:\/|$))/i.test(url.pathname);
        const sendsReference = ['fetch', 'xhr', 'ping'].includes(request.resourceType())
          && /bitwarden\.(?:com|eu)|other\.invalid|malformed/i.test(request.url() + (request.postData() || ''));
        if (privateApi || sendsReference || /(^|\.)bitwarden\.(com|eu)$/.test(url.hostname) || url.hostname === 'other.invalid') {
          unexpectedRequests.push(request.url());
        }
      });
      const errors = await fixture(page, true, {
        ...defaultOwner, id: `owner-${owner}`, name: `Owner ${owner}`, resolved_permissions: [],
        accounts: [{ id: accountId, name: `Personal ${owner}` }],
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
      const panel = page.getByRole('region', { name: title, exact: true });
      await expectVaultLinks(panel);
      if (mobile) {
        await expect(page.getByRole('button', { name: '개방형 탐색' })).toHaveAttribute('aria-expanded', 'false');
      } else {
        await expect(menuItem).toHaveAttribute('aria-current', 'page');
        await settings.getByRole('button', { name: '설정 개요', exact: true }).click();
        await page.getByRole('region', { name: '계정', exact: true }).getByRole('button', { name: new RegExp(title) }).click();
        await expect(page).toHaveURL(/\/settings\/password-manager$/);
        await expectVaultLinks(panel);
      }

      await page.goto('/settings/password-manager?redirect=https%3A%2F%2Fother.invalid%2Fitem&item=malformed%2Fid#https://other.invalid');
      await expectVaultLinks(panel);
      await expect(panel).not.toContainText(/other\.invalid|malformed/);
      expect(unexpectedRequests).toEqual([]);
      expect(errors).toEqual([]);

      // Fulfill this exact navigation locally before any network connection.
      // The outer route still blocks every other provider request.
      let headers;
      await context.route(destinations[0], async route => {
        headers = await route.request().allHeaders();
        await route.fulfill({ contentType: 'text/html', body: '<title>Fixture</title>' });
      });
      const popupReady = page.waitForEvent('popup');
      await panel.locator(`a[href="${destinations[0]}"]`).click();
      const popup = await popupReady;
      await popup.waitForLoadState();
      expect(popup.url()).toBe(destinations[0]);
      expect(headers.referer).toBeUndefined();
      expect(await popup.evaluate(() => [window.opener, document.referrer])).toEqual([null, '']);
      expect(unexpectedRequests).toEqual([]);
    });
  }

  for (const [state, signedIn, heading] of [
    ['signed-out visitor', false, 'Welcome Back'],
    ['user without an owned account', true, 'Account Approved'],
  ]) {
    test(`a ${state} cannot reach the vault panel`, async ({ page }) => {
      const errors = await fixture(page, signedIn, { ...defaultOwner, accounts: [] });
      await page.goto('/settings/password-manager');
      await expect(page.getByRole('heading', { name: heading })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Personal password manager' })).toHaveCount(0);
      await expect(page.locator('a[href*="bitwarden"]')).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }
});
