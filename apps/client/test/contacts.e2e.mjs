// A real browser and a real server: people come out of files, are asked about, found, changed and put back, on a computer and on a phone (docs/contacts.md).
// Everybody in here is made up: 010-0000-xxxx, example.com.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { bootApp, closeTestApp } from '../../server/test/helpers/boot.mjs';
import { createUser } from '../../server/test/helpers/fixtures.mjs';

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

const csv = (...rows) => Buffer.from(rows.map(row => row.join(',')).join('\n') + '\n');
const vcf = people => Buffer.from(people.map(([name, phone]) => `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:${name}\r\nTEL;TYPE=CELL:${phone}\r\nEND:VCARD\r\n`).join(''));

/** The contacts page of somebody who has `people` already. `call` reaches the same contacts from somewhere else. */
async function begin(page, people) {
  const { getDataSourceToken, AuthService } = boot.modules;
  const user = await createUser(boot.app, getDataSourceToken, { role: 'user' });
  const token = boot.app.get(AuthService).createSession(user.id, true);
  const call = async (method, path, body) => {
    const binary = Buffer.isBuffer(body);
    const response = await fetch(`${origin}/api/contacts${path}`, { method, body: binary ? body : body && JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': binary ? 'application/octet-stream' : 'application/json' } });
    const answer = await response.json();
    if (!response.ok) throw new Error(`${path}: ${JSON.stringify(answer)}`);
    return answer;
  };
  if (people) await call('POST', '/import?source=file', people);
  const problems = [];
  page.on('pageerror', error => problems.push(error.message));
  await page.addInitScript(token => localStorage.setItem('auth_token', token), token);
  await page.goto(origin + '/contacts');
  await expect(people ? page.locator('.contact-row').first() : page.getByRole('heading', { name: 'Nobody here yet' })).toBeVisible({ timeout: 60_000 });
  return {
    problems, call, toast: page.locator('.awb-toasts'), rows: page.locator('.contact-list .contact-row'), names: page.locator('.contact-list .contact-who strong'),
    card: name => page.getByRole('article', { name, exact: true }), window: name => page.getByRole('dialog', { name }), find: page.getByLabel('Search contacts'),
  };
}
const path = page => new URL(page.url()).pathname;
/** Nothing stands out of the page or of the boxes in it that scroll only up and down. */
const tooWide = page => page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.contact-scroll, .contact-side, .contact-detail-body, .contact-form, .contact-sheet-body')]
  .filter(box => box.scrollWidth > box.clientWidth + 1).map(box => `${box.className || 'page'}: ${box.scrollWidth} > ${box.clientWidth}`));

test('two address books become one list; who may be one person is asked, and what is changed here stays', async ({ page }) => {
  const { problems, call, toast, rows, names, card, window, find } = await begin(page);
  await page.locator('.contact-start').getByRole('button', { name: 'Import and connect' }).click();
  const places = window('Import and connect'), preview = window('Import preview');
  /** Picks a file with the button of that place, as a person does. */
  const upload = async (place, name, buffer) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), places.getByRole('region', { name: place }).getByRole('button', { name: 'Upload a file' }).click()]);
    await chooser.setFiles({ name, mimeType: 'application/octet-stream', buffer });
  };
  await upload('Phone contacts', 'phone.vcf', vcf([['김도현', '010-0000-1234'], ['이수아', '+82 10-0000-5678']]));
  await expect(preview.getByRole('status')).toHaveText('2 new');
  await preview.getByRole('button', { name: 'Import 2 people' }).click();
  await expect(preview).toHaveCount(0);

  // A column nobody knows is named here. One of them is known by name and number; the other has a title behind the name.
  const cards = csv(['이름', '회사', '직책', '휴대폰', '어디서'], ['김도현', '가람상사', '부장', '+821000001234', '전시회'], ['이수아 회계사', '다온회계', '대표', '01000005678', '소개']);
  await upload('Remember', 'cards.csv', cards);
  await expect(preview.getByRole('status')).toHaveText('1 new · 1 merged');
  await preview.getByRole('region', { name: 'What are these columns?' }).getByLabel(/어디서/).selectOption({ label: 'Memo' });
  await preview.getByRole('button', { name: 'Import 2 people' }).click();
  await expect(toast.getByText('Imported: 1 new · 1 merged')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(places).toHaveCount(0);
  await expect(names).toHaveText(['김도현', '이수아', '이수아 회계사']);
  expect(path(page)).toBe('/contacts');

  await page.getByRole('button', { name: 'Have a look' }).click();
  const question = window('Is this the same person?');
  await expect(question.getByText('1 / 1')).toBeVisible();
  await question.getByRole('radio', { name: '이수아', exact: true }).check();
  await question.getByRole('button', { name: 'Merge' }).click();
  await expect(question.getByText('Everybody is checked.')).toBeVisible();
  await question.locator('.contact-empty').getByRole('button', { name: 'Close' }).click();
  await expect(names).toHaveText(['김도현', '이수아']);

  // First consonants and Enter. The number is dialled, whichever way each place wrote it.
  await find.fill('ㄱㄷㅎ');
  await expect(names).toHaveText(['김도현']);
  await find.press('Enter');
  const dohyun = card('김도현');
  await expect(dohyun).toContainText('가람상사');
  await expect(dohyun).toContainText('전시회');
  await expect(dohyun.getByRole('link', { name: 'Call', exact: true })).toHaveAttribute('href', 'tel:01000001234');
  await expect(dohyun.getByRole('region', { name: 'Numbers and addresses' }).getByText('010-0000-1234')).toHaveCount(1);
  const id = path(page).split('/').pop();

  // The browser's own back button asks before anything typed is lost.
  await dohyun.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Full name').fill('김도현 (가람)');
  await page.goBack();
  await page.getByRole('dialog', { name: 'Leave without saving?' }).getByRole('button', { name: 'Keep editing' }).click();
  await expect(page.getByLabel('Full name')).toHaveValue('김도현 (가람)');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(card('김도현 (가람)')).toBeVisible();
  expect(path(page)).toBe('/contacts/' + id);

  // The same cards again bring nobody twice and take nothing back.
  expect((await call('POST', '/import?source=remember&map=4:note', cards)).counts).toMatchObject({ added: 0, joined: 0, same: 2 });
  expect(await call('GET', '/' + id)).toMatchObject({ name: '김도현 (가람)' });

  // Split again, they stay two people, also for the next import.
  await card('김도현 (가람)').getByRole('button', { name: 'Split again' }).click();
  const split = window(/^Split/);
  await split.getByRole('checkbox', { name: /가람상사/ }).check();
  await split.getByRole('button', { name: 'Split', exact: true }).click();
  await expect(toast.getByText('Split into two contacts again.')).toBeVisible();
  await find.fill('');
  await expect(rows).toHaveCount(3);
  await call('POST', '/import?source=remember&map=4:note', cards);
  expect((await call('POST', '/search', {})).total).toBe(3);

  // The backup holds all of them, and read again it is everybody who is here.
  await page.getByRole('button', { name: 'Import and connect' }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), places.getByRole('button', { name: 'VCF', exact: true }).click()]);
  expect(download.suggestedFilename()).toMatch(/^awb-contacts-\d{4}-\d\d-\d\d\.vcf$/);
  await upload('Another contacts file', 'backup.vcf', readFileSync(await download.path()));
  await expect(preview.getByRole('status')).toHaveText('3 already here');
  await expect(preview.getByRole('button', { name: 'Import', exact: true })).toBeDisabled();
  expect(problems).toEqual([]);
});

