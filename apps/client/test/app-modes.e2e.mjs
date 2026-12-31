// Workspaces in a real browser (docs/app-modes.md): old URLs, URL inference,
// switching with a session draft and Back, the mobile header, a different
// user on the same tab, the common Security hub, and Assistant intake.
//
// 실행: PLAYWRIGHT_TEST_MATCH=app-modes.e2e.mjs npx playwright test --config test/playwright.config.mjs
import { test, expect } from '@playwright/test';
import { cliCatalog } from '../src/cli/catalog.ts';

const ADMIN = ['admin.access', 'agent_sessions.use', 'tickets.create', 'business.manage', 'marketing.manage', 'admin.agents', 'terminals.use', 'cli_memory.use'];
const SECRET = 'sk-e2e-SENTINEL';
const account = { id: 'modes-account', name: 'Main', owner_user_id: 'modes-user' };
const partner = { id: 'partner-account', name: 'Partner', owner_user_id: 'other' };
const host = { manager_id: 'modes-host', instance_id: 'instance', hostname: 'host', name: 'Host', clis: ['codex'], last_seen_at: new Date().toISOString() };
const session = {
  manager_id: host.manager_id, manager_name: 'Host', cli: 'codex', session_id: 'modes-session', title: 'Modes session', cwd: '/repo',
  status: 'ready', available_modes: [], current_mode: null, config_options: [], available_commands: [], pending_permissions: [],
  pending_elicitations: [], updated_at: new Date().toISOString(),
};
const SESSION_PATH = `/sessions/${host.manager_id}/codex/${session.session_id}`;

async function fixture(page, {
  permissions = ADMIN,
  userId = 'modes-user',
  accounts = [account],
  projects = [{ id: 'p1', name: 'Mobile app', account_id: account.id }],
  ticketFailures = 0,
  operators = [],
  seed = null,
} = {}) {
  const state = { requests: [], tickets: [], errors: [] };
  page.on('pageerror', (e) => state.errors.push(e.message));
  await page.addInitScript(({ accountId, seed }) => {
    if (!sessionStorage.getItem('modes-e2e-seeded')) {
      sessionStorage.setItem('modes-e2e-seeded', '1');
      localStorage.setItem('locale', 'en');
      localStorage.setItem('awb.locale', 'en');
      localStorage.setItem('auth_token', 'modes-e2e');
      localStorage.setItem('currentAccountId', accountId);
      for (const [k, v] of Object.entries(seed?.local ?? {})) localStorage.setItem(k, v);
      for (const [k, v] of Object.entries(seed?.session ?? {})) sessionStorage.setItem(k, v);
    }
    window.EventSource = class extends EventTarget { readyState = 1; close() { this.readyState = 2; } };
  }, { accountId: account.id, seed });
  let failures = ticketFailures;
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api/, '');
    const method = request.method();
    state.requests.push(`${method} ${path}`);
    let status = 200;
    let body = [];
    if (path === '/auth/me') body = { id: userId, name: 'Modes User', role: 'admin', status: 'active', resolved_permissions: permissions, accounts };
    else if (path === '/auth/setup-status') body = { needs_setup: false };
    else if (path === '/cli-catalog') body = { clis: cliCatalog() };
    else if (path === '/accounts') body = accounts;
    else if (path === '/agent-sessions/hosts') body = [host];
    else if (path.endsWith(`/${session.session_id}/usage-limits`)) body = { events: [] };
    else if (path.endsWith(`/sessions/${session.session_id}`)) body = { session, live: session, events: [], next_before: null };
    else if (path.startsWith('/agent-sessions/') && path.endsWith('/sessions')) body = [session];
    else if (path === '/projects') body = projects.map((p) => ({ ...p, secret: SECRET }));
    else if (path === '/tickets' && method === 'POST') {
      const input = request.postDataJSON();
      const owner = request.headers()['x-account-id'];
      const existing = state.tickets.find((t) => t.key === input.operational_dedupe_key);
      if (existing) body = { id: existing.id, title: existing.title, account_id: owner, replayed: true };
      else {
        const ticket = { id: `t${state.tickets.length + 1}`, title: input.title, key: input.operational_dedupe_key, owner };
        state.tickets.push(ticket);
        if (failures > 0) { failures -= 1; status = 502; body = { error: 'Bad gateway' }; }
        else { status = 201; body = { id: ticket.id, title: ticket.title, account_id: owner }; }
      }
    }
    else if (/credential|password|vault|api-keys|secret/i.test(path)) body = [];
    // A cloud engine: speech in and out work, calling an operator by name does not.
    else if (path === '/voice/config') body = { stt: { ready: operators.length > 0 }, tts: { ready: operators.length > 0 }, wake: { ready: false } };
    else if (path === '/voice/operators') body = { operators };
    else if (path.endsWith('/models')) body = { models: [] };
    else if (path === '/business/companies') body = [];
    else if (path.startsWith('/business/mail')) body = { messages: [], total: 0, offset: 0, limit: 50, connections: [], connectors: [], credentials: [] };
    else if (path === '/marketing/inbox') body = { total: 0, campaigns: [] };
    else if (path.includes('/unread') || path.includes('/counts') || path.includes('/mentions')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return state;
}

