// Effort 피커 회귀 테스트 — "Effort 가 CLI 기본값 하나만 나온다"(2026-12-14) 가 어느 화면에서도 돌아오지 않게.
//
// 원인: 화면은 호스트가 probe 한 모델(기본 모델) 하나의 effort 만 알았고, 다른 모델·"CLI 기본값" 에는 빈 목록을 냈다.
// 지금은 호스트 스냅샷의 `efforts`(모델마다의 단계)를 EffortSelect 하나가 모든 화면에 그린다.
//   1) 에이전트 설정 화면은 모두 공유 필드(RuntimeSelectionFields 계열)를 거치고, Effort 를 그리는 곳은 EffortSelect 뿐이다.
//   2) 대표 화면을 jsdom 으로 실제 렌더링해 모델마다 그 모델의 단계가 다 나오는지 본다.
// 실행: node --import tsx --test apps/client/test/effort-pickers.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { setupDom, mount, click, typeInto, React, act } from './helpers/jsdom.mjs';
import { ui } from './helpers/i18n.mjs';
import { api } from '../src/api.ts';
import { resetHostModelsStore } from '../src/cli/hostModels.ts';
import { reportsApi } from '../src/reports/api.ts';
import RuntimeSelectionFields from '../src/components/runtime/RuntimeSelectionFields.tsx';
import RuntimeSpecEditor from '../src/components/runtime/RuntimeSpecEditor.tsx';
import TeamSlotRuntimeFields, { emptySlotDraft } from '../src/components/orchestration/TeamSlotRuntimeFields.tsx';
import NewSessionModal from '../src/components/sessions/NewSessionModal.tsx';
import { ReportTopicForm } from '../src/reports/ReportTopicForm.tsx';

const h = React.createElement;
const flush = async () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const SRC = new URL('../src/', import.meta.url);

/** What Rolf's adapters report (2026-12-14): claude per model, codex per model, opencode variants. */
const HOST_VIEW = {
  manager_agent_id: 'host-1', manager_name: 'Rolf', is_online: true, instance_id: 'i', refreshed_at: new Date().toISOString(),
  models: { claude: ['default', 'opus', 'haiku'], codex: ['gpt-6', 'gpt-6-mini'], opencode: ['openai/gpt-6'] },
  labels: { claude: { default: 'Default (recommended)', opus: 'Opus' } },
  catalogs: {},
  efforts: {
    claude: { config_id: 'effort', models: { default: ['low', 'medium', 'high', 'xhigh', 'max'], opus: ['low', 'medium', 'high', 'xhigh', 'max'], haiku: [] },
      default_model: 'default', labels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Xhigh', max: 'Max', default: 'Default' }, default_value: 'default', coverage: 'all_models' },
    codex: { config_id: 'reasoning_effort', models: { 'gpt-6': ['low', 'medium', 'high', 'xhigh', 'ultra'], 'gpt-6-mini': ['low', 'medium'] },
      default_model: 'gpt-6', labels: {}, default_value: null, coverage: 'all_models' },
    opencode: { config_id: 'effort', models: { 'openai/gpt-6': ['minimal', 'low', 'medium', 'high'] }, default_model: null, labels: {}, default_value: 'default', coverage: 'all_models' },
  },
};
const HOSTS = [{ id: 'host-1', name: 'Rolf', clis: ['claude', 'codex', 'opencode'] }];

const effortSelect = () => document.querySelector('select[aria-label="Effort"]');
const effortValues = () => [...effortSelect().options].map((o) => o.value);
function change(element, value) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set;
    setter.call(element, value);
    element.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
}

function stubHost(t) {
  resetHostModelsStore();
  t.mock.method(api, 'getHostModels', async () => structuredClone(HOST_VIEW));
  t.mock.method(api, 'refreshHostModels', async () => structuredClone(HOST_VIEW));
  t.mock.method(api, 'listAgentTemplates', async () => []);
}

