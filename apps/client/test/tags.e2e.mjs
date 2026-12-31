// A real browser and a real server: a project's tags are changed in place, and the list is filtered by them (docs/tags.md).
// jsdom does not lose the focus the way a browser does: the tag field once closed itself there right after it was opened.
import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { bootApp, closeTestApp } from '../../server/test/helpers/boot.mjs';
import { createAccount, createUser } from '../../server/test/helpers/fixtures.mjs';

let boot, vite, origin;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  boot = await bootApp({ port: 0 });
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
  if (boot) await closeTestApp(boot.app);
});

/** Somebody with two projects and a memo, all tagged. `call` reaches the same data from somewhere else. */
async function begin(page) {
  const { getDataSourceToken, AuthService } = boot.modules;
  const user = await createUser(boot.app, getDataSourceToken, { role: 'admin' });
  const account = await createAccount(boot.app, getDataSourceToken, 'tags', { ownerUserId: user.id });
  const token = boot.app.get(AuthService).createSession(user.id, true);
  const call = async (method, path, body) => {
    const response = await fetch(`${origin}/api${path}`, { method, body: body && JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, 'X-Account-Id': account.id, 'Content-Type': 'application/json' } });
    const answer = await response.json();
    if (!response.ok) throw new Error(`${path}: ${JSON.stringify(answer)}`);
    return answer;
  };
  const harbor = await call('POST', '/projects', { name: 'Harbor', tags: ['game'] });
  await call('POST', '/projects', { name: 'Recipes', tags: ['web'] });
  await call('POST', '/memos', { title: 'Shopping', labels: ['home'] });
  const problems = [];
  page.on('pageerror', error => problems.push(error.message));
  await page.addInitScript(token => localStorage.setItem('auth_token', token), token);
  await page.goto(origin + '/projects');
  await expect(page.getByTestId('project-list').getByText('Recipes')).toBeVisible({ timeout: 60_000 });
  return { problems, harbor: async () => (await call('GET', '/projects/' + harbor.id)).tags };
}

for (const [device, viewport] of Object.entries({ desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } })) {
  test(`a project gets tags in place and is found by them (${device})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const { problems, harbor } = await begin(page);
    const list = page.getByTestId('project-list');
    const panel = page.getByTestId('project-detail-panel');
    await list.getByText('Harbor').click();
    const add = panel.getByRole('button', { name: '+ Tag' });
    const field = panel.locator('.awb-tag-editor-field input');
    const offered = panel.getByRole('listbox', { name: 'Tag suggestions' }).getByRole('option');

    // The words in use elsewhere are offered, those of other projects first. The field stays open for the next tag.
    await add.click();
    await expect(field).toBeFocused();
    await expect(offered).toHaveText(['#web', '#home']);
    await page.keyboard.type('Steam deck');
    await page.keyboard.press('Enter');
    await expect.poll(harbor).toEqual(['game', 'Steam deck']);
    await offered.filter({ hasText: '#home' }).click();
    await expect.poll(harbor).toEqual(['game', 'Steam deck', 'home']);
    await panel.getByRole('button', { name: 'Remove tag Steam deck' }).click();
    await expect.poll(harbor).toEqual(['game', 'home']);
    await expect(field).toBeFocused();

    // Escape goes back to the button, a click elsewhere just closes; what was typed until then counts.
    await page.keyboard.press('Escape');
    await expect(field).toHaveCount(0);
    await expect(add).toBeFocused();
    await add.click();
    await page.keyboard.type('demo');
    await panel.getByText('Harbor', { exact: true }).first().click();
    await expect(field).toHaveCount(0);
    await expect.poll(harbor).toEqual(['game', 'home', 'demo']);
    await expect(panel.getByRole('group', { name: 'Tags' })).toHaveText('#game#home#demo+ Tag');
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(wide).toBeLessThanOrEqual(0);

    // The list: one tag at a time, in the address, and kept when the page is loaded again.
    await page.goto(origin + '/projects');
    const filter = page.getByRole('group', { name: 'Tags' }).first();
    await filter.getByRole('button', { name: '#demo' }).click();
    await expect(page).toHaveURL(/[?&]tag=demo\b/);
    await expect(list.getByText('Recipes')).toHaveCount(0);
    await page.reload();
    await expect(filter.getByRole('button', { name: '#demo' })).toHaveAttribute('aria-pressed', 'true');
    await expect(list.getByText('Harbor')).toBeVisible();
    await expect(list.getByText('Recipes')).toHaveCount(0);
    await filter.getByRole('button', { name: 'All', exact: true }).click();
    await expect(list.getByText('Recipes')).toBeVisible();
    expect(problems).toEqual([]);
  });
}
