// A real browser and a real server: memos are written, ticked, filled with files, locked, and changed from two places (docs/memos.md).
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { bootApp, closeTestApp } from '../../server/test/helpers/boot.mjs';
import { createAccount, createUser } from '../../server/test/helpers/fixtures.mjs';

let boot, vite, origin;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  // `npm run dev` and `npm run build` copy these; this server is started without them.
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/copy-pdf-assets.mjs', import.meta.url))]);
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

async function signIn() {
  const { getDataSourceToken, AuthService } = boot.modules;
  const user = await createUser(boot.app, getDataSourceToken, { role: 'user' });
  await createAccount(boot.app, getDataSourceToken, 'memo', { ownerUserId: user.id });
  return { token: boot.app.get(AuthService).createSession(user.id, true) };
}

/** Somebody without memos on the memo page. `call` reaches the same memos from somewhere else. */
async function begin(page) {
  const { token } = await signIn();
  const problems = [];
  page.on('pageerror', error => problems.push(error.message));
  await page.addInitScript(token => localStorage.setItem('auth_token', token), token);
  await page.goto(origin + '/memo');
  await expect(page.getByText('Write a memo, or drop a picture, PDF or video here.')).toBeVisible({ timeout: 60_000 });
  const call = async (method, path, body) => {
    const response = await fetch(`${origin}/api/memos${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const answer = await response.json();
    if (!response.ok) throw new Error(`${path}: ${JSON.stringify(answer)}`);
    return answer;
  };
  return { problems, call, paper: page.locator('.memo-editor'), cards: page.locator('.memo-card'), toast: page.locator('.awb-toasts') };
}
const idOf = page => new URL(page.url()).pathname.split('/').pop();
const saved = paper => expect(paper.locator('.memo-saved')).toHaveText(/^Edited|edited this/);
/** Some people click twice on everything; the second click lands on what the first one opened. */
const twice = { delay: 60 };
async function newMemo(page, clicks) {
  await page.getByRole('button', { name: 'New memo' }).dblclick(clicks);
  await expect(page.locator('.memo-editor textarea[aria-label="Text"]')).toBeFocused();
}

test('a memo is written, becomes a list, gets a color and a tag, and is found again', async ({ page }) => {
  const { problems, call, paper, cards, toast } = await begin(page);
  await newMemo(page);
  await expect(paper).toHaveAttribute('data-color', 'yellow');
  await page.keyboard.type('Buy on the way home\n[] milk\nbread\n\nBefore 7 pm');
  await paper.getByLabel('Title').fill('Shopping');
  await saved(paper);
  await expect(page).toHaveURL(/\/memo\/[0-9a-f-]{36}$/);
  const id = idOf(page);
  const memo = () => call('GET', '/' + id);
  expect(await memo()).toMatchObject({ title: 'Shopping', body: 'Buy on the way home\n- [ ] milk\n- [ ] bread\nBefore 7 pm', color: 'yellow' });

  // Enter splits a row, Backspace at its start joins it with the one above.
  await paper.getByText('milk').click();
  await page.keyboard.press('Home');
  await page.keyboard.type('oat ');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('eggs');
  await expect.poll(async () => (await memo()).body).toBe('Buy on the way home\n- [ ] oat milk\n- [ ] eggs\n- [ ] bread\nBefore 7 pm');

  // By keyboard and by mouse.
  await paper.getByRole('checkbox', { name: 'bread' }).click();
  const handle = row => paper.locator('.memo-row', { hasText: row }).getByLabel('Drag to move');
  await handle('oat milk').focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(400);
  await page.keyboard.press('Space');
  await expect.poll(async () => (await memo()).body).toBe('Buy on the way home\n- [ ] eggs\n- [ ] oat milk\n- [x] bread\nBefore 7 pm');
  await handle('bread').hover();
  const [from, to] = [await handle('bread').boundingBox(), await handle('eggs').boundingBox()];
  await page.mouse.down();
  await page.mouse.move(from.x + 10, from.y - 10, { steps: 4 });
  await page.mouse.move(to.x + 10, to.y + 2, { steps: 12 });
  await page.waitForTimeout(300);
  await page.mouse.up();
  await expect.poll(async () => (await memo()).body).toBe('Buy on the way home\n- [x] bread\n- [ ] eggs\n- [ ] oat milk\nBefore 7 pm');

  await paper.getByRole('button', { name: 'Color' }).click();
  await paper.getByRole('button', { name: 'Green' }).click();
  await expect(paper).toHaveAttribute('data-color', 'green');
  await paper.getByRole('button', { name: 'Tags' }).click();
  await paper.locator('.memo-panel input').fill('home');
  await page.keyboard.press('Enter');
  await expect.poll(async () => { const { color, labels } = await memo(); return [color, labels]; }).toEqual(['green', ['home']]);
  await paper.getByRole('button', { name: 'Pin to the top' }).click();
  await page.keyboard.press('Escape');
  await expect(paper).toHaveCount(0);
  await expect(page).toHaveURL(/\/memo$/);

  // The card shows the list; its boxes work without opening it.
  await expect(cards).toHaveCount(1);
  await expect(cards.locator('.memo-card-count')).toHaveText('☑ 1/3');
  await cards.getByRole('checkbox', { name: 'eggs' }).click();
  await expect(cards.locator('.memo-card-count')).toHaveText('☑ 2/3');
  await expect(page).toHaveURL(/\/memo$/);
  await expect.poll(async () => (await memo()).checks).toEqual({ done: 2, total: 3 });

  // The next memo has the color picked last. One without a word is not kept.
  await newMemo(page, twice);
  await expect(paper).toHaveAttribute('data-color', 'green');
  await page.goBack();
  await expect(paper).toHaveCount(0);
  await call('POST', '', { title: 'Passwords', body: 'They are in the password manager', labels: ['work'] });
  await expect(cards).toHaveCount(2);
  await expect(page.locator('.memo-group')).toHaveText(['Pinned', 'Others']);

  await page.getByLabel('Search memos').fill('oat');
  await expect(cards).toHaveText([/Shopping/]);
  await page.getByLabel('Search memos').fill('nothing like it');
  await expect(page.getByText('No memo matches.')).toBeVisible();
  await page.getByLabel('Search memos').fill('');
  await page.getByRole('button', { name: '#work' }).click();
  await expect(cards).toHaveText([/Passwords/]);
  await page.getByRole('button', { name: 'All', exact: true }).click();

  // An address opens its memo, and closing it leads to the board.
  await page.goto(`${origin}/memo/${id}`);
  await expect(paper.getByText('oat milk')).toBeVisible({ timeout: 60_000 });
  await paper.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Remove checked items' }).click();
  await expect(paper.getByRole('checkbox')).toHaveCount(1);
  await toast.getByText('Removed the checked items.').click();
  await expect(paper.getByRole('checkbox')).toHaveCount(3);
  await paper.getByRole('button', { name: 'Close' }).click();
  await expect(cards).toHaveCount(2);

  // Archive and trash, and back again.
  const menu = async (title, item) => {
    await cards.filter({ hasText: title }).hover();
    await cards.filter({ hasText: title }).getByRole('button', { name: `More actions for ${title}` }).click();
    await page.getByRole('menuitem', { name: item }).click();
  };
  await menu('Passwords', 'Archive');
  await expect(cards).toHaveCount(1);
  await toast.getByText('Archived. Tap here to undo.').click();
  await expect(cards).toHaveCount(2);
  await menu('Shopping', 'Move to trash');
  await expect(cards).toHaveCount(1);
  await page.getByLabel('Shown memos').selectOption('Trash');
  await expect(cards).toHaveText([/Shopping/]);
  await cards.locator('.memo-card-open').click();
  await expect(paper.getByLabel('Title')).toHaveAttribute('readonly', '');
  await paper.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByText('The trash is empty.')).toBeVisible();
  await page.getByLabel('Shown memos').selectOption('Memos');
  await expect(cards).toHaveCount(2);
  await menu('Passwords', 'Move to trash');
  await page.getByLabel('Shown memos').selectOption('Trash');
  await menu('Passwords', 'Delete for good');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('The trash is empty.')).toBeVisible();
  expect((await call('GET', '')).memos.map(({ title }) => title)).toEqual(['Shopping']);
  expect(problems).toEqual([]);
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** Two pages with one line each. */
function pdf() {
  const page = text => `<< /Length ${text.length + 42} >>\nstream\nBT /F1 28 Tf 40 120 Td (${text}) Tj ET\nendstream`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    ...['First page', 'Second page'].flatMap((text, at) => [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${4 + at * 2} 0 R /Resources << /Font << /F1 7 0 R >> >> >>`, page(text)]),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let file = '%PDF-1.4\n';
  const places = objects.map((object, at) => { const place = file.length; file += `${at + 1} 0 obj\n${object}\nendobj\n`; return place; });
  const table = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${places.map(place => `${String(place).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF`;
  return Buffer.from(file, 'latin1');
}

/** A second of a tone. */
function wav() {
  const samples = 8000, file = Buffer.alloc(44 + samples);
  file.write('RIFF', 0); file.writeUInt32LE(36 + samples, 4); file.write('WAVEfmt ', 8); file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22); file.writeUInt32LE(8000, 24); file.writeUInt32LE(8000, 28); file.writeUInt16LE(1, 32); file.writeUInt16LE(8, 34);
  file.write('data', 36); file.writeUInt32LE(samples, 40);
  for (let at = 0; at < samples; at++) file[44 + at] = 128 + Math.round(40 * Math.sin(at / 3));
  return file;
}

/** The browser makes a short film itself. */
async function film(page) {
  const base64 = await page.evaluate(async () => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 160, height: 90 }), brush = canvas.getContext('2d');
    const recorder = new MediaRecorder(canvas.captureStream(20), { mimeType: 'video/webm' }), parts = [];
    recorder.ondataavailable = event => parts.push(event.data);
    const ended = new Promise(resolve => { recorder.onstop = resolve; });
    recorder.start();
    for (let at = 0; at < 24; at++) {
      brush.fillStyle = `hsl(${at * 15} 80% 50%)`;
      brush.fillRect(0, 0, 160, 90);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    recorder.stop();
    await ended;
    return new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]); reader.readAsDataURL(new Blob(parts)); });
  });
  return Buffer.from(base64, 'base64');
}