/** The login/backend fields read the host's CLI settings. */
function stubCliSettings(t) {
  t.mock.method(api, 'getHostCliSettings', async (managerId, cli) => ({
    manager_id: managerId, cli, supports_credential: false, credential: null, candidates: [], supports_backend: false, backend: null,
    backend_candidates: [], default_config: {}, launch_options: [], known_config_options: [], updated_at: null,
  }));
}

// ─── 1. 모든 에이전트 설정 화면이 같은 컴포넌트를 쓴다 ─────────────────────────

function sources(dir = SRC, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) sources(url, out);
    else if (/\.tsx?$/.test(entry.name)) out.push({ path: url.pathname.slice(SRC.pathname.length), text: readFileSync(url, 'utf8') });
  }
  return out;
}

test('every agent settings screen picks effort through the shared fields, and only EffortSelect draws the picker', () => {
  const files = sources();
  const shared = /<(RuntimeSelectionFields|RuntimeSpecEditor|DeclareRuntimeSection|TeamSlotRuntimeFields|EffortSelect)\b/;
  // 2026-12-14 의 화면 목록 — 새 세션, 세션 정보 복사, Agent 템플릿, 채팅 참여자·설정, 티켓 생성·담당자, 팀·로스터,
  // 보고서 작성자, 자동화, Action, QA(실행·역할), 보안, 마케팅, 프로젝트, 스킬, 비즈니스 실행·메일.
  const screens = [
    'components/sessions/NewSessionModal.tsx', 'components/runtime/AgentTemplatesPanel.tsx',
    'components/chat/ChatAgentSettingsModal.tsx', 'components/chat/ParticipantPicker.tsx',
    'components/CreateTicketForm.tsx', 'components/ticketPanel/AssigneeSection.tsx',
    'components/orchestration/OrchestrationTeamsPage.tsx', 'components/orchestration/OrchestrationPage.tsx',
    'reports/ReportTopicForm.tsx', 'components/AutomationSchedulesEditor.tsx', 'components/admin/ActionManager.tsx',
    'components/admin/QaManager.tsx', 'components/admin/QaRolesEditor.tsx', 'components/admin/SecurityManager.tsx',
    'components/marketing/MarketingCampaignForm.tsx', 'components/projects/ProjectForm.tsx', 'components/admin/SkillsPage.tsx',
    'components/business/BusinessWorkExecution.tsx', 'components/business/BusinessMailConnectionForm.tsx',
  ];
  for (const screen of screens) {
    const file = files.find((f) => f.path === screen);
    assert.ok(file, `${screen} exists`);
    assert.match(file.text, shared, `${screen} renders the shared agent settings fields`);
  }
  const drawers = files.filter((f) => /aria-label=\{translate\('Effort'\)\}/.test(f.text)).map((f) => f.path);
  assert.deepEqual(drawers, ['components/runtime/EffortSelect.tsx'], 'one effort picker for every form');
  assert.equal(files.some((f) => /effort_options|hostEffortReport/.test(f.text)), false, 'the one-model effort report is gone');
});

// ─── 2. 실제 렌더링 ───────────────────────────────────────────────────────

