// src/cli/hostModels.ts — 모델 목록 스토어의 순수 규칙.
//
//   - withHostModelOption: the shared catalog replaces cached choices; no per-screen unions.
//   - isHostModelsStale: 재열거 시각이 없거나(구버전 매니저) STALE_MS 보다 오래됐으면 stale.
//   - 스토어는 서버의 답만 보여 준다. 살아 있는 세션의 목록을 넣는 통로는 없다(2026-12-12: 옛 어댑터로 뜬
//     세션이 새 세션 화면의 목록을 덮고 서버의 새 목록 응답을 버리게 했다 — gpt-6.3-astra).
//   - Refresh 버튼은 force, 화면의 자동 갱신은 force 없이 — 서버가 오래된 목록만 다시 묻는다.

import assert from 'node:assert/strict';
import test from 'node:test';

import * as hostModels from '../src/cli/hostModels.ts';
import { HOST_MODELS_STALE_MS, isHostModelsStale, withHostModelOption, loadHostModels, describeHostCatalog,
  refreshHostModels, hostModelsFor, hostModelLabelsFor, resetHostModelsStore } from '../src/cli/hostModels.ts';
import { api } from '../src/api.ts';

const modeOption = { config_id: 'mode', name: 'Approval', category: 'mode', type: 'select', current_value: 'ask', options: [{ value: 'ask', name: 'Ask' }] };

test('withHostModelOption replaces stale choices, names and order with the shared catalog', () => {
  const acp = { config_id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'opencode/big-pickle', options: [{ value: 'opencode/big-pickle', name: 'Big Pickle' }] };
  const merged = withHostModelOption([modeOption, acp], ['opencode-go/glm-5.3', 'opencode/big-pickle'], {
    'opencode-go/glm-5.3': 'GLM 5.3', 'opencode/big-pickle': 'Current Pickle',
  });
  assert.equal(merged.length, 2);
  assert.equal(merged[0], modeOption, '다른 옵션은 건드리지 않는다');
  assert.equal(merged[1].current_value, 'opencode/big-pickle', '현재값 유지');
  assert.deepEqual(merged[1].options, [
    { value: 'opencode-go/glm-5.3', name: 'GLM 5.3' },
    { value: 'opencode/big-pickle', name: 'Current Pickle' },
  ]);
  const narrowed = withHostModelOption([modeOption, acp], ['opencode-go/glm-5.3']);
  assert.deepEqual(narrowed[1].options.map((option) => option.value), ['opencode-go/glm-5.3'], 'retired cached choices are removed');
});

test('the store shows what the server answered — there is no path for a live session to replace it', async (t) => {
  resetHostModelsStore();
  t.after(resetHostModelsStore);
  assert.equal('noteHostSessionModels' in hostModels, false, 'a session screen must not publish its own list as the host list');
  t.mock.method(api, 'getHostModels', async () => ({ manager_agent_id: 'h', is_online: true, refreshed_at: null,
    models: { codex: ['gpt-6.2-sol'] }, labels: { codex: { 'gpt-6.2-sol': '6.2 Sol' } } }));
  t.mock.method(api, 'refreshHostModels', async () => ({ manager_agent_id: 'h', is_online: true, refreshed_at: null,
    models: { codex: ['gpt-6.3-astra', 'gpt-6.2-sol'] }, labels: { codex: { 'gpt-6.3-astra': '6.3 Astra', 'gpt-6.2-sol': '6.2 Sol' } } }));
  await loadHostModels('h');
  assert.deepEqual(hostModelsFor('h', 'codex'), ['gpt-6.2-sol']);
  await refreshHostModels('h');
  assert.deepEqual(hostModelsFor('h', 'codex'), ['gpt-6.3-astra', 'gpt-6.2-sol'], 'the newer server answer replaces the list');
  assert.deepEqual(hostModelLabelsFor('h', 'codex'), { 'gpt-6.3-astra': '6.3 Astra', 'gpt-6.2-sol': '6.2 Sol' });
});

