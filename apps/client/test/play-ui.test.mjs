// Play analytics screens (docs/play-analytics.md "화면"): the pure helpers, and the pages mounted in jsdom with the
// REST client replaced — what an empty list tells the reader to do, the request each "who is counted" view makes,
// the overview and sessions tabs, the session detail, and the states for a game the reader cannot open.
import { ui } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setupDom, mount, click, React, act } from './helpers/jsdom.mjs';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { api } from '../src/api.ts';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import PlayAnalyticsApp from '../src/play/PlayAnalyticsApp.tsx';
import { playApi } from '../src/play/api.ts';
import {
  channelLabel, endLabel, endRows, formatLength, formatOffset, formatPercent, formatStart, formatUtcOffset, lengthBands, outcomeLabel, parseRange, parseView, rangeDays,
  selectionOf, selectionQuery, viewLabel,
} from '../src/play/logic.ts';
import { workspaceById, workspaceForPath } from '../src/modes/registry.ts';

const h = React.createElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const settle = async () => { for (let i = 0; i < 4; i++) await flush(); };
const text = root => root.textContent.replace(/\s+/g, ' ');
function shows(root, words, message = words) { assert.ok(text(root).includes(words), `shows: ${message}`); }
function hides(root, words, message = words) { assert.ok(!text(root).includes(words), `does not show: ${message}`); }
function button(root, label) {
  const element = [...root.querySelectorAll('button')].find(item => item.textContent.includes(label));
  assert.ok(element, `button ${label} exists`); return element;
}
const tile = (root, key) => root.querySelector(`[data-testid="play-tile-${key}"]`);
const httpError = (status, message) => Object.assign(new Error(message), { status });
// Each press is followed by `settle()` in the same tick, so the request it starts resolves inside act().
async function press(element) { click(element); await settle(); }
async function choose(select, value) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  await settle();
}

// ─── Fixtures (synthetic) ─────────────────────────────────────────────────

