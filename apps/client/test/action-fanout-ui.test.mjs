import { ui, uiPattern } from './helpers/i18n.mjs';
// Action fan-out UI (티켓 fc3906c5).
//
// 두 가지를 검증한다:
//   1. 실행 이력의 배치 묶음 판정 — 전체 성공 / 부분 실패 / 전체 실패 / 진행 중.
//      에이전트별 최종 결과는 재시도 체인의 마지막 시도여야 한다.
//   2. 편집 화면에서 대상 에이전트를 2개 이상 선택해 저장할 수 있고, 저장
//      페이로드가 `target_agent_ids` 로 나간다.
//
// (2)는 실제 컴포넌트를 mount 해서 확인한다 — "체크박스를 렌더한다"가 아니라
// "체크한 결과가 서버로 나간다"까지 봐야 배선 회귀를 잡는다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, click, React, act } from './helpers/jsdom.mjs';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../src/api.ts';
import ActionManager, { groupRunsIntoBatches } from '../src/components/admin/ActionManager.tsx';
import { formatAgentDisplayName } from '../src/utils/agentName.ts';
// ActionDetail 은 useAuth() 를 쓰므로 상세 화면을 여는 테스트는 AuthProvider 가
// 필요하다(목록만 보는 테스트는 불필요).
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';

const flush = async () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

// 같은 leaf 이름('deployer')을 쓰는 두 매니저 소속 에이전트 — 접두사가 없으면
// 어느 호스트인지 구분할 수 없는, 이 티켓이 겨냥하는 형상 그대로다.
const AGENTS = [
  { id: 'agent-a', name: 'deployer', manager_name: 'rolf' },
  { id: 'agent-b', name: 'deployer', manager_name: 'ragnar' },
];

function run(over = {}) {
  return {
    id: over.id || 'run-1',
    action_id: 'action-1',
    account_id: 'ws-1',
    room_id: 'room_id' in over ? over.room_id : 'room-1',
    triggered_by_type: 'system',
    triggered_by_id: '',
    prompt_rendered: '',
    created_at: over.created_at || '2026-09-05T10:00:00.000Z',
    ...over,
  };
}

test('배치 묶음: 전체 성공 / 부분 실패 / 전체 실패 / 진행 중을 구분한다', () => {
  const batches = groupRunsIntoBatches([
    run({ id: 'ok-1', batch_id: 'b-ok', agent_id: 'agent-a', status: 'succeeded' }),
    run({ id: 'ok-2', batch_id: 'b-ok', agent_id: 'agent-b', status: 'succeeded' }),
    run({ id: 'mix-1', batch_id: 'b-mix', agent_id: 'agent-a', status: 'succeeded' }),
    run({ id: 'mix-2', batch_id: 'b-mix', agent_id: 'agent-b', status: 'failed' }),
    run({ id: 'bad-1', batch_id: 'b-bad', agent_id: 'agent-a', status: 'failed' }),
    run({ id: 'bad-2', batch_id: 'b-bad', agent_id: 'agent-b', status: 'failed' }),
    run({ id: 'live-1', batch_id: 'b-live', agent_id: 'agent-a', status: 'succeeded' }),
    run({ id: 'live-2', batch_id: 'b-live', agent_id: 'agent-b', status: 'running' }),
  ]);
  const byKey = Object.fromEntries(batches.map((b) => [b.key, b]));

  assert.equal(byKey['b-ok'].verdict, 'succeeded');
  assert.equal(byKey['b-mix'].verdict, 'partial');
  assert.equal(byKey['b-mix'].succeeded, 1);
  assert.equal(byKey['b-mix'].total, 2);
  assert.equal(byKey['b-bad'].verdict, 'failed');
  assert.equal(byKey['b-live'].verdict, 'running', 'run 하나라도 돌고 있으면 배치는 미완이다');
});

