import { ui } from './helpers/i18n.mjs';
import { setLocale } from '../src/i18n/core.ts';
await setLocale('ko', false);
// Assistant › Reports in the sidebar (docs/reports.md) — the menu is per user.
//
// The real Sidebar on the production provider stack (Router > Toast > Auth > BoardStream > Notification),
// with fetch stubbed by URL like marketing-inbox-badge.test.mjs. GET /api/reports/topics answers for the
// signed-in user, the way the server does: that user's own topics plus the topics shared with them.
//
// Contract pinned here:
//   1. Two users see different Reports menus: each sees their own topics first, then topics shared with them.
//   2. A shared topic is marked ("Shared" tag; the tooltip names the owner) — owned ones are not.
//   3. A topic's state shows on its row (writing → live dot, paused → stalled dot).
//   4. `report_update` events that arrive together cause one re-read; a new shared topic appears.
//   5. Outside the Assistant workspace the menu is not built and nothing is requested.
//
// Run: node --import tsx --test --test-force-exit test/reports-sidebar.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, mount, React, act } from './helpers/jsdom.mjs';
import { installFakeEventSource } from './helpers/boardStream.mjs';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import { BoardStreamProvider } from '../src/contexts/BoardStreamContext.tsx';
import { NotificationProvider } from '../src/contexts/NotificationContext.tsx';
import { ArtifactPanelProvider } from '../src/contexts/ArtifactPanelContext.tsx';
import Sidebar from '../src/components/Sidebar.tsx';

const h = React.createElement;

async function flush(times = 6, ms = 0) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
  }
}

const USERS = {
  mina: { id: 'u-mina', name: 'Mina', account: 'acc-mina' },
  joon: { id: 'u-joon', name: 'Joon', account: 'acc-joon' },
};

function topic(id, name, owner, access, extra = {}) {
  return {
    id, name, access, owner: { id: owner.id, name: owner.name },
    instructions: 'x', enabled: true, last_status: 'succeeded', last_run_at: null, last_report_id: null, next_run_at: null,
    schedule: { kind: 'daily', cron: '0 9 * * *', timezone: 'Asia/Seoul', time: '09:00', weekdays: null, month_day: null },
    schedule_label: 'daily at 09:00 (Asia/Seoul)', agent: null, link: `/assistant/reports/${id}`, created_at: null, updated_at: null,
    ...extra,
  };
}

/** What the server returns for each user: own topics and topics shared with them, in no particular order. */
function topicsFor(state) {
  const { mina, joon } = USERS;
  if (state.user === 'mina') {
    return [
      topic('t-beta', 'Beta digest', joon, 'view', { last_status: 'running' }),
      topic('t-weekly', 'Weekly market', mina, 'owner', { enabled: false }),
      topic('t-alpha', 'Alpha news', mina, 'owner'),
      ...state.extraForMina,
    ];
  }
  return [topic('t-beta', 'Beta digest', joon, 'owner', { last_status: 'running' })];
}

function installFetchStub(state) {
  const previous = globalThis.fetch;
  const json = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });
  globalThis.fetch = (url) => {
    const path = String(url);
    state.requests.push(path);
    if (path.includes('/reports/topics')) return json({ topics: topicsFor(state) });
    if (path.includes('/auth/me')) {
      const user = USERS[state.user];
      return json({
        id: user.id, name: user.name, email: `${state.user}@example.com`, role: 'user', status: 'active', permissions: [],
        resolved_permissions: [],
        accounts: [{ id: user.account, name: user.name, slug: null, relations: ['owner'] }],
      });
    }
    if (path.includes('/teams') || path.includes('/orchestration/missions')) return json([]);
    if (path.includes('/tickets/unread-counts')) return json({ total: 0, perTicket: {} });
    if (path.includes('/chat/unread-counts')) return json({ total: 0, perRoom: {} });
    return json({ count: 0, items: [] });
  };
  return () => { globalThis.fetch = previous; };
}

async function mountSidebar(t, { user, path = '/assistant' }) {
  const dom = setupDom({ width: 1280 });
  const previousAudio = globalThis.Audio;
  globalThis.Audio = class { constructor() { this.volume = 0; this.currentTime = 0; } play() { return Promise.resolve(); } pause() {} };
  const { FakeEventSource, uninstall } = installFakeEventSource();
  globalThis.localStorage = dom.window.localStorage;
  localStorage.setItem('auth_token', 'test-token');
  const state = { user, requests: [], extraForMina: [] };
  const restoreFetch = installFetchStub(state);
  const view = mount(
    h(MemoryRouter, { initialEntries: [path] },
      h(ToastProvider, null,
        h(AuthProvider, null,
          h(BoardStreamProvider, null,
            h(NotificationProvider, null,
              h(ArtifactPanelProvider, null,
                h(Sidebar, { overlay: false, isOpen: false, onClose() {}, accountId: USERS[user].account, rooms: [], roomsLoading: false }))))))),
  );
  await flush();
  t.after(() => { view.unmount(); restoreFetch(); uninstall(); globalThis.Audio = previousAudio; dom.cleanup(); });
  return { view, state, FakeEventSource };
}

