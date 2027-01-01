// 자동 실행 화면과 프로젝트의 자동 실행 탭(docs/auto-runs.md) — 누른 것이 그대로 서버에 가고, 누르지 않은 것은 가지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, click, typeInto, keydown, React, act } from './helpers/jsdom.mjs';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { api } from '../src/api.ts';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ConfirmProvider } from '../src/contexts/ConfirmContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import AutoRunsPage from '../src/auto-runs/AutoRunsPage.tsx';
import { autoRunsApi } from '../src/auto-runs/api.ts';
import { usePolled } from '../src/auto-runs/usePolled.ts';
import ProjectDetailPanel from '../src/components/projects/ProjectDetailPanel.tsx';

const h = React.createElement;
const flush = async () => { for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const hours = (n) => new Date(Date.now() + n * 3_600_000).toISOString();

const SETTINGS = { paused: false, paused_at: null, min_interval_hours: 72, min_free_gb: 30, max_per_host: null, digest_hour: 9, digest_timezone: 'Asia/Seoul' };
const agent = (over = {}) => ({
  id: 'a1', name: 'Night', host_id: 'h1', host_name: 'box', host_online: true, cli: 'claude', model: 'opus', effort: 'high', credential_id: 'c1', credential_name: 'Team login',
  max_concurrent: 2, enabled: true, active: 0, waiting: 0, rest: null, ...over,
});
const run = (over = {}) => ({
  id: 'r1', project_id: 'p1', project_name: 'Notes', agent_id: 'a1', agent_name: 'Night', host_id: 'h1', host_name: 'box', cli: 'claude', model: 'opus', kind: 'both', trigger: 'schedule', status: 'done', outcome: 'committed',
  summary: 'Faster search.', decisions: [], proposals: [], error_code: null, error: null, session_path: '/sessions/h1/claude/s1', resume_at: null, stopping: false,
  created_at: hours(-3), started_at: hours(-3), finished_at: hours(-2), ...over,
});
const project = (over = {}) => ({
  project_id: 'p1', name: 'Notes', auto_improve: false, auto_qa: false, min_interval_hours: 72, own_interval_hours: null, last_commit: null, last_run: null, running: null, skip: null, checked_at: null, manual: null, ...over,
});
const row = (over = {}) => ({
  id: 'p1', account_id: 'acc', name: 'Notes', description: '', repo_url: 'https://example.com/notes.git', default_branch: 'main', credential_id: null, clone_policy: null, use_pr: false,
  completion_default: 'commit', auto_improve: false, auto_qa: false, auto_min_interval_hours: null, instructions: '', default_assignee: null, host_folders: [], created_at: hours(-90), updated_at: hours(-90), ...over,
});

/** 화면이 부르는 서버를 대신한다. 부른 것을 차례로 적고, 저장하면 다음에 읽을 때 그 값이 보인다. */
async function open(t, { overview = {}, permissions = ['agent_sessions.use'], entry = '/auto-runs', width = 1280, stubs = {}, element = h(AutoRunsPage) } = {}) {
  const dom = setupDom({ width, url: `http://localhost${entry}` });
  globalThis.localStorage = dom.window.localStorage;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  localStorage.setItem('auth_token', 'test-token');
  const state = { settings: { ...SETTINGS }, checking: false, agents: [], projects: [], runs: [], ...overview };
  const calls = [];
  const originals = [];
  const replace = (target, stub) => {
    for (const [key, fn] of Object.entries(stub)) {
      originals.push([target, key, target[key]]);
      target[key] = async (...args) => { calls.push([key, ...args]); return fn(...args); };
    }
  };
  const view = () => structuredClone(state);
  replace(api, {
    getMe: async () => ({ id: 'u1', name: 'Tester', status: 'active', resolved_permissions: permissions, accounts: [{ id: 'acc', name: 'Own', slug: null, relations: ['owner'] }] }),
    listTemplateHosts: async () => [{ id: 'h1', name: 'box', clis: ['claude', 'opencode', 'codex'] }, { id: 'h2', name: 'old', clis: ['opencode'] }, { id: 'h3', name: 'off' }],
    listAgentTemplates: async () => [],
    getHostCliSettings: async () => ({ candidates: [{ id: 'c1', name: 'Team login', provider: 'claude_oauth_token' }, { id: 'c2', name: 'Codex login', provider: 'codex_auth' }], credential: { id: 'c9', name: 'Pinned login' } }),
    updateProject: async (id, patch) => {
      Object.assign(state.projects.find((item) => item.project_id === id) ?? {}, patch);
      return row({ id, ...patch });
    },
    ...stubs.api,
  });
  replace(autoRunsApi, {
    overview: async () => view(),
    project: async () => { const { settings, agents, projects, runs } = view(); return { settings, agents: agents.filter((item) => item.enabled).length, project: projects[0], runs }; },
    saveSettings: async (patch) => { Object.assign(state.settings, patch); return view(); },
    stopAll: async () => { state.settings.paused = true; return { runs: [] }; },
    check: async () => ({ checking: true }),
    createAgent: async (input) => { state.agents.push(agent(input)); return state.agents.at(-1); },
    updateAgent: async (id, input) => Object.assign(state.agents.find((item) => item.id === id), input),
    deleteAgent: async (id) => { state.agents = state.agents.filter((item) => item.id !== id); return { ok: true }; },
    wakeAgent: async (id) => Object.assign(state.agents.find((item) => item.id === id), { rest: null }),
    stopRun: async () => run(),
    runNow: async () => ({ checking: false, run_id: null, skip: null, error: null, at: hours(0) }),
    history: async () => ({ runs: [], next_before: null }),
    ...stubs.auto,
  });
  const mounted = mount(h(MemoryRouter, { initialEntries: [entry] }, h(ToastProvider, null, h(ConfirmProvider, null, h(AuthProvider, null, h(Routes, null, h(Route, { path: '*', element })))))));
  t.after(() => { mounted.unmount(); for (const [target, key, fn] of originals) target[key] = fn; dom.cleanup(); });
  await flush();
  const all = (selector) => [...document.querySelectorAll(selector)];
  const named = (selector, name) => all(selector).filter((item) => (item.getAttribute('aria-label') ?? item.textContent).trim() === name);
  return {
    state, calls, all,
    text: () => document.body.textContent,
    has: (selector, name) => named(selector, name).length > 0,
    find: (selector, name) => { const [first] = named(selector, name); assert.ok(first, `no ${selector} named "${name}"`); return first; },
    press: async (name, selector = 'button') => { const [first] = named(selector, name).reverse(); assert.ok(first, `no ${selector} named "${name}"`); assert.equal(first.disabled ?? false, false, `"${name}" is locked`); click(first); await flush(); },
    /** 읽기를 뺀, 바꾸는 요청만. */
    writes: () => calls.filter(([name]) => ['updateProject', 'saveSettings', 'stopAll', 'check', 'createAgent', 'updateAgent', 'deleteAgent', 'wakeAgent', 'stopRun', 'runNow'].includes(name)),
    leave: async (input) => { act(() => { input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); }); await flush(); },
  };
}

