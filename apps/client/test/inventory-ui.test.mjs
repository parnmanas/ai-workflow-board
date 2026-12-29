// Inventory workspace (docs/inventory.md): pure helpers, theme contrast, and the item list mounted in
// jsdom with the inventory REST client replaced — reading vs recording, empty/error/denied states, and
// one idempotency key per intended change.
import { ui } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setupDom, mount, click, typeInto, React, act } from './helpers/jsdom.mjs';
import { BrowserRouter, MemoryRouter, Routes, Route } from 'react-router-dom';
import { api } from '../src/api.ts';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import InventoryApp from '../src/inventory/InventoryApp.tsx';
import { inventoryApi } from '../src/inventory/api.ts';
import { workspaceById } from '../src/modes/registry.ts';
import { PALETTES, WORKSPACE_ACCENTS, WORKSPACE_SURFACES, cssVarName } from '../src/design/palette.ts';
import { contrastRatio, parseHex } from '../src/utils/contrast.ts';
import {
  duplicateSerials, inventoryPaths, isOverdue, ledgerChange, ledgerKind, locationSummary, matchesSearch, monogram,
  parseCount, parsePositiveInt, parseSerials, reservationStatus, unitStatus, usableAt,
} from '../src/inventory/logic.ts';

const h = React.createElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const wait = ms => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

const shelf = { id: 'loc-1', account_id: 'account-1', code: 'SH-1', name: 'Shelf 1', description: '', archived: false, revision: 0, created_at: null, updated_at: null };
const item = (patch = {}) => ({
  id: 'item-1', account_id: 'account-1', sku: 'BOLT-M3', name: 'M3 hex bolt', model: 'ISO 4762', kind: 'quantity', unit: 'pcs', category: 'Fasteners',
  description: '', photo_resource_id: null, reorder_point: 5, qty_on_hand: 15, qty_reserved: 3, qty_lent: 0, available: 12, low_stock: false,
  archived: false, revision: 0, stock_version: 2, created_at: null, updated_at: null, link: '/inventory/items/item-1',
  locations: [{ location_id: 'loc-1', code: 'SH-1', name: 'Shelf 1', qty_on_hand: 15 }], ...patch,
});
const scope = item({ id: 'item-2', sku: 'SCOPE', name: 'Bench oscilloscope', model: 'DS1054Z', kind: 'unit', unit: 'ea', qty_on_hand: 2, qty_reserved: 0, qty_lent: 1, available: 1, low_stock: true, reorder_point: 1,
  locations: [{ location_id: 'loc-1', code: 'SH-1', name: 'Shelf 1', qty_on_hand: 1 }, { location_id: 'loc-2', code: 'LAB', name: 'Lab bench', qty_on_hand: 1 }] });
const list = (items = [item(), scope]) => ({ account_id: 'account-1', items, locations: [shelf], summary: { items: items.length, low_stock: items.filter(i => i.low_stock).length, active_reservations: 1, lent_units: 1 }, truncated: false });
const httpError = (status, message) => Object.assign(new Error(message), { status });

async function render(t, { entry = '/inventory', permissions = [], stubs = {}, inBrowser = false } = {}) {
  const dom = setupDom({ url: `http://localhost${entry}` });
  globalThis.localStorage = dom.window.localStorage;
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  localStorage.setItem('auth_token', 'test-token');
  const calls = [];
  const originals = { api: {}, inventory: {} };
  for (const [key, fn] of Object.entries({
    getMe: async () => ({ id: 'u1', name: 'Keeper', status: 'active', resolved_permissions: permissions, accounts: [{ id: 'account-1', name: 'Workshop' }] }),
  })) { originals.api[key] = api[key]; api[key] = fn; }
  for (const [key, fn] of Object.entries({
    list: async () => list(), locations: async () => ({ locations: [shelf] }), move: async () => ({ replayed: false, item: item() }), ...stubs,
  })) {
    originals.inventory[key] = inventoryApi[key];
    inventoryApi[key] = async (...args) => { calls.push([key, ...args]); return fn(...args); };
  }
  const view = mount(h(inBrowser ? BrowserRouter : MemoryRouter, inBrowser ? null : { initialEntries: [entry] }, h(ToastProvider, null, h(AuthProvider, null,
    h(Routes, null, h(Route, { path: '/inventory/*', element: h(InventoryApp) }))))));
  t.after(() => { view.unmount(); Object.assign(api, originals.api); Object.assign(inventoryApi, originals.inventory); dom.cleanup(); });
  await flush(); await flush(); await flush();
  return { ...view, calls };
}
const buttons = (root, label) => [...root.querySelectorAll('button')].filter(b => b.textContent.includes(ui(label)));
function button(root, label) {
  const element = buttons(root, label)[0];
  assert.ok(element, `button ${label} exists`); return element;
}
const text = root => root.textContent.replace(/\s+/g, ' ');

