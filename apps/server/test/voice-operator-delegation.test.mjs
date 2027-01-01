// 직접 위임 — docs/voice-operator.md "작업 제안 · 직접 위임".
//
// 사용자가 operator 에게 시킨 일은 제안을 거치지 않는다: 사용자가 말한 그 턴에서 operator 가 send_session_message 로
// 바로 보낸다. 실제 앱과 가짜 Runtime Host 로 고정한다:
//   1. 보고 턴(사람의 말이 없는 턴)에서는 여전히 보낼 수 없다 — operator_requires_proposal. (operator 세션이 사람에게
//      묻지 않는 권한 모드로 돌 때의 예외는 voice-operator-auto-send.test.mjs — 여기 operator 는 모드를 보고한 적이 없다.)
//   2. 사용자 턴에서는 바로 간다. 받는 세션의 프롬프트 첫 줄이 "<operator> — 사용자 요청" 이다.
//   3. 받는 세션이 턴 중이면 그 턴이 끝날 때까지 기다렸다가(queued) 보낸다.
//   4. 맡긴 턴이 끝나면 그 결과가 맡긴 operator 에게 "네가 시킨 작업(…, 사용자 요청)" 보고로 돌아온다.
//   5. 맡긴 턴이 승인을 기다려도 보고가 간다.
//   6. 다른 operator 에게 보낸 작업은 그 operator 의 사용자 턴이 아니다 — 받은 쪽은 그 턴에서 보내지 못한다
//      (승인 권한이 새지 않는다).
//
// 실행: node --test --test-force-exit test/voice-operator-delegation.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAgent, createUser, createAccount, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { openSseStream } from './helpers/sse-listener.mjs';
import { OPERATOR_TASK_PREFIX } from '../dist/modules/voice/operator-proposal.js';
import { OperatorProposalService } from '../dist/modules/voice/operator-proposal.service.js';

process.env.PORT = process.env.TEST_SERVER_PORT || '0';