test('shared runtime fields: every level of the chosen model, CLI default first, and the list follows the model', async (t) => {
  const dom = setupDom();
  stubHost(t);
  let latest;
  function Form() {
    const [value, setValue] = React.useState({ host_id: 'host-1', cli: 'claude', model: null, effort: null, runtime_config: { strategy: 'single', permission_mode: 'approve' } });
    latest = value;
    return h(RuntimeSelectionFields, { value, onChange: setValue, hosts: HOSTS, showTemplates: false, idPrefix: 'rt' });
  }
  const view = mount(h(Form));
  t.after(() => { view.unmount(); dom.cleanup(); });
  await flush();
  assert.deepEqual(effortValues(), ['', 'low', 'medium', 'high', 'xhigh', 'max'], 'CLI default model → its levels, not only "CLI default"');
  assert.equal(effortSelect().options[0].textContent, ui('CLI 기본값'));
  change(effortSelect(), 'xhigh');
  assert.equal(latest.effort, 'xhigh');
  change(document.querySelector('select[data-config-category="model"]'), 'haiku');
  assert.deepEqual(effortValues(), [''], 'haiku takes no effort');
  assert.equal(latest.effort, null, 'a level haiku lacks falls back to the CLI default');
  assert.equal(document.querySelector('[data-effort-note]').dataset.effortNote, 'model_none');
  change(document.querySelector('select[id="rt-cli"]'), 'codex');
  assert.deepEqual(effortValues(), ['', 'low', 'medium', 'high', 'xhigh', 'ultra'], 'codex default model levels');
  change(document.querySelector('select[data-config-category="model"]'), 'gpt-6-mini');
  assert.deepEqual(effortValues(), ['', 'low', 'medium']);
  change(document.querySelector('select[id="rt-cli"]'), 'opencode');
  assert.deepEqual(effortValues(), [''], 'opencode runs take no launch effort');
  assert.equal(document.querySelector('[data-effort-note]').dataset.effortNote, 'launch_unsupported');
});

test('a saved level the model does not list stays visible and can be kept', async (t) => {
  const dom = setupDom();
  stubHost(t);
  const view = mount(h(RuntimeSelectionFields, {
    value: { host_id: 'host-1', cli: 'codex', model: 'gpt-6-mini', effort: 'ultra', runtime_config: { strategy: 'single', permission_mode: 'approve' } },
    hosts: HOSTS, showTemplates: false, onChange() {},
  }));
  t.after(() => { view.unmount(); dom.cleanup(); });
  await flush();
  assert.equal(effortSelect().value, 'ultra');
  const saved = [...effortSelect().options].find((o) => o.value === 'ultra');
  assert.equal(saved.disabled, false);
  assert.equal(saved.textContent, ui('{0} (이 모델 목록에 없음)', { 0: 'ultra' }));
});

test('RuntimeSpecEditor (automation, QA, security, marketing, projects, skills …) and team slots show every level', async (t) => {
  const dom = setupDom();
  stubHost(t);
  const spec = { manager_agent_id: 'host-1', cli: 'claude', model: 'opus', working_dir: '/srv/app', folder_scope: 'shared', credential_id: null, cli_runtime_profile: null,
    runtime_config: { strategy: 'single', permission_mode: 'approve', extra: { effort: 'max' } }, label: '', role_prompt: '' };
  stubCliSettings(t);
  let view = mount(h(RuntimeSpecEditor, { value: spec, onChange() {}, hosts: HOSTS, showProjectFolderHelper: false }));
  await flush();
  assert.deepEqual(effortValues(), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(effortSelect().value, 'max');
  view.unmount();

  const slot = { ...emptySlotDraft(), manager_agent_id: 'host-1', runtime: { runtime: 'codex', strategy: 'single', permissionMode: 'trusted' }, model: 'gpt-6' };
  view = mount(h(TeamSlotRuntimeFields, { value: slot, onChange() {}, hosts: [{ manager_agent_id: 'host-1', manager_name: 'Rolf', clis: ['codex'] }], credentials: [], backendProfiles: [] }));
  t.after(() => { view.unmount(); dom.cleanup(); });
  await flush();
  assert.deepEqual(effortValues(), ['', 'low', 'medium', 'high', 'xhigh', 'ultra']);
});

test('new session: every level of the chosen model, saved under the adapter setting id', async (t) => {
  const dom = setupDom();
  stubHost(t);
  const opened = [];
  t.mock.method(api, 'getHostCliSettings', async (managerId, cli) => ({
    manager_id: managerId, cli, supports_credential: false, credential: null, candidates: [], default_config: {}, launch_options: [],
    known_config_options: [{ config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'default', options: [{ value: 'default', name: 'Default' }] }],
    updated_at: null,
  }));
  t.mock.method(api, 'openHostSession', async (managerId, cli, input) => { opened.push(input); return { manager_id: managerId, cli, session_id: 's', status: 'ready' }; });
  const hosts = [{ manager_id: 'host-1', instance_id: 'i', hostname: 'rolf', name: 'Rolf', clis: ['claude'], plugin_version: '1', last_seen_at: new Date().toISOString(), cli_settings: {} }];
  const view = mount(h(NewSessionModal, { open: true, onClose() {}, onCreated() {}, hosts, initialManagerId: 'host-1', initialCli: 'claude' }));
  t.after(() => { view.unmount(); dom.cleanup(); });
  await flush();
  assert.deepEqual(effortValues(), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  change(effortSelect(), 'xhigh');
  typeInto(document.querySelector('input[placeholder="/path/to/repo"]'), '/srv/app');
  click([...document.querySelectorAll('button')].find((b) => b.textContent === ui('Start session')));
  await flush();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].config_overrides.effort, 'xhigh');
});

