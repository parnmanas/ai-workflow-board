// 멈춤(Stop)과 열린 요청 — docs/agent-sessions.md "멈춤". 어댑터는 fixtures/fake-stop-adapter.mjs.
//
// 고정하는 것: 멈추면 열려 있는 질문·권한 요청이 닫히고 세션이 곧 `ready` 가 된다. 어댑터가 거둔 요청은 그것만 닫힌다.
// 상태는 늘 실제 턴을 따른다 — 턴이 없는데 `busy` 로 남으면 끝낼 것이 없어 그 뒤의 메시지가 전달되지 않는다.
// 멈춤에 답하지 않는 어댑터는 유예 뒤에 내려가고, 기다리던 메시지는 다시 연 세션으로 간다.
import test from 'node:test';
import assert from 'node:assert/strict';

import { cliModulesWith } from '../dist/lib/clis/index.js';
import { sessionLab, waitFor } from './fixtures/session-lab.mjs';

const session = (t, env, options, cli) => sessionLab(t, { env, options, cli });

const KINDS = {
  question: {
    word: 'QUESTION', asked: 'elicitation_request', decided: 'elicitation_decision', waiting: 'awaiting_input', cancelled: { action: 'cancel' },
    closed: (row) => ({ id: row.payload.elicitation_id, outcome: row.payload.action, by: row.payload.decided_by }),
    answer: (s, row) => s.send('elicitation', { elicitation_id: row.payload.elicitation_id, elicitation_action: 'accept', elicitation_content: { pick: 'a' } }),
  },
  permission: {
    word: 'PERMISSION', asked: 'permission_request', decided: 'permission_decision', waiting: 'awaiting_permission', cancelled: { outcome: { outcome: 'cancelled' } },
    closed: (row) => ({ id: row.payload.request_id, outcome: row.payload.outcome, by: row.payload.decided_by }),
    answer: (s, row) => s.send('permission', { permission_request_id: row.payload.request_id, option_id: 'yes' }),
  },
};
const idOf = (row) => row.payload.elicitation_id ?? row.payload.request_id;

for (const [name, kind] of Object.entries(KINDS)) {
  for (const style of ['withdraw', 'wait']) {
    test(`Stop while a ${name} is open closes it and the session is ready at once (adapter: ${style})`, async (t) => {
      const s = await session(t, { STOP_STYLE: style });
      const turn = s.prompt(kind.word, 'asking');
      const [asked] = await s.asked(kind.asked);
      assert.equal(s.status(), kind.waiting);
      const started = Date.now();
      await s.send('cancel');
      await turn;
      assert.ok(Date.now() - started < 2_000, 'the turn ends within moments');
      assert.deepEqual(s.rows(kind.decided).map(kind.closed), [{ id: idOf(asked), outcome: name === 'question' ? 'cancel' : 'cancelled', by: 'stop' }], 'the card is closed once');
      assert.deepEqual(s.ends(), [['asking', 'cancelled']]);
      assert.equal(s.states.at(-1).status, 'ready');
      assert.equal(s.runner._snapshot()[0].busy, false);
      const received = await s.log();
      const cancel = received.findIndex((entry) => entry.method === 'session/cancel');
      assert.deepEqual(received.slice(cancel + 1).map((entry) => entry.result), [kind.cancelled], 'the adapter hears the stop first, then that its request is cancelled');

      // 화면에 남아 있던 카드를 뒤늦게 눌러도 끝난 세션이 다시 일하는 중이 되지 않는다.
      await kind.answer(s, asked);
      assert.equal(s.states.at(-1).status, 'ready');
      assert.equal(s.rows(kind.decided).length, 1);

      await s.prompt('next message');
      assert.deepEqual(s.ends().at(-1), ['next message', 'end_turn'], 'the next message runs');
    });
  }

  for (const late of ['answer', 'timeout']) {
    test(`a ${name} left open by a finished turn never marks the session busy (${late})`, async (t) => {
      const s = await session(t, {}, late === 'timeout' ? { permissionTimeoutMs: 400 } : {});
      await s.prompt(`${kind.word} LEAVE`, 'left open');
      const [asked] = s.rows(kind.asked);
      if (late === 'answer') await kind.answer(s, asked);
      await waitFor(() => s.rows(kind.decided).length === 1, 'the decision');
      assert.equal(s.states.at(-1).status, 'ready', JSON.stringify(s.states.map((state) => [state.status, state.reason])));
      assert.equal(s.status(), 'ready');
    });
  }

  test(`a ${name} the adapter withdraws closes alone, and the other request keeps waiting`, async (t) => {
    const other = KINDS[name === 'question' ? 'permission' : 'question'];
    const s = await session(t);
    const turn = s.prompt('QUESTION PERMISSION', 'two requests');
    await s.asked('permission_request');
    await s.tell(`withdraw ${name === 'question' ? 'question-1' : 'permission-2'}`);
    await waitFor(() => s.rows(kind.decided).length === 1, 'the withdrawn card to close');
    assert.equal(kind.closed(s.rows(kind.decided)[0]).by, 'agent');
    assert.equal(s.rows(other.decided).length, 0);
    assert.equal(s.states.at(-1).status, other.waiting);
    await other.answer(s, s.rows(other.asked)[0]);
    await turn;
    assert.deepEqual(s.ends(), [['two requests', 'end_turn']], 'the turn itself was not stopped');
  });
}

