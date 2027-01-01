import { ui, uiPattern } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, act, click, typeInto, React } from './helpers/jsdom.mjs';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { ConfirmProvider } from '../src/contexts/ConfirmContext.tsx';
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

/** 템플릿 화면을 연다 — 하나는 자동 실행이 따르고, 하나는 아니다. */
async function openPanel(t, props = {}, alone = []) {
  const { api } = await import('../src/api.ts');
  const dom = setupDom();
  const row = (over) => ({ id: 'free', name: 'Review', host_id: 'h1', cli: 'codex', model: 'm1', effort: 'high', runtime_config: { strategy: 'single', permission_mode: 'approve' }, auto_runs: false, auto_run_projects: [], ...over });
  let rows = [row({ id: 'used', name: 'Night', auto_runs: true, auto_run_projects: alone }), row({})];
  t.mock.method(api, 'listAgentTemplates', async () => structuredClone(rows));
  t.mock.method(api, 'listTemplateHosts', async () => [{ id: 'h1', name: 'Build host', clis: ['codex', 'opencode'] }]);
  t.mock.method(api, 'getHostModels', async () => ({ models: {}, labels: {}, refreshed_at: new Date().toISOString() }));
  const remove = t.mock.method(api, 'deleteAgentTemplate', async (id) => { rows = rows.filter((item) => item.id !== id); });
  const update = t.mock.method(api, 'updateAgentTemplate', async (id, value) => ({ ...rows.find((item) => item.id === id), ...value }));
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const element = (now) => React.createElement(MemoryRouter, null, React.createElement(ConfirmProvider, null, React.createElement(AgentTemplatesPanel, now)));
  const view = mount(element(props));
  t.after(() => { view.unmount(); dom.cleanup(); });
  await settle();
  const buttons = (text, root = document) => [...root.querySelectorAll('button')].filter((node) => node.textContent === ui(text));
  return {
    remove, update, settle,
    buttons,
    rerender: async (now) => { view.rerender(element(now)); await settle(); },
    dialog: () => document.querySelector('[role="dialog"]'),
    names: () => [...document.querySelectorAll('section strong')].map((node) => node.textContent),
    press: async (text, index = 0, root = document) => { click(buttons(text, root)[index]); await settle(); },
  };
}

test('a template that auto runs follow is marked, and deleting it asks first; another is deleted at once', async (t) => {
  const page = await openPanel(t);
  assert.deepEqual(page.names(), ['Night', 'Review']);
  assert.deepEqual([...document.querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('href')]), [['Used by auto runs', '/auto-runs']]);
  await page.press('삭제', 0);
  assert.match(page.dialog().textContent, /Auto runs use Night\. Deleting it also removes that agent from auto runs; work in progress is finished\./);
  assert.doesNotMatch(page.dialog().textContent, /choose again/);
  await page.press('Cancel', 0, page.dialog());
  assert.equal(page.remove.mock.callCount(), 0);
  await page.press('삭제', 0);
  await page.press('Delete', 0, page.dialog());
  assert.deepEqual(page.remove.mock.calls.map((call) => call.arguments), [['used']]);
  assert.deepEqual(page.names(), ['Review']);
  await page.press('삭제', 0);
  assert.equal(page.dialog(), null);
  assert.deepEqual(page.remove.mock.calls.map((call) => call.arguments), [['used'], ['free']]);
});

test('deleting a template names the projects that are left without an agent', async (t) => {
  const page = await openPanel(t, {}, ['Notes', 'Zebra']);
  await page.press('삭제', 0);
  assert.match(page.dialog().textContent, /work in progress is finished\.\s+Projects that chose only this agent will not start until you choose again: Notes, Zebra/);
});

test('editing a template that auto runs follow says when it counts, and warns of a CLI that cannot work without asking', async (t) => {
  const page = await openPanel(t);
  const note = () => page.dialog().querySelector('p[role="status"]')?.textContent ?? '';
  await page.press('편집', 1);
  assert.equal(note(), '', 'nothing follows this one');
  await page.press('취소', 0, page.dialog());
  await page.press('편집', 0);
  assert.equal(note(), 'Auto runs use this template. They follow it from the next run; a run that is working keeps what it started with.');
  const cli = [...page.dialog().querySelectorAll('select')].find((item) => item.value === 'codex');
  act(() => { cli.value = 'opencode'; cli.dispatchEvent(new window.Event('change', { bubbles: true })); });
  assert.match(note(), /Auto runs cannot use this CLI: it has no mode that works without asking\.$/);
  await page.press('변경사항 저장', 0, page.dialog());
  assert.equal(page.update.mock.calls[0].arguments[0], 'used', 'it is a warning, not a lock');
  assert.equal(page.update.mock.calls[0].arguments[1].cli, 'opencode');
});

test('a link opens the template it names once', async (t) => {
  let opened = 0;
  const page = await openPanel(t, { openId: 'free', onOpened: () => { opened += 1; } });
  assert.equal(page.dialog().querySelector('input').value, 'Review');
  assert.equal(opened, 1);
  await page.rerender({ openId: null });
  assert.ok(page.dialog(), 'clearing the address leaves the window open');
  await page.press('취소', 0, page.dialog());
  await page.rerender({ openId: null });
  assert.equal(page.dialog(), null);
});

test('a link to a template that no longer exists opens nothing', async (t) => {
  const page = await openPanel(t, { openId: 'gone', onOpened: () => assert.fail('nothing was opened') });
  assert.equal(page.dialog(), null);
  assert.deepEqual(page.names(), ['Night', 'Review']);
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