test('a first visit shows what is missing and turns nothing on', async (t) => {
  const page = await open(t, { overview: { projects: [project()] } });
  assert.match(page.text(), /No agent yet\. Choose the host, CLI and login that will do the work\./);
  assert.match(page.text(), /No project is turned on yet\./);
  assert.equal(page.find('button', 'Check now').disabled, true, 'nothing to check');
  assert.deepEqual(page.writes(), []);
});

test('without the session permission the page asks the server for nothing', async (t) => {
  const page = await open(t, { permissions: [] });
  assert.equal(page.calls.some(([name]) => name === 'overview'), false);
  assert.equal(page.has('button', 'Stop all'), false);
});

test('projects are turned on one switch at a time, and the list does not move under the finger', async (t) => {
  const page = await open(t, { overview: { projects: [project({ project_id: 'p2', name: 'Zebra' }), project()] } });
  await page.press('Choose projects');
  const names = () => page.all('[data-testid="auto-picker"] li > span').map((item) => item.textContent);
  assert.deepEqual(names(), ['Notes', 'Zebra']);
  await page.press('Zebra: QA', 'input');
  assert.deepEqual(page.writes(), [['updateProject', 'p2', { auto_qa: true }]]);
  assert.equal(page.find('input', 'Zebra: QA').checked, true);
  assert.equal(page.find('input', 'Zebra: Improvement').checked, false, 'the other option stays as it was');
  assert.deepEqual(names(), ['Notes', 'Zebra']);
  assert.match(page.all('[data-testid="auto-project"]').map((item) => item.textContent).join(), /^ZebraAuto QA/);
});

