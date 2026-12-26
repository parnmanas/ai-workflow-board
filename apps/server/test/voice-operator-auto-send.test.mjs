// 자동 전송 — docs/voice-operator.md "자동 전송".
//
// operator 세션이 사람에게 묻지 않는 권한 모드(claude bypassPermissions · codex agent-full-access)로 돌면, 사용자의 말이
// 없는 턴(작업 보고 등)에서도 send_session_message 가 제안을 거치지 않고 바로 나간다. 실제 앱과 가짜 Runtime Host 로
// 고정한다:
//   1. 권한을 묻는 모드면 보고 턴에서 여전히 보낼 수 없다 — operator_requires_proposal. 보고 안내도 "제안하세요" 다.
//   2. 묻지 않는 모드면 보고 턴에서 바로 간다. 받는 프롬프트 첫 줄이 "<operator> — 자동 전송" 이고, 기록은
//      decided_via 'auto' · 사람이 정하지 않았으므로 decided_by 없음. 보고 안내도 "바로 보내세요" 로 바뀐다.
//   3. 답 전하기(권한 요청 · 질문)와 말로 승인받아 보내기는 그 모드에서도 보고 턴에서 거절된다. 자기 자신에게도 못 보낸다.
//   4. 결과는 "네가 시킨 작업(…, 자동 전송)" 보고로 돌아오고, 그 보고 턴에서 다시 보내면 한 칸씩 깊어진다. 사람의 말
//      없이 3번까지만 이어진다(message_chain_limit) — 그 뒤에도 제안은 남길 수 있다.
//   5. 사용자가 말을 걸면 고리가 풀린다 — 그 턴의 전송은 직접 위임(사용자 요청)이고 다음 자동 전송은 다시 1 이다.
//   6. 받는 세션이 턴 중이면 기다렸다 보내고, 깊이는 행에 남아 그때 실린다.
//   7. 다른 operator 가 보낸 작업으로 도는 턴도 같은 규칙이다 — 받은 operator 의 모드가 가르고, 답 전하기는 여전히 안 된다.
//   8. 모드를 판단하는 순수 규칙: CLI 별 값 · 모르면 아님 · 두 값이 다르면 아님.
//   9. 서버가 모드를 모를 때(다시 뜬 뒤 — 목록 · 하트비트에는 모드가 없다): 보고 안내는 "보내 보고 거절되면 제안" 이고,
//      AWB 가 매니저에게 모드를 묻는다(`info`). 답이 오면 보고 턴의 전송이 그대로 나간다. 프로세스가 없다는 답은
//      모르는 채로 둔다.
//
// 실행: node --test --test-force-exit test/voice-operator-auto-send.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAgent, createUser, createAccount, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { openSseStream } from './helpers/sse-listener.mjs';
import { AgentSessionsService } from '../dist/modules/agent-sessions/agent-sessions.service.js';
import { sessionAutonomy, unattendedSessionMode } from '../dist/modules/voice/operator-autonomy.js';
import { OPERATOR_TASK_PREFIX, composeOperatorTaskPrompt, operatorTaskSource } from '../dist/modules/voice/operator-proposal.js';
import { OperatorProposalService } from '../dist/modules/voice/operator-proposal.service.js';
import { composeReportPrompt } from '../dist/modules/voice/operator-report.js';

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

