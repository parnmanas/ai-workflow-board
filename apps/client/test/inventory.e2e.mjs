// Inventory workspace in a real browser (docs/inventory.md): the item list at desktop and phone widths,
// receiving stock through the sheet, keyboard use, both themes, and a reader without recording actions.
// The API is a small in-memory stand-in; screenshots of the list before and after receiving go to
// INVENTORY_SCREENSHOT_DIR when it is set (otherwise the test output folder).
import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { cliCatalog } from '../src/cli/catalog.ts';
import english from '../src/i18n/locales/en.json' with { type: 'json' };

const ui = (key, values = {}) => (english[key] ?? key).replace(/\{(\w+)\}/g, (slot, name) => Object.hasOwn(values, name) ? String(values[name]) : slot);
const account = { id: 'inventory-account', name: 'Workshop' };
const project = { id: 'project-rover', account_id: account.id, name: 'Rover prototype' };

function seed() {
  const locations = [
    { id: 'loc-a', code: 'SH-1', name: 'Parts shelf', description: '' },
    { id: 'loc-b', code: 'CAB-2', name: 'Tool cabinet', description: '' },
    { id: 'loc-c', code: 'LAB', name: 'Lab bench', description: '' },
  ].map(l => ({ ...l, account_id: account.id, archived: false, revision: 0, created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z' }));
  const item = (id, patch, stock) => ({
    id, account_id: account.id, kind: 'quantity', unit: 'pcs', category: '', description: '', photo_resource_id: null, reorder_point: 0, qty_reserved: 0, qty_lent: 0,
    archived: false, revision: 0, stock_version: 1, created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-08T09:00:00Z', link: `/inventory/items/${id}`, stock, ...patch,
  });
  const items = [
    item('item-bolt', { sku: 'BOLT-M3-12', name: 'M3 × 12 hex socket bolt', model: 'ISO 4762 A2', category: 'Fasteners', reorder_point: 50, qty_reserved: 40 }, { 'loc-a': 180, 'loc-c': 20 }),
    item('item-servo', { sku: 'SRV-MG996R', name: 'Metal gear servo', model: 'MG996R', category: 'Actuators', reorder_point: 4, qty_reserved: 2 }, { 'loc-a': 5 }),
    item('item-scope', { sku: 'EQ-SCOPE-01', name: 'Bench oscilloscope', model: 'Rigol DS1054Z', kind: 'unit', unit: 'ea', category: 'Test equipment', reorder_point: 0, qty_lent: 1 }, { 'loc-c': 1 }),
    item('item-cable', { sku: 'CBL-USB-C', name: 'USB-C cable 1 m', model: 'USB 2.0, 60 W', category: 'Cables', reorder_point: 10 }, { 'loc-b': 7 }),
    item('item-drill', { sku: 'EQ-DRILL-03', name: 'Cordless drill', model: 'Makita DDF485', kind: 'unit', unit: 'ea', category: 'Tools' }, { 'loc-b': 2 }),
  ];
  return { locations, items, history: [], moves: [] };
}

function view(state, item) {
  const onHand = Object.values(item.stock).reduce((a, b) => a + b, 0);
  const available = onHand - item.qty_reserved;
  const locations = Object.entries(item.stock).filter(([, qty]) => qty > 0)
    .map(([id, qty]) => { const l = state.locations.find(x => x.id === id); return { location_id: id, code: l.code, name: l.name, qty_on_hand: qty }; });
  const { stock, ...rest } = item;
  return { ...rest, qty_on_hand: onHand, available, low_stock: item.reorder_point > 0 && available <= item.reorder_point, locations };
}

async function fixture(page, { permissions = ['inventory.manage'] } = {}) {
  const state = seed();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|EventSource|favicon/.test(m.text())) errors.push(m.text()); });
  await page.addInitScript(({ accountId }) => {
    localStorage.setItem('awb.locale', 'en');
    localStorage.setItem('auth_token', 'inventory-e2e'); localStorage.setItem('currentAccountId', accountId);
    window.EventSource = class extends EventTarget { readyState = 1; close() {} };
  }, { accountId: account.id });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname.replace(/^\/api/, '');
    const json = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (p.startsWith('/inventory/')) {
      expect(request.headers()['x-account-id']).toBe(account.id);
      const rows = state.items.map(i => view(state, i));
      if (p === '/inventory/items') {
        const q = (url.searchParams.get('q') || '').toLowerCase();
        const kind = url.searchParams.get('kind');
        const items = rows.filter(i => (!kind || i.kind === kind) && (!q || [i.name, i.model, i.sku, ...i.locations.flatMap(l => [l.code, l.name])].some(v => v.toLowerCase().includes(q))));
        return json({ account_id: account.id, items, locations: state.locations, truncated: false,
          summary: { items: rows.length, low_stock: rows.filter(i => i.low_stock).length, active_reservations: 2, lent_units: 1 } });
      }
      if (p === '/inventory/locations') return json({ locations: state.locations.map(l => ({ ...l, item_count: rows.filter(i => i.locations.some(x => x.location_id === l.id)).length, total_quantity: rows.reduce((n, i) => n + (i.locations.find(x => x.location_id === l.id)?.qty_on_hand ?? 0), 0) })) });
      if (p === '/inventory/movements' && request.method() === 'POST') {
        const body = request.postDataJSON();
        state.moves.push(body);
        const target = state.items.find(i => i.id === body.item_id);
        if (body.kind === 'receive') target.stock[body.location_id] = (target.stock[body.location_id] ?? 0) + body.quantity;
        target.stock_version += 1;
        return json({ replayed: false, operation_id: `op-${state.moves.length}`, result_ref: null, entries: [], item: view(state, target) });
      }
      if (p.startsWith('/inventory/items/')) {
        const target = rows.find(i => i.id === decodeURIComponent(p.split('/')[3]));
        return json({ item: target, balances: target.locations.map(l => ({ ...l, archived: false })), units: [], reservations: [], history: [] });
      }
      if (p === '/inventory/reservations') return json({ reservations: [] });
      if (p === '/inventory/loans') return json({ loans: [] });
      if (p === '/inventory/history') return json({ entries: [], next_offset: null });
      if (p === '/inventory/export/options') return json({ formats: ['xlsx'], google: { connected: false, credentials: [] } });
      return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found' }) });
    }
    let body = [];
    if (p === '/auth/me') body = { id: 'keeper', name: 'Keeper', status: 'active', role: 'user', resolved_permissions: permissions, accounts: [account] };
    else if (p === '/auth/setup-status') body = { needs_setup: false };
    else if (p === '/cli-catalog') body = { clis: cliCatalog() };
    else if (p === '/voice/config') body = { stt: { ready: false }, tts: { ready: false }, wake: { ready: false } };
    else if (p === '/voice/operators') body = { operators: [] };
    else if (p === '/accounts') body = [account];
    else if (p === `/accounts/${account.id}`) body = account;
    else if (p === '/projects') body = [project];
    else if (p === '/marketing/inbox') body = { total: 0, campaigns: [] };
    else if (p.includes('/unread') || p.endsWith('counts') || p.includes('/mentions')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    return json(body);
  });
  return { state, errors };
}

