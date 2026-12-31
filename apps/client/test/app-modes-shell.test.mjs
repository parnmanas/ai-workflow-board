// Workspace frame, mounted for real (docs/app-modes.md "프레임", "비서 접수").
//
// Real WorkspaceProvider + AppHeader + Sidebar + pages on the production
// provider stack, with fetch stubbed by URL. Fixed here:
//   1. the URL picks the workspace: header label, <html data-workspace>, title, menu
//   2. the switcher offers released workspaces in order; Business needs a business permission
//   3. switching returns to the last place in a workspace; common and settings keep the frame; Back restores it
//   4. Alt+digit switches; a different user on the tab starts from their own home
//   5. the account menu names the account new work goes to; admin settings show a notice without admin
//   6. workspace homes never call secret endpoints and never print secret fields
//   7. Assistant: create, account ambiguity, permission denied, error + retry without duplicates,
//      Business task, previews create nothing, the draft survives leaving the page
//
// 실행: node --import tsx --test --test-force-exit test/app-modes-shell.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, mount, click, typeInto, React, act } from './helpers/jsdom.mjs';
import { installFakeEventSource } from './helpers/boardStream.mjs';
import { ui } from './helpers/i18n.mjs';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import { AuthProvider, useAuth } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import { BoardStreamProvider } from '../src/contexts/BoardStreamContext.tsx';
import { NotificationProvider } from '../src/contexts/NotificationContext.tsx';
import { ArtifactPanelProvider } from '../src/contexts/ArtifactPanelContext.tsx';
import { WorkspaceProvider, WorkspaceHomeRedirect } from '../src/modes/WorkspaceContext.tsx';
import AppHeader from '../src/components/shell/AppHeader.tsx';
import Sidebar from '../src/components/Sidebar.tsx';
import AssistantHome from '../src/components/assistant/AssistantHome.tsx';
import DevHome from '../src/components/workspace/DevHome.tsx';
import BusinessHome from '../src/components/workspace/BusinessHome.tsx';
import AutomationHome from '../src/components/workspace/AutomationHome.tsx';
import SettingsOverviewPage from '../src/components/SettingsOverviewPage.tsx';
import AccountManagementPage from '../src/components/AccountManagementPage.tsx';

const h = React.createElement;
const SECRET = 'sk-SENTINEL-do-not-render';
const SECRET_ENDPOINT = /credential|password|vault|api-keys|secret/i;

const probe = { pathname: null, search: null, navigate: null };
function LocationProbe() {
  const location = useLocation();
  probe.pathname = location.pathname;
  probe.search = location.search;
  probe.navigate = useNavigate();
  return null;
}

/** App.tsx renders the frame only once signed in (LoginPage otherwise). */
function SignedIn({ children }) {
  const { user, isAuthenticated } = useAuth();
  return user && isAuthenticated ? children : null;
}

function Page() {
  const location = useLocation();
  return h('div', { 'data-testid': 'page' }, location.pathname);
}

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

const ACCOUNTS = [
  { id: 'acc-1', name: 'Main', slug: null, relations: ['owner'] },
  { id: 'acc-2', name: 'Partner', slug: null, relations: ['member'] },
];