const TODAY = new Date().toISOString().slice(0, 10);
const dayBefore = n => new Date(Date.parse(`${TODAY}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const MIN = 60_000;
const appRow = (patch = {}) => ({
  id: 'app-1', account_id: 'account-1', app_key: 'sample-ue', name: 'Sample Quest', project_id: 'p1', project_name: 'Sample project', client_kind: 'unreal', enabled: true,
  consent_mode: 'ask', privacy_contact: '', catalog_at: null, last_event_at: new Date(Date.now() - 5 * MIN).toISOString(), keys: { client: 1, server: 0 },
  week: { from: dayBefore(6), to: TODAY, sessions: 9, active_installs: 6, new_installs: 4, active_ms_sum: 130 * MIN, all_sessions: 13 },
  ...patch,
});
const appInfo = (patch = {}) => ({ id: 'app-1', app_key: 'sample-ue', name: 'Sample Quest', project_id: 'p1', enabled: true, last_event_at: new Date(Date.now() - 5 * MIN).toISOString(), ...patch });
const facets = (patch = {}) => ({
  versions: [{ value: '0.4.1', sessions: 8 }, { value: '0.4.0', sessions: 5 }], channels: [{ value: 'playtest', sessions: 9 }, { value: 'dev', sessions: 4 }],
  actors: [{ value: 'human', sessions: 11 }, { value: 'agent', sessions: 2 }], os: [{ value: 'windows', sessions: 10 }, { value: 'linux', sessions: 3 }],
  internal_sessions: 2, sessions: 13, ...patch,
});
const filters = { versions: [], channels: ['release', 'playtest'], actors: ['human'], os: [], internal: 'exclude' };
const overview = (patch = {}) => ({
  app: appInfo(), from: dayBefore(29), to: TODAY, filters, facets: facets(),
  totals: {
    sessions: 9, active_installs: 6, new_installs: 4, active_ms_sum: 130 * MIN, dur_ms_sum: 160 * MIN, median_active_ms: 12 * MIN + 30_000, p90_active_ms: 41 * MIN,
    active_ms_per_install: (130 * MIN) / 6, abnormal_sessions: 2, abnormal_rate: 2 / 9, end_reasons: { menu_quit: 5, window_close: 2, crash: 1, abnormal: 1 },
  },
  days: [
    { day: dayBefore(2), sessions: 4, active_installs: 3, new_installs: 3, active_ms_sum: 50 * MIN },
    { day: dayBefore(1), sessions: 3, active_installs: 3, new_installs: 1, active_ms_sum: 45 * MIN },
    { day: TODAY, sessions: 2, active_installs: 2, new_installs: 0, active_ms_sum: 35 * MIN },
  ],
  ...patch,
});
const sessionRow = (index, patch = {}) => ({
  session_id: `s-${index}`, install: `inst${index}`, n: index + 1, started_at: `${dayBefore(1)}T0${index}:15:00.000Z`, ended_at: `${dayBefore(1)}T0${index}:40:00.000Z`,
  local_day: dayBefore(1), tz_min: 540, dur_ms: 25 * MIN, active_ms: 20 * MIN, idle_ms: 3 * MIN, bg_ms: MIN, pause_ms: MIN, end_reason: 'menu_quit', end_synthetic: false,
  version: '0.4.1', channel: 'playtest', actor_kind: 'human', internal: false, client: 'unreal', os: 'windows', events: 40, fails: index, end_main: `stage-${index}`, end_place: null,
  ...patch,
});
const sessions = (patch = {}) => ({
  app: appInfo(), from: dayBefore(29), to: TODAY, filters, facets: facets(),
  totals: { sessions: 9, active_ms_sum: 130 * MIN, dur_ms_sum: 160 * MIN, median_active_ms: 12 * MIN + 30_000, p90_active_ms: 41 * MIN, end_reasons: { menu_quit: 5, window_close: 2, crash: 1, abnormal: 1 }, abnormal_sessions: 2 },
  length: { edges_ms: [MIN, 5 * MIN, 15 * MIN, 30 * MIN, 60 * MIN, 120 * MIN], buckets: [1, 2, 3, 2, 1, 0, 0] },
  per_install: { installs: 6, median_sessions: 1, one: 4, two: 1, three_to_five: 1, six_or_more: 0 },
  list: [sessionRow(3), sessionRow(2, { end_reason: 'crash', end_synthetic: true }), sessionRow(1, { end_reason: '', ended_at: null, end_main: null })],
  next_before: `${dayBefore(1)}T01:15:00.000Z|s-1`,
  ...patch,
});
const detail = (patch = {}) => ({
  session: {
    ...sessionRow(2, { end_reason: 'crash', end_synthetic: true, internal: true }), commit_sha: 'abcdef0123456789', build_number: 41, engine: 'UE 5.5', config: 'Shipping', os_ver: '11',
    arch: 'x64', device: '', gpu: 'Sample GPU 9', screen: '2560x1440', browser: '', locale: 'ko-KR', tags: [], consent: 'granted', sdk: 'ue/1.0.0', fps_avg: 58.6, fps_p05: 31, has_start: true,
    ...patch,
  },
  visits: [
    { visit: 'v1', section_id: 'stage-1', lane: 'main', via: '', source: 'code', enter_ms: 5_000, exit_ms: 605_000, active_ms: 9 * MIN, dur_ms: 10 * MIN, outcome: 'completed', closed_by: 'exit', fails: 0 },
    { visit: 'v2', section_id: 'stage-2', lane: 'main', via: '', source: 'code', enter_ms: 3_725_000, exit_ms: null, active_ms: 11 * MIN, dur_ms: 12 * MIN, outcome: 'interrupted', closed_by: 'session', fails: 2 },
  ],
});

async function render(t, { entry = '/play', stubs = {}, accounts = [{ id: 'account-1', name: 'Pat personal', owner_user_id: 'u1' }] } = {}) {
  const dom = setupDom();
  globalThis.localStorage = dom.window.localStorage;
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  localStorage.setItem('auth_token', 'test-token');
  const calls = [];
  const originals = { getMe: api.getMe, play: {} };
  api.getMe = async () => ({ id: 'u1', name: 'Pat', status: 'active', resolved_permissions: [], accounts });
  for (const [name, fn] of Object.entries({
    apps: async () => [appRow()],
    overview: async () => overview(),
    sessions: async () => sessions(),
    session: async () => detail(),
    ...stubs,
  })) {
    originals.play[name] = playApi[name];
    playApi[name] = async (...args) => { calls.push([name, ...args]); return fn(...args); };
  }
  const view = mount(h(MemoryRouter, { initialEntries: [entry] }, h(ToastProvider, null, h(AuthProvider, null,
    h(Routes, null, h(Route, { path: '/play/*', element: h(PlayAnalyticsApp) }))))));
  t.after(() => { view.unmount(); api.getMe = originals.getMe; Object.assign(playApi, originals.play); dom.cleanup(); });
  await settle();
  return { ...view, calls, last: name => calls.filter(call => call[0] === name).at(-1) };
}

// ─── Pure helpers ─────────────────────────────────────────────────────────

test('lengths, shares and clock offsets read the way the tables print them', () => {
  assert.equal(formatLength(42_400), ui('{s} s', { s: 42 }));
  assert.equal(formatLength(12 * MIN + 30_000), ui('{m} min {s} s', { m: 12, s: 30 }));
  assert.equal(formatLength(5 * MIN), ui('{m} min', { m: 5 }));
  assert.equal(formatLength(59 * MIN + 59_600), ui('{h} h', { h: 1 }), 'rounding to the second never prints 59 min 60 s');
  assert.equal(formatLength(130 * MIN), ui('{h} h {m} min', { h: 2, m: 10 }));
  assert.equal(formatLength(null), '—');
  assert.equal(formatLength(0), ui('{s} s', { s: 0 }));
  assert.equal(formatPercent(2 / 9), '22%');
  assert.equal(formatPercent(0.034), '3.4%', 'a small share keeps one decimal so it does not read as 3%');
  assert.equal(formatPercent(0), '0%');
  assert.equal(formatPercent(null), '—');
  assert.equal(formatOffset(5_000), '0:05');
  assert.equal(formatOffset(3_725_000), '1:02:05');
  assert.equal(formatUtcOffset(540), 'UTC+9');
  assert.equal(formatUtcOffset(-210), 'UTC−3:30');
  assert.equal(formatUtcOffset(0), 'UTC+0');
  // 23:30 UTC is 08:30 the next day for a player nine hours ahead: the list prints the player's clock.
  assert.match(formatStart('2026-03-04T23:30:00.000Z', 540), /Mar 5.*8:30/);
  assert.match(formatStart('2026-03-04T23:30:00.000Z', -480), /Mar 4.*3:30/);
  assert.equal(formatStart('not a date', 0), '');
});

test('a period ends one day past today, and each view asks the server for exactly its own sessions', () => {
  const now = new Date('2026-03-10T15:00:00.000Z');
  assert.deepEqual(rangeDays(7, now), { from: '2026-03-04', to: '2026-03-11' }, 'seven days ending today, plus tomorrow for players east of UTC');
  assert.deepEqual(rangeDays(30, now), { from: '2026-02-09', to: '2026-03-11' });
  assert.equal(parseRange('90'), 90);
  assert.equal(parseRange('12'), 30, 'an unknown period falls back to 30 days');
  assert.equal(parseView('agents'), 'agents');
  assert.equal(parseView('nobody'), 'players');
  const query = (search) => selectionQuery(selectionOf(new URLSearchParams(search)), now);
  assert.deepEqual(query(''), { from: '2026-02-09', to: '2026-03-11', version: undefined, os: undefined }, 'the default sends no filter: the server default is players on shipped builds');
  assert.deepEqual(query('who=team&range=7'), { from: '2026-03-04', to: '2026-03-11', channel: 'all', actor: 'human', internal: 'only', version: undefined, os: undefined });
  assert.deepEqual(query('who=agents'), { from: '2026-02-09', to: '2026-03-11', channel: 'all', actor: 'agent,bot', internal: 'include', version: undefined, os: undefined });
  assert.deepEqual(query('who=everyone&version=0.4.1&os=linux'), { from: '2026-02-09', to: '2026-03-11', channel: 'all', actor: 'all', internal: 'include', version: '0.4.1', os: 'linux' });
});

test('ends are ordered by count with the abnormal ones marked, and bands follow the server edges', () => {
  assert.deepEqual(endRows({ menu_quit: 5, crash: 1, abnormal: 1, window_close: 0, unknown: 2 }), [
    { reason: 'menu_quit', count: 5, abnormal: false }, { reason: 'unknown', count: 2, abnormal: true },
    { reason: 'crash', count: 1, abnormal: true }, { reason: 'abnormal', count: 1, abnormal: true },
  ], 'empty reasons are dropped; a tie keeps the fixed reading order');
  assert.equal(endLabel(''), ui('In progress (session)'), 'a session with no end yet is in progress');
  assert.equal(endLabel('something_new'), 'something_new', 'an end this build does not know is shown as sent');
  assert.equal(outcomeLabel(''), ui('Still inside'));
  assert.equal(channelLabel(''), ui('Unknown build'));
  assert.deepEqual(lengthBands([MIN, 5 * MIN, 60 * MIN, 120 * MIN]), [
    ui('Under {limit}', { limit: ui('{m} min', { m: 1 }) }), ui('{from} to {to}', { from: ui('{m} min', { m: 1 }), to: ui('{m} min', { m: 5 }) }),
    ui('{from} to {to}', { from: ui('{m} min', { m: 5 }), to: ui('{h} h', { h: 1 }) }), ui('{from} to {to}', { from: ui('{h} h', { h: 1 }), to: ui('{h} h', { h: 2 }) }),
    ui('{limit} or more', { limit: ui('{h} h', { h: 2 }) }),
  ]);
});

test('the pages belong to the development workspace and its menu', () => {
  assert.equal(workspaceForPath('/play'), 'dev');
  assert.equal(workspaceForPath('/play/app-1'), 'dev');
  assert.ok(workspaceById('dev').nav.some(item => item.path === '/play' && item.label() === ui('Play analytics')), 'the development menu lists play analytics');
});

// ─── The list ─────────────────────────────────────────────────────────────

test('an empty list says what brings a game in, step by step', async t => {
  const view = await render(t, { stubs: { apps: async () => [] } });
  shows(view.container, ui('No game is collecting play data yet'));
  const steps = [...view.container.querySelectorAll('.pa-steps li')].map(item => item.textContent);
  assert.equal(steps.length, 3);
  assert.match(steps[0], /register the game/);
  assert.match(steps[0], /Only the account owner/, 'says who can register');
  assert.match(steps[1], /ingest key/);
  assert.match(steps[2], /Everything received/, 'says where a development build shows up');
  assert.equal(Boolean(view.container.querySelector('.pa-empty p ol, .pa-empty p p')), false, 'steps are not nested inside a paragraph');
});

test('the list shows each game with its week, its collection state and where non-player sessions went', async t => {
  const view = await render(t, {
    accounts: [{ id: 'account-1', name: 'Pat personal', owner_user_id: 'u1' }, { id: 'account-2', name: 'Studio', owner_user_id: 'u2' }],
    stubs: {
      apps: async () => [
        appRow(),
        appRow({ id: 'app-2', account_id: 'account-2', app_key: 'sample-web', name: 'Sample Harbor', project_name: null, week: { from: dayBefore(6), to: TODAY, sessions: 0, active_installs: 0, new_installs: 0, active_ms_sum: 0, all_sessions: 5 } }),
        appRow({ id: 'app-3', app_key: 'sample-new', name: 'Sample New', last_event_at: null, keys: { client: 0, server: 0 }, week: { from: dayBefore(6), to: TODAY, sessions: 0, active_installs: 0, new_installs: 0, active_ms_sum: 0, all_sessions: 0 } }),
        appRow({ id: 'app-4', app_key: 'sample-wait', name: 'Sample Waiting', last_event_at: null, week: { from: dayBefore(6), to: TODAY, sessions: 0, active_installs: 0, new_installs: 0, active_ms_sum: 0, all_sessions: 0 } }),
        appRow({ id: 'app-5', app_key: 'sample-off', name: 'Sample Off', enabled: false }),
      ],
    },
  });
  const card = key => view.container.querySelector(`[data-testid="play-app-${key}"]`);
  const first = card('sample-ue');
  shows(first, 'Sample Quest'); shows(first, 'Sample project'); shows(first, 'Pat personal', 'the account is named when the list spans more than one');
  shows(first, ui('Receiving · last {age}', { age: '' }).trim().slice(0, 9));
  assert.deepEqual([...first.querySelectorAll('.pa-app-week dd')].map(item => item.textContent), ['9', '6', ui('{h} h {m} min', { h: 2, m: 10 })]);
  shows(first, ui('{n} more came from team machines, development builds or agents.', { n: '4' }));
  shows(first, ui('Last 7 days, players on shipped builds'), 'the figures say what period and whose play they cover');
  assert.equal(first.querySelector('a.wl-btn').getAttribute('href'), '/play/app-1');

  const second = card('sample-web');
  shows(second, 'Studio');
  shows(second, ui('No player sessions this week. {n} came from team machines, development builds or agents.', { n: '5' }));
  assert.equal(second.querySelector('.pa-app-week div:last-child dd').textContent, '—', 'no play time is a dash, not 0 s');
  assert.equal(second.querySelector('a.wl-btn').getAttribute('href'), '/play/app-2?who=everyone', 'opens on the view that has its sessions');

  shows(card('sample-new'), ui('No ingest key yet'));
  shows(card('sample-new'), ui('Ask an AWB session on your Runtime Host to issue an ingest key for this game, then build the game with it.'));
  shows(card('sample-wait'), ui('Waiting for the first session'));
  shows(card('sample-off'), ui('Collection is off'));
  for (const tag of view.container.querySelectorAll('.pa-app .wl-tag')) assert.ok(tag.textContent.trim().length > 1, 'every state is words, not colour alone');
});

test('a list that cannot load offers a retry and then shows the games', async t => {
  let fail = true;
  const view = await render(t, { stubs: { apps: async () => { if (fail) throw httpError(500, 'Server is restarting'); return [appRow()]; } } });
  shows(view.container, ui('Play analytics could not be loaded'));
  shows(view.container, 'Server is restarting');
  fail = false;
  await press(button(view.container, ui('Try again')));
  shows(view.container, 'Sample Quest');
});

// ─── One game ─────────────────────────────────────────────────────────────

test('the overview shows the headline numbers, four daily charts with table twins, and what the words mean', async t => {
  const view = await render(t, { entry: '/play/app-1' });
  assert.deepEqual(view.last('overview').slice(1), ['app-1', selectionQuery(selectionOf(new URLSearchParams('')))]);
  assert.equal(view.calls.filter(call => call[0] === 'sessions').length, 0, 'the other tab is not requested');
  shows(view.container.querySelector('h1'), 'Sample Quest');
  assert.equal(tile(view.container, 'sessions').querySelector('dd').textContent, '9');
  assert.equal(tile(view.container, 'players').querySelector('dd').textContent, '6');
  shows(tile(view.container, 'players'), ui('{n} new in this period', { n: '4' }));
  assert.equal(tile(view.container, 'play-time').querySelector('dd').textContent, ui('{h} h {m} min', { h: 2, m: 10 }));
  assert.equal(tile(view.container, 'median').querySelector('dd').textContent, ui('{m} min {s} s', { m: 12, s: 30 }));
  assert.equal(tile(view.container, 'per-player').querySelector('dd').textContent, ui('{m} min {s} s', { m: 21, s: 40 }));
  assert.equal(tile(view.container, 'abnormal').querySelector('dd').textContent, '22%');
  shows(tile(view.container, 'abnormal'), ui('{n} of {total} sessions', { n: '2', total: '9' }));
  for (const key of ['sessions', 'players', 'play-time', 'new-players']) {
    const chart = view.container.querySelector(`[data-testid="play-chart-${key}"]`);
    assert.ok(chart, `chart ${key}`);
    assert.ok(chart.querySelector('svg'), `chart ${key} draws`);
    await press(button(chart, ui('Show table')));
    assert.ok(chart.querySelector('table'), `chart ${key} has a table of the same numbers`);
  }
  const cells = key => [...view.container.querySelectorAll(`[data-testid="play-chart-${key}"] tbody td`)].map(cell => cell.textContent);
  assert.deepEqual(cells('sessions'), ['2', '3', '4'], 'newest day first');
  assert.deepEqual(cells('play-time'), [35, 45, 50].map(m => ui('{m} min', { m })), 'the table prints lengths, not the axis unit');
});

test('a short day keeps its exact length when the chart scale is hours', async t => {
  const days = [{ day: dayBefore(1), sessions: 1, active_installs: 1, new_installs: 0, active_ms_sum: 120_000 }, { day: TODAY, sessions: 2, active_installs: 1, new_installs: 0, active_ms_sum: 10_620_000 }];
  const view = await render(t, { entry: '/play/app-1', stubs: { overview: async () => overview({ days }) } });
  const chart = view.container.querySelector('[data-testid="play-chart-play-time"]');
  await press(button(chart, ui('Show table')));
  assert.deepEqual([...chart.querySelectorAll('tbody td')].map(cell => cell.textContent), [ui('{h} h {m} min', { h: 2, m: 57 }), ui('{m} min', { m: 2 })],
    '2 minutes is 0.0333 hours on the axis; the table still says 2 min, not 1 min 48 s');
  shows(view.container, ui('A player is one install of the game: an anonymous random id made on first run. Two devices are two players; nobody is identified.'));
  shows(view.container, ui('Play time and session length count active play only. Time spent idle, paused or in the background is left out.'));
});

test('tomorrow is asked for but not drawn while it is empty', async t => {
  const tomorrow = new Date(Date.parse(`${TODAY}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const base = overview();
  const view = await render(t, { entry: '/play/app-1', stubs: { overview: async () => ({ ...base, days: [...base.days, { day: tomorrow, sessions: 0, active_installs: 0, new_installs: 0, active_ms_sum: 0 }] }) } });
  assert.equal(view.last('overview')[2].to, tomorrow);
  const chart = view.container.querySelector('[data-testid="play-chart-sessions"]');
  await press(button(chart, ui('Show table')));
  assert.equal(chart.querySelectorAll('tbody tr').length, 3);
});