test('the permission mode decides: only a session that never asks counts as unattended', () => {
  const mode = (value) => ({ category: 'mode', current_value: value });
  // CLI 별 값 — claude 는 bypassPermissions, codex 는 agent-full-access.
  assert.equal(unattendedSessionMode('claude', { current_mode: 'bypassPermissions', config_options: [mode('bypassPermissions')] }), 'bypassPermissions');
  assert.equal(unattendedSessionMode('claude', { current_mode: 'bypassPermissions', config_options: [] }), 'bypassPermissions');
  assert.equal(unattendedSessionMode('codex', { current_mode: null, config_options: [mode('agent-full-access')] }), 'agent-full-access');
  for (const asking of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk']) {
    assert.equal(unattendedSessionMode('claude', { current_mode: asking, config_options: [mode(asking)] }), null, asking);
  }
  for (const asking of ['read-only', 'agent']) {
    assert.equal(unattendedSessionMode('codex', { current_mode: asking, config_options: [mode(asking)] }), null, asking);
  }
  // 다른 CLI 의 값은 통하지 않는다.
  assert.equal(unattendedSessionMode('codex', { current_mode: 'bypassPermissions', config_options: [] }), null);
  assert.equal(unattendedSessionMode('claude', { current_mode: 'agent-full-access', config_options: [] }), null);
  // 묻지 않는 모드가 없는 CLI · 모르는 CLI.
  assert.equal(unattendedSessionMode('opencode', { current_mode: 'bypassPermissions', config_options: [] }), null);
  assert.equal(unattendedSessionMode('nope', { current_mode: 'bypassPermissions', config_options: [] }), null);
  // 모르면 아니다 — 라이브 상태가 없거나 모드를 보고받지 못했다.
  assert.equal(unattendedSessionMode('claude', null), null);
  assert.equal(unattendedSessionMode('claude', undefined), null);
  assert.equal(unattendedSessionMode('claude', { current_mode: null, config_options: [] }), null);
  assert.equal(unattendedSessionMode('claude', { current_mode: '', config_options: [{ category: 'model', current_value: 'bypassPermissions' }] }), null);
  // 두 값이 서로 다르면 아니다(모드가 바뀌는 중이거나 한쪽이 낡았다).
  assert.equal(unattendedSessionMode('claude', { current_mode: 'bypassPermissions', config_options: [mode('default')] }), null);
  assert.equal(unattendedSessionMode('claude', { current_mode: 'default', config_options: [mode('bypassPermissions')] }), null);

  // 모르는 것과 묻는 모드인 것은 다르다 — 모를 때만 매니저에게 물어 본다.
  assert.equal(sessionAutonomy('claude', { current_mode: 'bypassPermissions', config_options: [] }), 'unattended');
  assert.equal(sessionAutonomy('claude', { current_mode: 'default', config_options: [] }), 'attended');
  assert.equal(sessionAutonomy('claude', { current_mode: 'bypassPermissions', config_options: [mode('default')] }), 'attended');
  for (const unknown of [null, undefined, { current_mode: null, config_options: [] }, { current_mode: '', config_options: [{ category: 'model', current_value: 'opus' }] }]) {
    assert.equal(sessionAutonomy('claude', unknown), 'unknown');
    assert.equal(sessionAutonomy('codex', unknown), 'unknown');
  }
  // 묻지 않는 모드가 없는 CLI 는 물어 볼 것도 없다.
  assert.equal(sessionAutonomy('opencode', null), 'attended');
  assert.equal(sessionAutonomy('nope', { current_mode: 'bypassPermissions', config_options: [] }), 'attended');
});

