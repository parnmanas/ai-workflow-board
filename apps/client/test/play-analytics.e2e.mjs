// Real ingest, projection, REST and browser. Only the hand-computed, disposable fixture is sent.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { bootApp, closeTestApp } from '../../server/test/helpers/boot.mjs';
import { createAccount, createUser } from '../../server/test/helpers/fixtures.mjs';
import { addDays, anchorDay, expandScenario, uuidFrom } from '../../server/test/play-analytics/scenario.mjs';

let app, vite, url, identity, matureUrl;
const day = anchorDay();

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const boot = await bootApp({ port: 0 });
  app = boot.app;
  const target = 'http://127.0.0.1:' + boot.port;
  const { PlayAdminService } = await import('../../server/dist/modules/play-analytics/play-admin.service.js');
  const { PlayRollupService } = await import('../../server/dist/modules/play-analytics/play-rollup.service.js');
  const ds = app.get(boot.modules.getDataSourceToken());
  const user = await createUser(app, boot.modules.getDataSourceToken, { role: 'admin' });
  const account = await createAccount(app, boot.modules.getDataSourceToken, 'play-browser', { ownerUserId: user.id });
  identity = { token: app.get(boot.modules.AuthService).createSession(user.id), id: account.id };
  const admin = app.get(PlayAdminService);
  const app_key = 'sample-ue';
  const game = (await admin.saveApp(account.id, { app_key, name: 'Long game name '.repeat(6) })).app;
  const key = (await admin.createKey(account.id, { app_key, kind: 'client', channels: ['dev', 'release', 'playtest'] })).value;
  await admin.registerCatalog(account.id, app_key, { schema: 1, sections: [
    { id: 'ch01', lane: 'main', order: 1, title: { en: 'Long section title '.repeat(5) } }, { id: 'ch02', lane: 'main', order: 2 },
  ] });
  const fixture = JSON.parse(fs.readFileSync(new URL('../../server/test/play-analytics/fixtures/scenario-week.json', import.meta.url)));
  for (const entry of expandScenario(fixture, { anchor: day, key, app: app_key })) {
    const res = await fetch(target + '/api/play/v1/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry.body) });
    expect((await res.json()).rejected).toEqual([]);
    if (entry.stale) await ds.getRepository('PlaySession').update({ app_id: game.id, session_id: entry.sid },
      { last_seen_at: new Date(Date.now() - 25 * 3600_000).toISOString() });
  }
  // Two stops on arrival day. Only the second install returns, after updating and changing OS.
  const older = await admin.saveApp(account.id, { app_key: 'return-test' });
  const olderKey = await admin.createKey(account.id, { app_key: 'return-test', kind: 'client', channels: ['release'] });
  const oldSession = fixture.sessions[0];
  const trial = {
    installs: { A: fixture.installs.A, B: fixture.installs.B },
    sessions: ['A', 'B'].map(install => ({
      ...oldSession, install, id: install + '1', visits: [{ visit: '1', sec: 'bridge', lane: 'main', enter: [0, 0] }],
      fails: oldSession.fails.map(f => ({ ...f, sec: 'bridge', cause: install === 'A' ? 'fall' : 'retry' })),
    })).concat([{ ...fixture.sessions[2], install: 'B', id: 'B2', n: 2 }]),
  };
  for (const { id, body } of expandScenario(trial, { anchor: addDays(day, -15), key: olderKey.value, app: 'return-test', tag: 'long-' })) {
    const start = body.events[0];
    if (id === 'B2') {
      start.build.version = '2.0.0';
      start.platform.os = 'linux';
    } else {
      body.events.push({ ...body.events[2], id: uuidFrom('step-' + id), type: 'progress', step: id === 'A1' ? 'ledge' : 'door',
        ms: 350_000, act: 320_000, seq: 5, t: new Date(Date.parse(start.t) + 350_000).toISOString() });
    }
    const res = await fetch(target + '/api/play/v1/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect((await res.json()).rejected).toEqual([]);
  }
  await app.get(PlayRollupService).tick();
  vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': { target }, '/mcp': { target } } },
  });
  await vite.listen();
  const root = 'http://127.0.0.1:' + vite.httpServer.address().port + '/play/';
  url = root + game.id;
  matureUrl = root + older.app.id + '?tab=sections&section=bridge&version=1.0.0&os=windows';
});