const label = (page) => page.getByTestId('workspace-label');
async function expectWorkspace(page, id, title) {
  await expect(page.locator('html')).toHaveAttribute('data-workspace', id);
  await expect(label(page)).toContainText(title);
}
async function switchTo(page, id) {
  await page.getByTestId('workspace-switcher').click();
  await page.locator(`[data-workspace-option="${id}"]`).click();
}

test('first visit lands on the Assistant; old URLs and aliases still resolve', async ({ page }) => {
  const state = await fixture(page);
  await page.goto('/');
  await expect(page).toHaveURL(/\/assistant$/);
  await expectWorkspace(page, 'assistant', 'Assistant');
  for (const [from, to] of [
    ['/ws/old-account/tickets', '/tickets'],
    ['/boards/b1', '/tickets'],
    ['/agents/a1', '/sessions'],
    ['/dashboard', '/sessions'],
    ['/orchestration/teams', '/teams'],
    ['/settings/members', '/settings/users'],
    ['/users', '/settings/users'],
    ['/settings/workspace', '/settings/defaults'],
    ['/settings/ownership', '/settings/defaults'],
    ['/admin/skills', '/skills'],
    ['/credentials', '/settings/credentials'],
    ['/admin/agent-manager', '/hosts'],
  ]) {
    await page.goto(from);
    await expect(page, `${from} → ${to}`).toHaveURL(new RegExp(`${to.replace(/\//g, '\\/')}(\\?.*)?$`));
  }
  expect(state.errors).toEqual([]);
});

for (const width of [1280, 390]) {
  test(`direct entry infers the workspace from the URL at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page);
    for (const [path, id, title, short] of [
      ['/business/mail', 'business', 'Business operations', 'Business'],
      ['/missions', 'automation', 'Automation & AI', 'Automation'],
      ['/sessions', 'dev', 'Dev', 'Dev'],
      ['/dev/hosts', 'dev', 'Dev', 'Dev'],
      ['/assistant', 'assistant', 'Assistant', 'Assistant'],
    ]) {
      await page.goto(path);
      await expectWorkspace(page, id, width > 767 ? title : short);
      await expect(page).toHaveTitle(new RegExp(`${title} · AWB`));
    }
    // Settings are common: on a fresh tab they open in the default frame and keep their URL.
    await page.goto('/settings/credentials');
    await expect(page).toHaveURL(/\/settings\/credentials$/);
    await expect(page.locator('html')).toHaveAttribute('data-workspace', /assistant|automation|dev|business/);
  });
}

test('an unknown address shows a not-found page inside the frame with a way home', async ({ page }) => {
  await fixture(page);
  await page.goto('/sessions');
  await expectWorkspace(page, 'dev', 'Dev');
  await page.goto('/no-such-page');
  await expectWorkspace(page, 'dev', 'Dev');
  await expect(page.getByTestId('not-found')).toBeVisible();
  await expect(page.getByTestId('app-header')).toBeVisible();
  await page.getByTestId('not-found').getByRole('link').click();
  await expect(page).toHaveURL(/\/dev$/);
});

test('a session and its composer draft survive switching workspaces, and Back walks the same way', async ({ page }) => {
  await fixture(page);
  await page.goto(SESSION_PATH);
  await expectWorkspace(page, 'dev', 'Dev');
  const composer = page.locator('.awb-composer-input');
  await expect(composer).toBeVisible();
  await composer.fill('half-written prompt that must survive');

  await switchTo(page, 'automation');
  await expect(page).toHaveURL(/\/automation$/);
  await expectWorkspace(page, 'automation', 'Automation & AI');
  await page.goto('/chat');
  await expect(page.locator('html')).toHaveAttribute('data-workspace', 'automation');

  await switchTo(page, 'dev');
  await expect(page).toHaveURL(new RegExp(`${SESSION_PATH}$`));
  await expect(page.locator('.awb-composer-input')).toHaveValue('half-written prompt that must survive');

  await page.goBack();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(page.locator('html')).toHaveAttribute('data-workspace', 'automation');
  await page.goBack();
  await expect(page).toHaveURL(/\/automation$/);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${SESSION_PATH}$`));
  await expectWorkspace(page, 'dev', 'Dev');
  await expect(page.locator('.awb-composer-input')).toHaveValue('half-written prompt that must survive');
});