const shotDir = testInfo => {
  const dir = process.env.INVENTORY_SCREENSHOT_DIR || testInfo.outputPath('screens');
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** Layout checks a person would notice: sideways scrolling, clipped or tiny controls, quantities hidden. */
async function expectListFits(page) {
  await expect(page.getByTestId('inventory-row').first()).toBeVisible();
  const failures = await page.evaluate(() => {
    const out = [];
    const root = document.querySelector('.inv-root');
    const main = document.querySelector('.inv-main');
    for (const node of [document.documentElement, main]) if (node.scrollWidth > node.clientWidth + 1) out.push(`overflow: ${node.className || node.tagName}`);
    const bounds = main.getBoundingClientRect();
    for (const control of root.querySelectorAll('.inv-page button, .inv-page a.inv-btn, .inv-page input, .inv-page select, .inv-nav a')) {
      const box = control.getBoundingClientRect();
      if (!box.width || getComputedStyle(control).visibility === 'hidden') continue;
      if (box.height < 44 || box.width < 44) out.push(`small target: ${control.getAttribute('aria-label') || control.textContent.trim().slice(0, 30)} ${Math.round(box.width)}×${Math.round(box.height)}`);
      if (!control.closest('.inv-nav') && (box.left < bounds.left - 1 || box.right > bounds.right + 1)) out.push(`clipped: ${control.textContent.trim().slice(0, 30)}`);
    }
    for (const row of root.querySelectorAll('[data-testid="inventory-row"]')) {
      const value = row.querySelector('.inv-qty.is-primary .inv-qty-value');
      if (parseFloat(getComputedStyle(value).fontSize) < 24) out.push('available quantity is not large');
      for (const part of ['.inv-thumb', '.inv-row-title', '.inv-row-meta', '.inv-row-where']) if (!row.querySelector(part)?.getBoundingClientRect().width) out.push(`row without ${part}`);
    }
    return out;
  });
  expect(failures).toEqual([]);
}

for (const size of [{ name: 'desktop', width: 1280, height: 860 }, { name: 'mobile', width: 390, height: 844 }]) {
  test(`inventory list and receiving stock at ${size.name} width`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    const { state, errors } = await fixture(page);
    await page.goto('/inventory');
    await expect(page.getByRole('heading', { level: 1, name: ui('Items & equipment') })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-workspace', 'inventory');
    if (size.name === 'desktop') {
      // The workspace menu (mode registry) lists every inventory page; the in-page tabs are for phones only.
      const menu = page.locator('[aria-labelledby="sidebar-workspace"]');
      for (const label of ['Items & equipment', 'Storage locations', 'Reservations & loans', 'Stock history', 'Export']) await expect(menu.getByRole('button', { name: ui(label), exact: true })).toBeVisible();
      await expect(page.getByRole('navigation', { name: ui('Inventory') })).toBeHidden();
    }
    await expectListFits(page);
    const bolt = page.getByTestId('inventory-row').filter({ hasText: 'M3 × 12 hex socket bolt' });
    await expect(bolt).toContainText('ISO 4762 A2');
    await expect(bolt).toContainText('SH-1 · Parts shelf');
    await expect(bolt.locator('.inv-qty.is-primary .inv-qty-value')).toHaveText(/^160/);
    const dir = shotDir(testInfo);
    await page.screenshot({ path: path.join(dir, `inventory-list-${size.name}-before.png`), fullPage: size.name === 'desktop' });

    if (size.name === 'mobile') {
      // One thumb tap from the bottom bar, then pick the item.
      const bar = page.getByRole('group', { name: ui('Quick actions') });
      await expect(bar).toBeInViewport();
      await bar.getByRole('button', { name: ui('Receive') }).click();
      const sheet = page.getByRole('dialog', { name: ui('Receive stock') });
      await sheet.getByRole('searchbox').fill('bolt');
      await sheet.getByRole('button', { name: /M3 × 12 hex socket bolt/ }).click();
    } else {
      await bolt.getByRole('button', { name: ui('Receive {item}', { item: 'M3 × 12 hex socket bolt' }) }).click();
    }
    const sheet = page.getByRole('dialog', { name: ui('Receive stock') });
    await expect(sheet).toBeVisible();
    if (size.name === 'mobile') {
      const box = await sheet.boundingBox();
      expect(Math.round(box.y + box.height)).toBeGreaterThanOrEqual(size.height - 1); // bottom sheet, within thumb reach
    }
    await sheet.getByLabel(ui('Into location')).selectOption('loc-a');
    await sheet.getByLabel(ui('Quantity ({unit})', { unit: 'pcs' })).fill('25');
    await page.screenshot({ path: path.join(dir, `inventory-receive-sheet-${size.name}.png`) });
    await sheet.getByRole('button', { name: ui('Receive'), exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText(ui('Stock received.'))).toBeVisible();
    await expect(bolt.locator('.inv-qty.is-primary .inv-qty-value')).toHaveText(/^185/);
    expect(state.moves).toHaveLength(1);
    expect(state.moves[0]).toMatchObject({ kind: 'receive', item_id: 'item-bolt', location_id: 'loc-a', quantity: 25 });
    expect(state.moves[0].idempotency_key).toMatch(/^ui-/);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(dir, `inventory-list-${size.name}-after.png`), fullPage: size.name === 'desktop' });
    await expectListFits(page);
    expect(errors).toEqual([]);
  });
}

