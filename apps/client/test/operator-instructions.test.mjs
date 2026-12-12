// operator 지침의 화면 쪽 회귀 테스트 — docs/voice-operator.md "지침" · "작업 제안".
// 실행: node --import tsx --test apps/client/test/operator-instructions.test.mjs
//
// 고정하는 것:
//   1. Agent Manager 가 턴 앞에 붙인 operator 지침은 전사에서 접힌 블록으로 보인다 — 라이브 이벤트와 기록을 다시
//      읽은 이벤트가 같은 payload 라서(매니저의 `operatorInstructionsEventPayload`) 같은 블록이 된다.
//   2. 사용자가 시킨 일을 operator 가 바로 보낸 작업("사용자 요청")은 승인된 제안("사용자 승인")과 다른 라벨이다.
//   3. operator 설정 창에서 그 계정의 운영 지침을 고친다 — 고쳤을 때만 저장하고, 기본값으로 되돌릴 수 있다.
//      "지침 다시 보내기" 는 없다(지침은 AWB 가 세션을 띄울 때마다 넣는다).
import { ui, uiPattern } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, click, typeInto, React, act } from './helpers/jsdom.mjs';
import SessionTranscript from '../src/components/sessions/SessionTranscript.tsx';
import { buildTranscript, parseOperatorTaskPrompt, OPERATOR_TASK_PREFIX } from '../src/components/sessions/sessionTranscript.logic.ts';
import OperatorDialog from '../src/voice/OperatorDialog.tsx';
import { api } from '../src/api.ts';
import {
  composeOperatorInstructionsBlock,
  operatorInstructionsEventPayload,
  splitOperatorInstructionsBlock,
} from '../../agent-manager/src/lib/operator-instructions.ts';

const h = React.createElement;
const INSTRUCTIONS = { version: 'abc123def456', text: '[AWB Operator 지침]\n너는 operator "자비스" 이다.\n\n운영 지침\n위임 규칙\n- 맡길 일' };
const systemEvent = (id, kind, extra = {}) => {
  const block = splitOperatorInstructionsBlock(composeOperatorInstructionsBlock(kind, kind === 'released' ? null : INSTRUCTIONS)).block;
  return { id, seq: 1, turn_id: 't1', type: 'system', created_at: '2026-12-10T09:00:00.000Z', payload: { ...operatorInstructionsEventPayload(block), ...extra } };
};
const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

test('the manager\'s operator-instructions event becomes a folded note, whichever kind it is', () => {
  const blocks = buildTranscript([
    systemEvent('s1', 'initial'),
    systemEvent('s2', 'changed'),
    systemEvent('s3', 'applied'),
    systemEvent('s4', 'released'),
    { id: 's5', seq: 5, turn_id: 't1', type: 'system', created_at: '2026-12-10T09:00:01.000Z', payload: { text: 'Mode set to plan.' } },
  ]);
  assert.deepEqual(blocks.map((b) => b.kind), ['system', 'system', 'system', 'system', 'system']);
  assert.deepEqual(blocks.map((b) => b.operatorInstructions?.kind ?? null), ['initial', 'changed', 'applied', 'released', null]);
  assert.equal(blocks[0].operatorInstructions.version, 'abc123def456');
  assert.ok(blocks[0].operatorInstructions.detail.includes('위임 규칙'), 'the full text is kept for unfolding');
  assert.ok(blocks[1].operatorInstructions.detail.startsWith('operator 지침이 바뀌었다'), 'a changed version says so first');
  assert.ok(!blocks[2].operatorInstructions.detail.includes('위임 규칙'), 'the system-prompt marker carries no body');
  assert.equal(blocks[3].operatorInstructions.version, '', 'a release names no version');
});