test('에이전트별 최종 결과는 재시도 체인의 마지막 시도다', () => {
  const [batch] = groupRunsIntoBatches([
    run({ id: 'a1', batch_id: 'b', agent_id: 'agent-a', status: 'failed', attempt: 1 }),
    run({ id: 'a2', batch_id: 'b', agent_id: 'agent-a', status: 'succeeded', attempt: 2 }),
    run({ id: 'b1', batch_id: 'b', agent_id: 'agent-b', status: 'succeeded', attempt: 1 }),
  ]);
  assert.equal(batch.total, 2, '재시도는 대상 수를 늘리지 않는다');
  assert.equal(batch.verdict, 'succeeded', '1회차 실패가 최종 판정을 오염시키면 안 된다');
  assert.deepEqual(batch.finals.map((r) => r.id).sort(), ['a2', 'b1']);
});

test('batch_id 가 없는 레거시 run 은 각자 독립 배치로 취급된다', () => {
  const batches = groupRunsIntoBatches([
    run({ id: 'legacy-1', agent_id: '', batch_id: '', status: 'succeeded' }),
    run({ id: 'legacy-2', agent_id: '', batch_id: '', status: 'failed' }),
  ]);
  assert.equal(batches.length, 2, '레거시 run 을 한 배치로 뭉치면 없던 부분 실패가 생긴다');
  assert.ok(batches.every((b) => b.total === 1));
});

test('배치는 최신 실행이 위로 정렬된다', () => {
  const batches = groupRunsIntoBatches([
    run({ id: 'old', batch_id: 'b-old', agent_id: 'agent-a', created_at: '2026-09-01T00:00:00.000Z' }),
    run({ id: 'new', batch_id: 'b-new', agent_id: 'agent-a', created_at: '2026-09-05T00:00:00.000Z' }),
  ]);
  assert.deepEqual(batches.map((b) => b.key), ['b-new', 'b-old']);
});

test('목록이 target_agent_ids 를 JSON 문자열로 받아도 화면이 터지지 않는다', async () => {
  setupDom();
  const originals = { listActions: api.listActions, getAgents: api.getAgents };
  // 정규화를 빠뜨린 서버 경로(또는 캐시된 구 응답)를 재현한다 — 이 컬럼은 DB 에
  // JSON 문자열로 저장되므로 엔티티가 그대로 흘러나오면 이 형태가 된다.
  api.listActions = async () => [{
    id: 'action-1', account_id: 'ws-1', name: 'CLI 최신화',
    description: '', prompt: '', target_agent_id: 'agent-a',
    target_agent_ids: '["agent-a","agent-b"]',
    schedule_cron: '', trigger: '', trigger_label: '', enabled: true, max_runs: 10,
    last_run_at: null, workspace_folder: '', repo_ref: null, checkout_mode: 'reuse',
    created_at: '2026-09-05T00:00:00.000Z', updated_at: '2026-09-05T00:00:00.000Z',
  }];
  api.getAgents = async () => AGENTS;

  try {
    const { container, unmount } = mount(React.createElement(MemoryRouter, null, React.createElement(ActionManager, { accountId: 'ws-1' })));
    await flush();
    // 문자열에 .filter 를 부르면 렌더가 통째로 죽어 이름조차 안 보인다.
    assert.match(container.textContent, /CLI 최신화/);
    assert.match(container.textContent, uiPattern('{0}개 에이전트', { 0: 2 }), '문자열도 대상 2개로 해석돼야 한다');
    unmount();
  } finally {
    Object.assign(api, originals);
  }
});