test('pictures, a PDF, a film, sound and any other file are shown in the memo', async ({ page }) => {
  const { problems, call, paper, cards, toast } = await begin(page);
  await newMemo(page);
  await page.keyboard.type('Trip');
  const files = [{ name: 'beach.png', mimeType: 'image/png', buffer: PNG }, { name: 'plan.pdf', mimeType: 'application/pdf', buffer: pdf() },
    { name: 'walk.webm', mimeType: 'video/webm', buffer: await film(page) }, { name: 'song.wav', mimeType: 'audio/wav', buffer: wav() }, { name: 'costs.xlsx', mimeType: '', buffer: Buffer.alloc(5 * 1024 * 1024, 7) }];
  await paper.locator('input[type=file]').setInputFiles(files);
  await expect(paper.locator('[data-upload]')).toHaveCount(0, { timeout: 60_000 });
  await saved(paper);
  const memo = await call('GET', '/' + idOf(page));
  expect(memo.body.split('\n').map(line => line.replace(/memo-file:.*\)/, ')'))).toEqual(['Trip', ...files.map(({ name }) => `![${name}]()`)]);
  expect(memo.files.map(({ name, size, ready, has_thumb, pages }) => [name, size, ready, has_thumb, pages])).toEqual(files.map(({ name, buffer }) => [name, buffer.length, true, /png|pdf|webm/.test(name), name === 'plan.pdf' ? 2 : null]));

  // What is shown comes back from the server.
  await page.reload();
  const picture = paper.locator('.memo-picture img');
  await expect(picture).toBeVisible({ timeout: 60_000 });
  expect(await picture.evaluate(img => img.decode().then(() => img.naturalWidth))).toBe(1);
  await expect(paper.getByRole('img', { name: 'Page 1 of 2' })).toBeVisible();
  await paper.getByRole('button', { name: 'Next page' }).click();
  await expect(paper.getByRole('img', { name: 'Page 2 of 2' })).toBeVisible();
  const played = async element => {
    await element.evaluate(async media => { media.muted = true; await media.play(); });
    await expect.poll(() => element.evaluate(media => media.currentTime)).toBeGreaterThan(0.2);
    await element.evaluate(media => media.pause());
  };
  await played(paper.locator('video'));
  await played(paper.locator('audio'));
  const [download] = await Promise.all([page.waitForEvent('download'), paper.getByRole('button', { name: 'costs.xlsx' }).first().click()]);
  expect(download.suggestedFilename()).toBe('costs.xlsx');
  expect(fs.readFileSync(await download.path()).equals(files[4].buffer)).toBe(true);

  // The PDF and the picture open to the whole screen; Escape closes only them.
  await paper.getByRole('button', { name: 'Read plan.pdf on the whole screen' }).click();
  const reader = page.getByRole('dialog', { name: 'plan.pdf' });
  await expect(reader.getByRole('img', { name: 'Page 2 of 2' })).toBeVisible();
  const ink = () => reader.locator('canvas').first().evaluate(canvas => { const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height); return data.some((value, at) => at % 4 === 0 && value < 80); });
  await expect.poll(ink).toBe(true);
  await page.keyboard.press('Escape');
  await expect(reader).toHaveCount(0);
  await paper.getByRole('button', { name: 'Open beach.png' }).dblclick(twice);
  await expect(page.locator('.memo-editor')).toBeVisible();
  await expect(page.getByRole('dialog').filter({ hasNot: page.locator('.memo-editor-top') }).last()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(paper).toBeVisible();

  // A file goes out of the memo and back in.
  await paper.getByRole('button', { name: 'More actions for song.wav' }).click();
  await page.getByRole('menuitem', { name: 'Remove from the memo' }).click();
  await expect(paper.locator('audio')).toHaveCount(0);
  await toast.getByText('Removed from the memo.').click();
  await expect(paper.locator('audio')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(paper).toHaveCount(0);
  await expect(cards.locator('.memo-thumb')).toHaveCount(3);
  await expect(cards.locator('.memo-thumb-mark')).toHaveText(['PDF · 2 pages', '▶ 0:01']);
  await expect(cards.locator('.memo-chip')).toHaveText([/song\.wav/, /costs\.xlsx/]);

  // Dropped or pasted on the board, a file starts a memo of its own.
  const give = (type, target, name) => target.evaluate((element, [type, name, base64]) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(base64), letter => letter.charCodeAt(0))], name, { type: 'image/png' }));
    const fire = kind => element.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }) : new DragEvent(kind, { dataTransfer: data, bubbles: true, cancelable: true }));
    if (type === 'drop') fire('dragover');
    fire(type);
  }, [type, name, PNG.toString('base64')]);
  await give('drop', page.locator('.memo-board'), 'dropped.png');
  await expect(paper.getByRole('button', { name: 'Open dropped.png' })).toBeVisible();
  await give('paste', paper, 'pasted.png');
  await expect(paper.locator('.memo-picture')).toHaveCount(2);
  await paper.getByRole('button', { name: 'Close' }).click();
  await expect(cards).toHaveCount(2);
  await expect.poll(async () => (await call('GET', '')).memos[0].files.map(({ name }) => name)).toEqual(['dropped.png', 'pasted.png']);
  expect(problems).toEqual([]);
});

