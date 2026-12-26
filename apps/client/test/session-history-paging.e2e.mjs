import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import helmet from 'helmet';
import { reportFrame, reportFrameHeaders } from '../../server/src/modules/agent-sessions/report-frame.ts';
import { cliCatalog } from '../src/cli/catalog.ts';

const message = (index) => `History message ${String(index).padStart(3, '0')}`;
const event = (index) => ({ id: `event-${index}`, seq: index + 1, type: 'text', turn_id: `turn-${index}`,
  payload: { text: message(index) }, created_at: '2026-11-18T10:00:00.000Z' });
const events = (from, to) => Array.from({ length: to - from }, (_, i) => event(from + i));

async function fixture(page, origin = '') {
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
    if (window.top !== window) return;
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
  await page.goto(origin + `/sessions/${host.manager_id}/codex/${live.session_id}`);
  return {
    reads,
    live,
    async respond(before, from, to, next, error = null, rows = events(from, to)) {
      await expect.poll(() => pending.some(item => item.before === before)).toBe(true);
      const index = pending.findIndex(item => item.before === before);
      const item = pending.splice(index, 1)[0];
      await item.route.fulfill({ status: error ? 503 : 200, contentType: 'application/json',
        body: JSON.stringify(error ? { error } : { session: live, live, events: rows, next_before: next }) });
      item.resolve();
    },
    async emit(index, text = message(index), type = 'text') {
      await page.evaluate(data => window.historyTestStream.dispatchEvent(new MessageEvent('agent_session_event', {
        data: JSON.stringify(data),
      })), { manager_id: host.manager_id, cli: 'codex', session_id: live.session_id, event: { ...event(index), type, payload: { text } } });
    },
  };
}

