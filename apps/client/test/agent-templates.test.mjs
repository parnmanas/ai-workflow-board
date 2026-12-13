import { ui, uiPattern } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, act, click, typeInto, React } from './helpers/jsdom.mjs';
import { renderToStaticMarkup } from 'react-dom/server';
import RuntimeSelectionFields, { applyAgentTemplate } from '../src/components/runtime/RuntimeSelectionFields.tsx';
import AgentTemplatesPanel from '../src/components/runtime/AgentTemplatesPanel.tsx';

test('applying a template copies preferences without cwd or shared nested configuration', () => {
  const template = { id: 't', name: 'Code', host_id: 'h', cli: 'codex', model: 'm', effort: 'high', runtime_config: { strategy: 'single', permission_mode: 'approve', extra: { max_depth: 2 } }, working_dir: '/legacy' };
  const copied = applyAgentTemplate(template);
  assert.equal(copied.effort, 'high');
  assert.equal('working_dir' in copied, false);
  copied.runtime_config.extra.max_depth = 8;
  assert.equal(template.runtime_config.extra.max_depth, 2);
});

test('shared runtime selection renders host, CLI, model, effort and editable template selector', () => {
  const markup = renderToStaticMarkup(React.createElement(RuntimeSelectionFields, {
    value: { host_id: 'h', cli: 'codex', model: 'saved-model', effort: 'high', runtime_config: { strategy: 'single', permission_mode: 'approve' } },
    hosts: [{ id: 'h', name: 'Host', clis: ['codex'] }], onChange() {},
  }));
  for (const label of ['Agent 템플릿 (선택 사항)', '사용 안 함', 'Runtime Host', 'Model', 'Effort', 'saved-model']) assert.ok(markup.includes(ui(label)), label);
  assert.equal(markup.includes('Working dir'), false);
});