test('디스패치 실패 run(room_id=null)은 빈 대화가 아니라 실패로 표시된다', async () => {
  // AuthProvider 가 localStorage 를 읽으므로 jsdom 의 것을 전역에 연결한다
  // (sidebar-work-hierarchy 테스트와 같은 방식).
  const dom = setupDom();
  globalThis.localStorage = dom.window.localStorage;
  // ToastProvider 가 알림음을 만들지만 jsdom 에는 Audio 가 없다 — 무해한 스텁.
  globalThis.Audio = class { play() { return Promise.resolve(); } };
  // jsdom 은 scrollIntoView 를 구현하지 않는다 — 대화 패널이 하단으로 스크롤할 때 필요.
  dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
  const originals = {
    listActions: api.listActions, getAgents: api.getAgents,
    listActionRuns: api.listActionRuns, getChatRoomMessages: api.getChatRoomMessages,
    getChatRoom: api.getChatRoom,
  };
  const action = {
    id: 'action-1', account_id: 'ws-1', name: 'CLI 최신화',
    description: '', prompt: '', target_agent_id: 'agent-a', target_agent_ids: ['agent-a', 'agent-b'],
    schedule_cron: '', trigger: '', trigger_label: '', enabled: true, max_runs: 10,
    last_run_at: null, workspace_folder: '', repo_ref: null, checkout_mode: 'reuse',
    created_at: '2026-09-05T00:00:00.000Z', updated_at: '2026-09-05T00:00:00.000Z',
  };
  api.listActions = async () => [action];
  api.getAgents = async () => AGENTS;
  api.getChatRoomMessages = async () => [];
  api.getChatRoom = async () => ({ participants: [] });
  // 배치: agent-b 는 성공, agent-a 는 디스패치 실패(방 없음).
  api.listActionRuns = async () => [
    run({ id: 'failed-a', batch_id: 'b-1', agent_id: 'agent-a', status: 'failed', room_id: null,
          result_summary: 'dispatch failed: run budget exceeded' }),
    run({ id: 'ok-b', batch_id: 'b-1', agent_id: 'agent-b', status: 'succeeded', room_id: 'room-b' }),
  ];

  try {
    const { container, unmount } = mount(
      React.createElement(
        ToastProvider, null,
        React.createElement(AuthProvider, null,
          React.createElement(MemoryRouter, null, React.createElement(ActionManager, { accountId: 'ws-1' }))),
      ),
    );
    await flush();
    // Action 상세로 진입한다.
    const openButton = [...container.querySelectorAll('button')].find((b) => b.textContent.includes('CLI 최신화'));
    assert.ok(openButton, 'Action 을 열 수 없다');
    click(openButton);
    await flush();

    // 배치가 부분 실패로 집계되어야 한다 — 실패 run 이 이력에 있어야만 가능하다.
    const history = container.querySelector('[data-testid="action-run-history"]');
    assert.ok(history, '실행 이력이 없다');
    assert.match(history.textContent, uiPattern('부분 실패 ({0}/{1})', { 0: 1, 1: 2 }));

    // 실패 run 을 선택하면 "빈 대화" 가 아니라 실패 사유가 보여야 한다.
    const failedRow = [...history.querySelectorAll('button')].find((b) => b.textContent.includes('failed-a'.slice(0, 8)));
    assert.ok(failedRow, '실패 run 행이 없다');
    click(failedRow);
    await flush();

    const panel = container.querySelector('[data-testid="action-run-dispatch-failed"]');
    assert.ok(panel, '방 없는 run 이 실패로 표시되지 않는다 — 빈 대화와 구분이 안 된다');
    assert.match(panel.textContent, /run budget exceeded/);
    unmount();
  } finally {
    Object.assign(api, originals);
  }
});