test('period, who is counted, version and system all scope the request, and the choice stays in the address', async t => {
  const view = await render(t, { entry: '/play/app-1?who=agents&version=0.4.0' });
  const who = view.container.querySelector('[data-testid="play-filter-who"]');
  assert.equal(who.value, 'agents');
  assert.deepEqual([...who.options].map(option => option.textContent), ['players', 'team', 'agents', 'everyone'].map(viewLabel));
  shows(view.container, ui('Sessions an agent or a bot played, on any build.'));
  assert.equal(view.last('overview')[2].actor, 'agent,bot');
  assert.equal(view.last('overview')[2].version, '0.4.0');

  await choose(who, 'team');
  assert.deepEqual([view.last('overview')[2].channel, view.last('overview')[2].actor, view.last('overview')[2].internal], ['all', 'human', 'only']);
  await choose(view.container.querySelector('[data-testid="play-filter-os"]'), 'linux');
  assert.equal(view.last('overview')[2].os, 'linux');
  assert.equal(view.last('overview')[2].version, '0.4.0', 'the other filters stay');

  const week = [...view.container.querySelectorAll('[role="radiogroup"] button')].find(item => item.textContent === ui('{n} days', { n: 7 }));
  await press(week);
  assert.equal(week.getAttribute('aria-checked'), 'true');
  assert.deepEqual([view.last('overview')[2].from, view.last('overview')[2].to], Object.values(rangeDays(7)));

  // A version that the new period no longer has stays selectable instead of showing a blank control.
  const version = view.container.querySelector('[data-testid="play-filter-version"]');
  assert.equal(version.value, '0.4.0');
  await choose(version, '');
  assert.equal(view.last('overview')[2].version, undefined);
});