test('mobile header: every control is at least 44px, nothing scrolls sideways, and the switcher works', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await fixture(page);
  await page.goto('/assistant');
  const header = page.getByTestId('app-header');
  await expect(header).toBeVisible();
  const controls = header.locator('button:visible, a:visible');
  const count = await controls.count();
  expect(count).toBeGreaterThan(3);
  for (let i = 0; i < count; i += 1) {
    const box = await controls.nth(i).boundingBox();
    const name = (await controls.nth(i).getAttribute('aria-label')) || (await controls.nth(i).textContent());
    expect(box.height, `${name} height`).toBeGreaterThanOrEqual(44);
    expect(box.width, `${name} width`).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width, `${name} inside the viewport`).toBeLessThanOrEqual(390);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  // The mentions list opens inside the screen, not to the right of its button.
  await header.locator('button', { hasText: '@' }).click();
  const mentions = await page.locator('.awb-mentions').boundingBox();
  expect(mentions.x).toBeGreaterThanOrEqual(0);
  expect(mentions.x + mentions.width).toBeLessThanOrEqual(390);
  await page.mouse.click(195, 700);
  await expect(page.locator('.awb-mentions')).toHaveCount(0);

  await page.getByTestId('workspace-switcher').click();
  const options = page.locator('[data-workspace-option]');
  // Assistant, Dev, Business, Inventory, Health, Automation & AI.
  await expect(options).toHaveCount(6);
  for (let i = 0; i < 6; i += 1) {
    const box = await options.nth(i).boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  await page.keyboard.press('Escape');
  await expect(options).toHaveCount(0);
  await switchTo(page, 'business');
  await expect(page).toHaveURL(/\/business\/home$/);
  await expectWorkspace(page, 'business', 'Business');
  expect(state.errors).toEqual([]);
});