test('the first line and the report say how the task was sent', () => {
  assert.equal(operatorTaskSource('auto'), 'auto');
  assert.equal(operatorTaskSource('direct'), 'direct');
  for (const approved of ['screen', 'voice', null, undefined, 'operator']) assert.equal(operatorTaskSource(approved), 'approved');
  assert.equal(composeOperatorTaskPrompt('Rolf', '테스트 돌려 줘', 'auto'), `${OPERATOR_TASK_PREFIX} Rolf — 자동 전송\n테스트 돌려 줘`);
  assert.equal(composeOperatorTaskPrompt('Rolf', '테스트 돌려 줘', 'direct'), `${OPERATOR_TASK_PREFIX} Rolf — 사용자 요청\n테스트 돌려 줘`);
  assert.equal(composeOperatorTaskPrompt('Rolf', '테스트 돌려 줘'), `${OPERATOR_TASK_PREFIX} Rolf — 사용자 승인\n테스트 돌려 줘`);

  const report = {
    kind: 'finished', user_id: 'u1', detail: '끝났어요.', duration_ms: 60_000, at: 0,
    session: { manager_id: 'm1', manager_name: 'rolf', cli: 'codex', cli_label: 'Codex', session_id: 's1', title: '빌드', cwd: '/srv' },
  };
  for (const lang of ['ko', 'en']) {
    const proposing = composeReportPrompt([report], lang);
    const sending = composeReportPrompt([report], lang, { autoSend: true });
    assert.match(proposing, lang === 'ko' ? /propose_session_prompt 로 제안하세요 — 사용자가 승인해야 전달됩니다/ : /propose it with propose_session_prompt — it is sent only after the user approves/);
    assert.ok(!proposing.includes('send_session_message'), 'a session that asks for permission is not told to send');
    assert.match(sending, lang === 'ko' ? /send_session_message 로 바로 보내세요/ : /send it now with send_session_message/);
    assert.ok(!sending.includes(lang === 'ko' ? '사용자가 승인해야 전달됩니다' : 'only after the user approves'));
    // 되돌리기 어려운 일은 그 모드에서도 제안으로 남긴다.
    assert.match(sending, lang === 'ko' ? /되돌리기 어려운 일은 보내지 말고 propose_session_prompt 로 제안만/ : /hard to undo.*propose_session_prompt/);
    // 모드를 모르면 보내 보게 한다 — 거절되면 제안. 되돌리기 어려운 일은 처음부터 제안이다.
    const trying = composeReportPrompt([report], lang, { autoSend: 'unknown' });
    assert.match(trying, lang === 'ko' ? /먼저 send_session_message 로 보내 보세요/ : /try send_session_message first/);
    assert.match(trying, /operator_requires_proposal/);
    assert.match(trying, lang === 'ko' ? /되돌리기 어려운 일은 보내지 말고 처음부터 propose_session_prompt 로 제안만/ : /hard to undo.*propose it from the start/);
    assert.ok(!trying.includes(lang === 'ko' ? '바로 보내세요' : 'send it now'), 'an unknown mode is not announced as a no-approval mode');
  }
  const mine = composeReportPrompt([{ ...report, delegated: { proposal_id: 'p1', operator_id: 'o1', operator_name: 'Rolf', task: '테스트 돌려 줘', auto: true } }], 'ko');
  assert.ok(mine.includes('네가 시킨 작업(Rolf, 자동 전송): "테스트 돌려 줘"'), mine);
});