test('편집 화면에서 runtime 2개를 선언해 저장하면 target_runtimes 로 나간다 (P4c-4)', async () => {
  setupDom();
  const saved = [];
  const originals = {
    listActions: api.listActions,
    listTemplateHosts: api.listTemplateHosts,
    validateRuntimeSpec: api.validateRuntimeSpec,
    createAction: api.createAction,
  };
  api.listActions = async () => [];
  api.listTemplateHosts = async () => [
    { id: 'host-1', name: 'host-one' },
  ];
  const specFor = (dir) => ({
    manager_agent_id: 'host-1', cli: 'claude', model: null, working_dir: dir,
    credential_id: null, label: '', role_prompt: '',
  });
  api.validateRuntimeSpec = async (_ws, spec) => ({ ok: true, spec: specFor(spec.working_dir) });
  api.createAction = async (payload) => { saved.push(payload); return { id: 'action-new', ...payload }; };

  const setNativeValue = (el, value, EventCtor) => {
    const proto = el instanceof window.HTMLSelectElement
      ? window.HTMLSelectElement.prototype
      : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    setter.call(el, value);
    el.dispatchEvent(new EventCtor('input', { bubbles: true }));
    el.dispatchEvent(new EventCtor('change', { bubbles: true }));
  };

  try {
    const { container, unmount } = mount(React.createElement(MemoryRouter, null, React.createElement(ActionManager, { accountId: 'ws-1' })));
    await flush();

    // "+ New Action" 으로 폼을 연다.
    const newButton = [...container.querySelectorAll('button')].find((b) => b.textContent.includes('New Action'));
    assert.ok(newButton, '신규 생성 버튼을 찾지 못했다');
    click(newButton);
    await flush();

    // agent 체크박스가 없고 runtime 안내가 보인다.
    const picker = container.querySelector('[data-testid="action-target-agents"]');
    assert.ok(picker, '대상 영역이 없다');
    assert.equal(picker.querySelectorAll('input[type="checkbox"]').length, 0, 'Agent 체크박스가 남아 있으면 안 된다');

    // runtime 선언 섹션을 열고 Host/CLI/dir 을 채운다.
    const toggle = [...container.querySelectorAll('label')].find((l) => l.textContent.includes(ui("실행 설정")));
    assert.ok(toggle, 'runtime 선언 토글이 없다');
    click(toggle.querySelector('input[type="checkbox"]'));
    await flush();

    const selects = () => [...container.querySelectorAll('select')];
    const hostSelect = () => selects().find((s) => [...s.options].some((o) => o.value === 'host-1'));
    const cliSelect = () => selects().find((s) => [...s.options].some((o) => o.value === 'claude'));
    const dirInput = () => [...container.querySelectorAll('input')].find((i) =>
      i.type === 'text' && i.placeholder && i.placeholder.includes('/path/to/repo'));
    for (const dir of ['/wt/a', '/wt/b']) {
      assert.ok(hostSelect(), 'Host 셀렉트가 없다');
      assert.ok(cliSelect(), 'CLI 셀렉트가 없다');
      assert.ok(dirInput(), 'working dir 입력이 없다');
      await act(async () => {
        setNativeValue(hostSelect(), 'host-1', window.Event);
        setNativeValue(cliSelect(), 'claude', window.Event);
        setNativeValue(dirInput(), dir, window.Event);
      });
      await flush();
      const resolveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent.includes(ui("이 설정 사용")));
      assert.ok(resolveBtn, 'Resolve 버튼이 없다');
      click(resolveBtn);
      await flush();
    }
    assert.match(container.textContent, uiPattern(' + runtime {0}개', { 0: 2 }), 'pending spec 2개가 표시되어야 한다');

    // Name 필드는 폼의 첫 text input 이다.
    const nameInput = [...container.querySelectorAll('input')].find((i) => i.type === 'text');
    assert.ok(nameInput, 'Name 입력이 없다');
    await act(async () => {
      setNativeValue(nameInput, 'CLI 최신화', window.Event);
    });
    await flush();

    const createButton = [...container.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Create Action');
    assert.ok(createButton, '저장 버튼을 찾지 못했다');
    click(createButton);
    await flush();

    assert.equal(saved.length, 1, '저장이 호출되지 않았다');
    assert.deepEqual(saved[0].target_runtimes.map((s) => s.working_dir).sort(), ['/wt/a', '/wt/b']);
    unmount();
  } finally {
    Object.assign(api, originals);
  }
});