test.afterAll(async () => {
  await vite?.close();
  if (app) await closeTestApp(app);
});

for (const [locale, width, height] of [['en', 1366, 820], ['ko', 390, 844], ['ja', 1024, 850], ['zh-CN', 844, 390]]) {
  test('play funnel and confirmed retention ' + locale, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height });
    await page.addInitScript(({ locale, token, id }) => {
      localStorage.setItem('awb.locale', locale);
      localStorage.setItem('auth_token', token);
      localStorage.setItem('currentAccountId', id);
    }, { ...identity, locale });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    const tab = name => page.locator('#play-tab-' + name).click();
    const capture = async name => {
      if (process.env.PLAY_TEST_SHOTS) await page.screenshot({ path: process.env.PLAY_TEST_SHOTS + '/' + locale + '-' + name + '.png' });
    };
    await page.goto(url);
    // A and D returned next day. B returned two days later. I is still pending.
    await expect(page.getByTestId('play-retention-d1').locator('strong')).toHaveText('40%', { timeout: 40_000 });
    await expect(page.getByTestId('play-retention-d1')).toContainText('2 / 5');
    await expect(page.getByTestId('play-insights').locator('li')).toHaveCount(0);
    await fits();
    await tab('sections');
    const section = page.getByTestId('play-funnel').locator('[data-section="ch01"]');
    await expect(section).toContainText('2 / 6');
    await expect(section).toContainText('1 / 2');
    await fits();
    await capture('sections');
    await section.locator('button').click();
    await expect(page.getByTestId('play-section-detail')).toContainText('hull_lost');
    await expect(page).toHaveURL(/section=ch01/);
    await fits();
    await tab('retention');
    await expect(page.getByTestId('play-cohorts').locator('[data-day="' + day + '"]')).toContainText('1 / 2');
    await expect(page.getByTestId('play-d1-gaps').locator('[data-section="ch01"]')).toContainText('1 / 3');
    await capture('retention');
    await fits();
    for (const name of ['performance', 'versions', 'settings']) {
      await tab(name);
      await expect(page.getByTestId('play-' + name)).toBeVisible();
      await fits();
    }
    await tab('retention');
    await expect(page.locator('#play-tab-retention')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('play-filter-version').selectOption('1.1.0');
    await expect(page.getByTestId('play-retention-d1')).toContainText('1 / 1');
    expect(errors).toEqual([]);
  });
}

test('the loss detail excludes players who came back on a different build', async ({ page }) => {
  await page.addInitScript(({ token, id }) => {
    localStorage.setItem('awb.locale', 'ko');
    localStorage.setItem('auth_token', token);
    localStorage.setItem('currentAccountId', id);
  }, identity);
  await page.goto(matureUrl);
  const lost = page.getByTestId('play-lost');
  await expect(lost).toContainText('ledge');
  await expect(lost).toContainText('fall');
  await expect(lost).not.toContainText('door');
  await expect(lost).not.toContainText('retry');
  await expect(page.getByTestId('play-section-stops')).toContainText('1 / 2');
  await expect(page.getByTestId('play-last-steps')).toContainText('door');
  await expect(page.getByTestId('play-section-friction')).toContainText('1 / 2');
  await lost.scrollIntoViewIfNeeded();
  if (process.env.PLAY_TEST_SHOTS) await page.screenshot({ path: process.env.PLAY_TEST_SHOTS + '/ko-loss.png' });
});