test('keyboard: search, open Move / use, Escape returns focus to the list', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const { errors } = await fixture(page);
  await page.goto('/inventory');
  const search = page.getByRole('searchbox');
  await search.fill('LAB');
  await expect(page).toHaveURL(/q=LAB/);
  await expect(page.getByTestId('inventory-row')).toHaveCount(2);
  const button = page.getByRole('button', { name: ui('Move or use {item}', { item: 'Bench oscilloscope' }) });
  await button.focus();
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('radiogroup', { name: ui('What happened') })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(button).toBeFocused();
  expect(errors).toEqual([]);
});

test('dark theme keeps the list readable and a reader gets no recording actions', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  const { errors } = await fixture(page, { permissions: [] });
  await page.goto('/inventory');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('html')).toHaveAttribute('data-workspace', 'inventory');
  await expectListFits(page);
  await expect(page.getByRole('note')).toContainText(ui('You can view inventory. Recording changes needs the Manage Inventory permission.'));
  await expect(page.getByRole('button', { name: ui('Receive'), exact: true })).toHaveCount(0);
  await expect(page.getByRole('group', { name: ui('Quick actions') })).toHaveCount(0);
  await page.screenshot({ path: path.join(shotDir(testInfo), 'inventory-list-mobile-dark-reader.png') });
  expect(errors).toEqual([]);
});

test('every Inventory menu row opens a working page that fits a phone', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { errors } = await fixture(page);
  await page.goto('/inventory');
  const nav = page.getByRole('navigation', { name: ui('Inventory') });
  for (const [label, heading, file] of [
    ['Storage locations', 'Storage locations', 'locations'], ['Reservations & loans', 'Reservations & loans', 'reservations'],
    ['Stock history', 'Stock history', 'history'], ['Export', 'Export', 'export'], ['Items & equipment', 'Items & equipment', 'items'],
  ]) {
    await nav.getByRole('link', { name: ui(label) }).click();
    await expect(page.getByRole('heading', { level: 1, name: ui(heading) })).toBeVisible();
    await expect(page.locator('.inv-state.is-loading')).toHaveCount(0);
    expect(await page.evaluate(() => [document.documentElement, document.querySelector('.inv-main')].filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className || n.tagName))).toEqual([]);
    await page.screenshot({ path: path.join(shotDir(testInfo), `inventory-page-${file}-mobile.png`) });
  }
  await page.getByRole('link', { name: 'Metal gear servo' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Metal gear servo' })).toBeVisible();
  await page.screenshot({ path: path.join(shotDir(testInfo), 'inventory-page-item-mobile.png'), fullPage: true });
  expect(errors).toEqual([]);
});
