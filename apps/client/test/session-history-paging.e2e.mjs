import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import helmet from 'helmet';
import { cliCatalog } from '../src/cli/catalog.ts';

const message = (index) => `History message ${String(index).padStart(3, '0')}`;
const event = (index) => ({ id: `event-${index}`, seq: index + 1, type: 'text', turn_id: `turn-${index}`,
  payload: { text: message(index) }, created_at: '2026-11-18T10:00:00.000Z' });
const events = (from, to) => Array.from({ length: to - from }, (_, i) => event(from + i));

async function fixture(page) {
  const reads = [];
  const pending = [];
  const account = { id: 'history-account', name: 'Personal', owner_user_id: 'history-user' };
  const host = { manager_id: 'history-host', instance_id: 'instance', hostname: 'host', name: 'Host',
    clis: ['codex'], last_seen_at: new Date().toISOString() };
  const live = { manager_id: host.manager_id, manager_name: 'Host', cli: 'codex', session_id: 'history-session',
    title: 'Paged conversation', cwd: '/repo', status: 'ready', available_modes: [], current_mode: null,
    config_options: [], available_commands: [], pending_permissions: [], pending_elicitations: [],
    updated_at: new Date().toISOString() };
  await page.addInitScript((accountId) => {
    localStorage.setItem('locale', 'en');
    localStorage.setItem('auth_token', 'history-test');
    localStorage.setItem('currentAccountId', accountId);
    window.EventSource = class extends EventTarget {
      readyState = 1;
      constructor() { super(); window.historyTestStream = this; }
      close() { this.readyState = 2; }
    };
  }, account.id);
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api/, '');
    let body = [];
    if (path === '/auth/me') body = { id: 'history-user', name: 'User', role: 'admin', status: 'active',
      resolved_permissions: ['agent_sessions.use'], accounts: [account] };
    else if (path === '/auth/setup-status') body = { needs_setup: false };
    else if (path === '/cli-catalog') body = { clis: cliCatalog() };
    else if (path === '/accounts') body = [account];
    else if (path === '/agent-sessions/hosts') body = [host];
    else if (path.endsWith('/history-session/usage-limits')) body = { events: [] };
    else if (path.endsWith('/sessions/history-session')) {
      const before = url.searchParams.get('before');
      reads.push(before);
      if (before) {
        return new Promise(resolve => pending.push({ before, route, resolve }));
      }
      body = { session: live, live, events: events(40, 80), next_before: 'event-40' };
    }
    else if (path.endsWith('/sessions')) body = [live];
    else if (path === '/voice/config') body = { stt: { ready: false }, tts: { ready: false }, wake: { ready: false } };
    else if (path === '/voice/operators') body = { operators: [] };
    else if (path.endsWith('/models')) body = { models: [] };
    else if (path.includes('/unread') || path.includes('/counts')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto(`/sessions/${host.manager_id}/codex/${live.session_id}`);
  return {
    reads,
    live,
    async respond(before, from, to, next, error = null) {
      await expect.poll(() => pending.some(item => item.before === before)).toBe(true);
      const index = pending.findIndex(item => item.before === before);
      const item = pending.splice(index, 1)[0];
      await item.route.fulfill({ status: error ? 503 : 200, contentType: 'application/json',
        body: JSON.stringify(error ? { error } : { session: live, live, events: events(from, to), next_before: next }) });
      item.resolve();
    },
    async emit(index, text = message(index)) {
      await page.evaluate(data => window.historyTestStream.dispatchEvent(new MessageEvent('agent_session_event', {
        data: JSON.stringify(data),
      })), { manager_id: host.manager_id, cli: 'codex', session_id: live.session_id, event: { ...event(index), payload: { text } } });
    },
  };
}