// ─── Pure helpers ─────────────────────────────────────────────────────────

test('quantity and serial input parsing refuses anything that is not a plain whole number', () => {
  assert.equal(parsePositiveInt(' 12 '), 12);
  for (const bad of ['0', '-1', '1.5', '1e3', '12abc', '', ' ', '9999999999']) assert.equal(parsePositiveInt(bad), null, bad);
  assert.equal(parseCount('0'), 0);
  assert.equal(parseCount('-2'), null);
  assert.deepEqual(parseSerials('A-1\n A-2 ,, A-3\n\n'), ['A-1', 'A-2', 'A-3']);
  assert.deepEqual(duplicateSerials(['A', 'B', 'A', 'C', 'B']), ['A', 'B']);
  assert.equal(usableAt({ available: 4 }, 10), 4, 'reserved stock is not usable from a shelf');
  assert.equal(usableAt({ available: 9 }, 2), 2);
  assert.equal(usableAt({ available: -1 }, 2), 0);
});

test('links, search, ledger wording and status labels never rely on colour alone', () => {
  assert.equal(inventoryPaths.project('p 1'), '/projects?project=p%201&tab=inventory');
  assert.equal(inventoryPaths.item('a/b'), '/inventory/items/a%2Fb');
  assert.deepEqual(locationSummary(scope), { primary: 'SH-1 · Shelf 1', more: 1 });
  assert.deepEqual(locationSummary(item({ locations: [] })), { primary: '', more: 0 });
  assert.equal(monogram('bench oscilloscope'), 'BO');
  assert.equal(monogram(''), '?');
  assert.equal(monogram('M3 × 12 hex socket bolt'), 'MH', 'symbols and numbers do not become the mark');
  assert.equal(monogram('12 V'), 'V');
  assert.equal(monogram('2024'), '20');
  assert.equal(matchesSearch(scope, 'lab'), true, 'location names are searchable');
  assert.equal(matchesSearch(scope, 'ds1054'), true);
  assert.equal(matchesSearch(scope, 'nothing'), false);
  assert.deepEqual(ledgerChange({ on_hand_delta: 5, reserved_delta: -2, lent_delta: 0 }), ['+5 on hand', '−2 reserved']);
  assert.equal(ledgerKind('issue').label, 'Used from stock');
  assert.equal(ledgerKind('mystery').label, 'mystery');
  assert.equal(isOverdue('2026-01-01', '2026-01-02'), true);
  assert.equal(isOverdue('2026-01-02', '2026-01-02'), false);
  assert.equal(isOverdue('', '2026-01-02'), false);
  for (const status of [unitStatus('in_stock'), unitStatus('lent'), unitStatus('lent', true), unitStatus('retired'), reservationStatus('active'), reservationStatus('fulfilled'), reservationStatus('released')]) {
    assert.ok(status.glyph && status.label, `${JSON.stringify(status)} has a glyph and words`);
  }
  assert.notEqual(unitStatus('lent', true).glyph, unitStatus('lent').glyph, 'overdue differs by glyph, not only tone');
});

// ─── Tokens ───────────────────────────────────────────────────────────────
// inventory.css maps every --inv-* onto a shared --awb-* value. These helpers read that block and resolve it with the
// palette that generates the --awb-* variables, so the pairs the screens use are checked on real colours.