test('a switch the server refuses goes back, and the reason is shown', async (t) => {
  const page = await open(t, { overview: { projects: [project()] }, stubs: { api: { updateProject: async () => { throw new Error('Not allowed here'); } } } });
  await page.press('Choose projects');
  await page.press('Notes: Improvement', 'input');
  assert.equal(page.find('input', 'Notes: Improvement').checked, false);
  assert.match(page.text(), /Not allowed here/);
});

test('an enabled project shows its last commit, last run, the session, and why it waits', async (t) => {
  const page = await open(t, { overview: { agents: [agent()], projects: [
    project({ auto_improve: true, own_interval_hours: 168, last_commit: { at: hours(-50), sha: 'abcdef1234', branch: 'main', host: 'box', exact: true }, last_run: run(), skip: { code: 'dirty', host: 'box', count: 2, files: ['a.txt', 'b.txt'] } }),
  ] } });
  const text = page.all('[data-testid="auto-project"]')[0].textContent;
  assert.match(text, /NotesAuto improvement · every 7 days/);
  assert.match(text, /Uncommitted changes on box: 2a\.txt, b\.txt/);
  assert.match(text, /2d agoNot pushed · box/);
  assert.match(text, /Committed2h agoOpen session/);
  assert.equal(page.find('[data-testid="auto-project"] a', 'Open session').getAttribute('href'), '/sessions/h1/claude/s1');
  assert.equal(page.find('[data-testid="auto-project"] a', 'Notes').getAttribute('href'), '/projects?project=p1&tab=auto');
});

test('stopping everything asks about the runs that are working; with none it just stops', async (t) => {
  const idle = await open(t, { overview: { agents: [agent()], projects: [project({ auto_improve: true })] } });
  await idle.press('Stop all');
  assert.deepEqual(idle.writes(), [['saveSettings', { paused: true }]]);
  assert.match(idle.text(), /All auto runs are stopped\./);
  await idle.press('Start again');
  assert.deepEqual(idle.writes().at(-1), ['saveSettings', { paused: false }]);
  assert.equal(idle.has('button', 'Stop all'), true);
});

for (const [choice, sent] of [['Let them finish', ['saveSettings', { paused: true }]], ['Stop now', ['stopAll']], ['Cancel', null]]) {
  test(`stopping everything while one works: ${choice}`, async (t) => {
    const page = await open(t, { overview: { agents: [agent({ active: 1 })], projects: [project({ auto_improve: true, running: run({ status: 'running', outcome: null, finished_at: null }) })] } });
    await page.press('Stop all');
    assert.deepEqual(page.writes(), [], 'nothing is stopped before the choice');
    assert.match(page.text(), /Nothing new starts\. Working now: Notes/);
    await page.press(choice);
    assert.deepEqual(page.writes(), sent ? [sent] : []);
  });
}

test('one run is stopped from its project', async (t) => {
  const page = await open(t, { overview: { agents: [agent({ active: 1 })], projects: [project({ auto_improve: true, running: run({ id: 'r7', status: 'running', outcome: null, finished_at: null }) })] } });
  await page.press('Stop');
  assert.deepEqual(page.writes(), [['stopRun', 'r7']]);
});