test('the note is folded in the transcript and unfolds to what was attached', () => {
  const dom = setupDom();
  try {
    const blocks = buildTranscript([
      systemEvent('s1', 'changed'),
      { id: 'p1', seq: 2, turn_id: 't1', type: 'user_prompt', created_at: '2026-12-10T09:00:01.000Z', payload: { text: '지금 상태 알려 줘' } },
      { id: 's2', seq: 3, turn_id: 't1', type: 'system', created_at: '2026-12-10T09:00:02.000Z', payload: { text: 'Mode set to plan.' } },
    ]);
    const view = mount(h(SessionTranscript, { blocks, decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {} }));
    const note = document.querySelector('[data-block="operator-instructions"]');
    assert.ok(note, 'the instructions are their own block, not a user bubble');
    assert.equal(note.tagName, 'DETAILS');
    assert.equal(note.open, false, 'folded until opened');
    assert.equal(note.dataset.operatorInstructions, 'changed');
    assert.match(note.querySelector('summary').textContent, uiPattern('Operator instructions changed — v{0} was added to this turn'));
    assert.ok(note.querySelector('summary').textContent.includes('abc123def456'));
    assert.match(note.parentElement.textContent, uiPattern('🧭 AWB · operator instructions — not written by me'));
    assert.ok(note.textContent.includes('위임 규칙'), 'the attached text is there to read');
    // 사용자가 한 말은 그대로 사용자 말풍선이다 — 지침이 섞이지 않는다.
    const prompt = document.querySelector('[data-block="prompt"][data-origin="user"]');
    assert.equal(prompt.textContent, '지금 상태 알려 줘');
    assert.equal(document.querySelectorAll('[data-block="operator-instructions"]').length, 1, 'an ordinary system line stays a plain note');
    view.unmount();
  } finally { dom.cleanup(); }
});

test('a task the operator sent at the user\'s request, or on its own, is labelled apart from an approved proposal', () => {
  const direct = `${OPERATOR_TASK_PREFIX} Rolf — 사용자 요청\n테스트 돌려 줘`;
  const approved = `${OPERATOR_TASK_PREFIX} Rolf — 사용자 승인\n테스트 돌려 줘`;
  // 사용자의 말이 없는 턴에서 operator 가 스스로 보낸 것(묻지 않는 권한 모드) — 사람이 시키지도 승인하지도 않았다.
  const auto = `${OPERATOR_TASK_PREFIX} Rolf — 자동 전송\n테스트 돌려 줘`;
  assert.deepEqual(parseOperatorTaskPrompt(direct), { operator: 'Rolf', text: '테스트 돌려 줘', direct: true });
  assert.deepEqual(parseOperatorTaskPrompt(approved), { operator: 'Rolf', text: '테스트 돌려 줘' });
  assert.deepEqual(parseOperatorTaskPrompt(auto), { operator: 'Rolf', text: '테스트 돌려 줘', auto: true });
  assert.equal(parseOperatorTaskPrompt(`${OPERATOR_TASK_PREFIX} Rolf — 누군가의 말\n테스트 돌려 줘`), null, 'an unknown source is not passed off as an operator task');
  const dom = setupDom();
  try {
    const blocks = buildTranscript([
      { id: 'p1', seq: 1, turn_id: 't1', type: 'user_prompt', created_at: '2026-12-10T09:00:00.000Z', payload: { text: direct } },
      { id: 'p2', seq: 2, turn_id: 't2', type: 'user_prompt', created_at: '2026-12-10T09:01:00.000Z', payload: { text: approved } },
      { id: 'p3', seq: 3, turn_id: 't3', type: 'user_prompt', created_at: '2026-12-10T09:02:00.000Z', payload: { text: auto } },
    ]);
    assert.deepEqual(blocks.map((b) => [b.origin, b.operatorTask, !!b.operatorTaskDirect, !!b.operatorTaskAuto, b.text]), [
      ['operator-task', 'Rolf', true, false, '테스트 돌려 줘'],
      ['operator-task', 'Rolf', false, false, '테스트 돌려 줘'],
      ['operator-task', 'Rolf', false, true, '테스트 돌려 줘'],
    ]);
    const view = mount(h(SessionTranscript, { blocks, decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {} }));
    const [first, second, third] = document.querySelectorAll('[data-block="operator-task"]');
    assert.equal(third.dataset.operatorTask, 'auto');
    assert.match(third.parentElement.textContent, uiPattern('sent this on its own · no user approval — not written by me'));
    assert.equal(first.dataset.operatorTask, 'direct');
    assert.match(first.parentElement.textContent, uiPattern('delegated this · the user asked for it — not written by me'));
    assert.equal(second.dataset.operatorTask, 'approved');
    assert.match(second.parentElement.textContent, uiPattern('제안 · 사용자 승인 — 내가 쓴 말이 아닙니다'));
    view.unmount();
  } finally { dom.cleanup(); }
});

