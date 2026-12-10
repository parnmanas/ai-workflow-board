// Operators(이름 붙은 Agent Session) 화면 쪽 규칙 회귀 테스트 — docs/voice-operator.md "Operator".
// 실행: node --import tsx --test apps/client/test/voice-operator.test.mjs
//
// 고정하는 것:
//   1. operator 는 (Host, CLI, 세션 id) 셋이 모두 같은 세션이다 — CLI 만 달라도 다른 세션이다.
//   2. 화면은 operator 지침을 갖고 있지 않다 — 원본은 서버에 있고(server test/operator-instructions.test.mjs),
//      등록할 때는 짧은 알림만 보낸다. 알림이 지침을 옮겨 적거나 AGENTS.md 에 남기라고 하지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';

import { operatorForSession, operatorRegistrationNotice, parseAliasInput } from '../src/voice/operator.ts';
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