function json(body, status = 200) {
  return Promise.resolve({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
}

/**
 * A small fake of the endpoints the frame and homes read, plus a ticket and
 * business-task service with the same idempotency rules as the server.
 */
function installServer(options) {
  const state = {
    userId: options.userId ?? 'u1',
    permissions: options.permissions ?? [],
    projects: options.projects ?? [],
    companies: options.companies ?? [],
    ticketFailures: options.ticketFailures ?? 0,
    tickets: [],
    stock: (options.stock ?? []).map((i) => ({ ...i })),
    operators: options.operators ?? [],
    scenarios: options.scenarios ?? [],
    securityProfiles: options.securityProfiles ?? [],
    managers: options.managers ?? [],
    reservations: [],
    reservationFailures: options.reservationFailures ?? 0,
    tasks: [],
    revision: 1,
    requests: [],
  };
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').replace(/^\/api/, '');
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    const headers = init.headers || {};
    state.requests.push({ method, path, body, headers });
    if (path.startsWith('/auth/me')) {
      return json({ id: state.userId, name: 'Tester', email: 't@example.com', role: 'user', status: 'active', permissions: [], resolved_permissions: state.permissions, accounts: ACCOUNTS });
    }
    if (path.startsWith('/projects')) return json(state.projects.map((p) => ({ ...p, secret: SECRET, credential_value: SECRET })));
    if (method === 'POST' && path === '/tickets') {
      const accountId = headers['X-Account-Id'];
      const existing = state.tickets.find((t) => t.key === body.operational_dedupe_key);
      if (existing) {
        if (existing.accountId !== accountId) return json({ error: 'This request key was already used.', code: 'intake_key_used' }, 409);
        return json({ id: existing.id, title: existing.title, account_id: accountId, replayed: true });
      }
      const ticket = { id: `t${state.tickets.length + 1}`, title: body.title, accountId, key: body.operational_dedupe_key };
      state.tickets.push(ticket);
      if (state.ticketFailures > 0) { state.ticketFailures -= 1; return json({ error: 'Bad gateway' }, 502); }
      return json({ id: ticket.id, title: ticket.title, account_id: accountId }, 201);
    }
    if (path.startsWith('/tickets')) return json([]);
    // Inventory: read-only lookup and the idempotent reservation service (same rules as the server).
    if (path.startsWith('/inventory/lookup')) {
      const needle = (new URLSearchParams(path.split('?')[1]).get('q') || '').toLowerCase();
      const matches = state.stock.filter((i) => [i.name, i.sku].some((v) => v.toLowerCase().includes(needle))).map((i) => ({
        item_id: i.id, sku: i.sku, name: i.name, model: '', kind: 'quantity', unit: 'pcs', available: i.on_hand - i.reserved, reserved: i.reserved,
        on_hand: i.on_hand, lent: 0, low_stock: false, locations: [], link: `/inventory/items/${i.id}`,
      }));
      return json({ query: needle, matches, truncated: false });
    }
    if (method === 'POST' && path === '/inventory/reservations') {
      if (!state.permissions.includes('inventory.manage')) return json({ statusCode: 403, message: 'Permission required: inventory.manage' }, 403);
      const item = state.stock.find((i) => i.id === body.item_id);
      const view = (r, replayed) => ({ replayed, link: `/inventory/reservations/${r.id}`, reservation: { id: r.id, quantity: r.quantity, project_id: r.project_id }, item: { name: item.name, unit: 'pcs', available: item.on_hand - item.reserved } });
      const existing = state.reservations.find((r) => r.key === body.idempotency_key);
      if (existing) {
        if (existing.item_id !== body.item_id || existing.quantity !== body.quantity || existing.project_id !== body.project_id) return json({ statusCode: 409, message: '같은 idempotency_key 로 다른 요청을 보냈습니다.' }, 409);
        return json(view(existing, true));
      }
      if (item.on_hand - item.reserved < body.quantity) return json({ statusCode: 409, message: '가용 수량이 부족합니다.' }, 409);
      item.reserved += body.quantity;
      const reservation = { id: `r${state.reservations.length + 1}`, key: body.idempotency_key, accountId: headers['X-Account-Id'], item_id: body.item_id, project_id: body.project_id, quantity: body.quantity };
      state.reservations.push(reservation);
      if (state.reservationFailures > 0) { state.reservationFailures -= 1; return json({ error: 'Bad gateway' }, 502); }
      return json(view(reservation, false), 201);
    }
    if (path.startsWith('/admin/agent-manager/instances')) return state.permissions.includes('admin.access') ? json(state.managers) : json({ error: 'Forbidden' }, 403);
    if (path === '/voice/operators') return json({ operators: state.operators });
    if (path === '/voice/config') return json({ stt: { ready: false, error: null }, tts: { ready: false, error: null, voice: '' }, wake: { ready: false, error: null } });
    if (path === '/business/companies') return json(state.companies);
    const company = /^\/business\/companies\/([^/?]+)$/.exec(path);
    if (company) {
      const c = state.companies.find((x) => x.id === decodeURIComponent(company[1]));
      if (!c) return json({ error: 'Not found' }, 404);
      return json({ company: { ...c, revision: state.revision }, tasks: state.tasks.filter((t) => t.company_id === c.id), connections: [], campaigns: [], events: [] });
    }
    const taskPost = /^\/business\/companies\/([^/]+)\/tasks$/.exec(path);
    if (taskPost && method === 'POST') {
      if (body.revision !== state.revision) return json({ error: 'Revision changed' }, 409);
      state.revision += 1;
      const task = { id: `bt${state.tasks.length + 1}`, company_id: decodeURIComponent(taskPost[1]), account_id: 'acc-1', ...body };
      state.tasks.push(task);
      return json(task, 201);
    }
    if (path.startsWith('/business/mail')) return json({ messages: [], total: 0 });
    if (path.startsWith('/marketing/inbox')) return json({ total: 0, campaigns: [] });
    if (path.startsWith('/qa/scenarios')) return json(state.scenarios);
    if (path.startsWith('/qa/schedules') || path.startsWith('/deployments') || path.startsWith('/security/schedules')) return json([]);
    if (path.startsWith('/security/profiles')) return json(state.securityProfiles);
    if (path.startsWith('/orchestration/missions') || path.startsWith('/teams')) return json([]);
    if (path.startsWith('/functions/runs') || path.startsWith('/automation/schedules') || path.startsWith('/schedules')) return json([]);
    if (path.startsWith('/tickets/unread-counts')) return json({ total: 0, perTicket: {} });
    if (path.startsWith('/chat/unread-counts')) return json({ total: 0, perRoom: {} });
    return json({ count: 0, items: [] });
  };
  return { state, restore: () => { globalThis.fetch = previous; } };
}

async function mountShell(t, { entry = '/tickets', width = 1280, permissions = [], lastUser = null, userId = 'u1', projects, companies, ticketFailures, stock, reservationFailures, operators, scenarios, securityProfiles, managers, seed } = {}) {
  const dom = setupDom({ width });
  const previousAudio = globalThis.Audio;
  globalThis.Audio = class { constructor() { this.volume = 0; this.currentTime = 0; } play() { return Promise.resolve(); } pause() {} };
  const { uninstall, FakeEventSource } = installFakeEventSource();
  globalThis.localStorage = dom.window.localStorage;
  globalThis.sessionStorage = dom.window.sessionStorage;
  localStorage.setItem('auth_token', 'test-token');
  if (lastUser) sessionStorage.setItem('awb.ws.lastUser', lastUser);
  seed?.();
  const server = installServer({ permissions, userId, projects, companies, ticketFailures, stock, reservationFailures, operators, scenarios, securityProfiles, managers });
  probe.pathname = null;
  probe.search = null;

  const view = mount(
    h(MemoryRouter, { initialEntries: [entry] },
      h(ToastProvider, null,
        h(AuthProvider, null, h(SignedIn, null,
          h(WorkspaceProvider, null,
            h(BoardStreamProvider, null,
              h(NotificationProvider, null,
                h(ArtifactPanelProvider, null,
                  h(LocationProbe),
                  h(AppHeader, { drawerMode: width <= 767, drawerOpen: false, onOpenDrawer() {} }),
                  h(Sidebar, { overlay: false, isOpen: false, onClose() {}, accountId: 'acc-1', rooms: [], roomsLoading: false }),
                  h(Routes, null,
                    h(Route, { index: true, element: h(WorkspaceHomeRedirect) }),
                    h(Route, { path: '/assistant', element: h(AssistantHome) }),
                    h(Route, { path: '/dev', element: h(DevHome) }),
                    h(Route, { path: '/business/home', element: h(BusinessHome) }),
                    h(Route, { path: '/automation', element: h(AutomationHome) }),
                    h(Route, { path: '/settings/admin', element: h(SettingsOverviewPage, { area: 'admin' }) }),
                    h(Route, { path: '/settings/security', element: h(SettingsOverviewPage, { area: 'security' }) }),
                    h(Route, { path: '/qa', element: h(AccountManagementPage, { kind: 'qa' }) }),
                    h(Route, { path: '/security', element: h(AccountManagementPage, { kind: 'security' }) }),
                    h(Route, { path: '*', element: h(Page) }),
                  ),
                )))))))),
  );
  await flush();
  t.after(() => {
    view.unmount();
    server.restore();
    uninstall();
    globalThis.Audio = previousAudio;
    dom.cleanup();
  });
  const heartbeat = async (action, instance) => {
    act(() => { FakeEventSource.instances.at(-1).emit('agent_instance_update', { event_type: 'agent_instance_update', action, instance }); });
    await flush(1);
  };
  return { view, server, dom, heartbeat };
}

const $ = (view, selector) => view.container.querySelector(selector);
const label = (view) => $(view, '[data-testid="workspace-label"] .awb-desktop-only')?.textContent.trim();
const menuWorkspace = (view) => $(view, 'section[aria-labelledby="sidebar-workspace"]')?.getAttribute('data-workspace');

async function go(path) {
  await act(async () => { probe.navigate(path); });
  await flush(3);
}

async function chooseWorkspace(view, id) {
  click($(view, '[data-testid="workspace-switcher"]'));
  const option = $(view, `[data-workspace-option="${id}"]`);
  assert.ok(option, `switcher offers ${id}`);
  click(option);
  await flush(3);
}

test('the URL picks the workspace: header label, <html data-workspace>, title and menu', async (t) => {
  const { view } = await mountShell(t, { entry: '/tickets?ticket=T1' });
  assert.equal(label(view), ui('Dev'));
  assert.equal(document.documentElement.getAttribute('data-workspace'), 'dev');
  assert.match(document.title, new RegExp(`^${ui('Dev')} · AWB`));
  assert.equal(menuWorkspace(view), 'dev');

  await go('/missions/m1');
  assert.equal(label(view), ui('Automation & AI'));
  assert.equal(document.documentElement.getAttribute('data-workspace'), 'automation');
  assert.equal(menuWorkspace(view), 'automation');
});

test('the switcher offers released workspaces in order; Business needs a business permission', async (t) => {
  const member = await mountShell(t, { entry: '/assistant' });
  click($(member.view, '[data-testid="workspace-switcher"]'));
  assert.deepEqual([...member.view.container.querySelectorAll('[data-workspace-option]')].map((o) => o.getAttribute('data-workspace-option')), ['assistant', 'dev', 'inventory', 'wellness', 'automation']);
  const current = $(member.view, '[data-workspace-option="assistant"]');
  assert.equal(current.getAttribute('role'), 'menuitemradio');
  assert.equal(current.getAttribute('aria-checked'), 'true');
});

test('a business user also gets Business; Inventory is offered to every member (reading needs account access only)', async (t) => {
  const { view } = await mountShell(t, { entry: '/assistant', permissions: ['business.manage'] });
  click($(view, '[data-testid="workspace-switcher"]'));
  assert.deepEqual([...view.container.querySelectorAll('[data-workspace-option]')].map((o) => o.getAttribute('data-workspace-option')), ['assistant', 'dev', 'business', 'inventory', 'wellness', 'automation']);
});

test('switching returns to the last place in a workspace; common and settings keep the frame; Back restores it', async (t) => {
  const { view } = await mountShell(t, { entry: '/tickets?ticket=T1' });
  await chooseWorkspace(view, 'automation');
  assert.equal(probe.pathname, '/automation');
  assert.equal(menuWorkspace(view), 'automation');

  await go('/chat');
  assert.equal(menuWorkspace(view), 'automation', 'Chat is common: the frame stays');
  await go('/settings/credentials');
  assert.equal(menuWorkspace(view), 'automation', 'Settings are common: the frame stays');
  assert.equal(label(view), ui('Automation & AI'));

  await chooseWorkspace(view, 'dev');
  assert.equal(`${probe.pathname}${probe.search}`, '/tickets?ticket=T1', 'Dev reopens the ticket that was open');

  await go(-1);
  assert.equal(probe.pathname, '/settings/credentials');
  assert.equal(menuWorkspace(view), 'automation', 'Back shows the settings page in the frame it was opened from');
});

test('an operator opened from the Assistant or the sidebar keeps the frame; Back and Forward keep it; a plain session link is Dev', async (t) => {
  const operator = { id: 'op1', name: 'Rolf', aliases: [], manager_id: 'm1', cli: 'claude', session_id: 's1', cwd: '/w', title: 'Site operator', created_at: '', created_by: 'u1', updated_at: '' };
  const { view } = await mountShell(t, { entry: '/assistant', permissions: ['agent_sessions.use', 'voice.use'], operators: [operator] });
  assert.equal(menuWorkspace(view), 'assistant');
  const link = $(view, '[data-testid="assistant-operators"] a');
  assert.ok(link, 'the Assistant lists the operator');
  click(link);
  await flush(3);
  assert.equal(probe.pathname, '/sessions/m1/claude/s1');
  assert.equal(menuWorkspace(view), 'assistant', 'the operator session opens inside the Assistant, not Dev');

  await go(-1);
  assert.equal(probe.pathname, '/assistant');
  await go(1);
  assert.equal(probe.pathname, '/sessions/m1/claude/s1');
  assert.equal(menuWorkspace(view), 'assistant', 'Forward shows it in the frame it was opened from');

  await chooseWorkspace(view, 'automation');
  assert.equal(menuWorkspace(view), 'automation');
  const row = $(view, '#sidebar-operators-list button');
  assert.ok(row, 'the sidebar lists the operator');
  click(row);
  await flush(3);
  assert.equal(probe.pathname, '/sessions/m1/claude/s1');
  assert.equal(menuWorkspace(view), 'automation', 'the sidebar operator opens in the current workspace too');

  await go('/sessions/m1/claude/s1');
  assert.equal(menuWorkspace(view), 'dev', 'a session opened by a plain link still belongs to Dev');
});

test('the voice support switch stands in the header of every workspace, once, and no longer beside Operators', async (t) => {
  const operator = { id: 'op1', name: 'Rolf', aliases: [], manager_id: 'm1', cli: 'claude', session_id: 's1', cwd: '/w', title: 'Site operator', created_at: '', created_by: 'u1', updated_at: '' };
  const { view } = await mountShell(t, { entry: '/assistant', permissions: ['agent_sessions.use', 'voice.use'], operators: [operator] });
  for (const workspace of ['assistant', 'dev', 'automation']) {
    if (workspace !== 'assistant') await chooseWorkspace(view, workspace);
    assert.equal(menuWorkspace(view), workspace);
    assert.ok($(view, '#sidebar-operators-list button'), 'the sidebar still lists the operator');
    const switches = view.container.querySelectorAll('[data-wake-listener]');
    assert.equal(switches.length, 1);
    assert.ok(switches[0].closest('[data-testid="app-header"]'));
    assert.equal(switches[0].disabled, false);
    assert.equal(switches[0].getAttribute('aria-label'), ui('음성 지원'));
  }
});

test('Alt+digit switches workspace, but never while typing', async (t) => {
  const { view } = await mountShell(t, { entry: '/assistant' });
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '¡', code: 'Digit3', altKey: true, bubbles: true }));
  });
  await flush(3);
  assert.equal(probe.pathname, '/inventory', 'Alt+3 is the third workspace this user has (code works when Option changes the key)');

  await go('/assistant');
  const input = $(view, '#assistant-request');
  await act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, bubbles: true }));
  });
  await flush(3);
  assert.equal(probe.pathname, '/assistant');
});

