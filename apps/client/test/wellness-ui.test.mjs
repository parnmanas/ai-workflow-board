// Health workspace (docs/wellness.md): pure helpers, theme contrast, and the pages mounted in jsdom with the
// Health REST client replaced — the owner gate, the source apps shown with every value, the Garmin key and
// Apple Health token flows (a secret is shown once), agent access, deleting records, and the chart table twins.
import { ui } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setupDom, mount, click, typeInto, React, act } from './helpers/jsdom.mjs';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { api } from '../src/api.ts';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import WellnessApp from '../src/wellness/WellnessApp.tsx';
import { wellnessApi } from '../src/wellness/api.ts';
import { resetCatalog } from '../src/wellness/parts.tsx';
import { workspaceById } from '../src/modes/registry.ts';
import { PALETTES, WORKSPACE_ACCENTS, WORKSPACE_SURFACES, cssVarName } from '../src/design/palette.ts';
import { contrastRatio, parseHex } from '../src/utils/contrast.ts';
import {
  addDays, bucketPoints, bucketStart, connectionError, connectionStatus, decodePolyline, formatDistance, formatDuration, formatPace, isDate, localToday, niceTicks, routePath,
  workoutTitle,
} from '../src/wellness/logic.ts';
import { WELLNESS_APPS, WELLNESS_ROUTES } from '../../server/src/modules/wellness/wellness.catalog.ts';

const h = React.createElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const settle = async () => { for (let i = 0; i < 4; i++) await flush(); };
const text = root => root.textContent.replace(/\s+/g, ' ');
const buttons = (root, label) => [...root.querySelectorAll('button')].filter(b => b.textContent.includes(label));
function button(root, label) {
  const element = buttons(root, label)[0];
  assert.ok(element, `button ${label} exists`); return element;
}
function shows(root, words, message = words) { assert.ok(text(root).includes(words), `shows: ${message}`); }
const sheet = () => document.querySelector('.wl-sheet');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

// ─── Fixtures (synthetic) ─────────────────────────────────────────────────

const TODAY = localToday();
const source = (provider, app, value) => ({ connection_id: `c-${provider}`, provider, source_app: app, value });
const run = {
  id: 'w1', activity_type: 'run', raw_type: 'running', title: 'Morning Run', start_at: `${TODAY}T06:10:00.000Z`, end_at: `${TODAY}T06:40:00.000Z`, local_date: TODAY,
  utc_offset_minutes: 540, duration_seconds: 1800, moving_seconds: 1754, distance_m: 5012.3, calories_kcal: 361, avg_hr: 151, max_hr: 172, elevation_gain_m: 42,
  avg_speed_mps: 2.857, avg_cadence: 172, avg_power_w: null, steps: 5200, device: 'Forerunner 265', has_route: true,
  sources: [
    { id: 'w1', connection_id: 'c-garmin', provider: 'garmin', source_app: 'garmin_connect', source_url: '' },
    { id: 'w1b', connection_id: 'c-health_connect', provider: 'health_connect', source_app: 'garmin_connect', source_url: '' },
  ],
};
const day = (offset, patch = {}) => ({
  date: addDays(TODAY, offset), steps: 8000 + offset * 100, distance_m: null, active_kcal: null, total_kcal: null, active_minutes: 30, resting_hr: 50, hrv: null,
  weight: null, body_fat: null, sleep_seconds: 25200, sleep_score: null, workout_count: 0, workout_seconds: 0, workout_distance_m: 0, ...patch,
});
const overview = (patch = {}) => ({
  date: TODAY,
  metrics: {
    steps: { value: 9100, at: null, date: TODAY, sources: [source('garmin', 'garmin_connect', 9100), source('health_connect', 'garmin_connect', 8412), source('health_connect', 'samsung_health', 7980)] },
    resting_hr: { value: 49, at: null, date: TODAY, sources: [source('garmin', 'garmin_connect', 49)] },
  },
  body: { weight: { value: 71.2, at: `${TODAY}T07:30:00.000Z`, date: TODAY, sources: [source('health_connect', 'withings', 71.2)] } },
  sleep: {
    id: 's1', local_date: TODAY, start_at: `${addDays(TODAY, -1)}T14:20:00.000Z`, end_at: `${TODAY}T21:05:00.000Z`, utc_offset_minutes: 540, duration_seconds: 24300,
    asleep_seconds: 23000, awake_seconds: 1300, light_seconds: 13000, deep_seconds: 5000, rem_seconds: 5000, score: 82, avg_hr: 50, avg_hrv: null, is_nap: false,
    sources: [{ id: 's1', connection_id: 'c-garmin', provider: 'garmin', source_app: 'garmin_connect' }, { id: 's2', connection_id: 'c-health_connect', provider: 'health_connect', source_app: 'samsung_health' }],
  },
  workouts_today: [run], recent_workouts: [run],
  week: {
    days: [-6, -5, -4, -3, -2, -1, 0].map(offset => day(offset, offset === 0 ? { steps: 9100, workout_count: 1, workout_seconds: 1754, workout_distance_m: 5012.3 } : {})),
    steps_total: 60000, steps_average: 8571, sleep_average_seconds: 25200, workout_count: 1, workout_seconds: 1754, workout_distance_m: 5012.3,
  },
  has_data: true, ...patch,
});
const connection = (patch = {}) => ({
  id: 'c-garmin', provider: 'garmin', kind: 'key', label: 'pat-runner', status: 'connected', ready: true, auto_sync: true, interval_minutes: 60, agent_access: false,
  synced_at: new Date(Date.now() - 5 * 60_000).toISOString(), next_sync_at: null, last_error: '', last_result: null, revision: 3, created_at: '2026-11-20T00:00:00.000Z',
  records: { workouts: 12, sleep: 30, metrics: 400 }, latest_date: TODAY, source_apps: ['garmin_connect'], ...patch,
});
const phone = connection({ id: 'c-health_connect', provider: 'health_connect', kind: 'device', label: 'Galaxy S24', agent_access: true, auto_sync: false, source_apps: ['samsung_health', 'garmin_connect'] });
const appsResponse = (connections = [connection(), phone]) => ({
  routes: WELLNESS_ROUTES, apps: WELLNESS_APPS, connections,
  ingest_url: 'https://awb.example/api/wellness/ingest', health_auto_export_url: 'https://awb.example/api/wellness/ingest/health-auto-export',
});