test('the voice support switch works at the top at every width, and the header still fits', async ({ page }) => {
  const operator = { id: 'op', name: 'Jarvis', aliases: [], manager_id: host.manager_id, cli: 'codex', session_id: session.session_id, cwd: '/repo', title: 'Operator' };
  const state = await fixture(page, { permissions: [...ADMIN, 'voice.use'], operators: [operator] });
  await page.goto('/assistant');
  const header = page.getByTestId('app-header');
  const toggle = page.getByRole('switch', { name: /^(👂 ?)?Voice support/ });
  for (const width of [1280, 1100, 768, 430, 390, 360, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const phone = width <= 767;
    await expect(header.getByRole('button', { name: 'Open navigation' })).toHaveCount(phone ? 1 : 0);
    // The narrowest phones have no room for one more 44px button: the switch is in the account menu there.
    if (width === 320) {
      await expect(toggle).toHaveCount(0);
      await page.getByTestId('account-menu').click();
    }
    await expect(toggle).toHaveCount(1);
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.awb-toasts')).toContainText('Voice support is on');
    // Nothing overlaps, nothing is cut off, and the workspace name keeps room to be read.
    const { boxes, scroll, name } = await header.evaluate((node) => {
      const inRow = [...node.querySelectorAll('button, a')].filter((el) => el.offsetParent && !el.closest('.awb-popover'));
      return {
        boxes: inRow.map((el) => {
          const { x, width: w, height } = el.getBoundingClientRect();
          return { label: el.getAttribute('aria-label') || el.textContent, x, right: x + w, width: w, height };
        }).sort((one, other) => one.x - other.x),
        scroll: [document.documentElement.scrollWidth, node.scrollWidth],
        name: node.querySelector('[data-testid="workspace-label"]').getBoundingClientRect().width,
      };
    });
    for (const [i, box] of boxes.entries()) {
      expect(box.right, `${box.label} inside ${width}px`).toBeLessThanOrEqual(width);
      if (i) expect(box.x, `${box.label} beside ${boxes[i - 1].label} at ${width}px`).toBeGreaterThanOrEqual(boxes[i - 1].right - 0.5);
      if (phone) expect(Math.min(box.width, box.height), `${box.label} at ${width}px`).toBeGreaterThanOrEqual(44);
    }
    expect(Math.max(...scroll), `sideways scroll at ${width}px`).toBeLessThanOrEqual(width);
    expect(name, `workspace name at ${width}px`).toBeGreaterThanOrEqual(50);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
  }
  expect(state.requests.filter((r) => r === 'PUT /voice/support').length).toBeGreaterThanOrEqual(14);
  expect(state.errors).toEqual([]);
});

test('a different user on the same tab starts at their own home and sees nothing of the previous user', async ({ page }) => {
  const previous = JSON.stringify([{ key: 'intake:prev', workspace: 'dev', kind: 'dev.ticket', title: 'Previous user private result', status: 'created', path: '/tickets?ticket=prev', at: new Date().toISOString() }]);
  await fixture(page, {
    userId: 'next-user',
    seed: {
      local: {
        'awb.ws.v1:modes-user:modes-account:assistant-results': previous,
        'awb.ws.v1:modes-user:modes-account:workspace': JSON.stringify('automation'),
        'awb.assistant.draft:modes-user:modes-account': 'previous draft',
      },
      session: { 'awb.ws.lastUser': 'modes-user', 'awb.assistant.draft:modes-user:modes-account': 'previous draft' },
    },
  });
  await page.goto('/tickets?ticket=prev');
  await expect(page).toHaveURL(/\/assistant$/);
  await expect(page.getByTestId('assistant-home')).toBeVisible();
  await expect(page.getByTestId('assistant-recent')).not.toContainText('Previous user private result');
  await expect(page.locator('#assistant-request')).toHaveValue('');
});

test('Settings → Security is one click from the header in every workspace and never shows a secret value', async ({ page }) => {
  const state = await fixture(page);
  for (const home of ['/assistant', '/dev', '/business/home', '/automation']) {
    await page.goto(home);
    await expect(page.getByTestId('app-header')).toBeVisible();
    await expect(page.locator('body')).not.toContainText(SECRET);
    const secretCalls = state.requests.filter((r) => /credential|password|vault|api-keys|secret/i.test(r));
    expect(secretCalls, `${home} requested secrets`).toEqual([]);
    await page.getByTestId('app-header').getByRole('button', { name: 'Security', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/security$/);
    await expect(page.locator('body')).toContainText('Personal passwords — your own vault');
    await expect(page.locator('body')).toContainText('Account, team and project credentials used by resources');
    await expect(page.locator('body')).not.toContainText(SECRET);
  }
});

test('Assistant: projects in two accounts → asks which account; the result links to the new ticket in Dev', async ({ page }) => {
  const state = await fixture(page, {
    accounts: [account, partner],
    projects: [{ id: 'p1', name: 'Mobile app', account_id: account.id }, { id: 'p2', name: 'Partner portal', account_id: partner.id }],
  });
  await page.goto('/assistant');
  await page.locator('#assistant-request').fill('Login button crashes on Android, please fix');
  await page.getByRole('button', { name: 'Create' }).click();
  const card = page.getByTestId('assistant-result');
  await expect(card).toHaveAttribute('data-status', 'choose');
  expect(state.tickets).toHaveLength(0);
  await card.getByRole('button', { name: /Partner portal · Partner/ }).click();
  await expect(card).toHaveAttribute('data-status', 'created');
  expect(state.tickets).toHaveLength(1);
  expect(state.tickets[0].owner).toBe(partner.id);
  await card.getByRole('link', { name: /Open it/ }).click();
  await expect(page).toHaveURL(/\/tickets\?ticket=t1$/);
  await expectWorkspace(page, 'dev', 'Dev');
});

test('Assistant: an error offers a retry that creates nothing twice; no permission sends nothing', async ({ page }) => {
  const state = await fixture(page, { ticketFailures: 1 });
  await page.goto('/assistant');
  await page.locator('#assistant-request').fill('Login crashes, please fix');
  await page.keyboard.press('Control+Enter');
  const card = page.getByTestId('assistant-result');
  await expect(card).toHaveAttribute('data-status', 'failed');
  await card.getByRole('button', { name: /retry|다시 시도/i }).click();
  await expect(card).toHaveAttribute('data-status', 'replayed');
  expect(state.tickets).toHaveLength(1);
});

test('Assistant: without permission the card says so and nothing is sent', async ({ page }) => {
  const state = await fixture(page, { permissions: ['agent_sessions.use'] });
  await page.goto('/assistant');
  await page.locator('#assistant-request').fill('Login crashes, please fix');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByTestId('assistant-result')).toHaveAttribute('data-status', 'denied');
  expect(state.requests.filter((r) => r.startsWith('POST '))).toEqual([]);
});