test('a new agent: only CLIs that work without asking, the logins of that CLI, and what was chosen is sent', async (t) => {
  const page = await open(t, {});
  await page.press('Add agent');
  const options = (label) => [...page.find('select', label).options].map((item) => item.textContent);
  const choose = async (select, value) => { act(() => { select.value = value; select.dispatchEvent(new window.Event('change', { bubbles: true })); }); await flush(); };
  const host = page.all('[role="dialog"] select').find((item) => item.id.endsWith('-host'));
  assert.deepEqual([...host.options].map((item) => item.textContent), ['Select…', 'box', 'off'], 'a host with no such CLI is not offered');
  await choose(host, 'h1');
  assert.deepEqual(options('CLI').slice(1), ['Claude Code', 'Codex']);
  assert.equal(page.find('select', 'CLI').value, 'claude');
  assert.deepEqual(options('Login'), ['As set on the host (Pinned login)', 'Team login'], 'the Codex login does not fit Claude');
  await choose(page.find('select', 'Login'), 'c1');
  typeInto(page.find('input', 'Projects at once'), '9');
  assert.equal(page.find('button', 'Add').disabled, true, 'at most 8');
  typeInto(page.find('input', 'Projects at once'), '2');
  typeInto(page.find('input', 'Name'), ' Night shift ');
  await page.press('Add');
  assert.deepEqual(page.writes(), [['createAgent', { name: 'Night shift', host_id: 'h1', cli: 'claude', model: '', effort: '', credential: 'c1', max_concurrent: 2 }]]);
  assert.equal(page.all('[role="dialog"]').length, 0);
  assert.match(page.all('[data-testid="auto-agent"]')[0].textContent, /Night shift/);
});