test('somebody added elsewhere appears by themselves, and is found from any page', async ({ page }) => {
  const { problems, call, names, card, toast } = await begin(page, vcf([['김도현', '010-0000-1234']]));
  const { id } = await call('POST', '', { name: '윤새별', phones: [{ value: '01000005501', type: 'mobile' }] });
  await expect(names).toHaveText(['김도현', '윤새별']);
  await names.getByText('윤새별').click();
  await expect(card('윤새별')).toBeVisible();
  await call('PATCH', '/' + id, { memo: '다이빙 모임' });
  await expect(card('윤새별')).toContainText('다이빙 모임');

  // Tags are written in place; the field keeps the focus for the next one.
  await card('윤새별').getByRole('button', { name: '+ Tag' }).click();
  await page.keyboard.type('sea');
  await page.keyboard.press('Enter');
  await page.keyboard.type('friends');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await call('GET', '/' + id)).tags).toEqual(['sea', 'friends']);
  await page.keyboard.press('Escape');

  await page.goto(origin + '/memo');
  await expect(page.getByText('Write a memo, or drop a picture, PDF or video here.')).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Control+k');
  await page.keyboard.type('새별');
  await page.getByRole('option', { name: /윤새별/ }).click();
  await expect(card('윤새별')).toBeVisible();
  expect(path(page)).toBe('/contacts/' + id);

  await card('윤새별').locator('.contact-head-tools').getByRole('button', { name: 'More about 윤새별' }).click();
  await page.getByRole('button', { name: 'Move to the trash' }).click();
  await expect(names).toHaveText(['김도현']);
  await toast.getByText('윤새별 is in the trash. Tap here to undo.').click();
  await expect(names).toHaveText(['김도현', '윤새별']);
  expect(problems).toEqual([]);
});