async function call(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body, text };
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timeout waiting for ${label}`);
}

test('work the user asked an operator for goes straight to the session, and its result comes back to that operator', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const base = `http://localhost:${port}`;

  const ws = await createAccount(app, getDataSourceToken, 'voice-delegation');
  const admin = await createUser(app, getDataSourceToken, { name: 'admin', role: 'admin' });
  const userHeaders = { Authorization: `Bearer ${app.get(AuthService).createSession(admin.id)}`, 'X-Account-Id': ws.id, 'Content-Type': 'application/json' };

  const host = await createAgent(app, getDataSourceToken, ws.id, { name: 'rolf', type: 'manager' });
  const hostKey = runtimeHostKeyForAgent(host.id);
  const managerHeaders = { 'X-Agent-Key': hostKey, 'Content-Type': 'application/json' };
  const heartbeat = await call(`${base}/api/agent/instance-heartbeat`, {
    method: 'POST', headers: managerHeaders,
    body: JSON.stringify({
      instance_id: 'inst-rolf', agent_id: host.id, host_id: host.id, mode: 'manager', hostname: 'rolf', plugin_version: 'test',
      cli: 'claude', cli_adapters: ['claude', 'codex'], acp_session_clis: ['claude', 'codex'], pid: 4242, started_at: new Date().toISOString(),
    }),
  });
  assert.ok(heartbeat.status < 300, heartbeat.text);
  // send_session_message 는 Host 의 전달 연결(SSE)이 살아 있을 때만 보낸다.
  const hostStream = await openSseStream(port, hostKey);
  t.after(() => hostStream.close());
  app.get(OperatorProposalService).hostSettleMs = 0; // 방금 붙은 호스트에도 기다리던 작업을 바로 보낸다

  const requests = [];
  const onRequest = (payload) => requests.push(payload);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));
  const relay = (cli, sessionId, events, state) => call(`${base}/api/agent/sessions/${host.id}/${cli}/${sessionId}/events`, {
    method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: host.id, events, ...(state ? { state } : {}) }),
  });
  const prompt = (cli, sessionId, text) => call(`${base}/api/agent-sessions/hosts/${host.id}/${cli}/sessions/${sessionId}/prompt`, {
    method: 'POST', headers: userHeaders, body: JSON.stringify({ text }),
  });
  const start = (cli, sessionId, turnId) => relay(cli, sessionId, [{ type: 'turn', payload: { phase: 'started' }, turn_id: turnId }], { status: 'busy', reason: 'turn_started' });
  const finish = (cli, sessionId, turnId, text = '끝났어요.') => relay(cli, sessionId, [
    { type: 'text', payload: { text }, turn_id: turnId },
    { type: 'turn', payload: { phase: 'finished', stop_reason: 'end_turn' }, turn_id: turnId },
  ], { status: 'ready', reason: 'turn_finished' });
  const promptsTo = (sessionId) => requests.filter((r) => r.op === 'prompt' && r.session_id === sessionId);
  /** operator 에게 줄 선 보고 턴을 모두 받아 끝낸다 — 받은 보고 글을 돌려준다. */
  const drained = new Set();
  const drainReports = async (sessionId) => {
    const texts = [];
    for (let quiet = 0; quiet < 3;) {
      const open = promptsTo(sessionId).filter((r) => !drained.has(r.turn_id));
      if (!open.length) { quiet += 1; await new Promise((r) => setTimeout(r, 60)); continue; }
      quiet = 0;
      for (const r of open) {
        drained.add(r.turn_id);
        texts.push(r.text);
        await start('claude', sessionId, r.turn_id);
        await finish('claude', sessionId, r.turn_id, '알겠어요.');
      }
    }
    return texts;
  };

  for (const [name, sessionId] of [['Jarvis', 'op-1'], ['Friday', 'op-2']]) {
    const registered = await call(`${base}/api/voice/operators`, {
      method: 'POST', headers: userHeaders, body: JSON.stringify({ name, manager_id: host.id, cli: 'claude', session_id: sessionId, title: name }),
    });
    assert.equal(registered.status, 201, registered.text);
  }
  const mcp = (sessionId) => new McpClient({
    baseUrl: base, apiKey: hostKey, clientInfo: { name: 'claude-agent-acp', version: 'test' },
    extraHeaders: { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': sessionId },
  });
  const jarvis = mcp('op-1');
  const friday = mcp('op-2');
  // 두 operator 세션을 한 번씩 돌려 둔다 — 떠 있는 세션이라야 프롬프트를 바로 받는다(아니면 AWB 가 먼저 연다).
  for (const sessionId of ['op-1', 'op-2']) {
    const hello = await prompt('claude', sessionId, '안녕');
    assert.equal(hello.status, 202, hello.text);
    drained.add(hello.body.turn_id);
    await start('claude', sessionId, hello.body.turn_id);
    await finish('claude', sessionId, hello.body.turn_id, '안녕하세요.');
  }
  const target = { manager_id: host.id, cli: 'codex', session_id: 'sess-work' };
  const send = (client, to, content) => client.callTool('send_session_message', { ...to, content });

  // 일할 세션을 사용자가 열어 한 턴 돌려 둔다 → 그 완료가 operator 에게 보고된다.
  const work = await prompt('codex', 'sess-work', '빌드 고쳐 줘');
  assert.equal(work.status, 202, work.text);
  assert.equal(promptsTo('sess-work')[0].operator_instructions, null, 'an ordinary session is told it is not an operator');
  await start('codex', 'sess-work', work.body.turn_id);
  await finish('codex', 'sess-work', work.body.turn_id, '빌드를 고쳤어요.');

  // 1. 보고 턴 — 사람의 말이 없다. 보낼 수 없다.
  const report = await waitFor(() => requests.find((r) => r.op === 'prompt' && (r.session_id === 'op-1' || r.session_id === 'op-2') && !drained.has(r.turn_id)), 'report prompt to an operator');
  const reported = report.session_id === 'op-1' ? jarvis : friday;
  assert.match(report.operator_instructions?.version ?? '', /^[0-9a-f]{12}$/, 'a prompt to an operator session carries its instructions');
  assert.ok(report.operator_instructions.text.includes(`operator "${report.session_id === 'op-1' ? 'Jarvis' : 'Friday'}"`));
  await start('claude', report.session_id, report.turn_id);
  await new Promise((r) => setTimeout(r, 60));
  const refused = await send(reported, target, '테스트 돌려 줘');
  assert.equal(refused.error?.code, 'operator_requires_proposal', JSON.stringify(refused));
  assert.equal(promptsTo('sess-work').length, 1, 'nothing left the operator in a turn nobody spoke in');
  drained.add(report.turn_id);
  await finish('claude', report.session_id, report.turn_id, '빌드가 고쳐졌어요.');
  await drainReports('op-1');
  await drainReports('op-2');

  // 2. 사용자 턴 — 바로 간다.
  const spoken = await prompt('claude', 'op-1', '그 세션에 전체 테스트 돌리라고 해');
  assert.equal(spoken.status, 202, spoken.text);
  drained.add(spoken.body.turn_id);
  await start('claude', 'op-1', spoken.body.turn_id);
  await new Promise((r) => setTimeout(r, 60));
  const sent = await send(jarvis, target, '전체 테스트를 돌리고 실패를 고쳐 줘');
  assert.equal(sent.isError, undefined, JSON.stringify(sent));
  assert.equal(sent.status, 'submitted');
  assert.ok(sent.delegation_id && sent.turn_id);
  const delivered = promptsTo('sess-work').at(-1);
  assert.equal(delivered.text, `${OPERATOR_TASK_PREFIX} Jarvis — 사용자 요청\n전체 테스트를 돌리고 실패를 고쳐 줘`);
  assert.equal(delivered.turn_id, sent.turn_id);
  assert.equal(delivered.driver_user_id, admin.id, 'it runs as the user who asked');
  assert.equal(delivered.operator_instructions, null);

  // 3. 받는 세션이 턴 중이면 기다렸다가 보낸다.
  await start('codex', 'sess-work', sent.turn_id);
  const waiting = await send(jarvis, target, '끝나면 커밋도 해 줘');
  assert.equal(waiting.isError, undefined, JSON.stringify(waiting));
  assert.equal(waiting.status, 'queued', 'a busy session gets it when its turn ends');
  assert.equal(promptsTo('sess-work').length, 2, 'not pushed into the running turn');
  const mine = await jarvis.callTool('list_session_prompt_proposals', {});
  assert.deepEqual(mine.proposals.filter((p) => p.decided_via === 'direct').map((p) => p.status).sort(), ['queued', 'sent']);
  await finish('claude', 'op-1', spoken.body.turn_id, '테스트 돌리라고 보냈어요.');

  // 4. 맡긴 턴이 끝났다 → 맡긴 operator 에게 결과 보고, 그리고 기다리던 작업이 나간다.
  await finish('codex', 'sess-work', sent.turn_id, '테스트 312개 모두 통과했어요.');
  const second = await waitFor(() => promptsTo('sess-work')[2], 'the queued task reaches the session');
  assert.equal(second.text, `${OPERATOR_TASK_PREFIX} Jarvis — 사용자 요청\n끝나면 커밋도 해 줘`);
  const results = await waitFor(async () => {
    const texts = await drainReports('op-1');
    return texts.find((text) => text.includes('네가 시킨 작업(Jarvis, 사용자 요청): "전체 테스트를 돌리고 실패를 고쳐 줘"')) || null;
  }, 'the result returns to the operator that delegated it');
  assert.ok(results.includes('테스트 312개 모두 통과했어요.'), results);
  assert.ok(!promptsTo('op-2').some((r) => r.text.includes('테스트 312개')), 'the other operator is not told about someone else\'s task');

  // 5. 맡긴 턴이 승인을 기다린다 → 그것도 맡긴 operator 에게 간다.
  await start('codex', 'sess-work', second.turn_id);
  await relay('codex', 'sess-work', [{
    type: 'permission_request', turn_id: second.turn_id,
    payload: { request_id: 'perm-1', tool_call_id: 'tool-1', title: 'git commit', kind: 'execute', options: [{ option_id: 'allow', name: '이번만 허용', kind: 'allow_once' }, { option_id: 'deny', name: '거부', kind: 'reject_once' }] },
  }], { status: 'awaiting_permission', reason: 'permission' });
  const asking = await waitFor(async () => {
    const texts = await drainReports('op-1');
    return texts.find((text) => text.includes('git commit')) || null;
  }, 'the pending approval is reported to the delegating operator', 8000);
  assert.ok(asking.includes('네가 시킨 작업(Jarvis, 사용자 요청): "끝나면 커밋도 해 줘"'), asking);

  // 6. 다른 operator 에게 보낸 작업 — 받은 쪽에게 그 턴은 사용자 턴이 아니다.
  const again = await prompt('claude', 'op-1', '프라이데이한테 상태 물어봐');
  assert.equal(again.status, 202, again.text);
  drained.add(again.body.turn_id);
  await start('claude', 'op-1', again.body.turn_id);
  await new Promise((r) => setTimeout(r, 60));
  const toOperator = await send(jarvis, { manager_id: host.id, cli: 'claude', session_id: 'op-2' }, '지금 무슨 일을 하고 있는지 알려 줘');
  assert.equal(toOperator.isError, undefined, JSON.stringify(toOperator));
  const task = await waitFor(() => promptsTo('op-2').find((r) => r.text.startsWith(`${OPERATOR_TASK_PREFIX} Jarvis — 사용자 요청\n`)), 'the task reaches the other operator');
  drained.add(task.turn_id);
  await start('claude', 'op-2', task.turn_id);
  await new Promise((r) => setTimeout(r, 60));
  const leaked = await send(friday, target, '배포해 줘');
  assert.equal(leaked.error?.code, 'operator_requires_proposal', 'a task from another operator does not carry the user\'s approval onward');
  assert.ok(!promptsTo('sess-work').some((r) => r.text.includes('배포해 줘')));
  const proposed = await friday.callTool('propose_session_prompt', { ...target, text: '배포해 줘' });
  assert.equal(proposed.proposal?.status, 'pending', 'it can still propose — the user decides');

  // 7. 승인을 기다리는 세션에 쌓인 작업 — 사용자가 멈추면 매니저가 카드를 닫고 턴을 끝낸다. 그때 나간다(agent-sessions.md "멈춤").
  const held = await send(jarvis, target, '멈춘 뒤에 이걸 해 줘');
  assert.equal(held.status, 'queued', JSON.stringify(held));
  const before = promptsTo('sess-work').length;
  const stop = await call(`${base}/api/agent-sessions/hosts/${host.id}/codex/sessions/sess-work/cancel`, { method: 'POST', headers: userHeaders });
  assert.equal(stop.status, 202, stop.text);
  assert.equal(requests.at(-1).op, 'cancel');
  await relay('codex', 'sess-work', [{ type: 'permission_decision', turn_id: second.turn_id, payload: { request_id: 'perm-1', outcome: 'cancelled', option_id: null, decided_by: 'stop' } }], { status: 'busy', reason: 'stop' });
  assert.equal(promptsTo('sess-work').length, before, 'the stopped turn has not ended yet');
  await relay('codex', 'sess-work', [{ type: 'turn', turn_id: second.turn_id, payload: { phase: 'finished', stop_reason: 'cancelled' } }], { status: 'ready', last_error: null, reason: 'turn_finished' });
  const freed = await waitFor(() => promptsTo('sess-work')[before], 'the held task reaches the stopped session');
  assert.ok(freed.text.endsWith('멈춘 뒤에 이걸 해 줘'), freed.text);
});