async function render(t, { entry = '/wellness', stubs = {}, owner = 'u1', port = null } = {}) {
  const dom = setupDom();
  // The AWB Android app's bridge (native/androidBridge.ts); absent in a browser.
  if (port) dom.window.AwbAndroid = port;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  localStorage.setItem('auth_token', 'test-token');
  resetCatalog();
  const calls = [];
  const originals = { api: {}, wellness: {} };
  for (const [name, fn] of Object.entries({
    getMe: async () => ({ id: 'u1', name: 'Pat', status: 'active', resolved_permissions: [], accounts: [{ id: 'account-1', name: 'Pat personal', owner_user_id: owner }] }),
  })) { originals.api[name] = api[name]; api[name] = fn; }
  for (const [name, fn] of Object.entries({
    overview: async () => overview(),
    apps: async () => appsResponse(),
    trends: async (_account, from, to) => ({ from, to, days: [day(-1, { resting_hr: 51 }), day(0)] }),
    workouts: async () => ({ workouts: [run], next_before: null }),
    workout: async () => ({ ...run, route: '_p~iF~ps|U_ulLnnqC_mqNvxq`@' }),
    ...stubs,
  })) {
    originals.wellness[name] = wellnessApi[name];
    wellnessApi[name] = async (...args) => { calls.push([name, ...args]); return fn(...args); };
  }
  const view = mount(h(MemoryRouter, { initialEntries: [entry] }, h(ToastProvider, null, h(AuthProvider, null,
    h(Routes, null, h(Route, { path: '/wellness/*', element: h(WellnessApp) }))))));
  t.after(() => { view.unmount(); Object.assign(api, originals.api); Object.assign(wellnessApi, originals.wellness); resetCatalog(); dom.cleanup(); });
  await settle();
  return { ...view, calls };
}

// ─── Pure helpers ─────────────────────────────────────────────────────────

test('units, pace and names read the way runners and swimmers expect', () => {
  assert.equal(formatDuration(3720), ui('{h} h {m} min', { h: 1, m: 2 }));
  assert.equal(formatDuration(45 * 60), ui('{m} min', { m: 45 }));
  assert.equal(formatDuration(7200), ui('{h} h', { h: 2 }));
  assert.equal(formatDuration(null), '—');
  assert.equal(formatDistance(5012.3), '5.01 km');
  assert.equal(formatDistance(850), '850 m');
  assert.equal(formatDistance(0), '—');
  const pace = patch => formatPace({ activity_type: 'run', avg_speed_mps: null, distance_m: null, duration_seconds: 0, moving_seconds: null, ...patch });
  assert.equal(pace({ distance_m: 5000, duration_seconds: 1500 }), '5:00 /km');
  assert.equal(pace({ avg_speed_mps: 1000 / 239.6 }), '4:00 /km', 'the clock rounds whole seconds, so 3:59.6 never prints as 3:60');
  assert.equal(pace({ activity_type: 'ride', avg_speed_mps: 7.5 }), '27 km/h');
  assert.equal(pace({ activity_type: 'swim', avg_speed_mps: 1 }), '1:40 /100 m');
  assert.equal(pace({}), '', 'no distance, no pace');
  assert.equal(workoutTitle({ title: '  ', activity_type: 'ride' }), ui('Ride'));
  assert.equal(workoutTitle({ title: 'Lunch & Ride', activity_type: 'ride' }), 'Lunch & Ride');
  assert.equal(isDate('2026-11-21'), true);
  assert.equal(isDate('2026-13-01'), false);
  assert.equal(isDate('2026/11/21'), false);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});