test('changing the CLI of an agent drops the login that belonged to the old one', async (t) => {
  const page = await open(t, { overview: { agents: [agent()] } });
  await page.press('Edit');
  assert.equal(page.find('select', 'Login').value, 'c1');
  const cli = page.find('select', 'CLI');
  act(() => { cli.value = 'codex'; cli.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await flush();
  assert.equal(page.find('select', 'Login').value, '');
});

test('editing sends only what changed, and an error keeps the dialog and what was typed', async (t) => {
  let refuse = true;
  const page = await open(t, { overview: { agents: [agent()] }, stubs: { auto: { updateAgent: async () => {
    if (refuse) throw Object.assign(new Error('server words'), { code: 'agent_name_taken' });
    return agent();
  } } } });
  await page.press('Edit');
  typeInto(page.find('input', 'Name'), 'Day');
  await page.press('Save');
  assert.match(page.text(), /Another agent already has this name\./);
  assert.equal(page.find('input', 'Name').value, 'Day');
  refuse = false;
  await page.press('Save');
  assert.deepEqual(page.writes(), Array(2).fill(['updateAgent', 'a1', { name: 'Day' }]));
  assert.equal(page.all('[role="dialog"]').length, 0);
});

test('an agent is deleted only after a yes; a resting one can be used again; the switch turns it off', async (t) => {
  const page = await open(t, { overview: { agents: [agent({ rest: { until: hours(5), code: 'limit', reason: 'resets at 9:00' } })] } });
  assert.match(page.text(), /Resting until .*: usage limitresets at 9:00/);
  await page.press('Use it again now');
  await page.press('Night', 'input');
  await page.press('Edit');
  await page.press('Delete');
  await page.press('Cancel');
  assert.deepEqual(page.writes(), [['wakeAgent', 'a1'], ['updateAgent', 'a1', { enabled: false }]]);
  await page.press('Edit');
  await page.press('Delete');
  await page.press('Delete');
  assert.deepEqual(page.writes().at(-1), ['deleteAgent', 'a1']);
});

test('common settings are saved on leaving the field; a value that cannot be used is not sent', async (t) => {
  const page = await open(t, {});
  const days = document.getElementById('auto-days');
  const disk = document.getElementById('auto-disk');
  assert.equal(days.value, '3');
  typeInto(days, 'soon');
  await page.leave(days);
  assert.match(page.text(), /Enter a number of days up to 365\./);
  assert.deepEqual(page.writes(), []);
  typeInto(days, '0.5');
  await page.leave(days);
  typeInto(disk, '12.5');
  await page.leave(disk);
  assert.match(page.text(), /Enter a whole number from 0 to 10000\./);
  keydown('Escape', { target: disk });
  assert.equal(disk.value, '30', 'Escape puts the saved value back');
  await page.leave(disk);
  const hour = document.getElementById('auto-report');
  act(() => { hour.value = '21'; hour.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await flush();
  assert.deepEqual(page.writes(), [['saveSettings', { min_interval_hours: 12 }], ['saveSettings', { digest_hour: 21 }]]);
});

test('the limit per host: an empty field is no limit, and emptying it takes the limit away', async (t) => {
  const page = await open(t, {});
  const limit = document.getElementById('auto-per-host');
  assert.deepEqual([limit.value, limit.placeholder], ['', 'No limit']);
  await page.leave(limit);
  typeInto(limit, ' ');
  await page.leave(limit);
  assert.deepEqual(page.writes(), [], 'an empty field left empty saves nothing');
  for (const wrong of ['0', '33', '1.5', 'one']) {
    typeInto(limit, wrong);
    await page.leave(limit);
    assert.equal(limit.getAttribute('aria-invalid'), 'true', wrong);
  }
  assert.match(page.text(), /Enter a whole number from 1 to 32\./);
  assert.deepEqual(page.writes(), []);
  typeInto(limit, '1');
  await page.leave(limit);
  assert.equal(limit.value, '1');
  assert.doesNotMatch(page.text(), /Enter a whole number from 1 to 32\./);
  typeInto(limit, '');
  await page.leave(limit);
  assert.equal(limit.value, '');
  assert.deepEqual(page.writes(), [['saveSettings', { max_per_host: 1 }], ['saveSettings', { max_per_host: null }]]);
});

test('several agents: the rows say who works, who did the last run, and what the others wait for', async (t) => {
  const night = agent({ active: 1, max_concurrent: 1 });
  const day = agent({ id: 'a2', name: 'Day', cli: 'codex', model: 'astra', max_concurrent: 1 });
  const projects = [
    project({ auto_improve: true, running: run({ status: 'running', outcome: null, finished_at: null }), last_run: run({ id: 'r0', agent_id: 'a2', agent_name: 'Day' }) }),
    project({ project_id: 'p2', name: 'Zebra', auto_improve: true, skip: { code: 'host_full', host: 'box', count: 1 } }),
  ];
  const rows = (page) => page.all('[data-testid="auto-project"]').map((item) => item.textContent);
  const both = await open(t, { overview: { agents: [night, day], projects, settings: { ...SETTINGS, max_per_host: 1 } } });
  assert.match(rows(both)[0], /RunningOpen sessionStopNightLast commit.*Last run✓Committed2h agoOpen sessionDay$/);
  assert.match(rows(both)[1], /Waiting for another run on box to finish/);
  const alone = await open(t, { overview: { agents: [night], projects } });
  assert.doesNotMatch(rows(alone)[0], /Night|Day/, 'with one agent the name says nothing new');
});

test('the "?" beside the agents tells how they take turns', async (t) => {
  const page = await open(t, { overview: { agents: [agent()] } });
  const shown = () => document.getElementById('auto-agents-help')?.textContent ?? '';
  assert.equal(shown(), '');
  await page.press('About Agents');
  assert.match(shown(), /take turns.*a different one than last time/);
  assert.equal(page.find('button', 'About Agents').getAttribute('aria-expanded'), 'true');
  await page.press('About Agents');
  assert.equal(shown(), '');
});

test('past runs: what a person must decide is announced on the closed row, and more are loaded on request', async (t) => {
  const first = Array.from({ length: 20 }, (_, i) => run({ id: `r${i}`, created_at: hours(-i - 1), ...(i ? {} : { decisions: ['Drop the old format?'], proposals: ['A dark theme'], summary: 'Line one\nLine two' }) }));
  const page = await open(t, { overview: { runs: first }, stubs: { auto: { history: async () => ({ runs: [first[19], run({ id: 'older', summary: 'The oldest one.' })], next_before: null }) } } });
  const rows = () => page.all('[data-testid="auto-run"]');
  assert.equal(rows().length, 20);
  const notes = rows()[0].querySelector('.ar-run-notes');
  assert.equal(notes.hidden, true);
  await page.press('For you to decide: 1 · Proposals: 1');
  assert.equal(notes.hidden, false);
  assert.match(notes.textContent, /Drop the old format\?.*A dark theme/);
  await page.press('Show more');
  assert.deepEqual(page.calls.filter(([name]) => name === 'history'), [['history', { limit: 20, before: first[19].created_at }]]);
  assert.equal(rows().length, 21, 'a run that came twice is shown once');
  assert.equal(page.has('button', 'Show more'), false);
});

const panel = (over = {}, saved = []) => h(ProjectDetailPanel, {
  project: row(over), accountId: 'acc', credentials: [], hosts: [], hostsLoading: false, onSaved: (next) => saved.push(next), onDelete() {}, onCancelNew() {}, showToast() {},
});

test('the project tab: both options, the interval and "run now" go to this project', async (t) => {
  const saved = [];
  const page = await open(t, { entry: '/projects?project=p1&tab=auto', overview: { agents: [agent()], projects: [project()] }, element: panel({}, saved), stubs: { auto: { runNow: async () => ({}) } } });
  click(document.getElementById('project-auto-improve'));
  await flush();
  click(document.getElementById('project-auto-qa'));
  await flush();
  const days = document.getElementById('project-auto-days');
  assert.equal(days.placeholder, '3', 'empty means the common interval');
  typeInto(days, '2');
  await page.leave(days);
  assert.deepEqual(page.writes(), [['updateProject', 'p1', { auto_improve: true }], ['updateProject', 'p1', { auto_qa: true }], ['updateProject', 'p1', { auto_min_interval_hours: 48 }]]);
  assert.equal(saved.length, 3, 'the project list hears about each change');
  await page.press('QA and improvement');
  assert.deepEqual(page.writes().at(-1), ['runNow', 'p1', 'both']);
});

test('the project tab: emptying the interval goes back to the common one', async (t) => {
  const page = await open(t, { entry: '/projects?project=p1&tab=auto', overview: { agents: [agent()], projects: [project({ own_interval_hours: 168 })] }, element: panel({ auto_min_interval_hours: 168 }) });
  const days = document.getElementById('project-auto-days');
  assert.equal(days.value, '7');
  await page.leave(days);
  typeInto(days, '7.0');
  await page.leave(days);
  assert.deepEqual(page.writes(), [], 'leaving it unchanged saves nothing');
  typeInto(days, '');
  await page.leave(days);
  assert.deepEqual(page.writes(), [['updateProject', 'p1', { auto_min_interval_hours: null }]]);
});

test('the project tab: "run now" says why it did not start, and is closed while there is nobody to do it', async (t) => {
  const page = await open(t, { entry: '/projects?project=p1&tab=auto', element: panel(), overview: { agents: [agent()], projects: [project({ manual: { checking: false, run_id: null, skip: { code: 'host_silent', host: 'box' }, error: null, at: hours(0) } })] } });
  assert.match(page.text(), /Not started: box does not answer, so work may be running there/);
});

test('the project tab: without an agent "run now" is closed and the way to add one is shown', async (t) => {
  const page = await open(t, { entry: '/projects?project=p1&tab=auto', element: panel(), overview: { projects: [project()] } });
  assert.equal(page.find('button', 'QA').disabled, true);
  assert.equal(page.find('a', 'Add agent').getAttribute('href'), '/auto-runs');
});

test('the project tab is offered only to someone who may use sessions', async (t) => {
  const page = await open(t, { entry: '/projects?project=p1&tab=auto', permissions: [], element: panel(), overview: { projects: [project()] } });
  assert.equal(page.has('[role="tab"]', 'Auto runs'), false);
  assert.equal(page.calls.some(([name]) => name === 'project'), false);
});

test('an answer that was read before a change does not undo the change', async (t) => {
  const dom = setupDom();
  const waiting = [];
  let shown;
  const load = () => new Promise((resolve) => { waiting.push(resolve); });
  function Probe() { shown = usePolled(load, () => false); return null; }
  const view = mount(h(Probe));
  t.after(() => { view.unmount(); dom.cleanup(); });
  await act(async () => { waiting[0]('first'); });
  assert.equal(shown.data, 'first');
  act(() => { void shown.reload(); });
  act(() => { shown.put('changed'); });
  await act(async () => { waiting[1]('first'); });
  assert.equal(shown.data, 'changed');
  act(() => { void shown.reload(); void shown.reload(); });
  await act(async () => { waiting[3]('newest'); waiting[2]('older'); });
  assert.equal(shown.data, 'newest', 'only the last question counts');
});