test('a form two requests wait for closes when both are withdrawn, and the same question can be asked again', async (t) => {
  const s = await session(t);
  const turn = s.prompt('QUESTION SAME', 'shared');
  await s.asked('elicitation_request');
  await s.tell('withdraw question-1');
  await waitFor(async () => (await s.log()).some((entry) => entry.id === 'question-1'), 'the answer to the withdrawn request');
  assert.equal(s.rows('elicitation_decision').length, 0, 'the other request still waits for this form');
  assert.equal(s.status(), 'awaiting_input');
  await s.tell('ask again');
  await s.tell('withdraw question-2');
  await s.tell('withdraw question-3');
  await waitFor(() => s.rows('elicitation_decision').length === 1, 'the form to close');
  await turn;
  assert.equal(s.rows('elicitation_request').length, 1, 'repeats shared one form');

  const again = s.prompt('QUESTION WORK', 'shared');
  await s.asked('elicitation_request', 2);
  await s.send('cancel');
  await again;
});

test('messages sent while the turn is being stopped run after it, never inside it', async (t) => {
  const s = await session(t, { STOP_STEERING: '1', STOP_DELAY_MS: '300' });
  const turn = s.prompt('QUESTION', 'stopped');
  await s.asked('elicitation_request');
  await s.send('cancel');
  await s.prompt('first held');
  await s.prompt('second held');
  await turn;
  assert.deepEqual(s.ends(), [['stopped', 'cancelled'], ['first held', 'end_turn'], ['second held', 'end_turn']]);
  assert.doesNotMatch(s.text(), /steered/);
  assert.equal(s.states.at(-1).status, 'ready');
});

// 에이전트는 결정을 기다리는 동안 아무것도 읽지 못한다. 그 메시지를 어댑터에 맡기면 멈출 때 그 턴과 함께 버려진다
// (claude-agent-acp 0.120.1 실측: `later` 로 미뤘다가 취소하며 큐에서 지운다).
test('a message sent while a request is open goes into the turn once it is decided, and runs as the next turn after Stop', async (t) => {
  const s = await session(t, { STOP_STEERING: '1' });
  const turn = s.prompt('QUESTION PERMISSION WORK', 'asking');
  await s.asked('permission_request');
  await s.prompt('while asked');
  await KINDS.permission.answer(s, s.rows('permission_request')[0]);
  assert.doesNotMatch(s.text(), /steered/, 'the question is still open');
  await KINDS.question.answer(s, s.rows('elicitation_request')[0]);
  await waitFor(() => s.text().includes('steered while asked'), 'the message in the turn');
  await s.send('cancel');
  await turn;
  assert.deepEqual(s.ends(), [['asking', 'cancelled']], 'a message the agent has taken is not sent twice');

  const stopped = s.prompt('QUESTION WORK', 'asking again');
  await s.asked('elicitation_request', 2);
  await s.prompt('held');
  await s.send('cancel');
  await stopped;
  assert.deepEqual(s.ends().slice(1), [['asking again', 'cancelled'], ['held', 'end_turn']]);
  assert.doesNotMatch(s.text(), /steered held/);
});