test('a locked memo shows only its title until the memo password is typed', async ({ page }) => {
  const { problems, call, paper, cards, toast } = await begin(page);
  await newMemo(page);
  await page.keyboard.type('Account 110-222');
  await paper.getByLabel('Title').fill('Bank');
  await saved(paper);
  const id = idOf(page);

  // There is no password yet, so locking asks for one first. Too short a one is refused by the field.
  await paper.getByRole('button', { name: 'Lock with the memo password' }).click();
  const dialog = page.getByRole('dialog', { name: 'Set a memo password' });
  await expect(dialog.locator('input').first()).toBeFocused();
  await dialog.getByLabel(/New memo password/).fill('abc');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(/New memo password/).fill('open sesame');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(paper.getByRole('button', { name: 'Lock with the memo password' })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(paper).toHaveCount(0);
  await expect(cards).toHaveText([/Bank/]);
  await expect(cards).not.toContainText('110-222');

  // Closed again, it asks before it shows anything.
  await page.getByRole('button', { name: 'Memo menu' }).click();
  await page.getByRole('button', { name: 'Close locked memos now' }).click();
  await expect(toast.getByText('Locked memos are closed.')).toBeVisible();
  await expect(call('GET', '/' + id)).rejects.toThrow('memo_locked');
  await cards.locator('.memo-card-open').click();
  await expect(paper.getByRole('heading', { name: 'Bank' })).toBeVisible();
  await expect(paper).not.toContainText('110-222');
  await paper.getByLabel('Memo password', { exact: true }).fill('wrong');
  await page.keyboard.press('Enter');
  await expect(paper.getByRole('alert')).toHaveText('That is not the memo password.');
  await paper.getByLabel('Memo password', { exact: true }).fill('open sesame');
  await page.keyboard.press('Enter');
  await expect(paper).toContainText('Account 110-222');

  // Closed elsewhere while something is being typed: the words wait for the password.
  await paper.getByText('Account 110-222').click();
  await call('POST', '/lock/close');
  await page.keyboard.type(' at the corner');
  await expect(paper.getByLabel('Memo password', { exact: true })).toBeVisible();
  await expect(paper).not.toContainText('110-222');
  await paper.getByLabel('Memo password', { exact: true }).fill('open sesame');
  await page.keyboard.press('Enter');
  await expect(paper).toContainText('Account 110-222 at the corner');
  await expect.poll(async () => (await call('GET', '/' + id)).body).toBe('Account 110-222 at the corner');

  // Without the lock it is an ordinary memo again.
  await paper.getByRole('button', { name: 'Lock with the memo password' }).click();
  await paper.getByRole('button', { name: 'Close' }).click();
  await expect(cards).toContainText('Account 110-222');
  expect(problems).toEqual([]);
});

test('two places change the same memo', async ({ page }) => {
  const { problems, call, paper, cards } = await begin(page);
  const { id } = await call('POST', '', { title: 'Plan', body: 'one\ntwo\nthree', color: 'blue' });
  await cards.locator('.memo-card-open').click();
  await expect(paper).toContainText('three');

  // What comes from elsewhere shows at once.
  const change = async body => { const { revision } = await call('GET', '/' + id); await call('PATCH', '/' + id, { body, revision }); };
  await change('one\ntwo\nthree\nfour');
  await expect(paper).toContainText('four');

  // Other lines are joined with what is being typed.
  await paper.locator('.memo-view').click({ position: { x: 5, y: 5 } });
  const text = paper.locator('textarea[aria-label="Text"]');
  await page.keyboard.press('Control+Home');
  await page.keyboard.type('number ');
  await change('one\ntwo\nthree\nfour\nfive');
  await expect(text).toHaveValue('number one\ntwo\nthree\nfour\nfive');
  await expect.poll(async () => (await call('GET', '/' + id)).body).toBe('number one\ntwo\nthree\nfour\nfive');

  // The same line asks which one to keep.
  await page.route('**/api/memos/' + id, async route => { if (route.request().method() === 'PATCH') await new Promise(resolve => setTimeout(resolve, 1500)); await route.continue(); });
  await page.keyboard.type('mine ');
  await change('theirs one\ntwo\nthree\nfour\nfive');
  await expect(paper.getByText('Somebody changed the same lines meanwhile.')).toBeVisible();
  await expect(text).toHaveValue(/^number mine one\n/);
  await paper.getByRole('button', { name: 'Keep my text' }).click();
  await expect.poll(async () => (await call('GET', '/' + id)).body).toBe('number mine one\ntwo\nthree\nfour\nfive');
  await saved(paper);

  // Deleted elsewhere, its words are still here.
  await call('PATCH', '/' + id, { state: 'trash' });
  await call('DELETE', '/' + id);
  await expect(paper.getByText('This memo was deleted.')).toBeVisible();
  await paper.getByRole('button', { name: 'Keep the text as a new memo' }).click();
  await saved(paper);
  await paper.getByRole('button', { name: 'Close' }).click();
  await expect(cards).toHaveText([/number mine one/]);
  expect(problems).toEqual([]);
});

test('on a phone the memo fills the screen and the back button closes what is on top', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const { problems, call, paper, cards } = await begin(page);
  const long = 'An unusually long title without any end in sight ' + 'x'.repeat(60);
  await newMemo(page);
  await page.keyboard.type('[] milk\nbread');
  await paper.getByLabel('Title').fill(long);
  await paper.locator('input[type=file]').setInputFiles([{ name: 'a very long file name that does not fit on a phone.pdf', mimeType: 'application/pdf', buffer: pdf() }, { name: 'beach.png', mimeType: 'image/png', buffer: PNG }]);
  await expect(paper.locator('[data-upload]')).toHaveCount(0, { timeout: 60_000 });
  await saved(paper);
  await expect(paper.getByRole('img', { name: 'Page 1 of 2' })).toBeVisible();

  /** Nothing is wider than the screen, and fingers hit the buttons. */
  const fits = root => root.evaluate(element => {
    const wide = [...element.querySelectorAll('*')].filter(node => { const box = node.getBoundingClientRect(); return box.width && (box.right > innerWidth + 1 || box.left < -1) && !node.closest('.awb-tag-filter, .awb-toasts'); });
    const small = [...element.querySelectorAll('button, select, input:not([type=checkbox])')].filter(node => { const box = node.getBoundingClientRect(); return box.height && box.height < 32; });
    return { wide: wide.map(node => node.className || node.tagName), small: small.map(node => node.className || node.tagName), page: document.documentElement.scrollWidth <= innerWidth };
  });
  expect(await fits(paper)).toEqual({ wide: [], small: [], page: true });
  expect(await paper.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });

  await paper.getByRole('button', { name: /^Read a very long/ }).tap();
  const reader = page.locator('.memo-reader');
  await expect(reader.getByRole('img', { name: 'Page 1 of 2' })).toBeVisible();
  expect(await fits(reader)).toEqual({ wide: [], small: [], page: true });
  await page.goBack();
  await expect(reader).toHaveCount(0);
  await expect(paper).toBeVisible();
  await paper.getByRole('button', { name: 'Open beach.png' }).tap();
  await expect(page.getByTestId('media-lightbox')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('media-lightbox')).toHaveCount(0);
  await expect(paper).toBeVisible();
  await page.goBack();
  await expect(paper).toHaveCount(0);
  await expect(page).toHaveURL(/\/memo$/);
  await expect(cards).toHaveCount(1);
  expect(await fits(page.locator('.memo-page'))).toEqual({ wide: [], small: [], page: true });

  // A tap on the card opens it, a tap on a box ticks it.
  await cards.getByRole('checkbox', { name: 'milk' }).tap();
  await expect(cards.locator('.memo-card-count')).toHaveText('☑ 1/2');
  await expect.poll(async () => (await call('GET', '')).memos[0].checks.done).toBe(1);
  await cards.getByRole('link').tap({ position: { x: 60, y: 20 } });
  await expect(paper.getByRole('checkbox', { name: 'milk' })).toBeChecked();
  expect(problems).toEqual([]);
  await context.close();
});
