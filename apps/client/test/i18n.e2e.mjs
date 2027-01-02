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
    else if (path === '/site-access/vault/handoffs') body = { handoffs: [] };
    else if (path === '/site-access/vault/otp-proposals') body = { proposals: [] };
    else if (path === '/site-access/vault/payments') body = { payments: [] };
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
    // The signed-in user's name lives in the header account menu (docs/app-modes.md "화면 틀과 모바일").
    await expect(page.getByTestId('account-menu')).toHaveAccessibleName(/저장$/);
    await expect(page.getByText('설정 / Settings / 日本語', { exact: true })).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test.describe('Password manager', () => {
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
        // The page reads the login list, the pending sign-in help requests, the one-time code keys
        // waiting for approval and the payment requests; nothing else.
        const listing = request.method() === 'GET' && ['/api/site-access/vault', '/api/site-access/vault/handoffs',
          '/api/site-access/vault/otp-proposals', '/api/site-access/vault/payments'].includes(url.pathname);
        const privateApi = isApi && !listing && /(?:credential|password|vault|reference|\/(?:items?|refs?)(?:\/|$))/i.test(url.pathname);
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
      // Settings › Security groups the personal vault, credentials and API keys (docs/app-modes.md "보안").
      await expect(sidebar.getByRole('button', { name: 'Security', exact: true })).toBeVisible();
      await sidebar.getByTestId('language-select').selectOption('ko');
      const settings = sidebar.getByRole('region', { name: '설정', exact: true });
      const title = '비밀번호 관리자';
      // A Settings group row only folds and unfolds (docs/app-modes.md "사이드바"); its screens are the rows under it.
      const group = settings.getByRole('button', { name: '보안', exact: true });
      await expect(group).toHaveAttribute('aria-expanded', 'false');
      await group.click();
      await expect(group).toHaveAttribute('aria-expanded', 'true');
      await expect(page).toHaveURL(/\/library$/);
      const menuItem = settings.getByRole('button', { name: title, exact: true });
      await expect(menuItem.locator('xpath=following-sibling::*[1]')).toHaveAccessibleName('인증 정보');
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
        await expect(page.getByRole('button', { name: '메뉴 열기' })).toHaveAttribute('aria-expanded', 'false');
      } else {
        await expect(menuItem).toHaveAttribute('aria-current', 'page');
        await settings.getByRole('button', { name: '설정 개요', exact: true }).click();
        await page.getByRole('region', { name: '보안', exact: true }).getByRole('button', { name: new RegExp(title) }).click();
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

  test('old device links open the central vault without an activation step', async ({ page }) => {
    const errors = await fixture(page, true);
    for (const path of ['/settings/agent-site-access', '/settings/agent-site-access?view=logins']) {
      await page.goto(path);
      await expect(page).toHaveURL(/\/settings\/password-manager$/);
      await expect(page.getByRole('heading', { name: 'AWB account vault' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Add login' })).toBeVisible();
    }
    expect(errors).toEqual([]);
  });

  test('a team account cannot open the central vault or backup importer', async ({ page }) => {
    const team = { ...defaultOwner, accounts: [{ id: 'team', name: 'Shared', kind: 'team', owner_user_id: defaultOwner.id }] };
    await fixture(page, true, team);
    await page.goto('/settings/password-manager');
    await expect(page.getByText('Switch to your personal account to use the password manager.')).toBeVisible();
    await expect(page.getByRole('region', { name: 'AWB account vault' })).toHaveCount(0);
  });

  for (const [state, signedIn, heading] of [
    ['signed-out visitor', false, 'Welcome Back'],
    ['user without an owned account', true, 'Account Approved'],
  ]) {
    test(`a ${state} cannot reach the vault panel`, async ({ page }) => {
      const errors = await fixture(page, signedIn, { ...defaultOwner, accounts: [] });
      await page.goto('/settings/password-manager');
      await expect(page.getByRole('heading', { name: heading })).toBeVisible();
      await expect(page.getByRole('region', { name: 'AWB account vault' })).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }
});