test('a different user signing in on this tab starts from their own home, not the page left open', async (t) => {
  await mountShell(t, { entry: '/tickets?ticket=T1', lastUser: 'someone-else', userId: 'u2' });
  assert.equal(probe.pathname, '/assistant');
  const remembered = JSON.parse(localStorage.getItem('awb.ws.v1:u2:acc-1:last-paths') || '{}');
  assert.equal(remembered.dev, undefined, "the previous user's page is not remembered for the new user");
  assert.equal(localStorage.getItem('awb.ws.v1:u2:acc-1:workspace'), JSON.stringify('assistant'));
});

test('the same user keeps the remembered workspace on /', async (t) => {
  await mountShell(t, {
    entry: '/',
    seed: () => localStorage.setItem('awb.ws.v1:u1:acc-1:workspace', JSON.stringify('automation')),
  });
  assert.equal(probe.pathname, '/automation');
});

test('the account menu names the account new work goes to', async (t) => {
  const { view } = await mountShell(t, { entry: '/assistant' });
  click($(view, '[data-testid="account-menu"]'));
  const dialog = view.container.querySelector('[role="dialog"]');
  assert.ok(dialog, 'account menu opens');
  assert.match(dialog.textContent, new RegExp(ui('New work is created in: {0}', { 0: 'Main' })));
});