const OPERATOR = {
  id: 'op-1', account_id: 'acct-1', name: '자비스', aliases: [], manager_id: 'host-1', cli: 'claude', session_id: 's1', cwd: '/srv', title: 'operator',
  created_at: '', created_by: 'u1', updated_at: '',
};
const guidanceView = (over = {}) => ({
  account_id: 'acct-1', guidance: '위임 규칙\n- 기본', is_default: true, default_guidance: '위임 규칙\n- 기본', max_chars: 8000,
  model_tiers: { top: 'Fable 5.2', high: 'Opus 5.5', standard: 'Sonnet 5.5', light: 'Haiku 5.5' }, ...over,
});
const buttonNamed = (label) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === label);

test('the operator dialog edits the account\'s operating guidance and saves it only when changed', async (t) => {
  const dom = setupDom();
  const loaded = t.mock.method(api, 'getOperatorGuidance', async () => guidanceView());
  const savedGuidance = t.mock.method(api, 'saveOperatorGuidance', async (input) => guidanceView({ guidance: input.guidance, is_default: false }));
  const updated = t.mock.method(api, 'updateVoiceOperator', async () => ({ operator: OPERATOR }));
  try {
    let closed = 0;
    const view = mount(h(OperatorDialog, { open: true, operator: OPERATOR, onClose: () => { closed += 1; } }));
    await flush();
    assert.deepEqual(loaded.mock.calls[0].arguments, ['acct-1'], 'the guidance of the operator\'s own account is loaded');
    const box = document.querySelector(`textarea[aria-label="${ui('Operating guidance')}"]`);
    assert.ok(box, 'there is an edit box for the operating guidance');
    assert.equal(box.value, '위임 규칙\n- 기본');
    assert.match(document.querySelector('[data-operator-guidance]').textContent, /\{\{model\.top\}\} = Fable 5\.2/, 'the model placeholders show what they resolve to');
    assert.equal(Boolean(buttonNamed('지침 다시 보내기') || buttonNamed('Resend instructions')), false, 'instructions are not resent by hand any more');
    assert.equal(Boolean(buttonNamed(ui('Restore the default guidance'))), false, 'nothing to restore while the default is in use');

    // 고치지 않고 저장하면 운영 지침은 보내지 않는다.
    click(buttonNamed(ui('저장')));
    await flush();
    assert.equal(updated.mock.callCount(), 1);
    assert.equal(savedGuidance.mock.callCount(), 0);
    assert.equal(closed, 1);

    typeInto(box, '위임 규칙\n- 코딩은 맡긴다');
    assert.ok(buttonNamed(ui('Restore the default guidance')), 'an edited text can go back to the default');
    click(buttonNamed(ui('저장')));
    await flush();
    assert.deepEqual(savedGuidance.mock.calls[0].arguments, [{ account_id: 'acct-1', guidance: '위임 규칙\n- 코딩은 맡긴다' }]);

    click(buttonNamed(ui('Restore the default guidance')));
    assert.equal(box.value, '위임 규칙\n- 기본', 'restoring puts the default text back in the box');
    view.unmount();
  } finally { dom.cleanup(); }
});

test('registering a session offers a short notice, not an instructions prompt — and no guidance box yet', async (t) => {
  const dom = setupDom();
  const loaded = t.mock.method(api, 'getOperatorGuidance', async () => guidanceView());
  const created = t.mock.method(api, 'createVoiceOperator', async (input) => ({ operator: { ...OPERATOR, name: input.name } }));
  try {
    const savedCalls = [];
    const view = mount(h(OperatorDialog, {
      open: true, operator: null, session: { manager_id: 'host-1', cli: 'claude', session_id: 's1', cwd: '/srv', title: 'operator' },
      onClose() {}, onSaved: (saved, opts) => savedCalls.push([saved.name, opts]),
    }));
    await flush();
    assert.equal(loaded.mock.callCount(), 0, 'the account is not known until the operator exists');
    assert.equal(Boolean(document.querySelector('[data-operator-guidance]')), false, 'no guidance box before the operator exists');
    const notify = document.querySelector(`input[aria-label="${ui('Notify the session now')}"]`);
    assert.equal(notify.checked, true);
    typeInto(document.querySelector(`input[aria-label="${ui('Operator name')}"]`), '자비스');
    click(buttonNamed(ui('Register and notify')));
    await flush();
    assert.equal(created.mock.callCount(), 1);
    assert.deepEqual(savedCalls, [['자비스', { sendBrief: true, created: true }]]);
    view.unmount();
  } finally { dom.cleanup(); }
});