for (const width of [1280, 390]) {
  test(`live session answers render Markdown with inline and display math at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    const session = await fixture(page);
    await expect(page.getByText(message(79), { exact: true })).toBeVisible();
    await session.emit(80, '**제곱** \\(x^2\\)\n\n\\[\\frac{1}{2}\\]\n\n분수 \\(\\frac{1}\\)에서 분모가 빠졌습니다.');

    const answer = page.locator('[data-block="assistant"]').filter({ hasText: '제곱' });
    await expect(answer.locator('strong')).toHaveText('제곱');
    await expect(answer.locator('p > .katex')).toHaveCSS('font-family', /KaTeX_Main/);
    await expect(answer.locator('p > .katex .katex-html')).toBeVisible();
    await expect(answer.locator('p > .katex .katex-base')).toHaveCSS('display', 'inline-block');
    await expect(answer.locator('math msup')).toHaveText('x2');
    await expect(answer.locator('.katex-display .katex-html')).toBeVisible();
    await expect(answer.locator('math mfrac mn')).toHaveText(['1', '2']);
    await expect(answer.locator('.katex-error')).toHaveText('\\frac{1}');
    await expect(answer.locator('p').last()).toHaveText('분수 \\frac{1}에서 분모가 빠졌습니다.');
    await expect.poll(() => page.evaluate(() =>
      [...document.fonts].some(face => /KaTeX_Main/.test(face.family) && face.status === 'loaded'))).toBe(true);
  });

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

test.describe('bottom notification gestures', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 820 } });

  test('swipe dismisses just one toast without activating its session link', async ({ page }) => {
    await fixture(page);
    await expect(page.getByText(message(79), { exact: true })).toBeVisible();
    // 스와이프 대상은 touchend가 전파될 때까지 DOM에 남아 있어야 한다.
    await page.evaluate(() => {
      window.endedToasts = [];
      window.toastNavigations = [];
      const pushState = history.pushState.bind(history);
      history.pushState = (...args) => {
        window.toastNavigations.push(String(args[2]));
        return pushState(...args);
      };
      document.addEventListener('touchend', event => {
        if (event.target.closest('.awb-toasts')) window.endedToasts.push(event.target.textContent);
      }, true);
    });
    const initial = page.url();
    const notify = async id => {
      await page.evaluate(id => {
        const proposal = { id, status: 'pending', operator: { name: id },
          target: { manager_id: 'history-host', manager_name: 'Host', cli: 'codex', cli_label: 'Codex', session_id: id },
          created_at: new Date().toISOString() };
        window.historyTestStream.dispatchEvent(new MessageEvent('agent_session_proposal', {
          data: JSON.stringify({ event_type: 'agent_session_proposal', reason: 'proposed', proposal }),
        }));
      }, id);
      const toast = page.locator('.awb-toasts').getByRole('button').filter({ hasText: id });
      await expect(toast).toBeVisible();
      return toast;
    };
    const cdp = await page.context().newCDPSession(page);
    async function swipe(toast, dx, cancel = false) {
      const rect = await toast.boundingBox();
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      const touch = (type, x) => cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints: x === undefined ? [] : [{ x, y }],
      });
      await touch('touchStart', x);
      await touch('touchMove', x + dx / 2);
      await touch('touchMove', x + dx);
      await touch(cancel ? 'touchCancel' : 'touchEnd');
    }
    const first = await notify('first-proposal');
    const second = await notify('second-proposal');
    await swipe(first, -115);
    await expect(first).toHaveCount(0);
    expect(await page.evaluate(() => window.endedToasts.some(text => text.includes('first-proposal')))).toBe(true);
    await expect(second).toBeVisible();
    await swipe(second, 125, true);
    await expect(second).toHaveCSS('transform', 'none');
    await swipe(second, 25);
    await expect(second).toHaveCSS('transform', 'none');
    await swipe(second, 105);
    await expect(second).toHaveCount(0);
    expect(page.url()).toBe(initial);
    const link = await notify('tap-proposal');
    await link.tap();
    await expect(page).toHaveURL(/\/tap-proposal$/);
    const keyboard = await notify('key-proposal');
    await keyboard.press('Enter');
    await expect(page).toHaveURL(/\/key-proposal$/);
    expect(await page.evaluate(() => window.toastNavigations.filter(url => url.endsWith('/tap-proposal')))).toHaveLength(1);
    const withoutClick = await notify('no-click-proposal');
    // Chromium의 합성 click 누락을 결정적으로 재현해 정상 터치 경로를 검증한다.
    await page.evaluate(() => document.addEventListener('click', event => {
      if (event.target.closest('.awb-toasts')) event.stopImmediatePropagation();
    }, { capture: true, once: true }));
    await withoutClick.tap();
    await expect(page).toHaveURL(/\/no-click-proposal$/);
    expect(await page.evaluate(() => window.toastNavigations.filter(url => url.endsWith('/no-click-proposal')))).toHaveLength(1);
  });
});

test('session HTML preview renders under the deployed CSP and downloads the original file', async ({ page, baseURL }) => {
  // Every module of the page goes through page.route() below. Alone that takes seconds, late in the full run on a busy computer half a minute.
  test.setTimeout(90_000);
  // A sandboxed frame can issue requests before Playwright attaches to its
  // renderer. Serve its media on a real socket and pass the app through to Vite.
  const media = [];
  let assetRequests = 0;
  const dynamic = [];
  const blocked = [];
  let clip;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const server = createServer((req, res) => {
    if (req.url === '/api/agent-sessions/report-frame') {
      return res.writeHead(200, { ...reportFrameHeaders, 'Content-Type': 'text/html; charset=utf-8' }).end(reportFrame);
    }
    if (req.url.includes('forbidden')) blocked.push(req.url);
    if (req.url.endsWith('/synthetic-preview-asset.svg')) assetRequests++;
    if (!req.url.startsWith('/api/agent-sessions/report-media/')) return res.writeHead(404).end();
    const interactive = req.url.includes('/assets/');
    if (interactive) dynamic.push(req.url.split('/assets/')[1]);
    const index = interactive ? (req.url.endsWith('.webm') ? 2 : 0) : Number(req.url.at(-1));
    media.push({ index, dest: req.headers['sec-fetch-dest'], range: req.headers.range,
      private: !!req.headers.authorization || req.url.includes('history-test') || req.url.includes('?') });
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (index !== 2) return res.writeHead(200, { 'Content-Type': 'image/png' }).end(png);
    res.writeHead(206, { 'Content-Type': 'video/webm', 'Content-Length': clip.length,
      'Content-Range': 'bytes 0-' + (clip.length - 1) + '/' + clip.length, 'Accept-Ranges': 'bytes' }).end(clip);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  page.once('close', () => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.route(origin + '/**', route => {
    const url = new URL(route.request().url());
    return url.pathname.startsWith('/api/') ? route.continue() : route.continue({ url: baseURL + url.pathname + url.search });
  });
  const session = await fixture(page, origin);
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

  clip = Buffer.from(await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
    const data = new Promise(resolve => { recorder.ondataavailable = event => resolve(event.data); });
    recorder.start();
    for (let i = 0; i < 5; i++) {
      canvas.getContext('2d').fillRect(0, 0, 32, 32);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    recorder.stop();
    const blob = await data;
    stream.getTracks().forEach(track => track.stop());
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }));
  let report = '<!doctype html><meta charset="utf-8"><h1>검증 결과</h1>'
    + '<img id="photo" src="./assets/a%20b.png?v=1"><style>h1{background-image:url(assets/bg.png)}</style>'
    + '<div style="background-image:url(./assets/bg.png)">Cover</div>'
    + '<video controls poster="assets/a%20b.png"><source src="./film.webm" type="video/webm"></video>'
    + '<img src="../outside.png"><img src="%2e%2e/other.png"><img src="file:///home/private.png">'
    + '<img src="/synthetic-preview-asset.svg"><script src="/forbidden.js"></script>';
  const id = 'f'.repeat(48);
  const names = ['assets/a b.png', 'assets/bg.png', 'film.webm'];
  const opened = [];
  let closed = false;
  await page.route('**/api/agent-sessions/hosts/history-host/codex/sessions/history-session/report-media**', async route => {
    const req = route.request();
    if (req.method() === 'DELETE') {
      closed = req.url().endsWith('/' + id);
      return route.fulfill({ status: 204 });
    }
    expect(req.headers().authorization).toBe('Bearer history-test');
    expect(req.headers()['x-account-id']).toBe('history-account');
    const body = req.postDataJSON();
    opened.push(body);
    return route.fulfill({ json: { id, files: body.assets.map(asset => String(names.indexOf(asset)).repeat(48)) } });
  });
  await page.route('**/api/agent-sessions/report-media/**', route => route.continue());
  await page.route('**/api/agent-sessions/report-frame', route => route.continue());
  await page.route('**/*forbidden*', route => { blocked.push(route.request().url()); return route.abort(); });
  const requested = [];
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
  expect(opened).toHaveLength(1);
  expect(opened[0].report).toBe('./report.html');
  expect(opened[0].assets.sort()).toEqual([...names].sort());
  const frame = preview.frameLocator('iframe');
  await expect.poll(() => frame.locator('#photo').evaluate(img => img.naturalWidth)).toBe(1);
  await expect.poll(() => frame.locator('video').evaluate(video => video.videoWidth)).toBe(32);
  await frame.locator('video').evaluate(async video => { video.muted = true; await video.play(); });
  await expect.poll(() => frame.locator('video').evaluate(video => video.currentTime)).toBeGreaterThan(0);
  expect(media.some(req => req.private)).toBe(false);
  expect([...new Set(media.map(req => req.index))].sort()).toEqual([0, 1, 2]);
  expect(media.find(req => req.index === 2)).toMatchObject({ dest: 'video', range: expect.stringMatching(/^bytes=0-/) });
  expect(media.find(req => req.index === 0).dest).toBe('image');
  expect(await frame.locator('div').evaluate(el => el.style.backgroundImage)).toContain('/report-media/');
  expect(assetRequests).toBe(0);

  const [download] = await Promise.all([page.waitForEvent('download'), preview.getByRole('link').click()]);
  expect(download.suggestedFilename()).toBe('report.html');
  expect(await readFile(await download.path(), 'utf8')).toBe(report);
  // The comparison report creates its images only when the script runs.
  const windows = 'D:/Repository/Example/.local/Scan1215/compare.html';
  report = `<!doctype html><meta charset="utf-8"><base href="https://forbidden.example/">
    <select aria-label="보기"><option value="first">전후</option><option value="second">함종</option></select>
    <style>img{display:block;width:64px;height:36px}</style>
    <main></main><a id="original" target="_blank"><img></a><dialog id="custom" onclick="this.close()"><img></dialog>
    <video muted src="film.webm"></video>
    <img src="../forbidden.png"><img src="/api/forbidden.png"><img src="https://forbidden.example/p.png">
    <script>
      const view = document.querySelector('select'), main = document.querySelector('main');
      const dialog = document.querySelector('#custom');
      const link = document.querySelector('#original');
      link.querySelector('img').src = link.href = 'pics/linked.png';
      view.onchange = () => main.innerHTML = '<img src="pics/' + view.value + '.png">';
      view.onchange();
      main.onclick = () => {
        dialog.querySelector('img').src = 'file:///d:/repository/example/.local/Scan1215/pics/full.png';
        dialog.showModal();
      };
      for (const [key, read] of Object.entries({
        parent: () => parent.document, top: () => top.document, cookie: () => document.cookie,
        storage: () => localStorage.getItem('auth_token')
      })) { try { read() } catch { main.dataset[key] = 'blocked' } }
      fetch('${origin}/api/forbidden').catch(() => main.dataset.api = 'blocked');
      fetch('https://forbidden.example/').catch(() => main.dataset.external = 'blocked');
      new Image().src = '${origin}/api/agent-sessions/report-media/' + 'b'.repeat(48) + '/assets/forbidden.png';
    </script>`;
  await session.emit(81, '**[비교 페이지](' + windows + ')**');
  const shell = page.locator('iframe[title="비교 페이지"]');
  await expect(shell).toHaveAttribute('sandbox', 'allow-scripts');
  const inside = shell.contentFrame().frameLocator('iframe');
  const grid = inside.locator('main');
  await expect.poll(() => grid.locator('img').evaluate(img => img.naturalWidth)).toBe(1);
  expect(opened.at(-1)).toEqual({ report: windows, assets: [] });
  for (const key of ['parent', 'top', 'cookie', 'storage', 'api', 'external']) {
    await expect(grid).toHaveAttribute('data-' + key, 'blocked');
  }
  await expect.poll(() => inside.locator('video').evaluate(el => el.videoWidth)).toBe(32);
  await inside.getByLabel('보기').selectOption('second');
  await expect.poll(() => grid.locator('img').evaluate(img => img.naturalWidth)).toBe(1);
  await grid.locator('img').click();
  await expect(inside.locator('dialog')).toBeVisible();
  await expect.poll(() => inside.locator('dialog img').evaluate(img => img.naturalWidth)).toBe(1);
  // 중첩 프레임의 모달은 보고서 뷰포트 중앙에 열린다. 대화 스크롤로 그 중앙이
  // 가려질 수 있으므로 바깥 프레임부터 화면에 넣고 실제 포인터로 닫는다.
  await shell.scrollIntoViewIfNeeded();
  await inside.locator('dialog img').click();
  await expect(inside.locator('dialog')).not.toBeVisible();
  const linked = inside.locator('#original img');
  await expect.poll(() => linked.evaluate(img => img.naturalWidth)).toBe(1);
  await linked.click();
  const enlarged = inside.locator('dialog[open] img');
  await expect(enlarged).toBeVisible();
  await expect.poll(() => enlarged.evaluate(img => img.naturalWidth)).toBe(1);
  await expect(enlarged).toHaveAttribute('src', /\/assets\/pics\/linked.png$/);
  await shell.scrollIntoViewIfNeeded();
  await enlarged.click();
  await expect(enlarged).toHaveCount(0);
  expect(dynamic).toEqual(expect.arrayContaining(['pics/first.png', 'pics/second.png', 'pics/full.png', 'film.webm']));
  expect(media.some(req => req.private)).toBe(false);
  await grid.evaluate((el, origin) => { el.ownerDocument.location.href = origin + '/api/forbidden-navigation'; }, origin);
  await page.waitForTimeout(150);
  expect(blocked).toEqual([]);
  expect(assetRequests).toBe(0);

  await page.evaluate(() => { history.pushState({}, '', '/sessions'); window.dispatchEvent(new PopStateEvent('popstate')); });
  await expect.poll(() => closed).toBe(true);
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

test('last input stops paging when closed, retries errors and follows new direct input', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await fixture(page);
  const preview = page.getByRole('button', { name: 'View my last message' });
  const dialog = page.getByRole('dialog', { name: 'My last message' });
  await preview.click();
  await expect.poll(() => f.reads).toEqual([null, 'event-40']);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await f.respond('event-40', 20, 40, 'event-20');
  await expect(page.getByText(message(20), { exact: true })).toHaveCount(1);
  expect(f.reads).toEqual([null, 'event-40']);
  await preview.click();
  await f.respond('event-20', 0, 20, null, 'Temporary error');
  await expect(dialog.getByRole('alert')).toHaveText('Temporary error');
  await dialog.getByRole('button', { name: 'Retry' }).click();
  await f.emit(80, 'Latest request', 'user_prompt');
  await f.respond('event-20', 0, 20, 'event-0');
  await expect(dialog).toContainText('Latest request');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(preview).toHaveCount(0);
  await f.emit(81, 'A long answer. '.repeat(400));
  await expect(preview).toContainText('Latest request');
  await expect.poll(() => page.locator('.awb-session-transcript').evaluate(el =>
    el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(2);
  expect(f.reads).toEqual([null, 'event-40', 'event-20', 'event-20']);
});

for (const size of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`last input opens without losing the reading position at ${size.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(size);
    const f = await fixture(page);
    const preview = page.getByRole('button', { name: 'View my last message' });
    const dialog = page.getByRole('dialog', { name: 'My last message' });
    const transcript = page.locator('.awb-session-transcript');
    const end = page.getByText(message(79), { exact: true });
    await expect(end).toBeInViewport();
    await transcript.evaluate(el => { el.scrollTop -= 350; });
    const reading = await end.boundingBox();
    expect(f.reads).toEqual([null]);
    await preview.click();
    await f.respond('event-40', 20, 40, 'event-20');
    const text = 'Check the deployment and summarize the remaining changes.\n' + 'a'.repeat(130);
    const prompt = (i, text) => ({ ...event(i), type: 'user_prompt', payload: { text } });
    await f.respond('event-20', 0, 20, null, null, [
      prompt(0, 'First request'), ...events(1, 8), prompt(8, text),
      prompt(9, '[AWB 재개] Continue the interrupted task.'), ...events(10, 20),
    ]);
    await expect(dialog).toContainText(text);
    await expect(dialog).not.toContainText('First request');
    expect(f.reads).toEqual([null, 'event-40', 'event-20']);
    await f.emit(80);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(preview).toContainText('Check the deployment');
    expect(Math.abs((await end.boundingBox()).y - reading.y)).toBeLessThanOrEqual(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(size.width);
    await page.screenshot({ path: testInfo.outputPath('last-input.png') });
    await preview.click();
    await page.screenshot({ path: testInfo.outputPath('last-input-full.png') });
    await dialog.getByRole('button', { name: 'Show in conversation' }).click();
    await expect(transcript.locator('[data-block="prompt"]').last()).toBeInViewport();
    await expect(preview).toHaveCount(0);
    await page.getByRole('button', { name: '↓ Latest' }).click();
    await expect(preview).toBeVisible();
    await expect(page.getByText(message(80), { exact: true })).toBeInViewport();
  });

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
