// A real browser and a real server: signing in, the live stream, images and downloads work with no token in any address.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { bootApp, closeTestApp } from '../../server/test/helpers/boot.mjs';
import { createAccount, createUser } from '../../server/test/helpers/fixtures.mjs';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
let app, vite, origin, token, image;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const boot = await bootApp({ port: 0 });
  app = boot.app;
  const { getDataSourceToken, AuthService } = boot.modules;
  const user = await createUser(app, getDataSourceToken, { role: 'admin' });
  const account = await createAccount(app, getDataSourceToken, 'login-address', { ownerUserId: user.id });
  token = app.get(AuthService).createSession(user.id);
  const resources = app.get(getDataSourceToken()).getRepository('Resource');
  image = await resources.save(resources.create({ account_id: account.id, name: 'dot.png', type: 'comment_attachment',
    file_name: 'dot.png', file_mimetype: 'image/png', file_data: PNG, tags: '[]' }));
  const target = 'http://127.0.0.1:' + boot.port;
  vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': { target }, '/mcp': { target } } },
  });
  await vite.listen();
  origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
});

test.afterAll(async () => {
  await vite?.close();
  if (app) await closeTestApp(app);
});

test('no address carries the login token', async ({ page, context }) => {
  test.setTimeout(90_000);
  const addresses = [];
  page.on('request', (request) => addresses.push(request.url().split('#')[0]));

  // This is how the server sends the browser back after a Google sign-in.
  const stream = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/events/stream', { timeout: 60_000 });
  await page.goto(origin + '/#token=' + token);
  const opened = await stream;
  expect([opened.status(), opened.headers()['content-type']]).toEqual([200, expect.stringContaining('text/event-stream')]);
  expect(page.url()).not.toContain(token);
  expect((await context.cookies(origin + '/api/events/stream')).map((c) => [c.name, c.value, c.path, c.sameSite]))
    .toEqual([['awb_login', token, '/api/events', 'Strict']]);
  expect(await context.cookies(origin + '/api/tickets')).toEqual([]);

  // The page loads the module from Vite; this file itself cannot import TypeScript (see e2e-server-boot-guard).
  const link = await page.evaluate(async ([api, id]) => {
    const { rawResourceUrl } = await import(api);
    const shown = new Image();
    shown.src = rawResourceUrl(id);
    await shown.decode();
    const a = Object.assign(document.createElement('a'),
      { id: 'download-check', href: rawResourceUrl(id, { download: true }), download: 'dot.png', textContent: 'dot' });
    a.style.cssText = 'position:fixed;top:0;left:0;z-index:2147483647';
    document.body.append(a);
    return { width: shown.naturalWidth, href: a.href };
  }, ['/src/api.ts', image.id]);
  expect(link).toEqual({ width: 1, href: `${origin}/api/resources/${image.id}/raw?download=1` });
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-check')]);
  expect(fs.readFileSync(await download.path()).toString('base64')).toBe(PNG);

  // Without the cookie the same address is refused, so it is the cookie that opens it.
  await context.clearCookies();
  expect((await page.request.get(`${origin}/api/resources/${image.id}/raw`)).status()).toBe(401);
  expect(addresses.length).toBeGreaterThan(20);
  expect(addresses.filter((address) => address.includes(token))).toEqual([]);
});
