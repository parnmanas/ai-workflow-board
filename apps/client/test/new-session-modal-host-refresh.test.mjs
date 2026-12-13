// NewSessionModal 회귀 테스트 — Runtime Host 목록 갱신이 열려 있는 폼을 되돌리지 않는다.
//
// 증상: 새 세션 모달에서 호스트를 고르고 cwd 를 찾는 도중 갑자기 첫 번째 호스트로 바뀌고
// DirectoryPicker 트리·cwd·제목이 초기화됐다. 원인은 hosts 가 매니저 하트비트마다
// (`agent_instance_update` → useAgentSessionsNav 재조회) 새 배열로 내려오는데, 모달의
// 초기화 effect 가 그 배열을 deps 로 잡고 있어 열려 있는 동안 30초 간격으로 다시 돌던 것.
// jsdom 으로 실제 렌더링해 select/input 값을 단언한다(소스 정규식 아님).
// 실행: node --import tsx --test apps/client/test/new-session-modal-host-refresh.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, click, typeInto, React, act } from './helpers/jsdom.mjs';
import { api } from '../src/api.ts';
import NewSessionModal from '../src/components/sessions/NewSessionModal.tsx';

const flush = async () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

const h = React.createElement;

function host(managerId, name, clis) {
  return { manager_id: managerId, instance_id: `${managerId}-inst`, hostname: name, name, clis, plugin_version: '1', last_seen_at: new Date().toISOString(), cli_settings: {} };
}
// 서버는 이름순으로 정렬해 내려준다 — 첫 호스트는 ragnar.
const fleet = () => [host('m-ragnar', 'ragnar', ['claude', 'codex']), host('m-rolf', 'rolf', ['claude', 'codex'])];

/** controlled <select> 의 값을 네이티브 setter 로 바꾸고 change 를 태운다. */
function change(element, value) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set;
    assert.ok(setter, 'change: 네이티브 value setter 를 찾지 못했습니다.');
    setter.call(element, value);
    element.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
}

const hostSelect = () => document.querySelector('#new-session-host');
const cliSelect = () => document.querySelector('#new-session-cli');
const cwdInput = () => document.querySelector('input[placeholder="/path/to/repo"]');
const titleInput = () => document.querySelector('input[placeholder="Defaults to your first prompt"]');

function render(props) {
  return h(NewSessionModal, { open: true, onClose() {}, onCreated() {}, ...props });
}