test('whose day it is stands over the list until it is answered, and being in touch is written down', async ({ page }) => {
  const { problems, call, toast, card, window, names } = await begin(page, vcf([['김도현', '010-0000-1234'], ['이수아', '010-0000-2345']]));
  const { people } = await call('POST', '/search', {}), { today } = await call('GET', '/due');
  const [dohyun, sua] = ['김도현', '이수아'].map(name => people.find(person => person.name === name).id);
  await call('PUT', `/${dohyun}/next`, { on: today, reason: 'Estimate', repeat: 'month' });

  // It appears by itself, and leads to everybody who waits.
  await page.getByRole('button', { name: 'Show them' }).click();
  const waiting = window('People to think of');
  await expect(waiting.getByRole('list', { name: 'Waiting' })).toContainText('Day to get in touch · today · Estimate');
  await waiting.getByRole('button', { name: 'Got in touch' }).click();
  await expect(waiting.getByText('Nobody is waiting.')).toBeVisible();
  expect((await call('GET', `/${dohyun}`)).next.on > today, 'again in a month').toBe(true);
  expect((await call('GET', `/${dohyun}/history`)).items.map(({ day, kind, text }) => [day, kind, text])).toEqual([[today, 'contact', 'Estimate']]);
  await toast.getByText('Tap here to undo.').click();
  await expect(waiting.getByRole('list', { name: 'Waiting' })).toContainText('김도현');

  // A name leads to the person, where it is put off instead.
  await waiting.getByRole('button', { name: /^김도현/ }).click();
  await expect(waiting).toHaveCount(0);
  const day = card('김도현').getByRole('note');
  await day.getByRole('button', { name: 'Put off' }).click();
  await day.getByRole('button', { name: 'Next week' }).click();
  await expect(day).toHaveCount(0);
  await expect(card('김도현').getByRole('region', { name: 'Past contact' })).toContainText('Estimate · Every month');
  expect((await call('GET', `/${dohyun}`)).next).toMatchObject({ reason: 'Estimate', repeat: 'month' });

  await names.getByText('이수아').click();
  const past = card('이수아').getByRole('region', { name: 'Past contact' });
  await past.getByRole('button', { name: 'Note a meeting' }).click();
  await page.keyboard.type('New prices in March');
  await past.getByLabel('How you were in touch').selectOption({ label: 'Phone call' });
  await past.getByRole('button', { name: 'Save' }).click();
  await expect(past.getByRole('button', { name: 'Phone call · New prices in March' })).toBeVisible();
  // Written elsewhere, it is here at once.
  await call('POST', `/${sua}/history`, { kind: 'mail', note: 'Price list' });
  await expect(past).toContainText('Price list');
  await past.getByRole('button', { name: /New prices/ }).click();
  await past.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog', { name: 'Delete this entry?' }).getByRole('button', { name: 'Delete' }).click();
  await expect(past).not.toContainText('New prices');
  await expect(past).toContainText('Price list');

  // The notice of the day leads here, and its address opens the window once.
  await page.goto(origin + '/contacts?due=1');
  await expect(waiting.getByText('Nobody is waiting.')).toBeVisible({ timeout: 60_000 });
  await waiting.getByLabel('Every day at').fill('18:30');
  await expect.poll(async () => (await call('GET', '/due')).notice.time).toBe('18:30');
  await page.keyboard.press('Escape');
  await expect(waiting).toHaveCount(0);
  expect(new URL(page.url()).search).toBe('');
  expect(problems).toEqual([]);
});