test('Settings → Admin system without admin shows a notice and no admin rows; Security is reachable from the header', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/settings/admin' });
  assert.match(view.container.textContent, new RegExp(ui('Only admins can open this settings group.')));
  assert.equal([...view.container.querySelectorAll('nav button')].some((b) => b.textContent.includes(ui('Admin system'))), false);
  const security = [...view.container.querySelectorAll('[data-testid="app-header"] button, [data-testid="app-header"] a')].find((b) => (b.getAttribute('aria-label') || b.title || '').includes(ui('Security')));
  assert.ok(security, 'Security is in the header');
  click(security);
  await flush(3);
  assert.equal(probe.pathname, '/settings/security');
  assert.equal(server.state.requests.some((r) => SECRET_ENDPOINT.test(r.path)), false, 'the hub lists screens; it does not load secrets');
});

// docs/app-modes.md — Host management is one screen with two addresses: /hosts (Settings) and /dev/hosts (Dev).
const marked = (view) => [...view.container.querySelectorAll('nav [aria-current="page"]')].map((row) => row.textContent);
const devRow = (view, text) => [...($(view, 'section[aria-labelledby="sidebar-workspace"]')?.querySelectorAll('button') ?? [])]
  .find((row) => row.textContent.includes(text));

test('Dev → Hosts opens in the Dev frame and marks only its own row; Settings → Host management keeps the frame it was opened from', async (t) => {
  const { view } = await mountShell(t, { entry: '/dev', permissions: ['admin.access'] });
  const row = devRow(view, ui('Hosts'));
  assert.ok(row, 'an admin has Hosts in the Dev menu');
  click(row);
  await flush(3);
  assert.equal(probe.pathname, '/dev/hosts');
  assert.equal(menuWorkspace(view), 'dev');
  let rows = marked(view);
  assert.equal(rows.length, 1, `one marked row: ${rows.join(' | ')}`);
  assert.ok(rows[0].includes(ui('Hosts')));

  await chooseWorkspace(view, 'automation');
  await go('/hosts');
  assert.equal(menuWorkspace(view), 'automation', 'the settings address does not switch to Dev');
  rows = marked(view);
  assert.equal(rows.length, 1, `one marked row: ${rows.join(' | ')}`);
  assert.ok(rows[0].includes(ui('Host management')));
});

test('without admin.access neither the Dev menu nor Settings offers the Hosts screen', async (t) => {
  const { view } = await mountShell(t, { entry: '/dev', permissions: ['terminals.use'] });
  assert.ok(devRow(view, ui('Terminals')), 'the Dev menu is there');
  assert.equal(Boolean(devRow(view, ui('Hosts'))), false);
  assert.equal([...view.container.querySelectorAll('nav button')].some((b) => b.textContent.includes(ui('Host management'))), false);
});

const manager = (name, version, latest = '1.6.402', extra = {}) => ({
  instance_id: `i-${name}`, agent_id: `m-${name}`, account_id: 'acc-1', mode: 'manager', hostname: name.toLowerCase(), agent_name: name,
  plugin_version: version, latest_version: latest, update_available: version !== latest, update_channel: 'latest', ...extra,
});
const updateDot = (row) => row?.querySelector('[role="img"]')?.getAttribute('aria-label') ?? null;

test('a manager that is not the newest version puts a dot beside Hosts, and heartbeats alone keep it right', async (t) => {
  const { view, server, heartbeat } = await mountShell(t, {
    entry: '/dev', permissions: ['admin.access'],
    managers: [manager('Rolf', '1.6.402'), manager('Ralf', '1.6.401'), manager('Nas', '1.6.400', null)],
  });
  const dot = () => updateDot(devRow(view, ui('Hosts')));
  assert.equal(dot(), ui('Manager update available: {0}', { 0: 'Ralf, Nas' }));
  const loads = () => server.state.requests.filter((r) => r.path.startsWith('/admin/agent-manager/instances')).length;
  assert.equal(loads(), 1);

  // Ralf updates: the old process goes, the new one registers under a new instance id.
  const { agent_name: _name, ...ralf } = manager('Ralf', '1.6.402', '1.6.402', { instance_id: 'i-Ralf-2' });
  await heartbeat('removed', manager('Ralf', '1.6.401'));
  assert.equal(dot(), ui('Manager update available: {0}', { 0: 'Nas' }));
  await heartbeat('registered', ralf);
  await heartbeat('updated', manager('Nas', '1.6.402'));
  assert.equal(dot(), null, 'everything is current');

  // A release: the first host that sees it is enough for all of them.
  await heartbeat('updated', manager('Rolf', '1.6.402', '1.6.403'));
  assert.equal(dot(), ui('Manager update available: {0}', { 0: 'Rolf, Nas, Ralf' }), 'Ralf keeps its name after the restart');
  // Another account's host is not this menu's business.
  await heartbeat('updated', manager('Rolf', '1.6.402'));
  await heartbeat('registered', manager('Foreign', '1.0.0', '1.6.402', { account_id: 'acc-2' }));
  assert.equal(dot(), null);
  assert.equal(loads(), 1, 'heartbeats do not reload the list');
});

