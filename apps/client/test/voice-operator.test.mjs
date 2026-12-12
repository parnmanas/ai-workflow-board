// Operators(이름 붙은 Agent Session) 화면 쪽 규칙 회귀 테스트 — docs/voice-operator.md "Operator".
// 실행: node --import tsx --test apps/client/test/voice-operator.test.mjs
//
// 고정하는 것:
//   1. operator 는 (Host, CLI, 세션 id) 셋이 모두 같은 세션이다 — CLI 만 달라도 다른 세션이다.
//   2. 화면은 operator 지침을 갖고 있지 않다 — 원본은 서버에 있고(server test/operator-instructions.test.mjs),
//      등록할 때는 짧은 알림만 보낸다. 알림이 지침을 옮겨 적거나 AGENTS.md 에 남기라고 하지 않는다.
//   3. 프로젝트 점검 전담(docs/project-check.md)은 설정 창에서 켜고, 켰을 때만 주기를 고른다. 기본 주기는 매일이다.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ui } from './helpers/i18n.mjs';
import { setupDom, mount, click, React, act } from './helpers/jsdom.mjs';
import { api } from '../src/api.ts';
import OperatorDialog from '../src/voice/OperatorDialog.tsx';
import {
  PROJECT_CHECK_DEFAULT_HOURS,
  operatorForSession,
  operatorRegistrationNotice,
  parseAliasInput,
  projectCheckIntervalLabel,
  projectCheckIntervalOptions,
} from '../src/voice/operator.ts';
import { SLEEP_MARKER } from '../src/voice/wake.logic.ts';

const op = (id, managerId, cli, sessionId) => ({
  id, name: id, aliases: [], manager_id: managerId, cli, session_id: sessionId, cwd: '', title: '', created_at: '', created_by: '', updated_at: '',
});
const list = [op('jarvis', 'host-1', 'claude', 's1'), op('friday', 'host-2', 'codex', 's2')];

test('an operator is exactly one (host, cli, session) triple', () => {
  assert.equal(operatorForSession(list, 'host-1', 'claude', 's1')?.id, 'jarvis');
  assert.equal(operatorForSession(list, 'host-2', 'codex', 's2')?.id, 'friday');
  assert.equal(operatorForSession(list, 'host-1', 'codex', 's1'), null);
  assert.equal(operatorForSession(list, 'host-2', 'claude', 's1'), null);
  assert.equal(operatorForSession([], 'host-1', 'claude', 's1'), null);
});

test('registering sends a short notice — the instructions themselves come from AWB, not from the screen', () => {
  const notice = operatorRegistrationNotice('자비스');
  assert.match(notice, /AWB operator "자비스" 로 등록됐다/);
  assert.match(notice, /\[AWB operator 지침 v…\]/, 'it points at the block AWB attaches');
  assert.match(notice, /준비됐다고 한 문장으로 답하라/);
  // 지침 본문은 없다 — 화면에 사본이 생기면 서버의 원본과 어긋난다.
  assert.ok(notice.length < 300, 'the notice stays one short paragraph');
  assert.ok(!notice.includes(SLEEP_MARKER));
  assert.doesNotMatch(notice, /AGENTS\.md/, 'the operator is no longer told to copy instructions into a file');
});

test('aliases are typed comma-separated', () => {
  assert.deepEqual(parseAliasInput(' Jarvis, 쟈비스 ,, 자 비스\n'), ['Jarvis', '쟈비스', '자 비스']);
  assert.deepEqual(parseAliasInput(''), []);
});

test('project check intervals read as days and weeks, and an unusual stored value stays selectable', () => {
  assert.equal(PROJECT_CHECK_DEFAULT_HOURS, 24);
  assert.equal(projectCheckIntervalLabel(24), ui('Every day'));
  assert.equal(projectCheckIntervalLabel(168), ui('Every week'));
  assert.equal(projectCheckIntervalLabel(72), ui('Every {0} days', { 0: 3 }));
  assert.equal(projectCheckIntervalLabel(6), ui('Every {0} hours', { 0: 6 }));
  assert.equal(projectCheckIntervalLabel(36), ui('Every {0} hours', { 0: 36 }), 'a day and a half is not rounded to days');
  assert.deepEqual(projectCheckIntervalOptions(24).map((o) => o.value), ['6', '12', '24', '72', '168']);
  assert.deepEqual(projectCheckIntervalOptions(48).map((o) => o.value), ['6', '12', '24', '48', '72', '168'], 'a value set through the API is listed in order');
});

test('the operator dialog turns the project check on and saves its interval', async (t) => {
  const dom = setupDom();
  const operator = {
    id: 'op-1', account_id: 'acct-1', name: '자비스', aliases: [], manager_id: 'host-1', cli: 'claude', session_id: 's1', cwd: '/srv', title: 'operator',
    session_checker: true, created_at: '', created_by: 'u1', updated_at: '',
  };
  t.mock.method(api, 'getOperatorGuidance', async () => ({
    account_id: 'acct-1', guidance: '', is_default: true, default_guidance: '', max_chars: 8000,
    model_tiers: { top: 'a', high: 'b', standard: 'c', light: 'd' },
  }));
  const updated = t.mock.method(api, 'updateVoiceOperator', async (_id, input) => ({ operator: { ...operator, ...input } }));
  const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const save = () => click([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ui('저장')));
  const intervalSelect = () => document.querySelector(`select[aria-label="${ui('Project check interval')}"]`);
  try {
    const view = mount(React.createElement(OperatorDialog, { open: true, operator, onClose() {} }));
    await flush();
    const box = document.querySelector(`input[aria-label="${ui('Project check operator')}"]`);
    assert.ok(box, 'the option sits in the operator dialog');
    assert.equal(box.checked, false);
    assert.equal(intervalSelect() === null, true, 'no interval to choose while the check is off');
    const session = document.querySelector(`input[aria-label="${ui('Session check operator')}"]`);
    assert.ok(session.compareDocumentPosition(box) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, 'it follows the session check option');

    click(box);
    assert.equal(intervalSelect().value, '24', 'the interval starts at one day');
    await act(async () => {
      intervalSelect().value = '72';
      intervalSelect().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    save();
    await flush();
    assert.deepEqual(updated.mock.calls[0].arguments, ['op-1', {
      name: '자비스', aliases: [], session_checker: true, project_checker: true, project_check_interval_hours: 72,
    }]);
    view.unmount();

    // 저장된 값으로 다시 연다 — 주기가 그대로 보이고, 끄면 주기 선택이 사라진다.
    const reopened = mount(React.createElement(OperatorDialog, {
      open: true, operator: { ...operator, project_checker: true, project_check_interval_hours: 168 }, onClose() {},
    }));
    await flush();
    assert.equal(document.querySelector(`input[aria-label="${ui('Project check operator')}"]`).checked, true);
    assert.equal(intervalSelect().value, '168');
    click(document.querySelector(`input[aria-label="${ui('Project check operator')}"]`));
    assert.equal(intervalSelect() === null, true, 'turning the check off hides the interval');
    save();
    await flush();
    assert.equal(updated.mock.calls[1].arguments[1].project_checker, false);
    reopened.unmount();
  } finally { dom.cleanup(); }
});
