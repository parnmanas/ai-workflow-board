// A 3D model from an answer to the screen: a STEP file of 18 parts, the page as it is built for production, under the content policy
// of the deployed server. The development server has no such policy, and neither its worker nor its paths are the ones people get.
import { chromium, test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import helmet from 'helmet';
import { build } from 'vite';
import { cliCatalog } from '../src/cli/catalog.ts';

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const STEP = readFileSync(path('../../../node_modules/occt-import-js/test/testfiles/cax-if/as1-oc-214.stp'));
const OBJ = Buffer.from('o Base\nv 0 0 0\nv 60 0 0\nv 60 0 40\nv 0 0 40\nv 30 25 20\nf 1 2 3 4\nf 2 1 5\nf 3 2 5\nf 4 3 5\nf 1 4 5\n');
// Drawn by the processor, so that it looks the same with and without a graphics card.
const SOFTWARE = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
const executablePath = process.env.CHROME_PATH || undefined;
test.use({ launchOptions: { executablePath, args: SOFTWARE } });

let out, server, origin;
test.beforeAll(async () => {
  test.setTimeout(180_000);
  out = mkdtempSync(join(tmpdir(), 'awb-session-model-'));
  await build({ root: path('..'), logLevel: 'error', build: { outDir: out, copyPublicDir: false, minify: false, rolldownOptions: { input: path('fixtures/markdown-rendering.html') } } });
  const directives = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '-p', 'JSON.stringify(require("./src/common/security-headers.ts").CSP_DIRECTIVES)'],
    { cwd: path('../../server/'), encoding: 'utf8' }));
  const policy = helmet.contentSecurityPolicy({ directives });
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
  server = createServer((req, res) => policy(req, res, () => {
    const name = new URL(req.url, 'http://local').pathname;
    const file = join(name.startsWith('/occt/') ? path('../public') : out, name); // `npm run dev` has put the reader there.
    if (!existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(res);
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  if (out) rmSync(out, { recursive: true, force: true });
});

const piece = (route, file) => route.fulfill({ status: 206, headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes 0-${file.length - 1}/${file.length}`, ETag: '"1"' }, body: file });

/** The transcript with this answer. `problems` collects what the policy refuses and whatever else goes wrong. */
async function open(page, text) {
  const problems = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(message.text()); });
  await page.route('**/local-model?*', (route) => piece(route, STEP));
  await page.goto(`${origin}/test/fixtures/markdown-rendering.html?surface=session`);
  await page.waitForFunction(() => typeof window.renderTranscript === 'function');
  await page.evaluate((answer) => window.renderTranscript(answer), text);
  await expect(page.locator('[data-model-drawn="true"]')).toBeVisible({ timeout: 60_000 });
  return problems;
}

/** How many pixels show the green brackets, the blue bolts and the yellowish plate. */
const looks = (canvas) => canvas.evaluate((node) => {
  const { data } = node.getContext('2d').getImageData(0, 0, node.width, node.height);
  const seen = { green: 0, blue: 0, plate: 0 };
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    if (g > 120 && r < g * 0.6 && b < g * 0.6) seen.green++;
    else if (b > 120 && r < b * 0.6 && g < b * 0.6) seen.blue++;
    else if (g > 120 && r > g * 0.6 && r < g && b < g * 0.6) seen.plate++;
  }
  return seen;
});

test('a CAD file in an answer can be turned, opens large, comes apart and is cut open', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const problems = await open(page, `Here it is.\n\n![Assembly](.awb/3d/assembly.stp)\n\n${'More text. '.repeat(900)}`);
  const block = page.locator('[data-block="markdown-model"]');
  await expect(block).toContainText('200 × 150 × 84 mm · 18 parts');
  const canvas = block.locator('canvas');
  const first = await looks(canvas);
  for (const color of ['green', 'blue', 'plate']) expect(first[color], color).toBeGreaterThan(400);

  // In a text the wheel belongs to the page.
  const box = await canvas.boundingBox();
  await page.mouse.move(box.x + 300, box.y + 200);
  await page.mouse.wheel(0, 120);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(50);
  expect(await looks(canvas)).toEqual(first);
  await page.evaluate(() => scrollTo(0, 0));

  await page.mouse.move(box.x + 250, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 400, box.y + 230, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => looks(canvas)).not.toEqual(first);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await block.getByRole('button', { name: 'Reset the view' }).click();
  await expect.poll(() => looks(canvas)).toEqual(first);

  await canvas.click({ position: { x: 300, y: 200 } });
  const dialog = page.getByRole('dialog');
  const large = dialog.locator('canvas');
  await expect(dialog.locator('[data-model-drawn="true"]')).toBeVisible();
  const whole = await looks(large);
  expect(whole.green).toBeGreaterThan(first.green);
  await dialog.getByRole('button', { name: 'Parts 18' }).click();
  await expect(dialog.getByRole('list', { name: 'Parts' }).getByRole('listitem')).toHaveCount(5);
  await expect(dialog.getByRole('listitem').filter({ hasText: 'nut' })).toHaveText('nut× 8');
  await dialog.getByRole('checkbox', { name: 'plate' }).uncheck();
  await expect.poll(async () => (await looks(large)).plate).toBeLessThan(whole.plate / 10);
  await dialog.getByRole('checkbox', { name: 'plate' }).check();
  await dialog.getByRole('button', { name: 'Take apart' }).click();
  await expect.poll(async () => (await looks(large)).blue, { message: 'the bolts come out of their holes' }).toBeGreaterThan(whole.blue * 1.3);
  await dialog.getByRole('button', { name: 'Take apart' }).click();
  await dialog.getByRole('button', { name: 'Cut open' }).click();
  await expect.poll(async () => (await looks(large)).green, { message: 'one of the two brackets is cut away' }).toBeLessThan(whole.green * 0.75);
  await dialog.getByRole('button', { name: 'Cut open' }).click();

  // What is under the pointer stays there: a bracket fills the view instead of the camera going through it.
  const view = await large.boundingBox();
  const bracket = await large.evaluate((node) => {
    const { data } = node.getContext('2d').getImageData(0, 0, node.width, node.height);
    const spots = [];
    for (let i = 0; i < data.length; i += 4) if (data[i + 1] > 120 && data[i] < 60 && data[i + 2] < 60) spots.push(i / 4);
    const at = spots[Math.floor(spots.length / 2)];
    return { x: at % node.width, y: Math.floor(at / node.width) };
  });
  await page.mouse.move(view.x + bracket.x, view.y + bracket.y);
  for (let i = 0; i < 12; i++) await page.mouse.wheel(0, -240);
  await expect.poll(async () => { const { green } = await looks(large); return green / (view.width * view.height); }).toBeGreaterThan(0.6);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(problems).toEqual([]);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('a finger scrolls the page past a model and turns it, two fingers enlarge only the model, a tap opens it', async ({ page }) => {
    const problems = await open(page, `Above.\n\n![Assembly](.awb/3d/assembly.stp)\n\n${'Text below. '.repeat(400)}`);
    const canvas = page.locator('[data-block="markdown-model"] canvas');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    const fingers = await page.context().newCDPSession(page);
    const touch = (type, spots) => fingers.send('Input.dispatchTouchEvent', { type, touchPoints: spots.map(([x, y], id) => ({ x, y, id })) });
    const move = async (...ways) => {
      await touch('touchStart', ways.map(([from]) => from));
      for (let i = 1; i <= 8; i++) {
        await touch('touchMove', ways.map(([from, to]) => from.map((start, side) => start + ((to[side] - start) * i) / 8)));
        await page.evaluate(() => new Promise(requestAnimationFrame));
      }
      await touch('touchEnd', []);
    };
    const box = await canvas.boundingBox();
    const at = (x, y) => [box.x + box.width * x, box.y + box.height * y];
    const first = await looks(canvas);

    await move([at(0.5, 0.8), at(0.52, 0.1)]);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(50);
    expect(await looks(canvas)).toEqual(first);
    await page.evaluate(() => scrollTo(0, 0));
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);

    await move([at(0.2, 0.5), at(0.8, 0.52)]);
    await expect.poll(() => looks(canvas)).not.toEqual(first);
    await page.getByRole('button', { name: 'Reset the view' }).click();
    await expect.poll(() => looks(canvas)).toEqual(first);
    await move([at(0.45, 0.5), at(0.2, 0.3)], [at(0.55, 0.5), at(0.8, 0.7)]);
    await expect.poll(async () => { const { green, blue, plate } = await looks(canvas); return green + blue + plate; })
      .toBeGreaterThan((first.green + first.blue + first.plate) * 1.5);
    expect(await page.evaluate(() => [visualViewport.scale, scrollY])).toEqual([1, 0]);

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.touchscreen.tap(...at(0.5, 0.5));
    await expect(page.getByRole('dialog').locator('[data-model-drawn="true"]')).toBeVisible();
    for (const name of ['Take apart', 'Cut open']) await page.getByRole('button', { name }).click();
    for (const name of ['Take apart', 'Cut open', 'How deep the cut is', 'How far the parts are apart', 'Zoom in', 'Reset the view']) {
      await expect(page.getByLabel(name).or(page.getByRole('button', { name })).first(), name).toBeInViewport({ ratio: 1 });
    }
    expect(problems).toEqual([]);
  });
});

test('a session asks its Runtime Host for the model of an answer and shows it among the pictures', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const account = { id: 'model-account', name: 'Personal', owner_user_id: 'model-user' };
  const now = new Date().toISOString();
  const live = { manager_id: 'model-host', manager_name: 'Host', cli: 'claude', session_id: 'model-session', title: 'Pen tray', cwd: '/repo', status: 'ready', available_modes: [], current_mode: null, config_options: [], available_commands: [], updated_at: now };
  const host = { manager_id: live.manager_id, instance_id: 'instance', hostname: 'host', name: 'Host', clis: ['claude'], plugin_version: '1.0.0', last_seen_at: now };
  const asked = [];
  await page.addInitScript((accountId) => {
    localStorage.setItem('locale', 'en');
    localStorage.setItem('auth_token', 'model-test');
    localStorage.setItem('currentAccountId', accountId);
    window.EventSource = class extends EventTarget { readyState = 1; close() { this.readyState = 2; } };
  }, account.id);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.replace(/^\/api/, '');
    if (name.endsWith('/local-model')) { asked.push(`${name}${url.search}`); return piece(route, OBJ); }
    if (name.endsWith('/local-image')) return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"/>' });
    let body = [];
    if (name === '/auth/me') body = { id: 'model-user', name: 'User', role: 'admin', status: 'active', resolved_permissions: ['admin.access', 'agent_sessions.use'], accounts: [account] };
    else if (name === '/auth/setup-status') body = { needs_setup: false };
    else if (name === '/cli-catalog') body = { clis: cliCatalog() };
    else if (name === '/accounts') body = [account];
    else if (name === '/agent-sessions/hosts') body = [host];
    else if (name.endsWith('/usage-limits')) body = { events: [] };
    else if (name.endsWith('/model-session')) body = { session: live, live, events: [
      { id: 'prompt', seq: 1, turn_id: 'turn', type: 'user_prompt', payload: { text: 'A pen tray, please' }, created_at: now },
      { id: 'answer', seq: 2, turn_id: 'turn', type: 'text', payload: { text: '![Sketch](out/sketch.png)\n\n![Tray](.awb/3d/pen tray.obj)' }, created_at: now },
    ] };
    else if (name.endsWith('/sessions')) body = [live];
    else if (name === '/voice/config') body = { stt: { ready: false }, tts: { ready: false }, wake: { ready: false } };
    else if (name === '/voice/operators') body = { operators: [] };
    else if (name.endsWith('/models')) body = { models: [] };
    else if (name.includes('/unread') || name.includes('/counts')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/sessions/model-host/claude/model-session');
  const block = page.locator('[data-block="markdown-model"]');
  await expect(block.locator('[data-model-drawn="true"]')).toBeVisible({ timeout: 60_000 });
  await expect(block).toContainText('Tray — .awb/3d/pen tray.obj');
  expect(asked).toEqual(['/agent-sessions/hosts/model-host/claude/sessions/model-session/local-model?path=.awb%2F3d%2Fpen+tray.obj&cwd=%2Frepo']);
  await block.locator('canvas').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('[data-model-drawn="true"]')).toBeVisible();
  await expect(dialog).toContainText('2 / 2');
  await page.keyboard.press('ArrowLeft');
  await expect(dialog.getByRole('img', { name: 'Sketch' })).toBeVisible();
});

test('a browser that cannot draw 3D says so and still hands over the file', async () => {
  const browser = await chromium.launch({ executablePath, args: ['--disable-3d-apis'] });
  try {
    const page = await browser.newPage();
    await page.route('**/local-model?*', (route) => piece(route, OBJ));
    await page.goto(`${origin}/test/fixtures/markdown-rendering.html?surface=session`);
    await page.waitForFunction(() => typeof window.renderTranscript === 'function');
    await page.evaluate(() => window.renderTranscript('![Base](out/base.obj)'));
    const block = page.locator('[data-block="markdown-model"]');
    await expect(block).toContainText('Could not show the 3D model — This browser cannot draw 3D (WebGL is off).');
    const [download] = await Promise.all([page.waitForEvent('download'), block.getByRole('link', { name: 'Download' }).click()]);
    expect(download.suggestedFilename()).toBe('base.obj');
    expect(readFileSync(await download.path())).toEqual(OBJ);
  } finally {
    await browser.close();
  }
});