test('a saved template can be loaded and edited without changing the original', async (t) => {
  const { api } = await import('../src/api.ts');
  const dom = setupDom();
  const template = { id: 'saved', name: 'Review', host_id: 'template-host', cli: 'codex', model: 'saved-model', effort: 'high', runtime_config: { strategy: 'single', permission_mode: 'approve' } };
  const originalList = api.listAgentTemplates;
  const originalModels = api.getHostModels;
  api.listAgentTemplates = async () => [template];
  api.getHostModels = async () => ({ models: { codex: ['saved-model', 'other-model', 'third-model'] }, labels: {}, refreshed_at: new Date().toISOString(), efforts: {
    codex: { config_id: 'reasoning', models: { 'saved-model': ['medium', 'high'], 'other-model': ['low'], 'third-model': ['low', 'medium'] },
      default_model: 'saved-model', labels: { low: 'Low', medium: 'Medium', high: 'High' }, default_value: null, coverage: 'all_models' },
  } });
  let latest;
  function Form() {
    const [value, setValue] = React.useState({ host_id: '', cli: '', model: null, effort: null, runtime_config: { strategy: 'single', permission_mode: 'approve' } });
    latest = value;
    return React.createElement(RuntimeSelectionFields, { value, onChange: setValue, hosts: [{ id: 'template-host', name: 'Host', clis: ['codex'] }] });
  }
  let view;
  t.after(() => { view?.unmount(); api.listAgentTemplates = originalList; api.getHostModels = originalModels; dom.cleanup(); });
  view = mount(React.createElement(Form));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const picker = document.querySelector('select');
  assert.equal(picker.value, '');
  assert.equal(document.querySelector('select[id$="-host"]').disabled, false);
  act(() => { picker.value = 'saved'; picker.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(latest.host_id, 'template-host');
  assert.equal(latest.model, 'saved-model');
  assert.equal(latest.effort, 'high');
  assert.equal(picker.value, 'saved', 'the starting template stays visible after loading');
  const effort = document.querySelector('select[aria-label="Effort"]');
  assert.ok(effort && !effort.disabled);
  act(() => { effort.value = 'medium'; effort.dispatchEvent(new window.Event('change', { bubbles: true })); });
  assert.equal(latest.effort, 'medium');
  assert.equal(template.effort, 'high');
  assert.equal(picker.value, 'saved');
  act(() => { picker.value = ''; picker.dispatchEvent(new window.Event('change', { bubbles: true })); });
  assert.equal(picker.value, '');
  assert.equal(latest.host_id, 'template-host');
  assert.equal(latest.effort, 'medium', 'clearing the template preserves edited execution settings');
  assert.deepEqual([...effort.options].map(o => o.value), ['', 'medium', 'high'], 'the saved model lists its own levels');
  const model = [...document.querySelectorAll('select')].find((input) => input.value === 'saved-model');
  act(() => { model.value = 'third-model'; model.dispatchEvent(new window.Event('change', { bubbles: true })); });
  assert.equal(latest.effort, 'medium', 'a level the new model also offers stays');
  assert.deepEqual([...effort.options].map(o => o.value), ['', 'low', 'medium'], 'the list is the new model’s');
  act(() => { model.value = 'other-model'; model.dispatchEvent(new window.Event('change', { bubbles: true })); });
  assert.equal(latest.effort, null, 'a level the new model lacks falls back to the CLI default');
  assert.deepEqual([...effort.options].map(o => o.value), ['', 'low']);
  assert.equal(document.querySelectorAll('input[aria-label="Effort"]').length, 0);
});

test('Hosts registers a named Agent template and exposes it for editing', async (t) => {
  const { api } = await import('../src/api.ts');
  const dom = setupDom();
  const rows = [];
  t.mock.method(api, 'listAgentTemplates', async () => rows);
  t.mock.method(api, 'listTemplateHosts', async () => [{ id: 'registration-host', name: 'Build host', clis: ['codex'] }]);
  t.mock.method(api, 'getHostModels', async () => ({ models: { codex: ['review-model'] }, labels: {}, refreshed_at: new Date().toISOString() }));
  const create = t.mock.method(api, 'createAgentTemplate', async (value) => {
    const row = { ...value, id: 'registered' };
    rows.push(row);
    return row;
  });
  let view;
  t.after(() => { view?.unmount(); dom.cleanup(); });
  view = mount(React.createElement(AgentTemplatesPanel));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const button = (text) => [...document.querySelectorAll('button')].find((node) => node.textContent === ui(text));
  click(button(ui("템플릿 등록")));
  assert.equal(document.querySelector('[role="dialog"] h2').textContent, ui("Agent 템플릿 등록"));
  assert.equal(button(ui("등록")).disabled, true);
  typeInto(document.querySelector(`input[aria-label="${ui("템플릿 이름")}"]`), 'Code review');
  const host = document.querySelector('select[id$="-host"]');
  act(() => { host.value = 'registration-host'; host.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(button(ui("등록")).disabled, false);
  click(button(ui("등록")));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(create.mock.callCount(), 1);
  assert.deepEqual(create.mock.calls[0].arguments[0], {
    name: 'Code review', host_id: 'registration-host', cli: 'codex', model: null, effort: null,
    runtime_config: { strategy: 'single', permission_mode: 'approve' },
  });
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  assert.equal(document.querySelector('strong').textContent, 'Code review');
  click(button(ui("편집")));
  assert.equal(document.querySelector('[role="dialog"] h2').textContent, ui("Agent 템플릿 편집"));
  assert.equal(document.querySelector(`input[aria-label="${ui("템플릿 이름")}"]`).value, 'Code review');
});

test('a saved effort the host does not list stays visible and selectable; no guessed choices', () => {
  const markup = renderToStaticMarkup(React.createElement(RuntimeSelectionFields, {
    value: { host_id: 'unknown-host', cli: 'codex', model: 'unknown-model', effort: 'old-effort', runtime_config: { strategy: 'single', permission_mode: 'approve' } },
    hosts: [{ id: 'unknown-host', name: 'Host', clis: ['codex'] }], onChange() {},
  }));
  assert.match(markup, /<select[^>]*aria-label="Effort"/);
  assert.match(markup, /<option value="old-effort" selected="">/);
  assert.doesNotMatch(markup, /<option value="old-effort" disabled/);
  assert.match(markup, uiPattern('Effort 선택지를 불러오는 중…'));
  assert.doesNotMatch(markup, /<input[^>]*value="old-effort"/);
});