test('the sessions tab shows lengths, ends with the abnormal ones marked, sessions per player and the latest list', async t => {
  const view = await render(t, { entry: '/play/app-1?tab=sessions' });
  assert.equal(view.calls.filter(call => call[0] === 'overview').length, 0);
  assert.equal(view.container.querySelector('[role="tab"][aria-selected="true"]').textContent, ui('Sessions'));
  assert.equal(tile(view.container, 'p90').querySelector('dd').textContent, ui('{m} min', { m: 41 }));
  assert.equal(tile(view.container, 'abnormal').querySelector('dd').textContent, '2');
  shows(tile(view.container, 'abnormal'), ui('{share} of sessions', { share: '22%' }));

  const rows = id => [...view.container.querySelectorAll(`[data-testid="${id}"] .pa-bar-row`)];
  assert.equal(rows('play-length').length, 7, 'one row per band, empty bands included so the scale reads');
  assert.match(rows('play-length')[2].getAttribute('aria-label'), /3 sessions, 33%/);
  const ends = rows('play-ends');
  assert.deepEqual(ends.map(row => row.querySelector('.pa-bar-value').textContent), ['5', '2', '1', '1']);
  assert.deepEqual(ends.map(row => !!row.querySelector('.pa-flag')), [false, false, true, true], 'a crash and a missing end are marked in words');
  assert.match(ends[2].getAttribute('aria-label'), new RegExp(`\\(${ui('abnormal')}\\)$`));
  assert.match(ends[2].getAttribute('title'), /crash report/, 'the longer explanation is on the row');
  assert.match(rows('play-per-player')[0].getAttribute('aria-label'), /4 players, 67%/);
  shows(view.container, ui('A typical player had {n} in this period', { n: '1' }));

  const table = view.container.querySelector('[data-testid="play-sessions-table"]');
  assert.equal(table.querySelectorAll('tbody tr').length, 3);
  shows(view.container, ui('{shown} of {total}, newest first', { shown: '3', total: '9' }));
  const [, crashed, open] = [...table.querySelectorAll('tbody tr')];
  shows(crashed, ui('Crashed')); assert.ok(crashed.querySelector('.wl-tag.is-alert .wl-tag-glyph'), 'a crash carries a glyph, not only a colour');
  shows(open, ui('In progress (session)')); shows(open, '—', 'no section reached yet');
  shows(crashed, 'UTC+9'); shows(crashed, ui('Playtest build'));
  for (const cell of table.querySelectorAll('tbody td')) assert.ok(cell.getAttribute('data-label'), 'every cell names its column for the stacked phone layout');

  let asked = null;
  playApi.sessions = async (appId, params) => { asked = params; return sessions({ list: [sessionRow(1), sessionRow(0)], next_before: null }); };
  await press(button(view.container, ui('Show older sessions')));
  assert.equal(asked.before, `${dayBefore(1)}T01:15:00.000Z|s-1`, 'the next page starts at the cursor the server gave');
  assert.equal(table.querySelectorAll('tbody tr').length, 4, 'a row already listed is not repeated');
  assert.equal([...view.container.querySelectorAll('button')].some(item => item.textContent === ui('Show older sessions')), false, 'the last page hides the button');
});