const INVENTORY_CSS = new URL('../src/inventory/inventory.css', import.meta.url);
/** Text/background pairs the screens use — each must reach AA (4.5:1). */
const TEXT_PAIRS = [
  ['text', 'bg'], ['text', 'surface'], ['text-secondary', 'surface'], ['text-secondary', 'bg'], ['text-muted', 'surface'], ['text-muted', 'bg'],
  ['text-muted', 'surface-sunken'], ['accent-on-soft', 'surface'], ['accent-on-soft', 'bg'], ['accent-text', 'accent'], ['accent-on-soft', 'accent-soft'],
  ['danger', 'surface'], ['danger', 'danger-soft'], ['success', 'surface'], ['success', 'success-soft'], ['info', 'surface'], ['info', 'info-soft'],
  ['text', 'neutral-soft'], ['text-secondary', 'neutral-soft'],
];
/** Non-text UI (focus ring, selected outlines, control borders) needs 3:1 against its surroundings. */
const UI_PAIRS = [['focus', 'surface'], ['focus', 'bg'], ['accent-on-soft', 'accent-soft'], ['border-strong', 'surface'], ['border-strong', 'bg']];

function tokenBlock(css) {
  const rule = /\.inv-root\s*\{([^}]*--inv-bg:[^}]*)\}/.exec(css);
  assert.ok(rule, 'inventory.css has the token block');
  return Object.fromEntries([...rule[1].replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/--inv-([a-z-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
}
function sharedValues(theme, workspace) {
  const values = {};
  for (const [key, value] of Object.entries({ ...PALETTES[theme], ...(WORKSPACE_SURFACES[workspace]?.[theme] ?? {}) })) values[cssVarName(key)] = value;
  for (const [key, value] of Object.entries(WORKSPACE_ACCENTS[workspace][theme])) values[cssVarName(key)] = value;
  return values;
}
const toHex = rgb => `#${rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
function resolveToken(expression, shared) {
  if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(expression)) return toHex(parseHex(expression));
  const ref = /^var\((--awb-[a-z0-9-]+)\)$/.exec(expression);
  if (ref) return shared[ref[1]];
  const mix = /^color-mix\(in srgb, var\((--awb-[a-z0-9-]+)\) (\d+)%, var\((--awb-[a-z0-9-]+)\)\)$/.exec(expression);
  if (mix) {
    const [a, b, p] = [parseHex(shared[mix[1]]), parseHex(shared[mix[3]]), Number(mix[2]) / 100];
    return toHex(a.map((v, i) => v * p + b[i] * (1 - p)));
  }
  return null; // scrim, shadow: not plain colours
}

test('the inventory tokens follow the shared design system and reach WCAG AA in both themes and every host workspace', async () => {
  const css = await readFile(INVENTORY_CSS, 'utf8');
  const tokens = tokenBlock(css);
  assert.equal(tokens.accent, 'var(--awb-accent)', 'amber comes from the Inventory workspace accent');
  assert.equal(tokens.danger, 'var(--awb-danger-light)');
  assert.equal(tokens.text, 'var(--awb-text-primary)');
  for (const expression of Object.values(tokens)) {
    for (const name of expression.match(/--awb-[a-z0-9-]+/g) ?? []) {
      if (name === '--awb-shadow-dropdown') continue;
      assert.ok(name in sharedValues('light', 'inventory'), `${name} is a shared palette variable`);
    }
  }
  // The project Inventory tab sits in the Dev workspace, so check its accent too.
  for (const workspace of ['inventory', 'dev']) {
    for (const theme of ['light', 'dark']) {
      const shared = sharedValues(theme, workspace);
      const value = Object.fromEntries(Object.entries(tokens).map(([name, expression]) => [name, resolveToken(expression, shared)]));
      for (const [fg, bg] of TEXT_PAIRS) assert.ok(contrastRatio(value[fg], value[bg]) >= 4.5, `${workspace}/${theme} ${fg} on ${bg}: ${contrastRatio(value[fg], value[bg]).toFixed(2)}`);
      for (const [fg, bg] of UI_PAIRS) assert.ok(contrastRatio(value[fg], value[bg]) >= 3, `${workspace}/${theme} ${fg} against ${bg}: ${contrastRatio(value[fg], value[bg]).toFixed(2)}`);
      assert.notEqual(value.danger, value.accent, `${workspace}/${theme}: warnings are not the accent`);
      if (workspace === 'inventory') assert.equal(value.accent, '#9a5400');
    }
  }

  const rules = css.slice(css.indexOf('/* End of token block. */')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /gradient\(/, 'no decorative gradients');
  assert.doesNotMatch(rules, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|--awb-/i, 'below the token block, colours come from the --inv-* tokens only');
  for (const warning of ['.inv-tag.is-alert', '.inv-qty.is-danger .inv-qty-value', '.inv-summary .is-alert dt']) {
    const rule = rules.slice(rules.indexOf(warning), rules.indexOf('}', rules.indexOf(warning)));
    assert.doesNotMatch(rule, /--inv-accent/, `${warning} never uses the accent`);
    assert.match(rule, /--inv-danger/, `${warning} uses the danger token`);
  }
  assert.match(rules, /\.inv-btn\s*\{[^}]*min-height:\s*44px/, 'buttons are at least 44px tall');
  assert.match(rules, /\.inv-input\s*\{[^}]*min-height:\s*44px/, 'inputs are at least 44px tall');
  assert.match(rules, /:focus-visible/, 'keyboard focus is visible');
});

test('the menu rows are the five working inventory pages, kept in the workspace registry', () => {
  const inventory = workspaceById('inventory');
  assert.equal(inventory.released, true);
  assert.equal(inventory.anyPermission, undefined, 'reading needs only account access');
  const rows = inventory.nav;
  assert.deepEqual(rows.map(row => row.path), [inventoryPaths.home, inventoryPaths.locations, inventoryPaths.reservations, inventoryPaths.history, inventoryPaths.export]);
  assert.equal(rows[0].exact, true, 'the list row is not active on every inventory page');
  assert.equal(new Set(rows.map(row => row.key)).size, rows.length);
  assert.deepEqual(rows.map(row => row.label()), ['Items & equipment', 'Storage locations', 'Reservations & loans', 'Stock history', 'Export']);
  assert.equal(rows.some(row => row.anyPermission), false, 'reading needs only account access');
});

// ─── Item list ────────────────────────────────────────────────────────────

test('a reader sees photo, model, location and the three quantities, and no recording actions', async t => {
  const { container, calls } = await render(t, { permissions: [] });
  const rows = [...container.querySelectorAll('[data-testid="inventory-row"]')];
  assert.equal(rows.length, 2);
  const first = text(rows[0]);
  for (const part of ['M3 hex bolt', 'ISO 4762', 'BOLT-M3', 'SH-1 · Shelf 1', ui('Available'), '12', ui('Reserved'), '3', ui('On hand'), '15']) assert.ok(first.includes(part), `row shows ${part}: ${first}`);
  assert.ok(rows[0].querySelector('.inv-thumb'), 'row has a picture or monogram');
  const second = text(rows[1]);
  assert.ok(second.includes(ui('Low stock')) && second.includes('▲'), 'low stock has a glyph and words');
  assert.ok(second.includes(ui('+{count} more', { count: 1 })), 'more places are counted');
  assert.equal(rows[0].querySelector('a.inv-row-title').getAttribute('href'), '/inventory/items/item-1');
  assert.equal(buttons(container, 'Receive').length, 0, 'no Receive for readers');
  assert.equal(buttons(container, 'Move / use').length, 0);
  assert.ok(text(container).includes(ui('You can view inventory. Recording changes needs the Manage Inventory permission.')));
  const nav = [...container.querySelectorAll('.inv-nav a')].map(a => a.getAttribute('href'));
  assert.deepEqual(nav, ['/inventory', '/inventory/locations', '/inventory/reservations', '/inventory/history', '/inventory/export']);
  assert.deepEqual(calls[0].slice(0, 2), ['list', 'account-1'], 'reads name the account explicitly');
});

test('receiving stock validates, keeps one idempotency key across a retry, then refreshes the list', async t => {
  let attempts = 0;
  const { container, calls } = await render(t, { permissions: ['inventory.manage'], stubs: {
    move: async () => { attempts += 1; if (attempts === 1) throw httpError(500, 'Temporary failure'); return { replayed: false, item: item({ qty_on_hand: 20, available: 17 }) }; },
  } });
  assert.ok(buttons(container, 'Receive').length >= 3, 'header, row and thumb-bar actions');
  click(container.querySelector(`[aria-label="${ui('Receive {item}', { item: 'M3 hex bolt' })}"]`));
  const dialog = container.querySelector('[role="dialog"]');
  assert.ok(dialog, 'receive sheet opens');
  await flush();
  assert.equal(dialog.querySelector('select').value, 'loc-1', 'the only location is chosen');
  const submit = () => act(async () => { dialog.querySelector('form#inv-sheet-form').requestSubmit(); await new Promise(r => setTimeout(r, 0)); });

  await submit();
  assert.ok(text(dialog).includes(ui('Enter a whole number greater than 0.')));
  assert.equal(calls.filter(([name]) => name === 'move').length, 0, 'nothing is sent until the form is valid');

  typeInto(dialog.querySelector('input.inv-input-number'), '5');
  await submit();
  assert.ok(text(dialog).includes('Temporary failure'), 'the failure is shown in the sheet');
  await submit();
  const moves = calls.filter(([name]) => name === 'move');
  assert.equal(moves.length, 2);
  assert.match(moves[0][2], /^ui-/);
  assert.equal(moves[0][2], moves[1][2], 'a retry of the same change reuses its key');
  assert.deepEqual({ ...moves[1][3] }, { kind: 'receive', item_id: 'item-1', location_id: 'loc-1', note: '', quantity: 5 });
  await flush();
  assert.equal(Boolean(container.querySelector('[role="dialog"]')), false, 'sheet closes after success');
  assert.ok(text(document.body).includes(ui('Stock received.')));
  assert.ok(calls.filter(([name]) => name === 'list').length >= 2, 'the list is reloaded');
});

test('an empty account guides the next step', async t => {
  const writer = await render(t, { permissions: ['inventory.manage'], stubs: { list: async () => list([]) } });
  assert.ok(text(writer.container).includes(ui('No items yet')));
  assert.ok(buttons(writer.container, 'Add first item').length === 1);
  assert.ok([...writer.container.querySelectorAll('a')].some(a => a.getAttribute('href') === '/inventory/locations' && a.textContent.includes(ui('Storage locations'))));
});

test('a search with no hits is not shown as an empty inventory', async t => {
  const { container, calls } = await render(t, { entry: '/inventory?q=zzz', stubs: { list: async () => list([]) } });
  assert.ok(text(container).includes(ui('No items match')));
  assert.equal(text(container).includes(ui('No items yet')), false);
  assert.equal(calls[0][2].q, 'zzz', 'the query in the URL is searched');
});

test('typing in search asks the server after a short pause', async t => {
  const { container, calls } = await render(t);
  typeInto(container.querySelector('input[type="search"]'), 'bolt');
  assert.equal(calls.filter(([name, , params]) => name === 'list' && params.q === 'bolt').length, 0);
  await wait(300); await flush();
  assert.equal(calls.filter(([name, , params]) => name === 'list' && params.q === 'bolt').length, 1);
});

// A tapped item is in the address at once and drawn a moment later. In `act` the drawing waits, so the pause of the search
// ends in between here every time.
for (const [when, prepare] of [
  ['the list opened', () => {}],
  ['typing in search', container => typeInto(container.querySelector('input[type="search"]'), 'bolt')],
]) test(`an item tapped just after ${when} is opened`, async t => {
  const { container } = await render(t, { inBrowser: true });
  prepare(container);
  await act(async () => { container.querySelector('a.inv-row-title').click(); await new Promise(resolve => setTimeout(resolve, 300)); });
  assert.equal(window.location.pathname, '/inventory/items/item-1');
  assert.equal(Boolean(container.querySelector('input[type="search"]')), false, 'the list is gone');
});

test('a filter chosen just after typing in search stays chosen', async t => {
  const { container } = await render(t, { inBrowser: true });
  typeInto(container.querySelector('input[type="search"]'), 'bolt');
  click(button(container, 'Parts'));
  await wait(300);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(window.location.search)), { kind: 'quantity', q: 'bolt' });
});

test('another account\'s inventory is refused with a denied state and no retry', async t => {
  const denied = await render(t, { stubs: { list: async () => { throw httpError(403, 'Forbidden'); } } });
  assert.ok(text(denied.container).includes(ui('You cannot open this account\'s inventory')));
  assert.equal(buttons(denied.container, 'Try again').length, 0, 'retrying a refusal does not help');
});

test('a failed load shows the error and Try again loads the list', async t => {
  let fail = true;
  const { container } = await render(t, { stubs: { list: async () => { if (fail) throw httpError(500, 'Server is restarting'); return list(); } } });
  assert.ok(text(container).includes(ui('Inventory could not be loaded')));
  assert.ok(text(container).includes('Server is restarting'));
  fail = false;
  click(button(container, 'Try again'));
  await flush(); await flush();
  assert.equal(container.querySelectorAll('[data-testid="inventory-row"]').length, 2);
});

// ─── Dev ↔ Inventory ──────────────────────────────────────────────────────

test('a project\'s Inventory tab lists only its reservations and loans and links back to Inventory', async t => {
  const dom = setupDom();
  globalThis.localStorage = dom.window.localStorage;
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  localStorage.setItem('auth_token', 'test-token');
  const { default: ProjectInventoryTab } = await import('../src/inventory/ProjectInventoryTab.tsx');
  const calls = [];
  const originals = { getMe: api.getMe, reservations: inventoryApi.reservations, loans: inventoryApi.loans };
  api.getMe = async () => ({ id: 'u1', name: 'Reader', status: 'active', resolved_permissions: [], accounts: [{ id: 'account-1', name: 'Workshop' }] });
  const reservation = { id: 'res-1', account_id: 'account-1', project_id: 'project-1', item_id: 'item-1', quantity: 4, remaining: 3, consumed_qty: 1, released_qty: 0, status: 'active',
    needed_by: '2026-12-20', note: '', requested_by: 'Mina', created_by: 'u1', closed_at: null, created_at: null, updated_at: null, link: '/inventory/reservations/res-1', project_name: 'Rover',
    item: { id: 'item-1', sku: 'BOLT-M3', name: 'M3 hex bolt', model: 'ISO 4762', kind: 'quantity', unit: 'pcs', photo_resource_id: null }, units: [] };
  const loan = (id, project) => ({ id, item_id: 'item-2', serial: `SN-${id}`, status: 'lent', location_id: null, reservation_id: null, borrower: 'Jun', lent_at: null, due_at: '2026-12-31', updated_at: null,
    item: { id: 'item-2', sku: 'SCOPE', name: 'Bench oscilloscope', model: 'DS1054Z', photo_resource_id: null }, project_id: project, project_name: null });
  inventoryApi.reservations = async (...args) => { calls.push(['reservations', ...args]); return { reservations: [reservation] }; };
  inventoryApi.loans = async (...args) => { calls.push(['loans', ...args]); return { loans: [loan('u-1', 'project-1'), loan('u-2', 'project-9')] }; };
  const view = mount(h(MemoryRouter, null, h(ToastProvider, null, h(AuthProvider, null, h(ProjectInventoryTab, { projectId: 'project-1', accountId: 'account-1' })))));
  t.after(() => { view.unmount(); Object.assign(api, { getMe: originals.getMe }); Object.assign(inventoryApi, { reservations: originals.reservations, loans: originals.loans }); dom.cleanup(); });
  await flush(); await flush(); await flush();
  const content = text(view.container);
  assert.deepEqual(calls.find(([name]) => name === 'reservations').slice(1), ['account-1', { project_id: 'project-1', status: 'active' }]);
  assert.ok(content.includes('M3 hex bolt') && content.includes(ui('Left')) && content.includes('3'), content);
  assert.ok(content.includes('SN-u-1') && !content.includes('SN-u-2'), 'only this project\'s loans');
  const hrefs = [...view.container.querySelectorAll('a')].map(a => a.getAttribute('href'));
  assert.ok(hrefs.includes('/inventory/reservations/res-1'));
  assert.ok(hrefs.includes('/inventory/items/item-2'));
  assert.ok(hrefs.includes('/inventory/reservations'), 'Open Inventory');
  assert.equal(buttons(view.container, 'Reserve stock').length, 0, 'reserving needs inventory.manage');
});