test('a message held for an adapter without steering is delivered by Stop', async (t) => {
  const s = await session(t);
  const turn = s.prompt('QUESTION', 'stopped');
  await s.asked('elicitation_request');
  await s.prompt('held');
  assert.equal(s.ends().length, 0);
  await s.send('cancel');
  await turn;
  assert.deepEqual(s.ends(), [['stopped', 'cancelled'], ['held', 'end_turn']]);
});

for (const word of ['QUESTION', 'WORK']) {
  test(`an adapter that ignores Stop is taken down after the grace and held messages go to the reopened session (${word})`, async (t) => {
    const s = await session(t, { STOP_STYLE: 'deaf' }, { stopTurnGraceMs: 500, closeTurnGraceMs: 200 });
    const turn = s.prompt(word, 'ignored');
    await waitFor(() => s.text().includes(`got ${word}`), 'the turn');
    await s.prompt('held before');
    const started = Date.now();
    await s.send('cancel');
    await s.send('cancel');
    await s.prompt('held after');
    await waitFor(() => s.status() === 'busy', 'the card to stop waiting');
    await turn;
    await waitFor(() => s.ends().length === 3 && s.states.at(-1).status === 'ready', 'the held messages');
    assert.ok(Date.now() - started < 5_000, 'pressing Stop again does not extend the wait, nor does an unanswered close');
    assert.deepEqual(s.ends(), [['ignored', 'cancelled'], ['held before', 'end_turn'], ['held after', 'end_turn']]);
    assert.deepEqual(s.rows('error'), [], 'a stop is not a failure, and nothing is dropped');
    assert.ok(s.rows('system').some((row) => /did not end the turn within 1s of Stop/.test(row.payload.text)), 'the page says why the process went away');
    const pids = [...new Set((await s.log()).map((entry) => entry.pid))];
    assert.equal(pids.length, 2, 'one process replaced the other');
  });
}

test('a message that arrives while the process is going down waits for it instead of opening a second one', async (t) => {
  const s = await session(t, { STOP_STYLE: 'deaf' }, { stopTurnGraceMs: 100, closeTurnGraceMs: 400 });
  const turn = s.prompt('WORK', 'ignored');
  await waitFor(() => s.text().includes('got WORK'), 'the turn');
  const before = s.runner._snapshot()[0].pid;
  await s.send('cancel');
  await waitFor(() => s.runner.liveStates().length === 0, 'the process to start going down');
  await s.prompt('arrived meanwhile');
  await turn;
  assert.throws(() => process.kill(before, 0), 'the old process was gone before the new one started');
  assert.deepEqual(s.ends(), [['ignored', 'cancelled'], ['arrived meanwhile', 'end_turn']]);
});

// 질문이 없는 턴의 멈춤은 어느 CLI 에서나 예전과 같다: 취소를 한 번 알리고, 턴은 어댑터가 끝낸다.
for (const { id } of cliModulesWith('sessions')) {
  test(`${id}: Stop on a working turn only tells the adapter, and the adapter ends the turn`, async (t) => {
    const s = await session(t, {}, {}, id);
    const turn = s.prompt('WORK', 'working');
    await waitFor(() => s.text().includes('got WORK'), 'the turn');
    const before = s.states.length;
    await s.send('cancel');
    await turn;
    assert.deepEqual(s.ends(), [['working', 'cancelled']]);
    assert.deepEqual(s.states.slice(before).map((state) => [state.status, state.reason]), [['ready', 'turn_finished']]);
    const received = (await s.log()).slice(-2);
    assert.match(received[0].method, /session\/prompt/);
    assert.equal(received[1].method, 'session/cancel');
    await s.send('cancel');
    assert.equal(s.states.at(-1).reason, 'turn_finished', 'Stop without a turn changes nothing');
    await s.prompt('next');
    assert.deepEqual(s.ends().at(-1), ['next', 'end_turn']);
  });
}