test('a Refresh pressed while an automatic refresh runs asks the server again with force', async (t) => {
  resetHostModelsStore();
  t.after(resetHostModelsStore);
  const calls = [];
  const resolvers = [];
  t.mock.method(api, 'refreshHostModels', (id, options) => {
    calls.push(options);
    return new Promise((done) => resolvers.push(() => done({ manager_agent_id: id, is_online: true, refreshed_at: null,
      models: { codex: [`answer-${calls.length}`] } })));
  });
  const automatic = refreshHostModels('h');
  assert.equal(refreshHostModels('h'), automatic, 'automatic refreshes share the request in flight');
  const forced = refreshHostModels('h', { force: true });
  assert.notEqual(forced, automatic, 'a forced Refresh is not absorbed by the automatic one');
  assert.equal(refreshHostModels('h', { force: true }), forced, 'repeated forced presses share one request');
  assert.equal(refreshHostModels('h'), forced, 'an automatic refresh joins the forced one');
  for (let i = 0; i < 50 && resolvers.length < 1; i += 1) await new Promise((r) => setTimeout(r, 5));
  resolvers.shift()();
  await automatic;
  for (let i = 0; i < 50 && resolvers.length < 1; i += 1) await new Promise((r) => setTimeout(r, 5));
  resolvers.shift()();
  await forced;
  assert.deepEqual(calls, [{ force: false }, { force: true }]);
  assert.deepEqual(hostModelsFor('h', 'codex'), ['answer-2']);
});

test('describeHostCatalog explains where the list came from and a failed re-check', () => {
  const at = new Date(Date.now() - 5 * 60_000).toISOString();
  const probe = describeHostCatalog({ source: 'probe', at, error: null, stale: false,
    adapter: { package: '@agentclientprotocol/codex-acp', version: '2.14.0', source: 'managed', core: '/usr/bin/codex' } });
  assert.equal(probe.error, false);
  assert.match(probe.text, /codex-acp 2\.14\.0/);
  assert.match(probe.text, /5m ago/);
  assert.equal(probe.title, '/usr/bin/codex', 'the CLI core the adapter ran is shown on hover');
  const failed = describeHostCatalog({ source: 'probe', at, error: 'The Runtime Host did not respond in time.', stale: false, adapter: null });
  assert.equal(failed.error, true);
  assert.match(failed.text, /did not respond in time/);
  assert.match(describeHostCatalog({ source: 'session', at, error: null, stale: false, adapter: null }).text, /Update its Agent Manager/);
  assert.match(describeHostCatalog({ source: 'session', at, error: null, stale: false, unsupported: true, adapter: null }).text,
    /cannot list them without a session/, 'an adapter without session/options is explained, not blamed on the manager');
  assert.equal(describeHostCatalog({ source: 'heartbeat', at, error: null, stale: false, adapter: null }), null);
  assert.equal(describeHostCatalog(null), null);
});

test('withHostModelOption: model 옵션이 없으면 합성하고, 호스트 목록이 비면 아무것도 하지 않는다', () => {
  const synthesized = withHostModelOption([modeOption], ['opus', 'sonnet']);
  assert.equal(synthesized.length, 2);
  assert.equal(synthesized[1].config_id, 'model');
  assert.equal(synthesized[1].category, 'model');
  assert.deepEqual(synthesized[1].options.map((o) => o.value), ['opus', 'sonnet']);
  assert.deepEqual(withHostModelOption([modeOption], []), [modeOption]);
  const cached = { config_id: 'model', category: 'model', type: 'select', current_value: 'retired', options: [{ value: 'retired', name: 'Retired' }] };
  assert.deepEqual(withHostModelOption([cached], [])[0].options, [], 'an empty host catalog cannot resurrect retired cached choices');
  assert.equal(withHostModelOption([cached], [])[0].current_value, 'retired', 'saved values remain visible in the shared control');
});

test('isHostModelsStale: 시각이 없거나 오래됐으면 stale', () => {
  const now = Date.parse('2026-09-26T00:00:00.000Z');
  const view = (refreshed_at) => ({ manager_agent_id: 'm', manager_name: 'm', is_online: true, instance_id: 'i', refreshed_at, models: {} });
  assert.equal(isHostModelsStale(null, now), true);
  assert.equal(isHostModelsStale(view(null), now), true, '구버전 매니저(시각 없음)는 stale 로 본다');
  assert.equal(isHostModelsStale(view('garbage'), now), true);
  assert.equal(isHostModelsStale(view(new Date(now - 1000).toISOString()), now), false);
  assert.equal(isHostModelsStale(view(new Date(now - HOST_MODELS_STALE_MS - 1).toISOString()), now), true);
});