test('route outlines decode an encoded polyline and keep the shape inside the box', () => {
  assert.deepEqual(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@'), [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]);
  assert.deepEqual(decodePolyline('_p~iF~ps|U_u'), [[38.5, -120.2]], 'a cut-off polyline stops at the last whole point');
  assert.deepEqual(decodePolyline(''), []);
  const path = routePath([[37.5, 127], [37.501, 127.001], [37.502, 127.002]], 300, 200, 10);
  assert.ok(path && path.d.startsWith('M'));
  for (const [x, y] of [path.start, path.end]) assert.ok(x >= 10 && x <= 290 && y >= 10 && y <= 190, `${x},${y} inside the padded box`);
  assert.equal(routePath([[37.5, 127]], 300, 200), null, 'one point is not a route');
});

test('axis ticks are round numbers that cover the data', () => {
  assert.deepEqual(niceTicks(0, 9100), [0, 5000, 10000]);
  assert.deepEqual(niceTicks(0, 12000), [0, 5000, 10000, 15000]);
  assert.deepEqual(niceTicks(48, 52), [48, 50, 52]);
  const flat = niceTicks(70, 70);
  assert.ok(flat[0] < 70 && flat[flat.length - 1] > 70, 'a flat series still gets a range');
});

test('connection states carry a glyph and words, and error codes become sentences', () => {
  const states = ['pending', 'connected', 'error', 'disconnected'].map(status => connectionStatus({ status, last_error: '', kind: 'key' }));
  for (const state of states) assert.ok(state.glyph && state.label, JSON.stringify(state));
  assert.equal(new Set(states.map(s => s.glyph)).size, 4, 'states differ by glyph, not only tone');
  assert.equal(connectionStatus({ status: 'connected', last_error: 'rate_limited', kind: 'key' }).tone, 'wait');
  assert.equal(connectionStatus({ status: 'pending', last_error: '', kind: 'push' }).label, ui('Waiting for the first send'));
  const sentences = ['key_rejected', 'invalid_key', 'rate_limited', 'provider_unavailable', 'failed', 'something_new'].map(connectionError);
  assert.equal(new Set(sentences).size, 5, 'unknown codes share the generic sentence');
  assert.equal(connectionError(''), '');
});

// ─── Tokens ───────────────────────────────────────────────────────────────
// wellness.css maps every --wl-* UI colour onto a shared --awb-* value; chart colours are fixed data colours.
// These helpers resolve the block with the palette that generates the --awb-* variables.

const WELLNESS_CSS = new URL('../src/wellness/wellness.css', import.meta.url);
/** Text/background pairs the screens use — each must reach AA (4.5:1). */
const TEXT_PAIRS = [
  ['text', 'bg'], ['text', 'surface'], ['text-secondary', 'surface'], ['text-secondary', 'bg'], ['text-muted', 'surface'], ['text-muted', 'bg'],
  ['text', 'surface-sunken'], ['accent-on-soft', 'surface'], ['accent-on-soft', 'accent-soft'], ['accent-text', 'accent'],
  ['danger', 'surface'], ['danger', 'danger-soft'], ['success', 'success-soft'], ['info', 'info-soft'], ['text', 'success-soft'],
  ['text-secondary', 'neutral-soft'],
];
/** Non-text UI: focus ring, control outlines, the switch when on, and the data marks on what they are drawn on. */
const UI_PAIRS = [
  ['focus', 'surface'], ['focus', 'bg'], ['border-strong', 'surface'], ['text-muted', 'surface-sunken'],
  ['control-on', 'surface'], ['control-on-thumb', 'control-on'], ['series', 'surface'], ['series', 'surface-sunken'],
];

function tokenBlock(css, selector) {
  const rule = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(rule, `wellness.css has ${selector}`);
  return Object.fromEntries([...rule[1].replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/--wl-([a-z-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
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

test('the Health tokens follow the shared design system and reach WCAG AA in both themes', async () => {
  const css = await readFile(WELLNESS_CSS, 'utf8');
  const base = tokenBlock(css, '.wl-root');
  const lightOnly = tokenBlock(css, ':root[data-theme="light"] .wl-root');
  assert.equal(base.accent, 'var(--awb-accent)', 'raspberry comes from the Health workspace accent');
  for (const expression of Object.values(base)) {
    for (const name of expression.match(/--awb-[a-z0-9-]+/g) ?? []) {
      if (name === '--awb-shadow-dropdown') continue;
      assert.ok(name in sharedValues('light', 'wellness'), `${name} is a shared palette variable`);
    }
  }
  for (const theme of ['light', 'dark']) {
    const shared = sharedValues(theme, 'wellness');
    const tokens = { ...base, ...(theme === 'light' ? lightOnly : {}) };
    const value = Object.fromEntries(Object.entries(tokens).map(([name, expression]) => [name, resolveToken(expression, shared)]));
    for (const [fg, bg] of TEXT_PAIRS) assert.ok(contrastRatio(value[fg], value[bg]) >= 4.5, `${theme} ${fg} on ${bg}: ${contrastRatio(value[fg], value[bg]).toFixed(2)}`);
    for (const [fg, bg] of UI_PAIRS) assert.ok(contrastRatio(value[fg], value[bg]) >= 3, `${theme} ${fg} against ${bg}: ${contrastRatio(value[fg], value[bg]).toFixed(2)}`);
    // Sleep depth is one ordinal ramp, drawn on the card only; its lightest step still clears 2:1 there.
    for (const stage of ['sleep-deep', 'sleep-light', 'sleep-rem', 'sleep-awake']) {
      assert.ok(contrastRatio(value[stage], value.surface) >= 2, `${theme} ${stage} on the card: ${contrastRatio(value[stage], value.surface).toFixed(2)}`);
    }
    assert.equal(value.accent, '#a3287c');
    assert.notEqual(value.series, value.accent, 'data colours are not the accent');
    assert.notEqual(value.danger, value.accent, 'warnings are not the accent');
  }
  const rules = css.slice(css.indexOf('/* End of token block. */')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /gradient\(/, 'no decorative gradients');
  assert.doesNotMatch(rules, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|--awb-/i, 'below the token block, colours come from the --wl-* tokens only');
  const alert = rules.slice(rules.indexOf('.wl-tag.is-alert'), rules.indexOf('}', rules.indexOf('.wl-tag.is-alert')));
  assert.doesNotMatch(alert, /--wl-accent/, 'warnings never use the accent');
  assert.match(alert, /--wl-danger/);
  assert.match(rules, /\.wl-btn\s*\{[^}]*min-height:\s*44px/, 'buttons are at least 44px tall');
  assert.match(rules, /\.wl-input\s*\{[^}]*min-height:\s*44px/, 'inputs are at least 44px tall');
  assert.match(rules, /\.wl-line\s*\{[^}]*stroke-width:\s*2;/, 'trend lines are 2px');
  assert.match(rules, /:focus-visible/, 'keyboard focus is visible');
});

test('the menu rows are the four Health pages, offered to every user', () => {
  const wellness = workspaceById('wellness');
  assert.deepEqual([wellness.released, wellness.anyPermission, wellness.home], [true, undefined, '/wellness']);
  assert.deepEqual(wellness.nav.map(row => row.path), ['/wellness', '/wellness/trends', '/wellness/workouts', '/wellness/apps']);
  assert.deepEqual(wellness.nav.map(row => row.label()), [ui('Summary'), ui('Trends'), ui('Workouts'), ui('Connected apps')]);
  assert.equal(wellness.nav[0].exact, true, 'Summary is not active on every Health page');
  assert.equal(new Set(wellness.nav.map(row => row.key)).size, 4);
});

// ─── Summary ──────────────────────────────────────────────────────────────

test('the summary shows each value with the apps it came from', async t => {
  const { container, calls } = await render(t);
  assert.deepEqual(calls.find(c => c[0] === 'overview'), ['overview', 'account-1', TODAY], 'the screen sends the viewer\'s local date');
  shows(container, '9,100');
  shows(container, ui('{app} and {n} more', { app: 'Garmin Connect', n: 2 }), 'three apps reported steps');
  assert.match(text(container.querySelector('.wl-tile-sources')), /Samsung Health\s*7,980/, 'each app\'s own value is listed');
  shows(container, ui('Gathered from {apps}', { apps: 'Garmin Connect · Samsung Health' }));
  shows(container, ui('{h} h {m} min', { h: 6, m: 23 }), 'asleep time');
  assert.equal(container.querySelectorAll('.wl-stage-list li').length, 4);
  assert.match(text(container.querySelector('.wl-facts')), /71\.2 kg.*Withings/, 'body values name their app');
  assert.equal(container.querySelector('a.wl-workout-title').getAttribute('href'), '/wellness/workouts/w1');
  assert.match(text(container.querySelector('.wl-workout-row')), /5\.01 km/);
  assert.equal(container.querySelectorAll('.wl-chart-plot[role="img"]').length, 2, 'two week charts');
  // Each chart has a table twin, newest day first.
  const weekSteps = container.querySelector('[data-testid="wl-week-steps"]');
  click(button(weekSteps, ui('Show table')));
  assert.equal(weekSteps.querySelectorAll('tbody tr').length, 7);
  assert.match(text(weekSteps.querySelector('tbody tr')), /9,100/);
  // The day stepper asks for the previous day.
  click(container.querySelector(`button[aria-label="${ui('Previous day')}"]`));
  await settle();
  assert.deepEqual(calls.filter(c => c[0] === 'overview').pop(), ['overview', 'account-1', addDays(TODAY, -1)]);
});

test('an account owned by someone else is refused before any health request', async t => {
  const { container, calls } = await render(t, { owner: 'u2' });
  shows(container, ui('Only the account owner can see health data'));
  shows(container, ui('{account} belongs to someone else. Choose your own account in the header account menu.', { account: 'Pat personal' }));
  assert.deepEqual(calls, []);
});

test('a server refusal shows the owner-only notice', async t => {
  const { container } = await render(t, { stubs: { overview: async () => { throw httpError(403, 'denied'); } } });
  shows(container, ui('Only the account owner can see health data'));
});

test('with nothing gathered the summary points to Connected apps', async t => {
  const { container } = await render(t, { stubs: { overview: async () => overview({ has_data: false, metrics: {}, body: {}, sleep: null, workouts_today: [], recent_workouts: [] }) } });
  shows(container, ui('Nothing gathered yet'));
  assert.equal(container.querySelector('a.wl-btn.is-primary').getAttribute('href'), '/wellness/apps');
});

// ─── Connected apps ───────────────────────────────────────────────────────

test('connected apps: status, agent access, routes and how each app arrives', async t => {
  const { container } = await render(t, { entry: '/wellness/apps' });
  const garmin = container.querySelector('[data-testid="wl-connection-garmin"]');
  shows(garmin, ui('Connected'));
  shows(garmin, ui('Closed to agents'));
  assert.equal(buttons(garmin, ui('Collect now')).length, 1, 'a key connection can collect now');
  const device = container.querySelector('[data-testid="wl-connection-health_connect"]');
  shows(device, ui('Agents can read'));
  assert.equal(buttons(device, ui('Collect now')).length, 0, 'a phone connection updates when the phone sends');
  shows(device, ui('Apps: {apps}', { apps: 'Samsung Health · Garmin Connect' }), 'the apps behind a route');
  const phoneCard = container.querySelector('[data-testid="wl-route-health_connect"]');
  shows(phoneCard, ui('Open this page in the AWB Android app on your phone to connect (Android 14 or later).'), 'a browser says where to connect');
  assert.equal(buttons(phoneCard, ui('Connect')).length, 0, 'no Health Connect button outside the app');
  assert.equal(buttons(container.querySelector('[data-testid="wl-route-garmin"]'), ui('Replace key')).length, 1);
  const chips = name => [...[...container.querySelectorAll('.wl-app-row')].find(row => row.querySelector('strong').textContent === name).querySelectorAll('.wl-chip')].map(chip => chip.textContent);
  assert.deepEqual(chips('Strava'), [`Health Connect · ${ui('partial')}`, ui('File')], 'Strava has no API route');
  assert.deepEqual(chips('Nike Run Club'), ['Apple Health', `Health Connect · ${ui('via {app}', { app: 'Strava' })} · ${ui('partial')}`]);
  shows(container, ui('Strava is not connected through its API: the Strava API policy forbids using its data in AI applications. Strava workouts arrive through Health Connect (time, distance and calories) and exported files.'));
  assert.equal(document.body.innerHTML.includes('awbh_'), false, 'no receive token on the page');
});

test('connecting Garmin checks the key with the server and never keeps it on screen', async t => {
  const accepted = [];
  const { container, calls } = await render(t, {
    entry: '/wellness/apps',
    stubs: {
      apps: async () => appsResponse(accepted.length ? [connection()] : []),
      connectKey: async (_account, _provider, apiKey) => {
        if (apiKey.startsWith('bad')) throw httpError(400, 'key_rejected', 'key_rejected');
        accepted.push(apiKey); return { connection: connection() };
      },
    },
  });
  click(button(container.querySelector('[data-testid="wl-route-garmin"]'), ui('Connect')));
  assert.ok(sheet(), 'the Garmin sheet opens');
  assert.equal(sheet().querySelector('a[href="https://connect.garmin.com/app/settings/personalApiToken"]').getAttribute('rel'), 'noopener noreferrer');
  shows(sheet(), ui('Agents cannot read this connection until you allow it. Read the Garmin personal API terms first, then turn on agent access in its settings.'));
  click(sheet().querySelector('button[type="submit"]'));
  shows(sheet(), ui('Paste the key first.'));
  const input = sheet().querySelector('input[type="password"]');
  assert.equal(input.getAttribute('autocomplete'), 'off');
  typeInto(input, 'bad-key-000000000000');
  click(sheet().querySelector('button[type="submit"]'));
  await settle();
  shows(sheet(), ui('The service rejected the key. Create a new key and replace it.'), 'the rejection code is worded');
  typeInto(input, 'garmin-personal-key-0001');
  click(sheet().querySelector('button[type="submit"]'));
  await settle();
  assert.deepEqual(calls.filter(c => c[0] === 'connectKey').map(c => c.slice(1)),
    [['account-1', 'garmin', 'bad-key-000000000000'], ['account-1', 'garmin', 'garmin-personal-key-0001']]);
  assert.equal(Boolean(sheet()), false, 'the sheet closes');
  assert.equal(document.body.innerHTML.includes('garmin-personal-key-0001'), false, 'the key is not kept in the page');
  shows(container, ui('Connected. The first collection has started — the past year arrives over the next few minutes.'));
  assert.ok(container.querySelector('[data-testid="wl-connection-garmin"]'), 'the list reloads with the new connection');
});

test('agent access and deleting records go through the connection settings', async t => {
  const { container, calls } = await render(t, {
    entry: '/wellness/apps',
    stubs: { update: async (_account, _id, patch) => ({ connection: connection(patch) }), disconnect: async () => ({ success: true, purged: true }) },
  });
  click(button(container.querySelector('[data-testid="wl-connection-garmin"]'), ui('Settings')));
  shows(sheet(), ui('Off by default: the Garmin personal API terms on AI use could not be confirmed. Turn on only after reading them. Health data is never shared outside AWB automatically.'));
  const agent = sheet().querySelector('input[role="switch"]');
  assert.equal(agent.checked, false, 'Garmin starts closed to agents');
  click(agent);
  await settle();
  assert.deepEqual(calls.find(c => c[0] === 'update'), ['update', 'account-1', 'c-garmin', { agent_access: true }]);
  shows(container, ui('Agents can now read this connection.'));
  click(button(sheet(), ui('Disconnect and delete records')));
  assert.equal(calls.some(c => c[0] === 'disconnect'), false, 'deleting asks once more');
  click(button(sheet(), ui('Delete {n} records for good', { n: '442' })));
  await settle();
  assert.deepEqual(calls.find(c => c[0] === 'disconnect'), ['disconnect', 'account-1', 'c-garmin', true]);
  assert.equal(Boolean(sheet()), false, 'the settings sheet closes');
  shows(container, ui('Disconnected and its records deleted.'));
});

test('Apple Health shows the receive token once, with the Health Auto Export address', async t => {
  const token = 'awbh_synthetic-token-0000000000000000000000000000';
  const { container, calls } = await render(t, {
    entry: '/wellness/apps',
    stubs: { createReceiver: async () => ({ connection: connection({ id: 'c-apple', provider: 'apple_health', kind: 'push', status: 'pending' }), ingest_token: token }) },
  });
  click(button(container.querySelector('[data-testid="wl-route-apple_health"]'), ui('Connect')));
  shows(sheet(), ui('In Health Auto Export, add an automation of type REST API with the address and header below, format JSON, version 2.'));
  click(button(sheet(), ui('Create token')));
  await settle();
  assert.deepEqual(calls.find(c => c[0] === 'createReceiver'), ['createReceiver', 'account-1', 'apple_health']);
  assert.deepEqual([...sheet().querySelectorAll('input[readonly]')].map(input => input.value),
    ['https://awb.example/api/wellness/ingest/health-auto-export', `Bearer ${token}`]);
  assert.equal(buttons(sheet(), ui('Create token')).length, 0, 'one token per opening');
  click(button(sheet(), ui('Done')));
  assert.equal(Boolean(sheet()), false, 'the sheet closes');
  assert.equal(document.body.innerHTML.includes(token), false, 'closing the sheet drops the token');
});

/** A synthetic AWB Android app: answers the Health Connect bridge calls and records what the page sent. */
function fakePhone(patch = {}, answers = {}) {
  let listener = null;
  const sent = [];
  let state = {
    available: true, unavailable_reason: '', connected: false, connected_elsewhere: false, device_id: 'install-1', granted: [], missing: [],
    background: false, history: false, syncing: false, last_sync_at: null, last_error: '', last_result: null, retry_at: null, ...patch,
  };
  const port = {
    addEventListener(type, fn) { if (type === 'message') listener = fn; },
    postMessage(raw) {
      const msg = JSON.parse(raw);
      sent.push(msg);
      const reply = body => setTimeout(() => listener({ data: JSON.stringify({ id: msg.id, ...body }) }), 0);
      if (answers[msg.type]) return reply(answers[msg.type]);
      if (msg.type === 'health.status') return reply({ ok: true, result: state });
      if (msg.type === 'health.connect') {
        state = { ...state, connected: true, connected_elsewhere: false, granted: ['READ_STEPS', 'READ_SLEEP'], missing: ['READ_WEIGHT'], last_sync_at: new Date().toISOString() };
        return reply({ ok: true, result: state });
      }
      if (msg.type === 'health.sync') return reply({ ok: true, result: { workouts: 2, sleep: 1, metrics: 40, skipped: 0, requests: 3, last_sync_at: new Date().toISOString() } });
      if (msg.type === 'health.disconnect') { state = { ...state, connected: false }; return reply({ ok: true, result: state }); }
      if (msg.type === 'health.settings') return reply({ ok: true, result: {} });
      return reply({ ok: false, error: 'unknown_type' });
    },
  };
  return { port, sent };
}

test('Health Connect: the page hands the receive token to the Android app and never shows it', async t => {
  const token = 'awbh_synthetic-phone-token-0000000000000000000000';
  const mine = { ...phone, device_id: 'install-1' };
  let created = false;
  const fake = fakePhone({ connected_elsewhere: true });
  const { container, calls } = await render(t, {
    entry: '/wellness/apps', port: fake.port,
    stubs: {
      apps: async () => appsResponse(created ? [connection(), mine] : [connection()]),
      createReceiver: async () => { created = true; return { connection: { ...mine, status: 'pending' }, ingest_token: token }; },
      disconnect: async () => ({ success: true, purged: false }),
    },
  });
  const card = () => container.querySelector('[data-testid="wl-route-health_connect"]');
  shows(card(), ui('This phone sends to another AWB server. Connecting here stops that.'));
  click(button(card(), ui('Connect')));
  await settle();
  assert.deepEqual(calls.find(c => c[0] === 'createReceiver'), ['createReceiver', 'account-1', 'health_connect', { device_id: 'install-1' }]);
  const handed = fake.sent.find(m => m.type === 'health.connect');
  assert.deepEqual([handed.ingest_url, handed.token], [`${window.location.origin}/api/wellness/ingest`, token], 'this server\'s receive path, on the origin the app loaded');
  assert.equal(document.body.innerHTML.includes(token), false, 'the token goes to the app, not the page');
  shows(container, ui('Connected. This phone sends the last 30 days now, then new records whenever the app opens.'));
  shows(card(), ui('This phone sends its records here.'));
  shows(card(), ui('{n} kinds of data are not allowed yet.', { n: 1 }));
  assert.equal(card().querySelectorAll('button').length, 2, 'two buttons, nothing more');

  click(button(card(), ui('Send now')));
  await settle();
  shows(container, ui('Sent {w} workouts, {s} nights and {m} measurements.', { w: 2, s: 1, m: 40 }));
  click(button(card(), ui('Permissions')));
  await settle();
  assert.ok(fake.sent.some(m => m.type === 'health.settings'), 'opens the Health Connect permissions');

  click(button(container.querySelector('[data-testid="wl-connection-health_connect"]'), ui('Settings')));
  click(button(sheet(), ui('Disconnect, keep records')));
  await settle();
  assert.deepEqual(calls.find(c => c[0] === 'disconnect'), ['disconnect', 'account-1', mine.id, false]);
  assert.ok(fake.sent.some(m => m.type === 'health.disconnect'), 'the phone that was sending forgets the token too');
});

test('Health Connect: an older app asks for an update, and an app refusal is worded', async t => {
  await t.test('older app', async t => {
    const { container } = await render(t, { entry: '/wellness/apps', port: fakePhone({}, { 'health.status': { ok: false, error: 'unknown_type' } }).port });
    const card = container.querySelector('[data-testid="wl-route-health_connect"]');
    shows(card, ui('Update the AWB Android app to connect.'));
    assert.equal(buttons(card, ui('Connect')).length, 0);
  });
  await t.test('refused address', async t => {
    const fake = fakePhone({}, { 'health.connect': { ok: false, error: 'invalid_url' } });
    const { container } = await render(t, {
      entry: '/wellness/apps', port: fake.port,
      stubs: { createReceiver: async () => ({ connection: { ...phone, device_id: 'install-1', status: 'pending' }, ingest_token: 'awbh_synthetic-refused-000000000000000000000000' }) },
    });
    click(button(container.querySelector('[data-testid="wl-route-health_connect"]'), ui('Connect')));
    await settle();
    shows(container.querySelector('[data-testid="wl-route-health_connect"]'), ui('The app sends only to an https address. Open AWB through its https address and try again.'));
    assert.equal(document.body.innerHTML.includes('awbh_'), false);
  });
});

// ─── Trends & workouts ────────────────────────────────────────────────────

test('trends: one filter row, charts only for metrics with records, and a note for the rest', async t => {
  const { container, calls } = await render(t, { entry: '/wellness/trends?range=7' });
  assert.deepEqual(calls.find(c => c[0] === 'trends'), ['trends', 'account-1', addDays(TODAY, -6), TODAY]);
  assert.equal(container.querySelectorAll('.wl-filter-row').length, 1);
  const charts = [...container.querySelectorAll('[data-testid^="wl-trend-"]')].map(chart => chart.getAttribute('data-testid'));
  assert.deepEqual(charts, ['wl-trend-steps', 'wl-trend-sleep', 'wl-trend-active', 'wl-trend-resting_hr']);
  shows(container.querySelector('.wl-footnote'), ui('No records in this period: {list}', { list: [ui('Workout time per day'), ui('HRV'), ui('Weight')].join(', ') }));
  assert.ok(container.querySelector('[data-testid="wl-trend-resting_hr"] polyline.wl-line'), 'measurements are a line');
  assert.equal(container.querySelectorAll('[data-testid="wl-trend-resting_hr"] circle.wl-dot').length, 2, 'a sparse line marks each value');
  assert.equal(container.querySelectorAll('[data-testid="wl-trend-steps"] path.wl-mark').length, 2, 'daily totals are columns');
  const axisUnits = chart => [...container.querySelectorAll(`[data-testid="wl-trend-${chart}"] text.wl-axis`)].map(label => label.textContent);
  assert.ok(axisUnits('resting_hr').includes('bpm') && axisUnits('sleep').includes(ui('hours (axis unit)')), 'the value axis names its unit');
  const units = ['bpm', 'ms', 'kg', ui('hours (axis unit)'), ui('min (axis unit)')];
  assert.equal(axisUnits('steps').some(label => units.includes(label)), false, 'counts need no unit');
  assert.equal(Boolean(container.querySelector('.wl-filter-note')), false, 'daily points need no note');
  click(button(container, ui('{n} days', { n: 30 })));
  await settle();
  assert.deepEqual(calls.filter(c => c[0] === 'trends').pop(), ['trends', 'account-1', addDays(TODAY, -29), TODAY]);
  // A year is drawn by month: each point is the average of that month's days with records, and the page says so.
  click(button(container, ui('1 year')));
  await settle();
  assert.deepEqual(calls.filter(c => c[0] === 'trends').pop(), ['trends', 'account-1', addDays(TODAY, -364), TODAY]);
  shows(container.querySelector('.wl-filter-note'), ui('Each value is the average of the days with records in that month.'));
  const months = new Set([addDays(TODAY, -1), TODAY].map(date => date.slice(0, 7))).size;
  assert.equal(container.querySelectorAll('[data-testid="wl-trend-steps"] path.wl-mark').length, months, 'one column per month');
});

test('long periods become weekly or monthly averages of the days with records', () => {
  const points = [
    { date: '2026-12-07', value: 1000 }, { date: '2026-12-08', value: null }, { date: '2026-12-13', value: 3000 }, { date: '2026-12-14', value: 500 },
  ];
  assert.deepEqual(bucketPoints(points, 'week'), [{ date: '2026-12-07', value: 2000 }, { date: '2026-12-14', value: 500 }], 'a missing day is not a zero');
  assert.deepEqual(bucketPoints([{ date: '2026-11-30', value: 1 }, { date: '2026-12-01', value: null }, { date: '2026-12-31', value: 4 }], 'month'),
    [{ date: '2026-11-01', value: 1 }, { date: '2026-12-01', value: 4 }]);
  assert.deepEqual(bucketPoints([{ date: '2026-12-01', value: null }], 'month'), [{ date: '2026-12-01', value: null }], 'a month without records stays empty');
  assert.deepEqual(bucketPoints(points, 'day'), points);
  assert.equal(bucketStart('2026-12-13', 'week'), '2026-12-07', 'weeks start on Monday');
  assert.equal(bucketStart('2027-01-01', 'week'), '2026-12-28');
  assert.equal(bucketStart('2026-12-13', 'month'), '2026-12-01');
});

test('the workout list filters by activity and links to each workout', async t => {
  const { container, calls } = await render(t, { entry: '/wellness/workouts?type=run' });
  assert.deepEqual(calls.find(c => c[0] === 'workouts'), ['workouts', 'account-1', { type: 'run', limit: 30 }]);
  assert.equal(container.querySelector('select').value, 'run');
  assert.equal(container.querySelectorAll('.wl-workout-row').length, 1);
  assert.equal(container.querySelector('.wl-workout-apps').textContent, 'Garmin Connect', 'a merged workout names its app once');
});

test('a workout shows its facts, the merged sources and a map-free route outline', async t => {
  const { container } = await render(t, { entry: '/wellness/workouts/w1' });
  shows(container, 'Morning Run');
  shows(container, '5.01 km');
  shows(container, '5:50 /km');
  shows(container, ui('{n} records of this workout were merged into one.', { n: 2 }));
  assert.equal(container.querySelectorAll('.wl-source-list li').length, 2);
  shows(container.querySelector('.wl-source-list'), ui('through {route}', { route: 'Health Connect' }));
  assert.equal(text(container.querySelector('.wl-source-list')).includes(ui('through {route}', { route: 'Garmin Connect' })), false, 'a direct connection does not repeat its name');
  assert.ok(container.querySelector('.wl-route path.wl-route-line'), 'the route shape is drawn');
  assert.equal(Boolean(container.querySelector('.wl-route img, .wl-route iframe, img[src*="tile"]')), false, 'no map tiles');
});