test('an operator whose session never asks for permission sends follow-up work from a report turn, up to three in a row', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const base = `http://localhost:${port}`;
  const ds = app.get(getDataSourceToken());
  const sessions = app.get(AgentSessionsService);

  const ws = await createAccount(app, getDataSourceToken, 'voice-auto-send');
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
  /** 매니저가 그 세션의 권한 모드를 보고한다(어댑터의 mode). */
  const reportMode = async (cli, sessionId, mode) => {
    const res = await call(`${base}/api/agent/sessions/${host.id}/${cli}/${sessionId}`, {
      method: 'PATCH', headers: managerHeaders, body: JSON.stringify({ manager_id: host.id, current_mode: mode }),
    });
    assert.ok(res.status < 300, res.text);
  };
  const prompt = (cli, sessionId, text) => call(`${base}/api/agent-sessions/hosts/${host.id}/${cli}/sessions/${sessionId}/prompt`, {
    method: 'POST', headers: userHeaders, body: JSON.stringify({ text }),
  });
  const start = (cli, sessionId, turnId) => relay(cli, sessionId, [{ type: 'turn', payload: { phase: 'started' }, turn_id: turnId }], { status: 'busy', reason: 'turn_started' });
  const finish = (cli, sessionId, turnId, text = '끝났어요.') => relay(cli, sessionId, [
    { type: 'text', payload: { text }, turn_id: turnId },
    { type: 'turn', payload: { phase: 'finished', stop_reason: 'end_turn' }, turn_id: turnId },
  ], { status: 'ready', reason: 'turn_finished' });
  const promptsTo = (sessionId) => requests.filter((r) => r.op === 'prompt' && r.session_id === sessionId);
  const seen = new Set();
  /** operator 에게 온 다음 프롬프트(보고) — 턴을 시작해 둔다. 끝내는 것은 호출자다. */
  const nextReport = async (label, match = () => true) => {
    const report = await waitFor(() => promptsTo('op-1').find((r) => !seen.has(r.turn_id) && match(r.text)), label, 8000);
    seen.add(report.turn_id);
    await start('claude', 'op-1', report.turn_id);
    await new Promise((r) => setTimeout(r, 60));
    return report;
  };
  /** 사용자가 일할 세션에 직접 시킨 턴을 돌려 끝낸다 → 그 완료가 operator 에게 보고된다. */
  const userWork = async (sessionId, ask, answer) => {
    const work = await prompt('codex', sessionId, ask);
    assert.equal(work.status, 202, work.text);
    await start('codex', sessionId, work.body.turn_id);
    await finish('codex', sessionId, work.body.turn_id, answer);
  };

  const registered = await call(`${base}/api/voice/operators`, {
    method: 'POST', headers: userHeaders, body: JSON.stringify({ name: 'Jarvis', manager_id: host.id, cli: 'claude', session_id: 'op-1', title: 'Jarvis' }),
  });
  assert.equal(registered.status, 201, registered.text);
  const jarvis = new McpClient({
    baseUrl: base, apiKey: hostKey, clientInfo: { name: 'claude-agent-acp', version: 'test' },
    extraHeaders: { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': 'op-1' },
  });
  // operator 세션을 한 번 돌려 둔다 — 떠 있는 세션이라야 프롬프트를 바로 받는다.
  const hello = await prompt('claude', 'op-1', '안녕');
  assert.equal(hello.status, 202, hello.text);
  seen.add(hello.body.turn_id);
  await start('claude', 'op-1', hello.body.turn_id);
  await finish('claude', 'op-1', hello.body.turn_id, '안녕하세요.');

  const target = { manager_id: host.id, cli: 'codex', session_id: 'sess-work' };
  const send = (to, content) => jarvis.callTool('send_session_message', { ...to, content });
  const row = (id) => ds.getRepository('AgentSessionPromptProposal').findOne({ where: { id } });

  // 1. 권한을 묻는 모드 — 보고 턴에서는 여전히 제안만.
  await reportMode('claude', 'op-1', 'default');
  await userWork('sess-work', '빌드 고쳐 줘', '빌드를 고쳤어요.');
  const asking = await nextReport('the first report');
  assert.match(asking.text, /propose_session_prompt 로 제안하세요 — 사용자가 승인해야 전달됩니다/);
  const refused = await send(target, '테스트 돌려 줘');
  assert.equal(refused.error?.code, 'operator_requires_proposal', JSON.stringify(refused));
  assert.match(refused.error.error, /no-approval permission mode/);
  assert.equal(promptsTo('sess-work').length, 1, 'nothing left an operator that asks for permission');
  await finish('claude', 'op-1', asking.turn_id, '빌드가 고쳐졌어요.');

  // 2. 묻지 않는 모드 — 보고 턴에서 바로 간다.
  await reportMode('claude', 'op-1', 'bypassPermissions');
  await userWork('sess-work', '린트도 고쳐 줘', '린트를 고쳤어요.');
  const free = await nextReport('the report after the mode changed');
  assert.match(free.text, /send_session_message 로 바로 보내세요/);
  assert.ok(!free.text.includes('사용자가 승인해야 전달됩니다'), free.text);

  // 3. 답 전하기 · 말로 승인받아 보내기는 이 모드에서도 사용자 턴에서만. 자기 자신에게도 못 보낸다.
  const answered = await jarvis.callTool('answer_session_permission', { ...target, request_id: 'perm-x', option_id: 'allow' });
  assert.equal(answered.error?.code, 'not_user_turn', JSON.stringify(answered));
  const question = await jarvis.callTool('answer_session_question', { ...target, elicitation_id: 'q-x', action: 'accept', content: {} });
  assert.equal(question.error?.code, 'not_user_turn', JSON.stringify(question));
  const waitingProposal = await jarvis.callTool('propose_session_prompt', { ...target, text: '배포해 줘', reason: '되돌리기 어려운 일' });
  assert.equal(waitingProposal.proposal?.status, 'pending', JSON.stringify(waitingProposal));
  const voiced = await jarvis.callTool('send_session_prompt_proposal', { proposal_id: waitingProposal.proposal.id });
  assert.equal(voiced.error?.code, 'not_user_turn', 'a proposal still needs the user even when the operator never asks for permission');
  assert.equal((await send({ manager_id: host.id, cli: 'claude', session_id: 'op-1' }, '나에게')).error?.code, 'self_message');
  assert.equal(promptsTo('sess-work').length, 2, 'none of those reached the session');

  const first = await send(target, '전체 테스트를 돌려 줘');
  assert.equal(first.isError, undefined, JSON.stringify(first));
  assert.equal(first.status, 'submitted');
  assert.equal(first.via, 'auto');
  assert.equal(first.chain_depth, 1);
  assert.ok(first.delegation_id && first.turn_id);
  const delivered = promptsTo('sess-work').at(-1);
  assert.equal(delivered.text, `${OPERATOR_TASK_PREFIX} Jarvis — 자동 전송\n전체 테스트를 돌려 줘`);
  assert.equal(delivered.turn_id, first.turn_id);
  assert.equal(delivered.driver_user_id, admin.id, 'it runs as the account owner the operator works for');
  const listed = (await jarvis.callTool('list_session_prompt_proposals', {})).proposals.find((p) => p.id === first.delegation_id);
  assert.deepEqual([listed.decided_via, listed.origin, listed.status], ['auto', 'report', 'sent'], 'the record says how it went out');
  const saved = await row(first.delegation_id);
  assert.equal(saved.decided_by, null, 'no person decided an automatic send');
  assert.equal(saved.chain_depth, 1);
  await finish('claude', 'op-1', free.turn_id, '테스트를 돌리라고 보냈어요.');

  // 4. 결과가 돌아오고, 그 보고 턴에서 다시 보내면 한 칸씩 깊어진다 — 3번까지.
  let last = first;
  for (const [depth, task] of [[2, '실패한 테스트를 고쳐 줘'], [3, '변경을 커밋해 줘']]) {
    await start('codex', 'sess-work', last.turn_id);
    await finish('codex', 'sess-work', last.turn_id, `${depth - 1}번째 작업을 마쳤어요.`);
    const back = await nextReport(`the result of automatic send ${depth - 1}`, (text) => text.includes('네가 시킨 작업(Jarvis, 자동 전송)'));
    assert.ok(back.text.includes(`${depth - 1}번째 작업을 마쳤어요.`), back.text);
    const next = await send(target, task);
    assert.equal(next.isError, undefined, JSON.stringify(next));
    assert.deepEqual([next.via, next.chain_depth], ['auto', depth]);
    assert.equal(promptsTo('sess-work').at(-1).text, `${OPERATOR_TASK_PREFIX} Jarvis — 자동 전송\n${task}`);
    await finish('claude', 'op-1', back.turn_id, '이어서 보냈어요.');
    last = next;
  }
  await start('codex', 'sess-work', last.turn_id);
  await finish('codex', 'sess-work', last.turn_id, '커밋했어요.');
  const capped = await nextReport('the result of automatic send 3', (text) => text.includes('커밋했어요.'));
  const before = promptsTo('sess-work').length;
  const fourth = await send(target, '이제 푸시해 줘');
  assert.equal(fourth.error?.code, 'message_chain_limit', JSON.stringify(fourth));
  assert.match(fourth.error.error, /propose_session_prompt/);
  assert.equal(promptsTo('sess-work').length, before, 'the fourth hop without a person in between is not sent');
  const proposed = await jarvis.callTool('propose_session_prompt', { ...target, text: '이제 푸시해 줘' });
  assert.equal(proposed.proposal?.status, 'pending', 'past the limit it can still leave a proposal for the user');
  await finish('claude', 'op-1', capped.turn_id, '세 번 이어 보냈고, 푸시는 제안으로 남겼어요.');

  // 5. 사용자가 말을 걸면 고리가 풀린다 — 그 턴의 전송은 직접 위임이고, 다음 자동 전송은 다시 1 이다.
  const spoken = await prompt('claude', 'op-1', '그 세션에 정리하라고 해');
  assert.equal(spoken.status, 202, spoken.text);
  seen.add(spoken.body.turn_id);
  await start('claude', 'op-1', spoken.body.turn_id);
  await new Promise((r) => setTimeout(r, 60));
  const asked = await send(target, '작업 폴더를 정리해 줘');
  assert.equal(asked.isError, undefined, JSON.stringify(asked));
  assert.equal(asked.via, 'direct');
  assert.equal(asked.chain_depth, undefined);
  assert.equal(promptsTo('sess-work').at(-1).text, `${OPERATOR_TASK_PREFIX} Jarvis — 사용자 요청\n작업 폴더를 정리해 줘`);
  await finish('claude', 'op-1', spoken.body.turn_id, '정리하라고 보냈어요.');

  // 6. 받는 세션이 턴 중이면 기다렸다 보낸다 — 깊이는 행에 남아 배달될 때 실린다.
  await start('codex', 'sess-work', asked.turn_id);
  await userWork('sess-other', '문서 고쳐 줘', '문서를 고쳤어요.');
  const other = await nextReport('the report about another session', (text) => text.includes('문서를 고쳤어요.'));
  const queued = await send(target, '끝나면 요약도 써 줘');
  assert.equal(queued.isError, undefined, JSON.stringify(queued));
  assert.deepEqual([queued.status, queued.via, queued.chain_depth], ['queued', 'auto', 1], 'a new chain after the user spoke');
  const held = promptsTo('sess-work').length;
  await finish('claude', 'op-1', other.turn_id, '요약을 쓰라고 보냈어요.');
  assert.equal(promptsTo('sess-work').length, held, 'not pushed into the running turn');
  await finish('codex', 'sess-work', asked.turn_id, '정리했어요.');
  const late = await waitFor(() => promptsTo('sess-work').find((r) => r.text === `${OPERATOR_TASK_PREFIX} Jarvis — 자동 전송\n끝나면 요약도 써 줘`), 'the queued automatic send reaches the session');
  assert.equal(sessions.messageChainDepth(host.id, 'codex', 'sess-work'), 1, 'the turn it opens carries the depth');
  assert.equal((await row(queued.delegation_id)).delivered_turn_id, late.turn_id);

  // 7. 다른 operator 가 보낸 작업으로 도는 턴도 사용자의 말이 없는 턴이다 — 받은 operator 의 권한 모드가 가른다.
  const second = await call(`${base}/api/voice/operators`, {
    method: 'POST', headers: userHeaders, body: JSON.stringify({ name: 'Friday', manager_id: host.id, cli: 'codex', session_id: 'op-2', title: 'Friday' }),
  });
  assert.equal(second.status, 201, second.text);
  const friday = new McpClient({
    baseUrl: base, apiKey: hostKey, clientInfo: { name: 'codex-acp', version: 'test' },
    extraHeaders: { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': 'op-2' },
  });
  const greet = await prompt('codex', 'op-2', '안녕');
  assert.equal(greet.status, 202, greet.text);
  await start('codex', 'op-2', greet.body.turn_id);
  await finish('codex', 'op-2', greet.body.turn_id, '안녕하세요.');
  const again = await prompt('claude', 'op-1', '프라이데이한테 문서 세션을 마무리하라고 해');
  assert.equal(again.status, 202, again.text);
  seen.add(again.body.turn_id);
  await start('claude', 'op-1', again.body.turn_id);
  await new Promise((r) => setTimeout(r, 60));
  const handed = await send({ manager_id: host.id, cli: 'codex', session_id: 'op-2' }, '문서 세션을 마무리해 줘');
  assert.equal(handed.isError, undefined, JSON.stringify(handed));
  assert.equal(handed.via, 'direct');
  const task = await waitFor(() => promptsTo('op-2').find((r) => r.text === `${OPERATOR_TASK_PREFIX} Jarvis — 사용자 요청\n문서 세션을 마무리해 줘`), 'the task reaches the other operator');
  await start('codex', 'op-2', task.turn_id);
  await new Promise((r) => setTimeout(r, 60));
  const other2 = { manager_id: host.id, cli: 'codex', session_id: 'sess-other' };
  const fromFriday = (content) => friday.callTool('send_session_message', { ...other2, content });
  // 권한을 묻는 모드(codex 의 agent)면 받은 작업 턴에서 다시 보내지 못한다.
  await reportMode('codex', 'op-2', 'agent');
  assert.equal((await fromFriday('문서를 마무리해 줘')).error?.code, 'operator_requires_proposal');
  // 묻지 않는 모드(codex 의 agent-full-access)면 바로 간다 — 기록에는 작업 턴에서 나갔다고 남는다.
  await reportMode('codex', 'op-2', 'agent-full-access');
  const relayed = await fromFriday('문서를 마무리해 줘');
  assert.equal(relayed.isError, undefined, JSON.stringify(relayed));
  assert.deepEqual([relayed.status, relayed.via, relayed.chain_depth], ['submitted', 'auto', 1]);
  assert.equal(promptsTo('sess-other').at(-1).text, `${OPERATOR_TASK_PREFIX} Friday — 자동 전송\n문서를 마무리해 줘`);
  assert.equal((await row(relayed.delegation_id)).origin, 'task');
  // 그 턴에서도 답 전하기는 안 된다 — 받은 작업은 사용자의 승인을 싣고 오지 않는다.
  assert.equal((await friday.callTool('answer_session_permission', { ...other2, request_id: 'perm-y', option_id: 'allow' })).error?.code, 'not_user_turn');
});

test('when AWB does not know the operator\'s mode it asks the Runtime Host instead of settling for a proposal', async (t) => {
  // 서버는 라이브 모드를 메모리에만 둔다. 다시 뜬 뒤에는 매니저가 모드를 밀어 보낸 적이 없고(프로세스는 그대로 돈다),
  // 목록 · 하트비트에는 상태만 실린다 — 여기 operator 가 그 상태다: 한 번도 모드를 보고하지 않았다.
  // bootApp writes the previous server's bound port to process.env.PORT.
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const base = `http://localhost:${port}`;
  const sessions = app.get(AgentSessionsService);

  const ws = await createAccount(app, getDataSourceToken, 'voice-auto-send-unknown');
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
  const hostStream = await openSseStream(port, hostKey);
  t.after(() => hostStream.close());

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
  const modeQuestions = (sessionId) => requests.filter((r) => r.op === 'info' && r.session_id === sessionId);
  /** 매니저가 `info` 에 답한다 — `live` 는 살아 있는 프로세스의 상태(없으면 null). */
  const answerInfo = (request, live) => call(`${base}/api/agent/sessions/rpc/${request.request_id}`, {
    method: 'POST', headers: managerHeaders, body: JSON.stringify({ manager_id: host.id, ok: true, result: { session: null, settings: null, live } }),
  });
  const seen = new Set();
  const nextReport = async (label) => {
    const report = await waitFor(() => promptsTo('op-1').find((r) => !seen.has(r.turn_id)), label, 8000);
    seen.add(report.turn_id);
    await start('claude', 'op-1', report.turn_id);
    await new Promise((r) => setTimeout(r, 60));
    return report;
  };
  const userWork = async (ask, answer) => {
    const work = await prompt('codex', 'sess-work', ask);
    assert.equal(work.status, 202, work.text);
    await start('codex', 'sess-work', work.body.turn_id);
    await finish('codex', 'sess-work', work.body.turn_id, answer);
  };

  // 프로세스가 없는 세션 — 매니저가 "없다" 고 답하면 모르는 채로 남는다(상태를 지어내지 않는다).
  const absent = sessions.learnLiveMode(ws.id, admin.id, host.id, 'claude', 'op-none', 2000);
  const absentAsk = await waitFor(() => modeQuestions('op-none')[0], 'AWB asks the host about a session it knows nothing of');
  assert.equal((await answerInfo(absentAsk, null)).status < 300, true);
  await absent;
  assert.equal(sessions.liveSnapshot(host.id, 'claude', 'op-none'), null);
  await sessions.learnLiveMode(ws.id, admin.id, host.id, 'claude', 'op-none', 2000);
  assert.equal(modeQuestions('op-none').length, 1, 'it does not keep asking about a session that is not running');

  const registered = await call(`${base}/api/voice/operators`, {
    method: 'POST', headers: userHeaders, body: JSON.stringify({ name: 'Jarvis', manager_id: host.id, cli: 'claude', session_id: 'op-1', title: 'Jarvis' }),
  });
  assert.equal(registered.status, 201, registered.text);
  const jarvis = new McpClient({
    baseUrl: base, apiKey: hostKey, clientInfo: { name: 'claude-agent-acp', version: 'test' },
    extraHeaders: { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': 'op-1' },
  });
  const hello = await prompt('claude', 'op-1', '안녕');
  assert.equal(hello.status, 202, hello.text);
  seen.add(hello.body.turn_id);
  await start('claude', 'op-1', hello.body.turn_id);
  await finish('claude', 'op-1', hello.body.turn_id, '안녕하세요.');
  assert.equal(sessions.liveSnapshot(host.id, 'claude', 'op-1').current_mode, null, 'the server has a live state without a mode, as after a restart');
  assert.equal(modeQuestions('op-1').length, 0, 'a user turn needs no mode');

  // 보고가 온다 — 모드를 모르므로 "보내 보고 거절되면 제안" 이라고 안내하고, 매니저에게 모드를 묻는다. 보고는 기다리지 않는다.
  await userWork('빌드 고쳐 줘', '빌드를 고쳤어요.');
  const report = await nextReport('the report while the mode is unknown');
  assert.match(report.text, /먼저 send_session_message 로 보내 보세요/);
  assert.match(report.text, /operator_requires_proposal 로 거절되니 그때 propose_session_prompt 로 제안하세요/);
  const ask = await waitFor(() => modeQuestions('op-1')[0], 'AWB asks the host for the operator\'s mode');
  assert.equal(ask.account_id, ws.id);

  // operator 가 보낸다 — 답을 기다리는 사이에 매니저가 모드를 알려 오면 그대로 나간다.
  const target = { manager_id: host.id, cli: 'codex', session_id: 'sess-work' };
  const sending = jarvis.callTool('send_session_message', { ...target, content: '테스트 돌려 줘' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(promptsTo('sess-work').length, 1, 'nothing goes out before the mode is known');
  const answeredInfo = await answerInfo(ask, {
    status: 'busy', current_mode: 'bypassPermissions', available_modes: [{ id: 'default', name: 'Default' }, { id: 'bypassPermissions', name: 'Bypass' }], config_options: [],
  });
  assert.ok(answeredInfo.status < 300, answeredInfo.text);
  const sent = await sending;
  assert.equal(sent.isError, undefined, JSON.stringify(sent));
  assert.deepEqual([sent.status, sent.via, sent.chain_depth], ['submitted', 'auto', 1]);
  assert.equal(promptsTo('sess-work').at(-1).text, `${OPERATOR_TASK_PREFIX} Jarvis — 자동 전송\n테스트 돌려 줘`);
  assert.equal(sessions.liveSnapshot(host.id, 'claude', 'op-1').current_mode, 'bypassPermissions');
  await finish('claude', 'op-1', report.turn_id, '테스트를 돌리라고 보냈어요.');

  // 이제 아는 모드다 — 다음 보고는 "바로 보내세요" 이고 다시 묻지 않는다.
  await start('codex', 'sess-work', sent.turn_id);
  await finish('codex', 'sess-work', sent.turn_id, '테스트가 통과했어요.');
  const known = await nextReport('the report once the mode is known');
  assert.match(known.text, /send_session_message 로 바로 보내세요/);
  assert.equal(modeQuestions('op-1').length, 1, 'a known mode is not asked for again');
  await finish('claude', 'op-1', known.turn_id, '통과했어요.');

  // 매니저가 밀어 보낸 값이 물어서 얻은 값보다 새롭다 — 모드가 바뀌면 그 값을 따른다.
  const changed = await call(`${base}/api/agent/sessions/${host.id}/claude/op-1`, {
    method: 'PATCH', headers: managerHeaders, body: JSON.stringify({ manager_id: host.id, current_mode: 'default' }),
  });
  assert.ok(changed.status < 300, changed.text);
  await userWork('린트도 고쳐 줘', '린트를 고쳤어요.');
  const asking = await nextReport('the report after the mode changed');
  assert.match(asking.text, /propose_session_prompt 로 제안하세요 — 사용자가 승인해야 전달됩니다/);
  assert.equal((await jarvis.callTool('send_session_message', { ...target, content: '커밋해 줘' })).error?.code, 'operator_requires_proposal');
  assert.equal(modeQuestions('op-1').length, 1);
});