test('Settings → Host management carries the same dot', async (t) => {
  const managers = [manager('Ralf', '1.6.401')];
  const { view } = await mountShell(t, { entry: '/hosts', permissions: ['admin.access'], managers });
  const row = [...view.container.querySelectorAll('nav button')].find((b) => b.textContent.includes(ui('Host management')));
  assert.equal(updateDot(row), ui('Manager update available: {0}', { 0: 'Ralf' }));
});

test('without admin.access the manager list is never requested', async (t) => {
  const { server } = await mountShell(t, { entry: '/dev', permissions: ['terminals.use'], managers: [manager('Ralf', '1.6.401')] });
  assert.equal(server.state.requests.some((r) => r.path.startsWith('/admin/agent-manager/instances')), false);
});

for (const [entry, testId] of [['/assistant', 'assistant-home'], ['/dev', 'dev-home'], ['/business/home', 'business-home'], ['/automation', 'automation-home']]) {
  test(`${entry} never calls a secret endpoint and never prints a secret field`, async (t) => {
    const { view, server } = await mountShell(t, {
      entry,
      permissions: ['business.manage', 'marketing.manage', 'tickets.create', 'admin.agents'],
      projects: [{ id: 'p1', name: 'Mobile app', account_id: 'acc-1', credential_id: 'cred-1' }],
      seed: () => localStorage.setItem('awb.ws.v1:u1:acc-1:projects', JSON.stringify(['p1'])),
    });
    assert.ok($(view, `[data-testid="${testId}"]`), `${testId} rendered`);
    const secretCalls = server.state.requests.filter((r) => SECRET_ENDPOINT.test(r.path)).map((r) => r.path);
    assert.deepEqual(secretCalls, []);
    assert.equal(document.body.textContent.includes(SECRET), false);
  });
}

// ─── Assistant ───────────────────────────────────────────────────────────────

async function ask(view, text) {
  typeInto($(view, '#assistant-request'), text);
  await flush(1);
  await act(async () => { $(view, '[data-testid="assistant-intake"]').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(4);
  return $(view, '[data-testid="assistant-result"]');
}

const ticketPosts = (server) => server.state.requests.filter((r) => r.method === 'POST' && r.path === '/tickets');

test('Assistant: a bug with one project becomes a Dev ticket and the card links to it', async (t) => {
  const { view, server } = await mountShell(t, {
    entry: '/assistant',
    permissions: ['tickets.create'],
    projects: [{ id: 'p1', name: 'Mobile app', account_id: 'acc-1' }],
  });
  const card = await ask(view, 'Login button crashes on Android, please fix');
  assert.equal(card.getAttribute('data-status'), 'created');
  assert.equal(server.state.tickets.length, 1);
  const post = ticketPosts(server)[0];
  assert.equal(post.headers['X-Account-Id'], 'acc-1');
  assert.equal(post.body.project_id, 'p1');
  assert.match(post.body.operational_dedupe_key, /^intake:[A-Za-z0-9-]{8,80}$/);
  assert.equal(card.querySelector('a').getAttribute('href'), '/tickets?ticket=t1');
  assert.equal($(view, '#assistant-request').value, '', 'the box is cleared after a result');
  assert.match($(view, '[data-testid="assistant-recent"]').textContent, /Login button crashes/);
});

test('Assistant: projects in two accounts → it asks which account; nothing is created until chosen', async (t) => {
  const { view, server } = await mountShell(t, {
    entry: '/assistant',
    permissions: ['tickets.create'],
    projects: [{ id: 'p1', name: 'Mobile app', account_id: 'acc-1' }, { id: 'p2', name: 'Partner portal', account_id: 'acc-2' }],
  });
  const card = await ask(view, 'Login crashes, please fix');
  assert.equal(card.getAttribute('data-status'), 'choose');
  assert.equal(ticketPosts(server).length, 0);
  const options = [...card.querySelectorAll('[role="group"] button')];
  assert.deepEqual(options.map((b) => b.textContent), ['Mobile app · Main', 'Partner portal · Partner']);
  click(options[1]);
  await flush(4);
  const done = $(view, '[data-testid="assistant-result"]');
  assert.equal(done.getAttribute('data-status'), 'created');
  assert.equal(ticketPosts(server).length, 1);
  assert.equal(ticketPosts(server)[0].headers['X-Account-Id'], 'acc-2', 'the ticket goes to the chosen project’s account');
});

test('Assistant: without tickets.create the card says so and nothing is sent', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: [], projects: [{ id: 'p1', name: 'Mobile app', account_id: 'acc-1' }] });
  const card = await ask(view, 'Login crashes, please fix');
  assert.equal(card.getAttribute('data-status'), 'denied');
  assert.equal(card.getAttribute('role'), 'alert');
  assert.equal(ticketPosts(server).length, 0);
  assert.equal(Boolean(card.querySelector('a')), false, 'no link to a record that does not exist');
});

test('Assistant: an error offers a retry that reuses the request key — still one ticket', async (t) => {
  const { view, server } = await mountShell(t, {
    entry: '/assistant',
    permissions: ['tickets.create'],
    projects: [{ id: 'p1', name: 'Mobile app', account_id: 'acc-1' }],
    ticketFailures: 1,
  });
  const card = await ask(view, 'Login crashes, please fix');
  assert.equal(card.getAttribute('data-status'), 'failed');
  const retry = [...card.querySelectorAll('button')].find((b) => b.textContent === ui('다시 시도'));
  assert.ok(retry, 'retry button');
  click(retry);
  await flush(4);
  assert.equal($(view, '[data-testid="assistant-result"]').getAttribute('data-status'), 'replayed');
  const keys = ticketPosts(server).map((p) => p.body.operational_dedupe_key);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1], 'the retry sent the same key');
  assert.equal(server.state.tickets.length, 1, 'exactly one ticket exists');

  // Submitting the same text again right away is the same request, not a new ticket.
  const again = await ask(view, 'Login crashes, please fix');
  assert.ok(['created', 'replayed'].includes(again.getAttribute('data-status')));
});