for (const width of [1280, 390]) {
  test(`session workspace files upload and add paths to the draft at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    const { live } = await fixture(page);
    const base = '**/api/agent-sessions/hosts/history-host/codex/sessions/history-session';
    const uploaded = [];
    const sent = [];
    await page.route(base + '/workspace-files*', async route => {
      const req = route.request();
      expect(req.headers()['x-account-id']).toBe('history-account');
      if (req.method() === 'POST') {
        const body = req.postDataJSON();
        uploaded.push(body);
        if (body.name === 'taken.zip') return route.fulfill({ status: 409, json: { error: 'file_exists' } });
        return route.fulfill({ json: { path: body.path + '/' + body.name, size: Buffer.from(body.base64, 'base64').length } });
      }
      const path = new URL(req.url()).searchParams.get('path');
      expect(['', 'reports']).toContain(path);
      return route.fulfill({ json: { path, truncated: false, entries: path
        ? [{ name: 'taken.zip', type: 'file' }]
        : [{ name: 'reports', type: 'directory' }, { name: 'notes.txt', type: 'file' }] } });
    });
    await page.route(base + '/prompt', async route => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({ json: { turn_id: 'fixture-turn', live } });
    });
    // Workspace files sits in the composer's + menu.
    const open = { click: async () => {
      await page.getByRole('button', { name: 'Add to prompt' }).click();
      await page.getByRole('menuitem', { name: 'Workspace files' }).click();
    } };
    const dialog = page.getByRole('dialog', { name: 'Workspace files' });
    const prompt = page.getByRole('textbox', { name: 'Prompt' });
    await prompt.fill('Compare these files');
    await open.click();
    await dialog.getByRole('button', { name: 'Open folder reports' }).click();
    await dialog.getByRole('button', { name: 'Up one level' }).click();
    await dialog.getByRole('button', { name: 'Add notes.txt to prompt' }).click();
    await expect(prompt).toHaveValue('Compare these files\n./notes.txt');

    await open.click();
    await dialog.getByRole('button', { name: 'Open folder reports' }).click();
    await expect(dialog.getByRole('button', { name: 'Upload from device' })).toBeEnabled();
    const zip = Buffer.from('504b0506' + '00'.repeat(18), 'hex');
    async function choose(name, buffer) {
      const chooser = page.waitForEvent('filechooser');
      await dialog.getByRole('button', { name: 'Upload from device' }).click();
      await (await chooser).setFiles({ name, mimeType: 'application/zip', buffer });
    }
    await choose('large.zip', Buffer.alloc(5 * 1024 * 1024 + 1));
    await expect(dialog.getByRole('alert')).toHaveText('Files must be 5 MiB or smaller.');
    expect(uploaded).toHaveLength(0);
    await choose('taken.zip', zip);
    await expect(dialog.getByRole('alert')).toContainText('A file with that name already exists.');
    await choose('자료 1.zip', zip);
    await expect(dialog).not.toBeVisible();
    expect(uploaded[1]).toEqual({ path: 'reports', name: '자료 1.zip', base64: zip.toString('base64') });
    const text = 'Compare these files\n./notes.txt\n./reports/자료 1.zip';
    await expect(prompt).toHaveValue(text);
    expect(sent).toEqual([]);
    await page.locator('.awb-session-composer').getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => sent).toEqual([{ text }]);
  });
}

test('session workspace files recover after a host error and accept empty files', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('awb.locale', 'ko'));
  await fixture(page);
  const endpoint = '**/api/agent-sessions/hosts/history-host/codex/sessions/history-session/workspace-files*';
  let supported = false;
  await page.route(endpoint, async route => {
    if (!supported) return route.fulfill({ status: 501, json: { error: 'manager_outdated' } });
    if (route.request().method() === 'GET') return route.fulfill({ json: { path: '', entries: [], truncated: false } });
    expect(route.request().postDataJSON()).toEqual({ path: '', name: 'empty.txt', base64: '' });
    await route.fulfill({ json: { path: 'empty.txt', size: 0 } });
  });
  await page.getByRole('button', { name: '프롬프트에 추가' }).click();
  await page.getByRole('menuitem', { name: '작업 폴더 파일' }).click();
  const dialog = page.getByRole('dialog', { name: '작업 폴더 파일' });
  const upload = dialog.getByRole('button', { name: '기기에서 업로드' });
  await expect(dialog.getByRole('alert')).toContainText('매니저를 업데이트');
  await expect(upload).toBeDisabled();
  supported = true;
  await dialog.getByRole('button', { name: '다시 시도' }).click();
  await expect(dialog.getByText('빈 폴더입니다.')).toBeVisible();
  await dialog.locator('input[type=file]').setInputFiles({ name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) });
  await expect(page.locator('.awb-composer-input')).toHaveValue('./empty.txt');
});

test('session HTML preview renders under the deployed CSP and downloads the original file', async ({ page }) => {
  const session = await fixture(page);
  await expect(page.getByText(message(79), { exact: true })).toBeVisible();
  // Apply the server policy after Vite's development bootstrap, before delivering the report.
  // Load the TypeScript source with the server's decorator configuration. Client-only CI has no server build.
  const directives = JSON.parse(execFileSync(process.execPath,
    ['--import', 'tsx', '-p', 'JSON.stringify(require("./src/common/security-headers.ts").CSP_DIRECTIVES)'],
    { cwd: new URL('../../server/', import.meta.url), encoding: 'utf8' }));
  const headers = {};
  helmet.contentSecurityPolicy({ directives })({}, {
    setHeader: (name, value) => { headers[name] = value; },
  }, () => {});
  await page.evaluate(policy => {
    const meta = document.createElement('meta');
    meta.httpEquiv = 'Content-Security-Policy';
    meta.content = policy;
    document.head.append(meta);
  }, headers['Content-Security-Policy']);

  const report = '<!doctype html><meta charset="utf-8"><h1>검증 결과</h1>'
    + '<img src="/synthetic-preview-asset.svg"><script>document.querySelector("h1").textContent="Script ran"</script>';
  const requested = [];
  let assetRequests = 0;
  await page.route('**/synthetic-preview-asset.svg', route => { assetRequests++; return route.abort(); });
  await page.route('**/api/agent-sessions/hosts/history-host/codex/sessions/history-session/local-image?*', async route => {
    const req = route.request();
    requested.push(new URL(req.url()).searchParams.get('path'));
    const scoped = (await req.headerValue('authorization')) === 'Bearer history-test'
      && (await req.headerValue('x-account-id')) === 'history-account';
    await route.fulfill(scoped ? { contentType: 'text/html; charset=utf-8', body: report } : { status: 403 });
  });
  await session.emit(80, '[Report](./report.html?rev=2#section)');
  const preview = page.locator('[data-block="markdown-file"]');
  await expect(preview.locator('iframe')).toHaveAttribute('sandbox', '');
  await expect(preview.frameLocator('iframe').getByRole('heading')).toHaveText('검증 결과');
  expect(requested).toEqual(['./report.html']);
  expect(assetRequests).toBe(0);

  const [download] = await Promise.all([page.waitForEvent('download'), preview.getByRole('link').click()]);
  expect(download.suggestedFilename()).toBe('report.html');
  expect(await readFile(await download.path(), 'utf8')).toBe(report);
});

test('/clear opens a fresh session and the previous history is still reachable', async ({ page }) => {
  const { live } = await fixture(page);
  const originalPath = '/sessions/history-host/codex/history-session';
  const freshPath = '/sessions/history-host/codex/fresh-session';
  const fresh = { ...live, session_id: 'fresh-session', title: 'Fresh conversation' };
  const calls = [];
  await page.route('**/api/agent-sessions/hosts/history-host/codex/sessions/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/history-session/new-conversation')) {
      calls.push([route.request().method(), route.request().postDataJSON()]);
      if (calls.length === 1) return route.fulfill({ status: 409, json: { message: 'Host could not open a new session' } });
      return route.fulfill({ status: 201, json: fresh });
    }
    if (path.endsWith('/sessions/fresh-session')) return route.fulfill({ json: { session: fresh, live: fresh, events: [], next_before: null } });
    return route.fallback();
  });
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  const oldMessage = page.getByText(message(79), { exact: true });
  await expect(oldMessage).toBeVisible();
  await prompt.fill('/clear');
  await prompt.press('Enter');
  await expect(page.locator('.awb-session-composer').getByRole('alert')).toBeVisible();
  await expect(page).toHaveURL(originalPath);
  await expect(prompt).toHaveValue('/clear');

  await prompt.press('Enter');
  await expect(page).toHaveURL(freshPath);
  await expect(prompt).toBeEnabled();
  await expect(oldMessage).toHaveCount(0);
  await page.reload();
  await expect(prompt).toBeEnabled();
  await expect(oldMessage).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(originalPath);
  await expect(oldMessage).toBeVisible();
  expect(calls).toEqual([['POST', { title: '' }], ['POST', { title: '' }]]);
});

for (const size of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`scrolling up pages through history without moving the reader at ${size.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(size);
    const f = await fixture(page);
    const transcript = page.locator('.awb-session-transcript');
    const text = index => transcript.getByText(message(index), { exact: true });
    await expect(text(79)).toBeInViewport();
    expect(f.reads).toEqual([null]);

    await transcript.hover();
    await page.mouse.wheel(0, -20_000);
    await expect.poll(() => f.reads).toEqual([null, 'event-40']);
    await expect(transcript.getByRole('button', { name: 'Loading…', exact: true })).toBeDisabled();
    // Repeated scroll events must not enqueue another request for the same cursor.
    await transcript.evaluate(node => { for (let i = 0; i < 4; i++) node.dispatchEvent(new Event('scroll')); });
    expect(f.reads).toHaveLength(2);
    const beforeLive = (await text(40).boundingBox()).y;
    await f.emit(80);
    await expect(text(80)).toHaveCount(1);
    expect(Math.abs((await text(40).boundingBox()).y - beforeLive)).toBeLessThanOrEqual(2);

    // Move while the host is still reading. Anchor at the position when the response arrives.
    await page.mouse.wheel(0, 50);
    await expect.poll(() => transcript.evaluate(node => node.scrollTop)).toBeGreaterThan(20);
    const beforePrepend = (await text(40).boundingBox()).y;
    await f.respond('event-40', 20, 41, 'event-20'); // overlap exercises stable-id deduplication
    await expect(text(20)).toHaveCount(1);
    await expect(text(40)).toHaveCount(1);
    expect(Math.abs((await text(40).boundingBox()).y - beforePrepend)).toBeLessThanOrEqual(2);

    await page.mouse.wheel(0, -20_000);
    await expect.poll(() => f.reads).toEqual([null, 'event-40', 'event-20']);
    await f.respond('event-20', 0, 20, null, 'History page unavailable');
    await expect(transcript.getByRole('alert')).toHaveText('History page unavailable');
    const retry = transcript.getByRole('button', { name: 'Load older records', exact: true });
    await expect(retry).toBeEnabled();
    await expect(text(20)).toHaveCount(1);
    await retry.click();
    await f.respond('event-20', 0, 20, null);
    await expect(text(0)).toHaveCount(1);
    await expect(transcript.getByRole('alert')).toHaveCount(0);
    await expect(retry).toHaveCount(0);
    const rendered = await transcript.locator('[data-block="assistant"]').allTextContents();
    expect(rendered.map(value => value.trim())).toEqual(Array.from({ length: 81 }, (_, i) => message(i)));
    const requestCount = f.reads.length;
    await page.mouse.wheel(0, -20_000);
    await expect.poll(() => transcript.evaluate(node => node.scrollTop)).toBe(0);
    await transcript.evaluate(node => node.dispatchEvent(new Event('scroll')));
    expect(f.reads).toHaveLength(requestCount);
    await page.screenshot({ path: testInfo.outputPath('loaded-earlier-history.png') });
  });
}