function topic(access, extra = {}) {
  return {
    id: 'topic-1', name: 'AI news', instructions: 'Summarise.', access, enabled: true,
    schedule: { kind: 'daily', cron: '0 9 * * *', timezone: 'UTC', time: '09:00', weekdays: null, month_day: null }, schedule_label: '',
    agent: { label: 'Rolf/writer', cli: 'claude', model: 'opus', effort: 'high' },
    next_run_at: null, last_run_at: null, last_status: null, last_report_id: null, owner: { id: 'u-owner', name: 'Owner' },
    link: '/assistant/reports/topic-1', created_at: null, updated_at: null, ...extra,
  };
}

test('report writer, editor: CLI, model and every effort level of the writer’s host; Save sends only those', async (t) => {
  const dom = setupDom();
  resetHostModelsStore();
  t.mock.method(reportsApi, 'agentChoices', async () => ({
    host: { id: 'host-1', name: 'Rolf', online: true }, clis: ['claude', 'codex'], models: structuredClone(HOST_VIEW),
    current: { cli: 'claude', model: 'opus', effort: 'high' },
  }));
  const submitted = [];
  const view = mount(h(ReportTopicForm, { topic: topic('edit'), accountId: 'acc-editor', busy: false, submitLabel: 'Save', onSubmit: (input) => submitted.push(input) }));
  t.after(() => { view.unmount(); dom.cleanup(); });
  await flush();
  assert.deepEqual(effortValues(), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(effortSelect().value, 'high');
  change(effortSelect(), 'max');
  click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Save'));
  assert.deepEqual(submitted.at(-1).agent_settings, { cli: 'claude', model: 'opus', effort: 'max' });
  assert.equal('agent_runtime' in submitted.at(-1), false, 'an editor never sends the owner’s spec');
});

test('report writer, owner: Change opens the editor in place and Save sends the edited agent', async (t) => {
  const dom = setupDom();
  stubHost(t);
  t.mock.method(api, 'listTemplateHosts', async () => HOSTS);
  stubCliSettings(t);
  const spec = { manager_agent_id: 'host-1', cli: 'claude', model: 'opus', working_dir: '/srv/reports', folder_scope: 'shared', credential_id: null,
    cli_runtime_profile: null, runtime_config: { strategy: 'single', permission_mode: 'trusted', extra: { effort: 'high' } }, label: 'writer', role_prompt: '' };
  const submitted = [];
  const view = mount(h(ReportTopicForm, { topic: topic('owner', { account_id: 'acc-1', agent_runtime: spec }), accountId: 'acc-1', busy: false,
    submitLabel: 'Save', onSubmit: (input) => submitted.push(input) }));
  t.after(() => { view.unmount(); dom.cleanup(); });
  await flush();
  assert.equal(effortSelect() === null, true, 'collapsed until Change');
  click([...document.querySelectorAll('button')].find((b) => b.textContent === ui('Change')));
  await flush();
  assert.deepEqual(effortValues(), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  change(effortSelect(), 'xhigh');
  click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Save'));
  assert.equal(submitted.at(-1).agent_runtime.runtime_config.extra.effort, 'xhigh');
  assert.equal(submitted.at(-1).agent_runtime.working_dir, '/srv/reports');
});