test('Assistant: a vendor follow-up becomes a Business task in the chosen company', async (t) => {
  const { view, server } = await mountShell(t, {
    entry: '/assistant',
    permissions: ['business.manage'],
    companies: [{ id: 'c1', name: 'Acme Korea', account_id: 'acc-1' }, { id: 'c2', name: 'Beta Labs', account_id: 'acc-1' }],
  });
  const card = await ask(view, 'Check whether the vendor replied about the quote');
  assert.equal(card.getAttribute('data-status'), 'choose');
  assert.match(card.textContent, new RegExp(ui('Choose the company — this is a business record, not your sign-in account.')));
  click([...card.querySelectorAll('[role="group"] button')].find((b) => b.textContent.startsWith('Beta Labs')));
  await flush(4);
  const done = $(view, '[data-testid="assistant-result"]');
  assert.equal(done.getAttribute('data-status'), 'created');
  assert.equal(server.state.tasks.length, 1);
  assert.equal(server.state.tasks[0].company_id, 'c2');
  assert.match(server.state.tasks[0].notes, /\[intake:[^\]]+\] via Assistant/);
  assert.match(done.querySelector('a').getAttribute('href'), /^\/business\/operations\?company=c2&stage=payments&task=bt1$/);
});

test('Assistant: a schedule request is a preview and sends nothing', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: ['tickets.create', 'business.manage', 'inventory.manage'] });
  const before = server.state.requests.filter((r) => r.method !== 'GET').length;
  const card = await ask(view, 'Run the tests every Monday');
  assert.equal(card.getAttribute('data-status'), 'preview');
  assert.equal(server.state.requests.filter((r) => r.method !== 'GET').length, before, 'no write request of any kind');
});

const STOCK = [
  { id: 'i-motor', sku: 'MOT-12', name: 'Motor', on_hand: 8, reserved: 2 },
  { id: 'i-mount', sku: 'MOT-MNT', name: 'Motor mount', on_hand: 1, reserved: 0 },
];
const reservationPosts = (server) => server.state.requests.filter((r) => r.method === 'POST' && r.path === '/inventory/reservations');

test('Assistant: a stock check answers from Inventory for the header account and records nothing', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: [], stock: STOCK });
  const card = await ask(view, 'How many motor mounts are in stock?');
  assert.equal(card.getAttribute('data-status'), 'answered');
  assert.match(card.textContent, /Motor mount: 1 pcs available, 0 reserved, 1 on hand/);
  assert.equal(card.querySelector('a').getAttribute('href'), '/inventory/items/i-mount');
  const lookups = server.state.requests.filter((r) => r.path.startsWith('/inventory/lookup'));
  assert.ok(lookups.length >= 1);
  assert.equal(lookups.every((r) => r.headers['X-Account-Id'] === 'acc-1'), true, 'the account chosen in the header');
  assert.equal(server.state.requests.some((r) => r.method !== 'GET' && r.path.startsWith('/inventory')), false, 'nothing is recorded');
});

test('Assistant: a reservation with a named project, item and quantity is made once through Inventory, even after a retry', async (t) => {
  const { view, server } = await mountShell(t, {
    entry: '/assistant',
    permissions: ['inventory.manage'],
    projects: [{ id: 'p-app', name: 'Mobile app', account_id: 'acc-1' }, { id: 'p-rover', name: 'Rover', account_id: 'acc-1' }],
    stock: STOCK,
    reservationFailures: 1,
  });
  const card = await ask(view, 'Reserve 4 motors for Rover');
  assert.equal(card.getAttribute('data-status'), 'failed', 'the response was lost');
  click([...card.querySelectorAll('button')].find((b) => b.textContent === ui('다시 시도')));
  await flush(4);
  const done = $(view, '[data-testid="assistant-result"]');
  assert.equal(done.getAttribute('data-status'), 'replayed');
  assert.equal(done.querySelector('a').getAttribute('href'), '/inventory/reservations/r1');
  const posts = reservationPosts(server);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.idempotency_key, posts[1].body.idempotency_key, 'the retry sent the same key');
  assert.match(posts[0].body.idempotency_key, /^intake:[A-Za-z0-9-]{8,80}$/);
  assert.deepEqual([posts[0].headers['X-Account-Id'], posts[0].body.project_id, posts[0].body.item_id, posts[0].body.quantity], ['acc-1', 'p-rover', 'i-motor', 4]);
  assert.equal(server.state.reservations.length, 1, 'exactly one reservation');
  assert.equal(server.state.stock[0].reserved, 6);
});

test('Assistant: an unclear project or item is asked, one at a time, and the request keeps one key', async (t) => {
  const { view, server } = await mountShell(t, {
    entry: '/assistant',
    permissions: ['inventory.manage'],
    projects: [{ id: 'p-app', name: 'Mobile app', account_id: 'acc-1' }, { id: 'p-rover', name: 'Rover', account_id: 'acc-1' }, { id: 'p-other', name: 'Partner build', account_id: 'acc-2' }],
    stock: STOCK,
  });
  const card = await ask(view, 'Reserve 1 mot');
  assert.equal(card.getAttribute('data-status'), 'choose');
  const projectOptions = [...card.querySelectorAll('[role="group"] button')];
  assert.deepEqual(projectOptions.map((b) => b.textContent), ['Mobile app', 'Rover'], 'only projects of the header account');
  click(projectOptions[1]);
  await flush(4);
  const second = $(view, '[data-testid="assistant-result"]');
  assert.equal(second.getAttribute('data-status'), 'choose');
  const itemOptions = [...second.querySelectorAll('[role="group"] button')];
  assert.equal(itemOptions.length, 2, 'both look-alike items are offered');
  assert.equal(reservationPosts(server).length, 0, 'nothing is reserved while asking');
  click(itemOptions.find((b) => b.textContent.startsWith('Motor mount')));
  await flush(4);
  const done = $(view, '[data-testid="assistant-result"]');
  assert.equal(done.getAttribute('data-status'), 'created');
  const posts = reservationPosts(server);
  assert.equal(posts.length, 1);
  assert.deepEqual([posts[0].body.project_id, posts[0].body.item_id, posts[0].body.quantity], ['p-rover', 'i-mount', 1]);
});

