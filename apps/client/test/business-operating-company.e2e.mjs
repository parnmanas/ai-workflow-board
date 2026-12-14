import { captureBusiness } from './business-screenshots.mjs';
// "회사 추가" offers founding a new company or registering one that already operates.
// The fixture keeps companies in memory like the server, so a reload reads back what was saved.
import { test, expect } from '@playwright/test';
import { cliCatalog } from '../src/cli/catalog.ts';
import english from '../src/i18n/locales/en.json' with { type: 'json' };

const ui = (key, values = {}) => (english[key] ?? key).replace(/\{(\w+)\}/g, (slot, name) => Object.hasOwn(values, name) ? String(values[name]) : slot);
const account = { id: 'business-origin-account', name: 'Personal' };
const founding = { id: 'company-founding', account_id: account.id, name: 'Founding Labs LLC', origin: 'formation', entity_type: 'LLC', country: 'US', jurisdiction: 'DE', description: '', campaign_ids: [], service_choices: {}, revision: 0 };
const sizes = [{ width: 1280, height: 800 }, { width: 390, height: 844 }];

async function fixture(page) {
  const errors = []; const created = [];
  const companies = [{ ...founding }];
  const tasksFor = company => company.origin === 'operating'
    ? [{ stage: 'trademark', title: 'Trademark scope' }, { stage: 'banking', title: 'Open a business bank account' }, { stage: 'accounting', title: 'Set up the books' }]
    : [{ stage: 'formation', title: 'Formation plan' }, { stage: 'banking', title: 'Open a business bank account', depends: true }];
  const detail = company => {
    const tasks = tasksFor(company).map((t, i) => ({ id: `${company.id}-task-${i}`, account_id: account.id, company_id: company.id, title: t.title, stage: t.stage, status: 'todo', description: '', notes: '', owner: '', due_on: null, depends_on: t.depends ? [`${company.id}-task-0`] : [], blocked_by: t.depends ? [`${company.id}-task-0`] : [], ticket_id: null, ticket: null, position: i }));
    const missing = ['entity_type', 'country', 'jurisdiction', 'description'].filter(key => !company[key]);
    return { company, profile: { origin: company.origin, formation_stage: company.origin === 'operating' ? 'not_applicable' : 'tracked', missing_fields: missing }, tasks, connections: [], campaigns: [], events: [], formation_work: null };
  };
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(({ accountId }) => {
    localStorage.setItem('auth_token', 'origin-test'); localStorage.setItem('currentAccountId', accountId);
    window.EventSource = class extends EventTarget { readyState = 1; close() {} };
  }, { accountId: account.id });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api/, '');
    let body = []; let status = 200;
    if (path === '/auth/me') body = { id: 'owner', name: 'Owner', status: 'active', role: 'user', resolved_permissions: ['business.manage'], accounts: [account] };
    else if (path === '/auth/setup-status') body = { needs_setup: false };
    else if (path === '/cli-catalog') body = { clis: cliCatalog() };
    else if (path === '/voice/config') body = { stt: { ready: false }, tts: { ready: false }, wake: { ready: false } };
    else if (path === '/voice/operators') body = { operators: [] };
    else if (path === '/accounts') body = [account];
    else if (path.includes('/unread') || path.endsWith('counts') || path.includes('/mentions')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    else if (path === '/business/companies' && request.method() === 'POST') {
      const input = request.postDataJSON(); created.push(input);
      const operating = input.origin === 'operating';
      const company = { id: `company-${created.length}`, account_id: account.id, origin: operating ? 'operating' : 'formation', entity_type: operating ? '' : 'LLC', country: operating ? '' : 'US', jurisdiction: '', description: '', campaign_ids: [], service_choices: {}, revision: 0, ...input };
      companies.push(company); body = company; status = 201;
    }
    else if (path === '/business/companies') body = companies;
    else if (path.endsWith('/mcp')) body = [];
    else if (path.endsWith('/trademarks')) body = { cases: [], mail: [] };
    else if (path.startsWith('/business/companies/')) {
      const company = companies.find(c => c.id === path.split('/')[3]);
      if (company) body = detail(company); else { status = 404; body = { error: 'Not found' }; }
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return { errors, created };
}

async function expectInside(page, locator) {
  const box = await locator.boundingBox();
  const width = page.viewportSize().width;
  expect(box, 'element is rendered').toBeTruthy();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  expect(box.height).toBeGreaterThanOrEqual(44);
}

for (const size of sizes) {
  test(`registering an operating company skips formation and stays on operations after reload at ${size.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(size);
    const { errors, created } = await fixture(page);
    await page.goto(`/business?company=${founding.id}`);
    await page.getByRole('button', { name: ui('회사 추가') }).click();
    const dialog = page.getByRole('dialog', { name: ui('회사 추가') });
    const choices = dialog.getByRole('group', { name: ui('회사 추가 방식') });
    const found = choices.getByRole('button', { name: new RegExp(ui('새 회사 설립')) });
    const register = choices.getByRole('button', { name: new RegExp(ui('이미 운영 중인 회사 등록')) });
    await expect(found).toBeVisible(); await expect(register).toBeVisible();
    await expectInside(page, found); await expectInside(page, register);
    await captureBusiness(page, 'add-company');
    await testInfo.attach(`add-company-${size.width}`, { body: await page.screenshot({ fullPage: false }), contentType: 'image/png' });

    await register.click();
    const form = page.getByRole('dialog', { name: ui('운영 중인 회사 등록') });
    await expect(form.getByLabel(ui('회사 이름'))).toBeVisible();
    await expect(form.getByLabel(ui('회사 형태'))).toHaveCount(0);
    await captureBusiness(page, 'register-operating');
    await testInfo.attach(`register-operating-${size.width}`, { body: await page.screenshot({ fullPage: false }), contentType: 'image/png' });
    await form.getByLabel(ui('회사 이름')).fill('Running Orbit Inc.');
    await form.getByRole('button', { name: ui('등록하고 운영 열기') }).click();

    await expect(page).toHaveURL(/\/business\/operations\?company=company-1$/);
    expect(created).toEqual([{ origin: 'operating', name: 'Running Orbit Inc.' }]);
    const checkOperations = async () => {
      await expect(page.getByRole('heading', { name: ui('모든 업무') })).toBeVisible();
      await expect(page.getByLabel(ui('관리할 회사'))).toHaveValue('company-1');
      const profile = page.getByRole('region', { name: ui('회사 정보') });
      await expect(profile).toContainText(ui('미입력 {0}개', { 0: 4 }));
      await expect(page.locator('.business-stage-tabs [aria-pressed="true"]')).toContainText(ui('전체'));
    };
    await checkOperations();
    await captureBusiness(page, 'operating-tasks');
    await testInfo.attach(`operations-${size.width}`, { body: await page.screenshot({ fullPage: false }), contentType: 'image/png' });
    await page.reload();
    await checkOperations();
    await expect(page.locator('.business-stage-tabs button', { hasText: ui('회사 설립') })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    expect(errors).toEqual([]);
  });
}

test('the founding choice keeps the full formation form and its defaults', async ({ page }) => {
  await page.setViewportSize(sizes[1]);
  const { errors, created } = await fixture(page);
  await page.goto(`/business?company=${founding.id}`);
  await page.getByRole('button', { name: ui('회사 추가') }).click();
  await page.getByRole('dialog', { name: ui('회사 추가') }).getByRole('button', { name: new RegExp(ui('새 회사 설립')) }).click();
  const form = page.getByRole('dialog', { name: ui('새 회사 설립') });
  await expect(form.getByLabel(ui('회사 형태'))).toHaveValue('LLC');
  await expect(form.getByLabel(ui('설립 국가'))).toHaveValue('US');
  await form.getByLabel(ui('회사 이름')).fill('New Formation LLC');
  await form.getByRole('button', { name: ui('워크플로 만들기') }).click();
  await expect(page).toHaveURL(/\/business\?company=company-1$/);
  expect(created[0]).toMatchObject({ name: 'New Formation LLC', entity_type: 'LLC', country: 'US' });
  expect(Object.hasOwn(created[0], 'origin')).toBe(false);
  await expect(page.getByRole('button', { name: ui('회사 설립 맡기기') })).toBeVisible();
  expect(errors).toEqual([]);
});