test('a session opens with its times, its build and the sections it passed through', async t => {
  const view = await render(t, { entry: '/play/app-1?tab=sessions' });
  const opener = view.container.querySelectorAll('.pa-row-open')[1];
  assert.match(opener.getAttribute('aria-label'), /details$/);
  await press(opener);
  assert.deepEqual(view.last('session').slice(1), ['app-1', 's-2']);
  const sheet = document.querySelector('.wl-sheet');
  assert.ok(sheet, 'the session sheet opens');
  shows(sheet, ui('Crashed')); shows(sheet, ui('The game found a crash report from this session when it next started.'));
  const facts = Object.fromEntries([...sheet.querySelectorAll('.pa-facts > div')].map(item => [item.querySelector('dt').textContent, item.querySelector('dd').textContent]));
  assert.equal(facts[ui('Played')], ui('{m} min', { m: 20 }));
  assert.equal(facts[ui('From start to end')], ui('{m} min', { m: 25 }));
  assert.equal(facts[ui('Idle (play time)')], ui('{m} min', { m: 3 }));
  assert.equal(facts[ui('Build')], '0.4.1abcdef0123', 'the build is the version and the short commit');
  assert.match(facts[ui('Played by')], new RegExp(`^${ui('Person (who played)')}${ui('team machine')}$`));
  assert.equal(facts[ui('Frame rate')], ui('{n} fps on average', { n: '59' }));
  hides(sheet, 'Idle (play time)', 'context keys never reach the screen');
  const visits = [...sheet.querySelectorAll('[data-testid="play-visits-table"] tbody tr')].map(row => [...row.children].map(cell => cell.textContent));
  assert.deepEqual(visits, [
    [`stage-1${ui('Main path')}`, '0:05', ui('{m} min', { m: 9 }), ui('Completed (section)'), '0'],
    [`stage-2${ui('Main path')}`, '1:02:05', ui('{m} min', { m: 11 }), ui('Cut off by the session ending'), '2'],
  ]);
  await press(button(sheet, ui('Close')));
  assert.equal(Boolean(document.querySelector('.wl-sheet')), false, 'the session sheet is closed');
});