test('Assistant: without inventory.manage, or without a quantity, a reservation sends nothing', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: [], projects: [{ id: 'p-rover', name: 'Rover', account_id: 'acc-1' }], stock: STOCK });
  const denied = await ask(view, 'Reserve 4 motors for Rover');
  assert.equal(denied.getAttribute('data-status'), 'denied');
  assert.equal(denied.getAttribute('role'), 'alert');
  assert.equal(reservationPosts(server).length, 0);

  const allowed = await mountShell(t, { entry: '/assistant', permissions: ['inventory.manage'], projects: [{ id: 'p-rover', name: 'Rover', account_id: 'acc-1' }], stock: STOCK });
  const vague = await ask(allowed.view, 'Reserve motors for Rover');
  assert.equal(vague.getAttribute('data-status'), 'choose');
  assert.match(vague.textContent, new RegExp(ui('How many?').replace(/[?]/g, '\\?')));
  assert.equal(reservationPosts(allowed.server).length, 0);
});

const KO_STOCK = [
  { id: 'i-stepper', sku: 'MOT-28BYJ', name: '28BYJ-48 5 V B87 모터', on_hand: 10, reserved: 0 },
  { id: 'i-rail', sku: 'RAIL-MGN9H-220', name: 'MGN9H 220 mm 레일', on_hand: 6, reserved: 0 },
];
const KO_PROJECTS = [{ id: 'p-rover', name: '로버', account_id: 'acc-1' }];

test('Assistant: “28BYJ-48 5 V B87 모터 3개” reserves 3, not 5 — once, even when the request is sent again', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: ['inventory.manage'], projects: KO_PROJECTS, stock: KO_STOCK, reservationFailures: 1 });
  const first = await ask(view, '28BYJ-48 5 V B87 모터 3개 잡아줘');
  assert.equal(first.getAttribute('data-status'), 'failed', 'the response was lost');
  // The user presses Reserve again with the same text: same request key, so still one reservation.
  await act(async () => { $(view, '[data-testid="assistant-intake"]').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(4);
  const done = $(view, '[data-testid="assistant-result"]');
  assert.equal(done.getAttribute('data-status'), 'replayed');
  const posts = reservationPosts(server);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.idempotency_key, posts[1].body.idempotency_key);
  assert.deepEqual(posts.map((p) => [p.body.item_id, p.body.quantity, p.body.project_id]), [['i-stepper', 3, 'p-rover'], ['i-stepper', 3, 'p-rover']]);
  assert.equal(server.state.reservations.length, 1, 'exactly one reservation');
  assert.equal(server.state.stock[0].reserved, 3);
});

test('Assistant: “MGN9H 220 mm 레일 2개” reserves 2, not 220', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: ['inventory.manage'], projects: KO_PROJECTS, stock: KO_STOCK });
  const card = await ask(view, 'MGN9H 220 mm 레일 2개 잡아줘');
  assert.equal(card.getAttribute('data-status'), 'created');
  const posts = reservationPosts(server);
  assert.equal(posts.length, 1);
  assert.deepEqual([posts[0].body.item_id, posts[0].body.quantity], ['i-rail', 2]);
  assert.equal(server.state.stock[1].reserved, 2);
});

const RAIL_150 = { id: 'i-rail-150', sku: 'RAIL-MGN9H-150', name: 'MGN9H 150 mm 레일', on_hand: 8, reserved: 0 };
const RAIL_220 = { id: 'i-rail-220', sku: 'RAIL-MGN9H-220', name: 'MGN9H 220 mm 레일', on_hand: 6, reserved: 0 };

test('Assistant: with only a 150 mm rail in stock, “MGN9H 220 mm 레일 2개” reserves nothing — also when sent again', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: ['inventory.manage'], projects: KO_PROJECTS, stock: [RAIL_150] });
  const card = await ask(view, 'MGN9H 220 mm 레일 2개 잡아줘');
  assert.equal(card.getAttribute('data-status'), 'failed');
  assert.ok(card.textContent.includes('MGN9H 150 mm 레일'), 'names the item it did not use');
  assert.equal(Boolean(card.querySelector('[role="group"] button')), false, 'the 150 mm rail is not even offered');
  await act(async () => { $(view, '[data-testid="assistant-intake"]').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(4);
  assert.equal($(view, '[data-testid="assistant-result"]').getAttribute('data-status'), 'failed');
  assert.equal(reservationPosts(server).length, 0, 'no reservation write of any kind');
  assert.equal(server.state.reservations.length, 0);
  assert.equal(server.state.stock[0].reserved, 0);
});

test('Assistant: with 150 mm and 220 mm rails, “MGN9H 220 mm 레일 2개” reserves 2 of the 220 mm one — one reservation after a retry', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: ['inventory.manage'], projects: KO_PROJECTS, stock: [RAIL_150, RAIL_220], reservationFailures: 1 });
  const first = await ask(view, 'MGN9H 220 mm 레일 2개 잡아줘');
  assert.equal(first.getAttribute('data-status'), 'failed', 'the response was lost');
  await act(async () => { $(view, '[data-testid="assistant-intake"]').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(4);
  assert.equal($(view, '[data-testid="assistant-result"]').getAttribute('data-status'), 'replayed');
  const posts = reservationPosts(server);
  assert.deepEqual(posts.map((p) => [p.body.item_id, p.body.quantity, p.body.project_id]), [['i-rail-220', 2, 'p-rover'], ['i-rail-220', 2, 'p-rover']]);
  assert.equal(posts[0].body.idempotency_key, posts[1].body.idempotency_key, 'the retry sent the same key');
  assert.equal(server.state.reservations.length, 1, 'exactly one reservation');
  assert.deepEqual(server.state.stock.map((i) => [i.id, i.reserved]), [['i-rail-150', 0], ['i-rail-220', 2]]);
});