/** The topic rows under Assistant › Reports (after "All reports"): label, tag, tooltip and activity. */
function reportRows(view) {
  const group = view.container.querySelector('#sidebar-group-reports');
  if (!group) return null;
  const list = group.querySelector(`[aria-label="${ui('{0} list', { 0: ui('Reports') })}"]`);
  return [...list.querySelectorAll('button')].map((button) => {
    const spans = [...button.children].filter((el) => el.tagName === 'SPAN' && el.getAttribute('aria-hidden') !== 'true' && !el.hasAttribute('data-activity-tone'));
    return {
      label: spans[0]?.textContent ?? '',
      tag: spans[1]?.textContent ?? null,
      title: button.getAttribute('title'),
      activity: button.querySelector('[data-activity-tone]')?.getAttribute('title') ?? null,
    };
  });
}

const topicReads = (state) => state.requests.filter((p) => p.includes('/reports/topics')).length;

test('each user sees their own report topics, then the ones shared with them — marked as shared', async (t) => {
  const { view } = await mountSidebar(t, { user: 'mina' });
  const group = view.container.querySelector('#sidebar-group-reports');
  assert.ok(group, 'the Assistant menu has a Reports group');
  assert.ok([...group.querySelectorAll('button')].some((b) => b.textContent.includes(ui('All reports'))), '"All reports" opens the Reports home');
  const rows = reportRows(view);
  assert.deepEqual(rows.map((r) => r.label), ['Alpha news', 'Weekly market', 'Beta digest'], 'own topics by name, then shared ones');
  assert.deepEqual(rows.map((r) => r.tag), [null, null, ui('Shared')], 'only the shared topic carries the tag');
  assert.equal(rows[2].title, `Beta digest — ${ui('Shared by {0}', { 0: 'Joon' })}`, 'the tooltip names the owner');
  assert.equal(rows[1].activity, ui('Paused'), 'a paused topic says so');
  assert.equal(rows[2].activity, ui('Writing a report'), 'a run in progress shows on the row');
  assert.ok(view.container.querySelector(`button[aria-label="${ui('New report topic')}"]`), 'the group has a "+" to add a topic');
});

test('another user gets a different Reports menu: only what they own or was shared with them', async (t) => {
  const { view } = await mountSidebar(t, { user: 'joon' });
  const rows = reportRows(view);
  assert.deepEqual(rows.map((r) => r.label), ['Beta digest'], "Mina's own topics never appear for Joon");
  assert.deepEqual(rows.map((r) => r.tag), [null], "Joon owns this one, so it is not marked shared");
});

test('report_update events that arrive together re-read the menu once, and a newly shared topic appears', async (t) => {
  const { view, state, FakeEventSource } = await mountSidebar(t, { user: 'mina' });
  assert.equal(topicReads(state), 1);
  const source = FakeEventSource.instances.at(-1);
  assert.ok(source, 'the event stream is open');
  state.extraForMina = [topic('t-gamma', 'Gamma brief', USERS.joon, 'edit')];
  act(() => {
    for (let i = 0; i < 3; i += 1) source.emit('report_update', { user_id: USERS.mina.id, topic_id: 't-gamma', topic_name: 'Gamma brief', report_id: null, action: 'share_added' });
  });
  await flush(1, 200);
  assert.equal(topicReads(state), 1, 'waits briefly to gather events');
  await flush(1, 400);
  await flush();
  assert.equal(topicReads(state), 2, 'one re-read for the burst');
  const rows = reportRows(view);
  assert.deepEqual(rows.map((r) => r.label), ['Alpha news', 'Weekly market', 'Beta digest', 'Gamma brief']);
  assert.equal(rows[3].tag, ui('Shared'));
});

test('outside the Assistant workspace the Reports menu is not built and the topics are not requested', async (t) => {
  const { view, state } = await mountSidebar(t, { user: 'mina', path: '/business/home' });
  assert.equal(Boolean(view.container.querySelector('#sidebar-group-reports')), false);
  assert.equal(topicReads(state), 0);
});