test('a session whose start never arrived says so instead of showing blank build facts as facts', async t => {
  const view = await render(t, { entry: '/play/app-1?tab=sessions', stubs: { session: async () => ({ ...detail({ has_start: false, version: '', os: '', fps_avg: null }), visits: [] }) } });
  await press(view.container.querySelector('.pa-row-open'));
  const sheet = document.querySelector('.wl-sheet');
  shows(sheet, ui('The start of this session has not arrived, so its build and system are unknown.'));
  shows(sheet, ui('This session reported no sections.'));
});

// ─── Nothing to show ──────────────────────────────────────────────────────

test('an empty view says where the sessions are and one press shows them', async t => {
  const view = await render(t, {
    entry: '/play/app-1?version=0.4.0',
    stubs: { overview: async (_id, params) => (params.actor === 'all' ? overview() : overview({ totals: { ...overview().totals, sessions: 0 }, days: [] })) },
  });
  shows(view.container, ui('No sessions in this view'));
  shows(view.container, ui('{n} sessions arrived in this period, but none match what is counted here — they came from other builds, team machines, agents, or another version or system.', { n: '13' }));
  await press(button(view.container, ui('Show everything received')));
  assert.deepEqual([view.last('overview')[2].actor, view.last('overview')[2].channel, view.last('overview')[2].version], ['all', 'all', undefined], 'the narrowing filters are cleared too');
  assert.equal(tile(view.container, 'sessions').querySelector('dd').textContent, '9');
  assert.equal(view.container.querySelector('[data-testid="play-filter-who"]').value, 'everyone');
});

