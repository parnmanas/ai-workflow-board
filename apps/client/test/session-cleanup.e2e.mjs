import { test, expect } from '@playwright/test';
import { cliCatalog } from '../src/cli/catalog.ts';

for (const width of [1280, 390]) test('session retention and recovery at ' + width, async ({ page }) => {
  test.setTimeout(90000);
  const height = width === 390 ? 844 : 940;
  await page.setViewportSize({ width, height });
  const account = { id: 'account', name: 'Personal', owner_user_id: 'u' };
  const host = { id: 'host', name: 'Rolf' };
  const defaults = { enabled: true, days: 10, trash_days: 7 };
  let override = null;
  const at = '2026-12-14T03:00:00Z';
  const last = { at, count: 4, size_bytes: 2510928811, purged: 0, skipped: { recent: 18, running: 3, pinned: 2, operator: 1 } };
  const items = ['세션 목록의 스크롤 위치 복구', 'CI 테스트 실패 원인 확인과 재시도', 'Agent Manager 자동 업데이트 설정 검토', '새 호스트 연결 가이드'].map((title, i) => ({
    title, cli: ['codex','claude','opencode','hermes'][i], session_id: String(i), size_bytes: [2190899211, 297029600, 15000000, 8000000][i], last_used_at: '2026-11-25T03:01:00Z',
  }));
  let trash = items.slice(0, 2).map(r => ({ ...r, expires_at: '2026-12-20T03:01:00Z', trash_id: r.session_id }));
  const actions = [];
  let pinned = false;
  const live = { session_id: 'example', cli: 'codex', manager_id: host.id, manager_name: host.name, cwd: '/repo', title: '테스트 세션',
    status: 'ready', config_options: [], available_modes: [], available_commands: [], pending_permissions: [], pending_elicitations: [], updated_at: at };
  await page.addInitScript(() => {
    localStorage.setItem('awb.locale', 'ko');
    localStorage.setItem('auth_token','fixture');
    localStorage.setItem('currentAccountId','account');
    window.EventSource = class extends EventTarget { readyState = 1; close() {} };
  });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(4);
    let body = [];
    if (path === '/auth/me') body = { id: 'u', name: 'User', status: 'active', role: 'admin',
      resolved_permissions: ['admin.access','agent_sessions.use'], accounts: [account] };
    else if (path === '/auth/setup-status') body = { needs_setup: false };
    else if (path === '/cli-catalog') body = { clis: cliCatalog() };
    else if (path === '/accounts') body = [account];
    else if (path === '/agent-sessions/hosts') body = [{ manager_id: host.id, name: host.name, clis: ['codex'], last_seen_at: at }];
    else if (path.endsWith('/sessions/example')) body = { session: live, live, events: [] };
    else if (path.endsWith('/sessions')) body = [live];
    else if (path.endsWith('/usage-limits')) body = { events: [] };
    else if (path.endsWith('/models')) body = { models: [] };
    else if (path === '/voice/operators') body = { operators: [] };
    else if (path === '/voice/config') body = { stt: {}, tts: {}, wake: {} };
    else if (path.includes('/unread') || path.endsWith('counts')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    else if (path === '/agent-sessions/cleanup') {
      const req = route.request().postDataJSON();
      actions.push(req.action);
      if (req.action === 'set') override = req.policy;
      if (req.action === 'restore') trash = trash.filter(r => r.trash_id !== req.trash_id);
      if (req.action === 'pin' && req.pinned !== undefined) pinned = req.pinned;
      body = req.action === 'pin' ? { pinned } : req.action === 'preview' ? { ...last, items } : req.action === 'trash' ? { items: trash, last } :
        { account: defaults, effective: override || defaults, override, hosts: [host] };
    }
    await route.fulfill({ json: body });
  });
  await page.goto('/hosts?tab=cleanup');
  const panel = page.locator('.session-cleanup');
  const capture = async name => {
    await expect(panel).toBeVisible();
    expect(await panel.evaluate(el => [...el.querySelectorAll('input, button, select, .sc-row')].every(c => {
      const r = c.getBoundingClientRect();
      return r.width > 0 && r.left >= 0 && r.right <= window.innerWidth && c.scrollWidth <= c.clientWidth + 1;
    }))).toBe(true);
    if (process.env.CLEANUP_SHOTS) {
      await expect(page.getByText('저장했습니다')).toHaveCount(0, { timeout: 8000 });
      await page.locator('[role=tabpanel]').first().evaluate(el => { el.scrollTop = 0; });
      await page.screenshot({ path: process.env.CLEANUP_SHOTS + '/' + name + '-' + width + '.png' });
      await page.setViewportSize({ width, height: 1800 });
      await panel.screenshot({ path: process.env.CLEANUP_SHOTS + '/' + name + '-panel-' + width + '.png' });
      await page.setViewportSize({ width, height });
    }
  };
  await expect(panel.locator('form')).toBeVisible({ timeout: 40000 });
  await capture('defaults');
  await page.locator('#sc-host').selectOption('host');
  await expect(panel.getByText('정리 미리보기')).toBeEnabled();
  await capture('last');
  await panel.getByText('계정 기본값 사용').click();
  await panel.getByRole('spinbutton').first().fill('14');
  await panel.locator('button[type=submit]').click();
  await expect.poll(() => override?.days).toBe(14);
  await panel.getByText('정리 미리보기').click();
  await expect(panel.getByText(items[0].title)).toBeVisible();
  await capture('preview');
  await panel.getByText(/^휴지통 \(/).click();
  await capture('trash');
  await panel.locator('.sc-row button').first().click();
  await expect(panel.locator('.sc-row')).toHaveCount(1);
  await panel.getByText('정리 미리보기').click();
  await panel.getByText('지금 정리').click();
  await page.getByRole('dialog').getByRole('button', { name: '지금 정리' }).click();
  await expect.poll(() => actions.includes('run')).toBe(true);
  await page.goto('/sessions/host/codex/example');
  await page.getByRole('button', { name: '세션 메뉴' }).click();
  await page.getByText('보관(고정)').click();
  const unpin = page.getByText('세션 고정 해제');
  await expect(unpin).toBeVisible();
  if (process.env.CLEANUP_SHOTS) await page.screenshot({ path: process.env.CLEANUP_SHOTS + '/pin-' + width + '.png' });
  await unpin.click();
  await expect.poll(() => pinned).toBe(false);
});