test('effort choices are the chosen model’s levels; unknown, none and CLI default each say why', async () => {
  const { hostEffortChoices } = await import('../src/cli/hostEfforts.ts');
  const catalog = { config_id: 'effort', models: { m1: ['low', 'high'], m2: [] }, default_model: 'm1', labels: { high: 'High' }, default_value: 'default', coverage: 'all_models' };
  const view = { efforts: { cli: catalog } };
  const values = (choices) => choices.options.map((o) => o.value);
  assert.deepEqual(values(hostEffortChoices(view, 'cli', 'm1')), ['low', 'high']);
  assert.deepEqual(hostEffortChoices(view, 'cli', 'm1').options[1], { value: 'high', label: 'High' }, 'the adapter’s name when it gave one');
  assert.deepEqual(values(hostEffortChoices(view, 'cli', null)), ['low', 'high'], 'CLI default model → its levels');
  assert.equal(hostEffortChoices(view, 'cli', 'm2').note, 'model_none');
  assert.equal(hostEffortChoices(view, 'cli', 'unknown').note, 'model_unknown');
  assert.equal(hostEffortChoices(view, 'other', 'm1').note, 'cli_none');
  assert.equal(hostEffortChoices(null, 'cli', 'm1').note, 'loading');
  assert.equal(hostEffortChoices(view, 'cli', 'm1', { launch: false }).note, 'launch_unsupported');
  assert.equal(hostEffortChoices({ efforts: { cli: { ...catalog, default_model: null } } }, 'cli', null).note, 'choose_model');
  assert.equal(hostEffortChoices({ efforts: { cli: { ...catalog, coverage: 'current_model' } } }, 'cli', 'unknown').note, 'manager_old');
  assert.equal(hostEffortChoices({ efforts: { cli: { ...catalog, config_id: null } } }, 'cli', 'm1', { session: true }).note, 'no_session_yet');
  assert.deepEqual(values(hostEffortChoices({ efforts: { cli: { ...catalog, config_id: null } } }, 'cli', 'm1')), ['low', 'high'], 'a launch flag needs no setting id');
  assert.deepEqual(values(hostEffortChoices({ efforts: { cli: { ...catalog, models: { m1: ['default', 'low'] } } } }, 'cli', 'm1')), ['low'], 'the adapter’s own “no pin” level is CLI default');
});

test('a model change keeps an effort the new model offers and drops one it lacks', async () => {
  const { effortAfterModelChange, effortPickerValue } = await import('../src/cli/hostEfforts.ts');
  const view = { efforts: { cli: { config_id: 'effort', models: { a: ['low', 'xhigh'], b: ['low'], c: [] }, default_model: 'a', labels: {}, default_value: 'default', coverage: 'all_models' } } };
  assert.equal(effortAfterModelChange(view, 'cli', 'b', 'low'), 'low');
  assert.equal(effortAfterModelChange(view, 'cli', 'b', 'xhigh'), null);
  assert.equal(effortAfterModelChange(view, 'cli', 'c', 'low'), null);
  assert.equal(effortAfterModelChange(view, 'cli', null, 'xhigh'), 'xhigh', 'CLI default model = the default model’s levels');
  assert.equal(effortAfterModelChange(view, 'cli', 'unlisted', 'xhigh'), 'xhigh', 'nothing says it is wrong');
  assert.equal(effortAfterModelChange(view, 'other', 'b', 'low'), null, 'the CLI takes no effort');
  assert.equal(effortAfterModelChange(null, 'cli', 'b', 'xhigh'), 'xhigh', 'lists not loaded yet');
  assert.equal(effortPickerValue('default', { default_value: 'default' }), '');
  assert.equal(effortPickerValue('high', { default_value: 'default' }), 'high');
  assert.equal(effortPickerValue(null, { default_value: null }), '');
});