test('a game that has sent nothing says how to send the first session; a quiet period offers a longer one', async t => {
  const empty = patch => overview({ app: appInfo(patch), facets: facets({ sessions: 0, versions: [], channels: [], actors: [], os: [], internal_sessions: 0 }), totals: { ...overview().totals, sessions: 0 }, days: [] });
  const fresh = await render(t, { entry: '/play/app-1', stubs: { overview: async () => empty({ last_event_at: null }) } });
  shows(fresh.container, ui('Nothing has arrived from this game yet'));
  shows(fresh.container, ui("Run a build that has the play analytics SDK and this game's ingest key. The first session appears here within a minute."));
  shows(fresh.container, ui('nothing received yet'));
  fresh.unmount();

  const quiet = await render(t, { entry: '/play/app-1?range=7', stubs: { overview: async () => empty({}) } });
  shows(quiet.container, ui('No sessions in this period'));
  await press(button(quiet.container.querySelector('.pa-empty'), ui('{n} days', { n: 90 })));
  assert.deepEqual([quiet.last('overview')[2].from, quiet.last('overview')[2].to], Object.values(rangeDays(90)));
  shows(quiet.container, ui('Nothing was played in the last 90 days.'));
});

test('a game in an account the reader cannot open is "not found", with the way back', async t => {
  const view = await render(t, { entry: '/play/app-9', stubs: { overview: async () => { throw httpError(404, 'Play app not found'); } } });
  shows(view.container, ui('This game is not in an account you can open'));
  hides(view.container, 'Play app not found', 'the server sentence is not repeated');
  assert.equal(view.container.querySelector('.pa-empty a.wl-btn').getAttribute('href'), '/play');
  shows(view.container.querySelector('h1'), ui('Play analytics'), 'no game name is shown for a game that did not load');
});