test('on a phone a person lies over the list, and the back button goes one step at a time', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const everybody = vcf(Array.from({ length: 150 }, (_, at) => [`${'가나다라마바사아자차'[Math.floor(at / 15)]}람${String(at).padStart(3, '0')}`, `010-0000-${1000 + at}`]));
  const { problems, rows, window } = await begin(page, everybody);
  const list = page.locator('.contact-scroll'), card = page.locator('.contact-detail');
  await expect(rows).toHaveCount(100);

  // Further down the next people are read by themselves; who is opened from there leaves the list where it was.
  await list.evaluate(box => box.scrollTo(0, box.scrollHeight));
  await expect(rows).toHaveCount(150);
  await rows.nth(120).scrollIntoViewIfNeeded();
  const before = await list.evaluate(box => box.scrollTop);
  expect(before).toBeGreaterThan(2000);
  const name = await rows.nth(120).locator('strong').textContent();
  await rows.nth(120).getByRole('link', { name: new RegExp(name) }).first().tap();
  await expect(card.getByRole('heading', { name })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Back' })).toBeInViewport();
  await expect(card.getByRole('link', { name: 'Call', exact: true })).toBeInViewport();
  expect(await rows.nth(120).evaluate(row => { const at = row.getBoundingClientRect(); return !!document.elementFromPoint(at.x + 40, at.y + at.height / 2)?.closest('.contact-row'); }), 'the list is covered').toBe(false);
  await page.goBack();
  await expect(card).toHaveCount(0);
  expect(path(page)).toBe('/contacts');
  expect(Math.abs(await list.evaluate(box => box.scrollTop) - before)).toBeLessThan(2);

  // A window takes the whole screen. Back closes only it.
  await page.locator('.awb-page-menu').getByRole('button').first().tap();
  await page.getByRole('button', { name: 'Import and connect' }).tap();
  await expect(window('Import and connect').getByRole('region', { name: 'Google contacts' })).toBeVisible();
  const box = await window('Import and connect').boundingBox();
  expect([box.x, box.y, box.width, box.height]).toEqual([0, 0, 390, 844]);
  await page.goBack();
  await expect(window('Import and connect')).toHaveCount(0);
  expect(path(page)).toBe('/contacts');

  // By address there is no list behind the person. The arrow leads there all the same.
  await page.goto(page.url() + '/new');
  await expect(page.getByLabel('Full name')).toBeFocused({ timeout: 60_000 });
  await page.keyboard.type('하늘봄');
  await page.getByRole('button', { name: 'Save' }).tap();
  await expect(card.getByRole('heading', { name: '하늘봄' })).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).tap();
  await expect(card).toHaveCount(0);
  await expect(page.getByText('151 people')).toBeVisible();
  expect(problems).toEqual([]);
  await context.close();
});