test('a refreshed hosts array does not reset the host, CLI, cwd, or title the user already chose', () => {
  const dom = setupDom();
  try {
    const view = mount(render({ hosts: fleet() }));
    assert.equal(hostSelect().value, 'm-ragnar', 'defaults to the first host when the route names none');
    change(hostSelect(), 'm-rolf');
    change(cliSelect(), 'codex');
    typeInto(cwdInput(), '/mnt/data/repositories/game');
    typeInto(titleInput(), 'Balance pass');

    // 하트비트 → hosts 재조회: 내용은 같고 배열 identity 만 다르다 — 예전엔 여기서 폼이 초기화됐다
    view.rerender(render({ hosts: fleet() }));
    view.rerender(render({ hosts: fleet() }));
    assert.equal(hostSelect().value, 'm-rolf', 'host selection survives a hosts refresh');
    assert.equal(cliSelect().value, 'codex', 'CLI selection survives a hosts refresh');
    assert.equal(cwdInput().value, '/mnt/data/repositories/game', 'cwd survives a hosts refresh');
    assert.equal(titleInput().value, 'Balance pass', 'title survives a hosts refresh');
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('hosts arriving after the modal opened fill the defaults once, then leave the choice alone', () => {
  const dom = setupDom();
  try {
    const view = mount(render({ hosts: [] }));
    assert.equal(hostSelect().value, '', 'nothing to pick yet');
    view.rerender(render({ hosts: fleet() }));
    assert.equal(hostSelect().value, 'm-ragnar', 'late hosts fill the default host');
    assert.equal(cliSelect().value, 'claude', 'and its first CLI');
    change(hostSelect(), 'm-rolf');
    view.rerender(render({ hosts: fleet() }));
    assert.equal(hostSelect().value, 'm-rolf', 'a later refresh does not fall back to the first host');
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('a host that drops out of one heartbeat stays selected until it returns', () => {
  const dom = setupDom();
  try {
    const view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
    assert.equal(hostSelect().value, 'm-rolf');
    assert.equal(cliSelect().value, 'codex');
    typeInto(cwdInput(), '/srv/app');
    view.rerender(render({ hosts: [host('m-ragnar', 'ragnar', ['claude'])], initialManagerId: 'm-rolf', initialCli: 'codex' }));
    assert.equal(hostSelect().value, 'm-rolf', 'selection survives a TTL gap');
    assert.equal(cliSelect().value, 'codex');
    assert.equal(cwdInput().value, '/srv/app');
    view.rerender(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
    assert.equal(hostSelect().value, 'm-rolf');
    assert.equal(cliSelect().value, 'codex');
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('closing and reopening re-applies the route defaults (host, CLI, prefilled cwd)', () => {
  const dom = setupDom();
  try {
    const view = mount(render({ hosts: fleet(), initialManagerId: 'm-ragnar', initialCli: 'codex' }));
    change(hostSelect(), 'm-rolf');
    typeInto(titleInput(), 'scratch');
    view.rerender(h(NewSessionModal, { open: false, onClose() {}, onCreated() {}, hosts: fleet(), initialManagerId: 'm-ragnar', initialCli: 'codex' }));
    assert.equal(Boolean(document.querySelector('[role="dialog"]')), false, 'open=false 면 다이얼로그가 사라진다');
    view.rerender(render({ hosts: fleet(), initialManagerId: 'm-ragnar', initialCli: 'codex', initialCwd: '/srv/app' }));
    assert.equal(hostSelect().value, 'm-ragnar', 'reopen starts from the route host again');
    assert.equal(cliSelect().value, 'codex');
    assert.equal(cwdInput().value, '/srv/app', '"+ New" on a cwd group prefills that cwd');
    assert.equal(titleInput().value, '', 'the previous draft title is gone');
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

// ─── 새 세션 모달의 approval 모드 / 모델 선택 ──────────────────────────────────
//
// 선택지는 어댑터가 살아 있어야 알 수 있어 서버가 마지막 목록을 캐시해 준다 — 그래서 세션을 열기
// 전에도 고를 수 있다. 고른 값은 호스트×CLI 에 기억되므로(PUT settings) 이후 열리는 세션마다 다시 걸린다.
const SETTINGS = {
  manager_id: 'm-rolf',
  cli: 'codex',
  supports_credential: true,
  credential: null,
  candidates: [],
  default_config: { mode: 'read-only' },
  known_config_options: [
    { config_id: 'mode', name: 'Mode', category: 'mode', type: 'select', current_value: 'agent', options: [{ value: 'read-only', name: 'Ask for approval' }, { value: 'agent', name: 'Approve for me' }] },
    { config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'gpt-a', options: [{ value: 'gpt-a', name: 'A' }, { value: 'gpt-b', name: 'B' }] },
    { config_id: 'fast_mode', name: 'Fast mode', category: 'model_config', type: 'boolean', current_value: false, options: [] },
  ],
  updated_at: null,
};

function stubSettingsApi(t, { settings = SETTINGS } = {}) {
  const calls = { get: [], put: [], open: [] };
  const original = { models: api.getHostModels, get: api.getHostCliSettings, put: api.setHostCliSettings, open: api.openHostSession };
  api.getHostModels = async (id) => ({ manager_agent_id: id, models: { codex: ['gpt-a', 'gpt-b'] }, labels: {}, available_models_at: new Date().toISOString() });
  api.getHostCliSettings = async (managerId, cli) => { calls.get.push([managerId, cli]); return { ...settings, manager_id: managerId, cli }; };
  api.setHostCliSettings = async (managerId, cli, credentialId, defaultConfig) => { calls.put.push({ managerId, cli, credentialId, defaultConfig }); return settings; };
  api.openHostSession = async (managerId, cli, input) => { calls.open.push({ managerId, cli, input }); return { manager_id: managerId, cli, session_id: 's-new', status: 'ready' }; };
  t.after(() => { api.getHostModels = original.models; api.getHostCliSettings = original.get; api.setHostCliSettings = original.put; api.openHostSession = original.open; });
  return calls;
}

test('the modal offers approval mode and model from the cached options, seeded from what is remembered', async (t) => {
  const dom = setupDom();
  try {
    const calls = stubSettingsApi(t);
    const view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
    await flush();
    assert.deepEqual(calls.get.at(-1), ['m-rolf', 'codex'], 'settings are read for the chosen host and CLI');

    const modeSelect = document.querySelector('select[data-config-id="mode"]');
    const modelSelect = document.querySelector('select[data-config-id="model"]');
    assert.ok(modeSelect, 'approval mode picker is shown');
    assert.ok(modelSelect, 'model picker is shown');
    assert.equal(Boolean(document.querySelector('select[data-config-id="fast_mode"]')), false, 'other settings stay in the session header, not the modal');
    assert.equal(modeSelect.value, 'read-only', 'seeded from the remembered value, not the adapter default');
    assert.equal(modelSelect.value, '', 'nothing remembered for the model → the adapter default');
    assert.deepEqual([...modeSelect.options].map((o) => o.value), ['', 'read-only', 'agent']);
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('creating a session saves chosen defaults only when explicitly selected', async (t) => {
  const dom = setupDom();
  try {
    const calls = stubSettingsApi(t);
    const created = [];
    const view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex', onCreated: (live) => created.push(live) }));
    await flush();
    change(document.querySelector('select[data-config-id="model"]'), 'gpt-b');
    typeInto(cwdInput(), '/srv/app');
    click(document.querySelector('input[type="checkbox"]'));
    click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Start session'));
    await flush();

    assert.equal(calls.put.length, 1, 'the choice is persisted once');
    assert.deepEqual(calls.put[0].defaultConfig, { mode: 'read-only', model: 'gpt-b' }, 'both pickers are sent so the session opens with them');
    assert.equal(calls.open.length, 1);
    assert.equal(calls.open[0].input.cwd, '/srv/app');
    assert.deepEqual(created.map((l) => l.session_id), ['s-new']);
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('a host with no cached options shows no pickers and creates without touching settings', async (t) => {
  const dom = setupDom();
  try {
    const calls = stubSettingsApi(t, { settings: { ...SETTINGS, default_config: {}, known_config_options: [] } });
    const view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
    await flush();
    assert.equal(Boolean(document.querySelector('select[data-config-id]')), false, 'nothing to offer yet — the first session reveals the options');
    typeInto(cwdInput(), '/srv/app');
    click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Start session'));
    await flush();
    assert.equal(calls.put.length, 0, 'no settings write when there is nothing to remember');
    assert.equal(calls.open.length, 1, 'the session still opens');
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('new sessions use model-specific effort dropdowns and persist the ACP config ID', async (t) => {
  const dom = setupDom();
  const settings = { ...SETTINGS, default_config: { model: 'gpt-a', reasoning: 'high' }, known_config_options: [
    ...SETTINGS.known_config_options,
    { config_id: 'reasoning', category: 'thought_level', type: 'select', current_value: 'high', options: [{ value: 'high', name: 'High' }] },
  ] };
  const calls = stubSettingsApi(t, { settings });
  api.getHostModels = async () => ({ models: { codex: ['gpt-a', 'gpt-b'] }, labels: {}, refreshed_at: new Date().toISOString(), efforts: {
    codex: { config_id: 'reasoning', models: { 'gpt-a': ['high'], 'gpt-b': ['low'] }, default_model: 'gpt-a',
      labels: { high: 'High', low: 'Low' }, default_value: null, coverage: 'all_models' },
  } });
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  await flush();
  change(document.querySelector('select[data-config-id="model"]'), 'gpt-b');
  await flush();
  const effort = document.querySelector('select[aria-label="Effort"]');
  assert.equal(effort.value, '');
  assert.deepEqual([...effort.options].map(o => o.value), ['', 'low']);
  change(effort, 'low');
  typeInto(cwdInput(), '/srv/effort-test');
  click([...document.querySelectorAll('button')].find(b => b.textContent === 'Start session'));
  await flush();
  assert.equal(calls.put.length, 0);
  assert.deepEqual(calls.open[0].input.config_overrides, { mode: null, model: 'gpt-b', reasoning: 'low' });
  assert.equal(calls.open.length, 1);
});

test('switching to a model without effort clears remembered effort before starting the session', async (t) => {
  const dom = setupDom();
  const settings = { ...SETTINGS, default_config: { model: 'gpt-a', reasoning: 'high' }, known_config_options: [
    ...SETTINGS.known_config_options,
    { config_id: 'reasoning', category: 'thought_level', type: 'select', current_value: 'high', options: [{ value: 'high', name: 'High' }] },
  ] };
  const calls = stubSettingsApi(t, { settings });
  api.getHostModels = async () => ({ models: { codex: ['gpt-a', 'gpt-b'] }, labels: {}, refreshed_at: new Date().toISOString(), efforts: {
    codex: { config_id: 'reasoning', models: { 'gpt-a': ['high'], 'gpt-b': [] }, default_model: 'gpt-a', labels: {}, default_value: null, coverage: 'all_models' },
  } });
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  await flush();
  change(document.querySelector('select[data-config-id="model"]'), 'gpt-b');
  await flush();
  const effort = document.querySelector('select[aria-label="Effort"]');
  assert.deepEqual([...effort.options].map(o => o.value), ['']);
  typeInto(cwdInput(), '/srv/effort-default');
  click([...document.querySelectorAll('button')].find(b => b.textContent === 'Start session'));
  await flush();
  assert.equal(calls.put.length, 0);
  assert.deepEqual(calls.open[0].input.config_overrides, { mode: null, model: 'gpt-b', reasoning: null });
  assert.equal(calls.open.length, 1);
});

const CREDENTIAL = { id: 'codex-login', name: 'Codex account', provider: 'codex_subscription', scope: 'global' };
const credentialSelect = () => document.querySelector('#new-session-credential');
const startButton = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Start session');
const refreshCredentialsButton = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Refresh credentials');

test('a new host can select a credential without cached config and saves it before opening the session', async (t) => {
  const dom = setupDom();
  const calls = stubSettingsApi(t, { settings: { ...SETTINGS, candidates: [CREDENTIAL], default_config: {}, known_config_options: [] } });
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  await flush();
  assert.equal(credentialSelect().value, '');
  assert.ok(credentialSelect().textContent.includes('Codex account'));
  change(credentialSelect(), CREDENTIAL.id);
  typeInto(cwdInput(), '/srv/fresh-host');
  let saved = false;
  api.setHostCliSettings = async (...args) => { calls.put.push(args); saved = true; return SETTINGS; };
  api.openHostSession = async (...args) => { assert.equal(saved, true); calls.open.push(args); return { session_id: 'new' }; };
  click(startButton());
  await flush();
  assert.deepEqual(calls.put[0], ['m-rolf', 'codex', CREDENTIAL.id, undefined]);
  assert.equal(calls.open.length, 1);
});

test('model changes preserve the credential from current settings when the hosts list is stale', async (t) => {
  const dom = setupDom();
  const calls = stubSettingsApi(t, { settings: { ...SETTINGS, credential_id: CREDENTIAL.id, credential: CREDENTIAL, candidates: [CREDENTIAL] } });
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  await flush();
  assert.equal(credentialSelect().value, CREDENTIAL.id);
  change(document.querySelector('select[data-config-id="model"]'), 'gpt-b');
  typeInto(cwdInput(), '/srv/app');
  click(startButton());
  await flush();
  assert.equal(calls.put.length, 0, 'model overrides do not rewrite the saved credential');
  assert.equal(calls.open[0].input.config_overrides.model, 'gpt-b');
  assert.equal(calls.open.length, 1);
});

test('an empty credential catalog offers setup and can refresh without resetting the session draft', async (t) => {
  const dom = setupDom();
  stubSettingsApi(t);
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  await flush();
  assert.equal(document.querySelector('a[href="/settings/credentials"]').target, '_blank');
  assert.ok(document.body.textContent.includes('On a new host'));
  typeInto(cwdInput(), '/srv/draft');
  typeInto(titleInput(), 'Keep my draft');
  change(document.querySelector('select[data-config-id="model"]'), 'gpt-b');
  api.getHostCliSettings = async () => ({ ...SETTINGS, candidates: [CREDENTIAL] });
  click(refreshCredentialsButton());
  await flush();
  assert.ok(credentialSelect().textContent.includes('Codex account'));
  assert.equal(cwdInput().value, '/srv/draft');
  assert.equal(titleInput().value, 'Keep my draft');
  assert.equal(document.querySelector('select[data-config-id="model"]').value, 'gpt-b');
  change(credentialSelect(), CREDENTIAL.id);
  view.rerender(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  assert.equal(credentialSelect().value, CREDENTIAL.id, 'a heartbeat does not reset the chosen credential');
});

test('an unavailable saved credential blocks creation until the user explicitly selects a login', async (t) => {
  const dom = setupDom();
  const calls = stubSettingsApi(t, { settings: { ...SETTINGS, credential_id: 'deleted-login', default_config: {}, known_config_options: [] } });
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  await flush();
  typeInto(cwdInput(), '/srv/app');
  assert.equal(credentialSelect().value, 'deleted-login');
  assert.equal(startButton().disabled, true);
  change(credentialSelect(), '');
  assert.equal(startButton().disabled, false);
  click(startButton());
  await flush();
  assert.equal(calls.put[0].credentialId, null);
  assert.equal(calls.open.length, 1);
});

test('switching hosts loads their own credential and discards the outgoing selection', async (t) => {
  const dom = setupDom();
  stubSettingsApi(t);
  const other = { ...CREDENTIAL, id: 'other-login', name: 'Other account' };
  api.getHostCliSettings = async (id) => ({ ...SETTINGS, credential_id: id === 'm-rolf' ? CREDENTIAL.id : other.id,
    credential: id === 'm-rolf' ? CREDENTIAL : other, candidates: [CREDENTIAL, other] });
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  await flush();
  assert.equal(credentialSelect().value, CREDENTIAL.id);
  change(hostSelect(), 'm-ragnar');
  await flush();
  assert.equal(credentialSelect().value, other.id);
});

test('settings load errors stay visible and prevent starting until a successful retry', async (t) => {
  const dom = setupDom();
  const calls = stubSettingsApi(t);
  api.getHostCliSettings = async () => { throw new Error('Cannot load credentials'); };
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  await flush();
  assert.equal(startButton().disabled, true);
  assert.ok([...document.querySelectorAll('[role="alert"]')].some((node) => node.textContent.includes('Cannot load credentials')));
  assert.equal(calls.open.length, 0);
  api.getHostCliSettings = async () => SETTINGS;
  click(refreshCredentialsButton());
  await flush();
  assert.equal(startButton().disabled, false);
});

test('a credential save failure leaves the new session unopened', async (t) => {
  const dom = setupDom();
  const calls = stubSettingsApi(t, { settings: { ...SETTINGS, candidates: [CREDENTIAL] } });
  api.setHostCliSettings = async () => { throw new Error('Credential save failed'); };
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  await flush();
  change(credentialSelect(), CREDENTIAL.id);
  typeInto(cwdInput(), '/srv/app');
  click(startButton());
  await flush();
  assert.equal(calls.open.length, 0);
  assert.ok([...document.querySelectorAll('[role="alert"]')].some((node) => node.textContent.includes('Credential save failed')));
});


test('launch options and descriptions are available on a fresh host; overrides do not rewrite defaults', async (t) => {
  const dom = setupDom();
  const launchOptions = [
    { config_id: '__permission_mode', name: 'Permissions', category: 'launch', type: 'select', current_value: '', description: 'Choose permissions.', options: [{ value: 'agent-full-access', name: '--dangerously-bypass-approvals-and-sandbox', description: 'Disable approvals and sandbox restrictions.' }] },
    { config_id: '__git_workflow', name: 'Git workflow', category: 'launch', type: 'select', current_value: 'main', description: 'Choose where to work.', options: [{ value: 'main', name: 'Main', description: 'Work directly on main/master.' }, { value: 'worktree', name: 'Worktree', description: 'Use a managed worktree.' }] },
  ];
  const calls = stubSettingsApi(t, { settings: { ...SETTINGS, known_config_options: [], default_config: { __permission_mode: 'agent-full-access' }, launch_options: launchOptions } });
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-rolf', initialCli: 'codex' }));
  await flush();
  const permissions = document.querySelector('select[data-config-id="__permission_mode"]');
  assert.equal(permissions.value, 'agent-full-access');
  assert.match(document.body.textContent, /Disable approvals and sandbox restrictions/);
  assert.match(document.body.textContent, /Work directly on main/);
  change(permissions, '');
  change(document.querySelector('select[data-config-id="__git_workflow"]'), 'worktree');
  typeInto(cwdInput(), '/srv/app');
  click(startButton());
  await flush();
  assert.equal(calls.put.length, 0);
  assert.deepEqual(calls.open[0].input.config_overrides, { __permission_mode: null, __git_workflow: 'worktree', __mode: null });
});

// ─── 세션 화면의 "New session" — 그 세션과 같은 Host·CLI·폴더·설정 ─────────────────────────────
//
// 증상(2026-12-10): 세션 안에서 New session 을 고르면 마지막으로 기억된 다른 폴더와 Host 기본 설정으로 열려,
// 폴더와 설정을 다시 골라야 했다. 이제 폼은 그 세션의 값으로 채워지고, 서버는 그 세션의 실행 설정에서 시작한다.
const SOURCE_SETTINGS = {
  ...SETTINGS,
  credential_id: CREDENTIAL.id, credential: CREDENTIAL, candidates: [CREDENTIAL, { ...CREDENTIAL, id: 'codex-other', name: 'Other account' }],
  default_config: { __permission_mode: 'agent-full-access', __git_workflow: 'worktree', model: 'gpt-a', reasoning: 'high' },
  known_config_options: [
    ...SETTINGS.known_config_options,
    { config_id: 'reasoning', category: 'thought_level', type: 'select', current_value: 'high', options: [{ value: 'high', name: 'High' }, { value: 'low', name: 'Low' }] },
  ],
  launch_options: [
    { config_id: '__permission_mode', name: 'Permissions', category: 'launch', type: 'select', current_value: '', options: [{ value: 'agent-full-access', name: 'Full access' }] },
    { config_id: '__git_workflow', name: 'Git workflow', category: 'launch', type: 'select', current_value: 'main', options: [{ value: 'main', name: 'Main' }, { value: 'worktree', name: 'Worktree' }] },
  ],
};
// The live adapter runs gpt-b / low: changed in the session after it was opened.
const SOURCE = {
  managerId: 'm-rolf', cli: 'codex', sessionId: 'sess-1', cwd: '/srv/app/.awb/session-wt/0f1e/apps/server',
  liveConfig: [
    { config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'gpt-b', options: [{ value: 'gpt-a', name: 'A' }, { value: 'gpt-b', name: 'B' }] },
    { config_id: 'reasoning', name: 'Reasoning', category: 'thought_level', type: 'select', current_value: 'low', options: [{ value: 'high', name: 'High' }, { value: 'low', name: 'Low' }] },
  ],
};

function stubSourceSession(t) {
  // Host defaults differ from the session on every axis, so a fallback to them would show.
  const calls = stubSettingsApi(t, { settings: { ...SOURCE_SETTINGS, credential_id: null, credential: null, default_config: { model: 'gpt-a' } } });
  const original = api.getHostSessionSettings;
  calls.session = [];
  api.getHostSessionSettings = async (managerId, cli, sessionId) => {
    calls.session.push([managerId, cli, sessionId]);
    return { ...SOURCE_SETTINGS, session_id: sessionId, revision: 'r1', launch_options: SOURCE_SETTINGS.launch_options.filter((o) => o.config_id !== '__git_workflow') };
  };
  api.getHostModels = async () => ({ models: { codex: ['gpt-a', 'gpt-b'] }, labels: {}, refreshed_at: new Date().toISOString(), effort_options: {
    codex: [{ model: 'gpt-a', config_id: 'reasoning', options: [{ value: 'high', label: 'High' }] },
      { model: 'gpt-b', config_id: 'reasoning', options: [{ value: 'high', label: 'High' }, { value: 'low', label: 'Low' }] }],
  } });
  t.after(() => { api.getHostSessionSettings = original; });
  return calls;
}

test('New session inside a session opens on its Host, CLI, folder and settings and starts from that session', async (t) => {
  const dom = setupDom();
  const calls = stubSourceSession(t);
  window.localStorage.setItem('awb.sessions.lastCwd.m-rolf.codex', '/somewhere/else');
  let view;
  t.after(() => { view?.unmount(); window.localStorage.clear(); dom.cleanup(); });
  // The route names another host (the sidebar), the session wins.
  view = mount(render({ hosts: fleet(), initialManagerId: 'm-ragnar', source: SOURCE }));
  await flush();
  assert.equal(hostSelect().value, 'm-rolf');
  assert.equal(cliSelect().value, 'codex');
  assert.equal(cwdInput().value, '/srv/app/apps/server', 'the repository folder, not the other session\'s worktree or the last remembered folder');
  assert.deepEqual(calls.session, [['m-rolf', 'codex', 'sess-1']]);
  assert.equal(credentialSelect().value, CREDENTIAL.id, 'the session\'s login');
  assert.equal(document.querySelector('select[data-config-id="__permission_mode"]').value, 'agent-full-access');
  assert.equal(document.querySelector('select[data-config-id="__git_workflow"]').value, 'worktree');
  assert.equal(document.querySelector('select[data-config-id="model"]').value, 'gpt-b', 'the model the session runs now');
  assert.equal(document.querySelector('select[aria-label="Effort"]').value, 'low');
  click(startButton());
  await flush();
  assert.equal(calls.put.length, 0, 'Host defaults are left alone');
  assert.equal(calls.open.length, 1);
  const { managerId, cli, input } = calls.open[0];
  assert.deepEqual([managerId, cli, input.cwd, input.settings_from], ['m-rolf', 'codex', '/srv/app/apps/server', 'sess-1']);
  assert.equal('credential_id' in input, false, 'the session\'s own login is inherited, not re-sent');
  assert.equal(input.config_overrides.model, 'gpt-b');
  assert.equal(input.config_overrides.reasoning, 'low');
  assert.equal(input.config_overrides.__permission_mode, 'agent-full-access');
  assert.equal(input.config_overrides.__git_workflow, 'worktree');
});

test('a login picked for the copied session goes to that session only; another Host drops the copy', async (t) => {
  const dom = setupDom();
  const calls = stubSourceSession(t);
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(render({ hosts: fleet(), source: SOURCE }));
  await flush();
  change(credentialSelect(), 'codex-other');
  click(startButton());
  await flush();
  assert.equal(calls.put.length, 0, 'the Host default login is unchanged');
  assert.equal(calls.open[0].input.credential_id, 'codex-other');
  assert.equal(calls.open[0].input.settings_from, 'sess-1');

  change(hostSelect(), 'm-ragnar');
  await flush();
  typeInto(cwdInput(), '/srv/other');
  click(startButton());
  await flush();
  assert.equal(calls.open.at(-1).managerId, 'm-ragnar');
  assert.equal(calls.open.at(-1).input.settings_from, undefined, 'a session on another Host starts from that Host\'s defaults');
});

test('session launch folder and inherited values', async () => {
  const { sessionLaunchCwd, inheritedSessionValues } = await import('../src/components/sessions/sessionList.logic.ts');
  assert.equal(sessionLaunchCwd('/srv/app'), '/srv/app');
  assert.equal(sessionLaunchCwd('/srv/app/.awb/session-wt/abc'), '/srv/app');
  assert.equal(sessionLaunchCwd('/srv/app/.awb/session-wt/abc/src'), '/srv/app/src');
  assert.equal(sessionLaunchCwd('C:\\repo\\.awb\\session-wt\\abc\\src'), 'C:\\repo\\src');
  const known = SOURCE_SETTINGS.known_config_options;
  assert.deepEqual(inheritedSessionValues({ model: 'gpt-a', reasoning: 'high', __permission_mode: 'x' }, SOURCE.liveConfig, known),
    { model: 'gpt-b', effort: 'low', config: { model: 'gpt-b', reasoning: 'low', __permission_mode: 'x' } });
  assert.deepEqual(inheritedSessionValues({ model: 'gpt-a' }, [], known), { model: 'gpt-a', effort: null, config: { model: 'gpt-a' } },
    'without a live process the stored launch settings are used');
});