test('an unknown address under /play says so', async t => {
  const view = await render(t, { entry: '/play/app-1/funnels' });
  shows(view.container, ui('This play analytics page does not exist'));
  assert.equal(view.calls.length, 0);
});

// ─── Layout rules that jsdom cannot measure ───────────────────────────────

test('the stylesheet stays inside the page: scoped names, shared tokens, a stacked table on phones and 44px targets', async () => {
  const css = await readFile(new URL('../src/play/play.css', import.meta.url), 'utf8');
  const selectors = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(^|\})\s*([^{}@]+)\{/g)].map(match => match[2].trim()).filter(Boolean);
  const loose = selectors.flatMap(group => group.split(',')).map(item => item.trim()).filter(item => item && !/\.pa-/.test(item) && !/^(from|to|\d+%)$/.test(item));
  assert.deepEqual(loose, [], 'every rule is scoped by a pa- class');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'no colour literals — colours come from the shared tokens');
  assert.match(css, /@container wellness \(max-width: \d+px\)/, 'the layout follows the page container, so an open sidebar counts');
  assert.match(css, /attr\(data-label\)/, 'the sessions table stacks with its column names on narrow screens');
  assert.match(css, /\.pa-row-open[^}]*min-height: 44px/, 'the row opener is a full-size touch target');
});