test('Assistant: a rail whose size is not written on it is offered as a choice, never reserved without asking', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: ['inventory.manage'], projects: KO_PROJECTS, stock: [{ id: 'i-rail-x', sku: 'RAIL-MGN9H', name: 'MGN9H 레일', on_hand: 4, reserved: 0 }] });
  const card = await ask(view, 'MGN9H 220 mm 레일 2개 잡아줘');
  assert.equal(card.getAttribute('data-status'), 'choose');
  assert.deepEqual([...card.querySelectorAll('[role="group"] button')].map((b) => b.textContent.includes('MGN9H 레일')), [true], 'offered, for the user to confirm');
  assert.equal(reservationPosts(server).length, 0);
});

test('Assistant: no count, a bare number or two different counts only ask — nothing is sent to Inventory', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: ['inventory.manage'], projects: KO_PROJECTS, stock: KO_STOCK });
  const missing = await ask(view, 'MGN9H 220 mm 레일 잡아줘');
  assert.equal(missing.getAttribute('data-status'), 'choose');
  assert.match(missing.textContent, new RegExp(ui('How many?').replace(/[?]/g, '\\?')));
  for (const [text, read] of [['MGN9H 220 레일 잡아줘', '220'], ['모터 3개랑 레일 2개 잡아줘', '3, 2'], ['모터 3개 아니 4개 잡아줘', '3, 4']]) {
    const card = await ask(view, text);
    assert.equal(card.getAttribute('data-status'), 'choose', text);
    assert.ok(card.textContent.includes(read), `${text}: names the numbers it read`);
  }
  // Sending the same unclear request again still only asks.
  const again = await ask(view, 'MGN9H 220 mm 레일 잡아줘');
  assert.equal(again.getAttribute('data-status'), 'choose');
  assert.equal(reservationPosts(server).length, 0, 'no reservation write of any kind');
  assert.equal(server.state.reservations.length, 0);
  assert.equal(server.state.stock.every((i) => i.reserved === 0), true);
});

test('Assistant: an unclear request asks for a workspace instead of guessing', async (t) => {
  const { view, server } = await mountShell(t, { entry: '/assistant', permissions: ['tickets.create', 'business.manage'] });
  const card = await ask(view, 'The vendor invoice export has a bug');
  assert.equal(card.getAttribute('data-status'), 'choose');
  assert.equal(server.state.requests.filter((r) => r.method !== 'GET').length, 0);
  const radios = [...view.container.querySelectorAll('[role="radiogroup"] [role="radio"]')];
  assert.equal(radios.length, 4);
  assert.equal(radios.every((r) => r.getAttribute('aria-checked') === 'false'), true);
});

test('Assistant: the draft survives leaving the page and coming back in this tab', async (t) => {
  const { view } = await mountShell(t, { entry: '/assistant' });
  typeInto($(view, '#assistant-request'), 'half-written request');
  await flush(1);
  await go('/tickets');
  assert.equal(Boolean($(view, '#assistant-request')), false, 'the Assistant page is gone');
  await go('/assistant');
  assert.equal($(view, '#assistant-request').value, 'half-written request');
  assert.equal(localStorage.getItem('awb.assistant.draft:u1:acc-1'), null, 'the draft is not written to persistent storage');
});

test('tickets · QA · security checks share one current project, remembered across screens', async (t) => {
  const scenario = (id, name, extra) => ({ id, name, description: '', tags: [], enabled: true, steps: [], project_id: null, repo_ref: null, roles: null,
    target_agent_id: '', qa_driver: 'browser', qa_driver_config: null, on_failure_ticket: null, created_by: 'u1', max_runs: 20, workspace_folder: '',
    checkout_mode: 'reuse', build_mode: 'cold_then_warm', last_built_commit: null, built_at: null, target_environment: '', account_id: 'acc-1',
    last_run_at: null, last_run_status: null, run_count: 0, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', ...extra });
  const profile = (id, name, extra) => ({ id, name, description: '', checklist: [], target_agent_id: '', target_resource_id: null, scan_driver: 'code-review',
    scan_driver_config: {}, category: 'internal', target_kind: 'code', scope_mode: 'full', enabled: true, tags: [], max_runs: 20, on_failure_ticket: null,
    workspace_folder: '', repo_ref: null, account_id: 'acc-1', run_count: 0, last_run_status: null, last_run_at: null, ...extra });
  const { view } = await mountShell(t, {
    entry: '/qa',
    projects: [{ id: 'p-awb', name: 'AWB', account_id: 'acc-1' }, { id: 'p-dive', name: 'Divekin', account_id: 'acc-1' }],
    scenarios: [
      scenario('s1', 'AWB login flow', { project_id: 'p-awb' }),
      scenario('s2', 'Divekin booking flow', { repo_ref: { project_id: 'p-dive' } }),
      scenario('s3', 'Stray smoke check'),
    ],
    securityProfiles: [
      profile('sp1', 'AWB code review', { target_resource_id: 'p-awb' }),
      profile('sp2', 'Divekin code review', { target_resource_id: 'p-dive' }),
      profile('sp3', 'Host hardening', { target_kind: 'host' }),
    ],
  });
  await flush(3);
  const text = () => view.container.textContent;
  const picker = () => $(view, `select[aria-label="${ui('프로젝트')}"]`);
  assert.match(text(), /AWB login flow/);
  assert.match(text(), /Divekin booking flow/, 'nothing chosen yet: every project');

  await act(async () => {
    picker().value = 'p-dive';
    picker().dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  await flush(3);
  assert.equal(new URLSearchParams(probe.search).get('project'), 'p-dive');
  assert.match(text(), /Divekin booking flow/, 'a scenario that only names its checkout repository belongs to that project');
  assert.doesNotMatch(text(), /AWB login flow|Stray smoke check/);

  // A plain menu link to another screen opens the same project.
  await go('/security');
  assert.equal(new URLSearchParams(probe.search).get('project'), 'p-dive');
  assert.equal(picker().value, 'p-dive');
  assert.match(text(), /Divekin code review/);
  assert.doesNotMatch(text(), /AWB code review|Host hardening/);

  await act(async () => {
    picker().value = 'none';
    picker().dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  await flush(3);
  assert.match(text(), /Host hardening/, 'host and external checks are under "no project"');
  assert.doesNotMatch(text(), /code review/);
  await go('/qa');
  assert.equal(new URLSearchParams(probe.search).get('project'), 'none');
  assert.match(text(), /Stray smoke check/);
  assert.doesNotMatch(text(), /booking flow|login flow/);
});