for (const [device, viewport] of Object.entries({ computer: { width: 1280, height: 800 }, tablet: { width: 820, height: 1180 }, phone: { width: 390, height: 844 } })) {
  test(`the longest names and addresses stay inside the screen (${device})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const long = ['알렉산드리아 마르그레테 폰 호엔슈타인-카스티야', '세계 해양 생태계 보전과 지속 가능한 어업을 위한 국제 협력 재단', '수석 파트너십 매니저', '+44 20 7946 0000', 'alexandria.margarethe.von.hohenstein-castilla@department-of-partnerships.example.com', 'https://example.com/a/very/long/address/that-has-no-space-at-all/0123456789012345678901234567890123456789'];
    const { problems, call, rows, card, window } = await begin(page, csv(['이름', '회사', '직책', '휴대폰', '이메일', '홈페이지'], long, ['김도현', '가람상사', '부장', '010-0000-1234', 'dohyun@example.com', '']));
    await expect(rows).toHaveCount(2);
    const { people } = await call('POST', '/search', { q: 'margarethe' }), { today } = await call('GET', '/due');
    await call('POST', `/${people[0].id}/history`, { note: `${long[1]}\n${long[5]}` });
    await call('PUT', `/${people[0].id}/next`, { on: today, reason: `${long[1]} ${long[4]}`, repeat: 'quarter' });
    await page.getByRole('button', { name: 'Show them' }).click();
    const waiting = window('People to think of');
    await expect(waiting.getByRole('button', { name: 'Got in touch' })).toBeInViewport();
    await waiting.getByRole('button', { name: 'Put off' }).click();
    await expect(waiting.getByRole('button', { name: 'In a month' })).toBeInViewport();
    expect(await tooWide(page), 'people to think of').toEqual([]);
    await page.keyboard.press('Escape');
    await expect(waiting).toHaveCount(0);
    expect(await tooWide(page), 'the list').toEqual([]);

    await rows.filter({ hasText: '알렉산드리아' }).getByRole('link').first().click();
    await expect(card(long[0]).getByRole('link', { name: 'Call', exact: true })).toBeInViewport();
    await expect(card(long[0]).getByRole('link', { name: 'Mail', exact: true })).toBeInViewport();
    const past = card(long[0]).getByRole('region', { name: 'Past contact' });
    await past.getByRole('button', { name: 'Change' }).click();
    await past.getByRole('button', { name: /Met in person/ }).click();
    await expect(past.getByLabel('What it was about')).toBeVisible();
    expect(await tooWide(page), 'the person').toEqual([]);

    await page.goto(page.url());
    await expect(card(long[0])).toBeVisible({ timeout: 60_000 });
    const more = card(long[0]).getByRole('button', { name: /^More about/ }).filter({ visible: true });
    await more.click();
    await page.getByRole('button', { name: 'Edit', exact: true }).filter({ visible: true }).last().click();
    await expect(page.getByLabel('Full name')).toHaveValue(long[0]);
    await expect(page.getByRole('button', { name: 'Save' })).toBeInViewport();
    expect(await tooWide(page), 'the form').toEqual([]);
    await page.goBack();

    await more.click();
    await page.getByRole('button', { name: 'Merge with somebody else' }).click();
    const join = window(/^Merge/);
    await join.getByLabel('Find somebody').fill('김도현');
    await join.getByRole('button', { name: /김도현/ }).click();
    await expect(join.getByRole('button', { name: 'Merge', exact: true })).toBeInViewport();
    expect(await tooWide(page), 'two people side by side').toEqual([]);
    await join.getByRole('button', { name: 'Merge', exact: true }).click();
    await expect(join).toHaveCount(0);
    await expect.poll(async () => (await call('POST', '/search', {})).total).toBe(1);
    await expect(card(long[0])).toContainText('010-0000-1234');
    expect(await tooWide(page), 'the joined person').toEqual([]);
    expect(problems).toEqual([]);
  });
}
