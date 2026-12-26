// 작업 보고 — docs/voice-operator.md "작업 보고".
//
// AWB 를 거쳐 연결된 세션의 턴이 끝나거나(오류 포함) 사용자의 결정을 기다리면, AWB 가 알아채 operator 에게
// 보고하고, operator 가 쓴 요약이 사용자에게 간다. 고정하는 것:
//   1. 받을 operator: 같은 호스트(여럿이면 최근에 대화한 쪽), 없으면 가장 최근에 대화한 operator, 기록이
//      없으면 등록 순서. 대화 시각은 AWB 가 보낸 보고 턴이 아니라 사용자가 시작한 턴으로 센다.
//   2. 보고는 operator 세션에 대신 보낸 프롬프트다 — 장비 · CLI · 제목 · 길이 · 마지막 답(권한 요청이면 무엇을
//      허락할지와 선택지)을 싣고, 그 턴이 끝나면 operator 의 답이 `operator_report` 알림으로 driver 에게 간다.
//      화면 이동은 결정이 필요한 세션이 먼저다.
//   3. 사용자가 그 세션 화면을 보고 있어도 operator 에게는 보고한다("보고 있음") — 다만 소리로는 전하지 않는다
//      (operator 는 기록만, 짧게 확인). 끝난 턴의 보고에는 그 턴에서 정해진 것(권한 선택 · 질문의 답)이 실린다.
//   4. operator 가 바쁘면 줄 세웠다가 한가해질 때 묶어서 한 번에 보낸다.
//   5. 조용히 버리지 않는다: 닿지 못하면 다음 operator, 아무도 안 되거나 operator 가 답하지 못하면(턴 실패),
//      결정이 급한데 operator 가 계속 바쁘면 템플릿 문장으로 직접 알린다.
//   6. operator 자신의 턴은 보고하지 않는다 — 사용자가 그 화면을 떠나 있으면 operator 의 답을 그대로 들려준다.
//
// 실행: node --test test/voice-operator-reports.test.mjs (dist 필요)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { encrypt } from '../dist/services/encryption.service.js';
import { activityEvents } from '../dist/services/activity.service.js';
import { invalidateVoiceConfig } from '../dist/modules/voice/voice-config.js';
import { VoiceService } from '../dist/modules/voice/voice.service.js';
import { VoiceAnnouncerService } from '../dist/modules/voice/voice-announcer.service.js';
import { OperatorReportService, URGENT_REPORT_WAIT_MS } from '../dist/modules/voice/operator-report.service.js';
import { VoicePresenceService } from '../dist/modules/voice/voice-presence.service.js';
import { VoiceSupportService, operatorReportsEnabled } from '../dist/modules/voice/voice-support.service.js';
import { OPERATORS_SETTING_KEY, invalidateOperatorCache } from '../dist/modules/voice/operator-config.js';
import { OPERATOR_REPORT_PREFIX, composeReportPrompt, mergeReport, reportRecipients, routeOperators } from '../dist/modules/voice/operator-report.js';

process.env.ENCRYPTION_KEY ??= 'voice-operator-reports-test-key';

const operator = (id, managerId, over = {}) => ({
  id, name: id, aliases: [], manager_id: managerId, cli: 'claude', session_id: `op-${id}`, cwd: '/home/parn/awb-operator', title: '',
  account_id: 'ws-1', last_conversation_at: '', created_at: '', created_by: 'u1', updated_at: '', ...over,
});

function setup(operators, { prompt, proposals = [], hosts = {} } = {}) {
  const settings = {
    'voice.tts.provider': 'openai',
    'voice.openai.api_key': 'sk-test',
    'voice.stt.languages': 'ko,en',
  };
  const rows = Object.entries(settings).map(([key, value]) => ({ key, value: key.endsWith('.api_key') ? encrypt(value) : value }));
  const stored = new Map([[OPERATORS_SETTING_KEY, { key: OPERATORS_SETTING_KEY, value: JSON.stringify(operators) }]]);
  const repos = {
    RuntimeHost: { findOneBy: async ({ id }) => ({ id, account_id: 'ws-1', is_active: 1, ...hosts[id] }) },
    Account: { findOneBy: async ({ id }) => ({ id, owner_user_id: 'u1' }) },
    SystemSetting: {
      find: async () => rows,
      findOne: async ({ where }) => (stored.has(where.key) ? { ...stored.get(where.key) } : null),
      create: (v) => ({ ...v }),
      save: async (row) => { stored.set(row.key, { ...row }); return row; },
      remove: async (row) => { stored.delete(row.key); return row; },
    },
    AgentSessionCliSetting: { findOne: async () => null },
    // 작업 제안 — 어느 턴이 operator 가 시킨 것인지(delivered_turn_id).
    AgentSessionPromptProposal: {
      findOne: async ({ where }) => proposals.find((p) => Object.entries(where).every(([k, v]) => p[k] === v)) ?? null,
    },
  };
  const dataSource = { getRepository: (name) => repos[name] };
  const log = { warn() {}, error() {}, info() {}, debug() {} };
  invalidateVoiceConfig();
  invalidateOperatorCache();
  const voice = new VoiceService(dataSource, log);
  const prompts = [];
  let turn = 0;
  const prompter = {
    promptOnBehalf: async (accountId, userId, managerId, cli, sessionId, text) => {
      if (prompt) await prompt({ managerId, sessionId });
      const turn_id = `report-turn-${++turn}`;
      prompts.push({ accountId, userId, managerId, cli, sessionId, text, turn_id });
      return { turn_id, live: {} };
    },
  };
  const presence = new VoicePresenceService();
  const reports = new OperatorReportService(dataSource, prompter, log);
  const support = new VoiceSupportService(dataSource, log);
  const announcer = new VoiceAnnouncerService(dataSource, voice, log, reports, presence, support);
  announcer.onModuleInit();
  const heard = [];
  const onAnnounce = (p) => heard.push(p);
  activityEvents.on('voice_announcement', onAnnounce);
  const teardown = () => {
    announcer.onModuleDestroy();
    activityEvents.removeListener('voice_announcement', onAnnounce);
  };
  const storedOperators = () => JSON.parse(stored.get(OPERATORS_SETTING_KEY).value);
  return { heard, prompts, presence, reports, support, dataSource, log, teardown, storedOperators };
}

const flush = () => new Promise((r) => setTimeout(r, 30));
const session = (managerId, sessionId, over = {}) => ({
  manager_id: managerId, manager_name: managerId === 'host-rolf' ? 'rolf' : 'ragnar', cli: 'codex', session_id: sessionId,
  title: '배포 정리', cwd: '/home/parn/repo', status: 'ready', driver_user_id: 'u1', ...over,
});
const update = (s, reason) => activityEvents.emit('agent_session_update', { session: s, reason, driver_user_id: 'u1', timestamp: new Date().toISOString() });
const event = (s, type, payload, turnId) => activityEvents.emit('agent_session_event', {
  manager_id: s.manager_id, cli: s.cli, session_id: s.session_id, driver_user_id: 'u1',
  event: { id: `${type}-${Math.random()}`, seq: 0, turn_id: turnId, type, payload, created_at: new Date().toISOString() },
});

test('nonblocking Codex questions reach the operator while the source session remains busy', async (t) => {
  const { prompts, heard, teardown } = setup([operator('Jarvis', 'host-rolf')]);
  t.after(teardown);
  const source = session('host-rolf', 'async-source', { status: 'busy' });
  event(source, 'elicitation_request', {
    elicitation_id: 'async-q', mode: 'form', async: true, message: '어떤 설명을 먼저 듣고 싶으세요?',
    schema: { type: 'object', properties: { q_1: { type: 'string', oneOf: [{ const: '짧은 요약', title: '짧은 요약' }, { const: '자세한 설명', title: '자세한 설명' }] } }, required: ['q_1'] },
  }, 'source-turn');
  update(source, 'async_question');
  await flush();
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].text.includes('어떤 설명을 먼저 듣고 싶으세요?'));
  assert.ok(prompts[0].text.includes('짧은 요약'));
  assert.ok(prompts[0].text.includes('answer_session_question'));
  assert.equal(heard.length, 0, 'cue follows the operator summary');
});
/** 세션 턴 하나를 끝낸다(답 → 끝). */
function finishTurn(s, turnId, answer) {
  event(s, 'text', { text: answer }, turnId);
  event(s, 'turn', { phase: 'finished', stop_reason: 'end_turn' }, turnId);
  update(s, 'turn_finished');
}
const opSession = (op) => ({ manager_id: op.manager_id, manager_name: 'rolf', cli: op.cli, session_id: op.session_id, title: '', cwd: op.cwd, status: 'ready', driver_user_id: 'u1' });

test('routing: same host first, else the operator talked to most recently, else registration order', () => {
  const a = operator('a', 'host-rolf');
  const b = operator('b', 'host-ragnar', { last_conversation_at: '2026-10-04T10:00:00.000Z' });
  const c = operator('c', 'host-ralf', { last_conversation_at: '2026-10-04T11:00:00.000Z' });
  const d = operator('d', 'host-rolf', { last_conversation_at: '2026-10-04T09:00:00.000Z' });
  const ids = (list) => list.map((op) => op.id).join(',');
  assert.equal(ids(routeOperators([a, b, c, d], 'host-rolf')), 'd,a,c,b', 'same host first — the one talked to more recently ahead');
  assert.equal(ids(routeOperators([a, b, c, d], 'host-mac')), 'c,b,d,a', 'no operator on that host — most recent conversation');
  assert.equal(ids(routeOperators([a, operator('e', 'host-x')], 'host-mac')), 'a,e', 'no history — registration order');
  assert.equal(ids(routeOperators([b, c], 'host-mac', new Map([['b', Date.parse('2026-10-04T12:00:00.000Z')]]))), 'b,c', 'a conversation this process saw beats the stored time');
});

test('work reports skip the session-check operator unless it is the only one', async (t) => {
  const checker = operator('checker', 'host-rolf', { session_checker: true, last_conversation_at: new Date().toISOString() });
  const jarvis = operator('jarvis', 'host-ragnar');
  assert.deepEqual(reportRecipients([checker, jarvis]).map((op) => op.id), ['jarvis']);
  assert.deepEqual(reportRecipients([checker]).map((op) => op.id), ['checker'], 'with no other operator the news is not lost');
  const { prompts, teardown } = setup([checker, jarvis]);
  t.after(teardown);
  finishTurn(session('host-rolf', 'checked-host-session'), 't1', '끝났어요.');
  await flush();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].sessionId, 'op-jarvis', 'the checker on the same host does not take the report');
});

test('a finished turn is reported to the same-host operator; its summary reaches the driver', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  const friday = operator('friday', 'host-ragnar', { last_conversation_at: new Date().toISOString() });
  const { heard, prompts, teardown } = setup([jarvis, friday]);
  t.after(teardown);
  const s = session('host-rolf', 's1');
  event(s, 'text', { text: '확인해 볼게요.' }, 't1');
  event(s, 'tool_call', { tool_call_id: 'x' }, 't1');
  finishTurn(s, 't1', '배포가 끝났고 테스트 280개가 모두 통과했어요.');
  await flush();
  assert.equal(prompts.length, 1);
  assert.deepEqual([prompts[0].managerId, prompts[0].sessionId, prompts[0].userId, prompts[0].accountId], ['host-rolf', 'op-jarvis', 'u1', 'ws-1'],
    'the same-host operator wins over the more recently used one elsewhere');
  const text = prompts[0].text;
  assert.ok(text.startsWith(OPERATOR_REPORT_PREFIX));
  assert.match(text, /알림음만 보냅니다/);
  assert.match(text, /사용자가.*물으면 그때/);
  assert.match(text, /1\. 완료 — rolf \/ Codex · '배포 정리'/);
  assert.match(text, /작업 폴더: \/home\/parn\/repo/);
  assert.match(text, /테스트 280개가 모두 통과했어요/);
  assert.equal(heard.length, 0, 'the session itself says nothing — the operator does');

  // operator 의 보고 턴이 끝난다 → 그 답이 요약으로 driver 에게.
  const op = opSession(jarvis);
  event(op, 'turn', { phase: 'started' }, prompts[0].turn_id);
  finishTurn(op, prompts[0].turn_id, '롤프의 배포 정리 세션이 끝났어요. 테스트 280개가 모두 통과했습니다.\n\n| 표 | 상세 |');
  await flush();
  assert.equal(heard.length, 1);
  assert.equal(heard[0].kind, 'operator_report');
  assert.equal(heard[0].user_id, 'u1');
  assert.equal(heard[0].text, '롤프의 배포 정리 세션이 끝났어요. 테스트 280개가 모두 통과했습니다.');
  assert.deepEqual(heard[0].operator, { id: 'jarvis', name: 'jarvis' });
  assert.deepEqual(heard[0].target, { type: 'session', manager_id: 'host-rolf', cli: 'codex', session_id: 's1' }, 'tapping it opens the session that finished');
});

test('a session the user is looking at is still reported — quietly', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  const { heard, prompts, presence, teardown } = setup([jarvis]);
  t.after(teardown);
  const s = session('host-rolf', 's1');
  presence.update('u1', 'tab-1', { manager_id: 'host-rolf', cli: 'codex', session_id: 's1' }, true);
  finishTurn(s, 't1', '끝났어요.');
  await flush();
  assert.equal(prompts.length, 1, 'the operator hears about it even though the user is watching');
  assert.match(prompts[0].text, /모두 사용자가 그 세션 화면에서 보고 있던 것이라 소리로 전하지 않습니다/);
  assert.match(prompts[0].text, /1\. 완료 — rolf \/ Codex · '배포 정리'.* · 보고 있음/);
  finishTurn(opSession(jarvis), prompts[0].turn_id, '확인했어요.');
  await flush();
  assert.equal(heard.length, 0, 'nothing is spoken — the user already sees it');

  // 탭이 숨었다 — 보고도 하고 소리로도 전한다.
  presence.update('u1', 'tab-1', { manager_id: 'host-rolf', cli: 'codex', session_id: 's1' }, false);
  finishTurn(s, 't2', '또 끝났어요.');
  await flush();
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1].text, /보고 있음/);
  finishTurn(opSession(jarvis), prompts[1].turn_id, '롤프의 배포 정리 세션이 또 끝났어요.');
  await flush();
  assert.equal(heard.length, 1);
  assert.equal(heard[0].kind, 'operator_report');
});

test('a mixed batch speaks only about what the user did not see', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  let busy = true;
  const { heard, prompts, presence, teardown } = setup([jarvis], {
    prompt: async () => { if (busy) throw Object.assign(new Error('busy'), { code: 'session_busy' }); },
  });
  t.after(teardown);
  presence.update('u1', 'tab-1', { manager_id: 'host-rolf', cli: 'codex', session_id: 'seen' }, true);
  finishTurn(session('host-rolf', 'seen', { title: '보는 중' }), 't1', '하나.');
  finishTurn(session('host-rolf', 'unseen', { title: '안 보는 중' }), 't2', '둘.');
  await flush();
  busy = false;
  const op = opSession(jarvis);
  event(op, 'turn', { phase: 'started' }, 'user-turn');
  finishTurn(op, 'user-turn', '네.');
  await flush();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].text, /"보고 있음" 표시가 붙은 건은 사용자가 이미 화면에서 보고 있으니 요약에서 빼세요/);
  finishTurn(op, prompts[0].turn_id, "롤프의 '안 보는 중' 세션이 끝났어요.");
  await flush();
  const reports = heard.filter((h) => h.kind === 'operator_report'); // ("네." 는 operator 자신의 대화 턴 — operator_reply)
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].target, { type: 'session', manager_id: 'host-rolf', cli: 'codex', session_id: 'unseen' }, 'tapping opens the one the user did not see');
});

test('a finished turn carries what was decided in it — the operator learns the outcome', async (t) => {
  const { prompts, teardown } = setup([operator('jarvis', 'host-rolf')]);
  t.after(teardown);
  const s = session('host-rolf', 's7', { title: '배포' });
  event(s, 'permission_request', { request_id: 'r1', title: 'Run npm publish', options: [{ option_id: 'a', name: 'Allow once' }, { option_id: 'r', name: 'Reject' }] }, 't1');
  event(s, 'permission_decision', { request_id: 'r1', outcome: 'selected', option_id: 'a', decided_by: 'user' }, 't1');
  event(s, 'elicitation_request', { elicitation_id: 'q1', mode: 'form', message: '어느 방식?', schema: {} }, 't1');
  event(s, 'elicitation_decision', { elicitation_id: 'q1', action: 'accept', content: { mode: 'rolling' }, decided_by: 'user' }, 't1');
  finishTurn(s, 't1', '배포를 마쳤어요.');
  await flush();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].text, /이 턴에서 정해진 것:\n\s+- 'Run npm publish' → Allow once \(사용자\)\n\s+- '어느 방식\?' → mode=rolling \(사용자\)/);
  assert.match(prompts[0].text, /배포를 마쳤어요/);
});

test('a permission request is reported with what to allow; the summary points at that session', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  const { heard, prompts, teardown } = setup([jarvis]);
  t.after(teardown);
  const s = session('host-ragnar', 's9', { title: '모델 서버' });
  event(s, 'permission_request', {
    request_id: 'r1', title: 'Run npm publish', options: [{ option_id: 'a', name: 'Allow once' }, { option_id: 'r', name: 'Reject' }],
  }, 't1');
  update({ ...s, status: 'awaiting_permission' }, 'permission');
  await flush();
  assert.equal(prompts.length, 1, 'no operator on ragnar — the only one gets it');
  assert.match(prompts[0].text, /1\. 승인 필요 — ragnar \/ Codex · '모델 서버'/);
  assert.match(prompts[0].text, /요청: Run npm publish\n\s+선택지: 1\) Allow once {2}2\) Reject/);
  assert.match(prompts[0].text, /answer_session_permission\(manager_id="host-ragnar", cli="codex", session_id="s9", request_id="r1", option_id=1\)"a" 2\)"r"\)/);
  assert.match(prompts[0].text, /이 보고에서는 아무것도 승인하거나 답하지 마세요/);
  finishTurn(opSession(jarvis), prompts[0].turn_id, "ragnar의 모델 서버 세션이 npm publish 실행 허락을 기다려요. 세션 화면에서 허용하거나 거부해 주세요.");
  await flush();
  assert.equal(heard.length, 1);
  assert.deepEqual(heard[0].target, { type: 'session', manager_id: 'host-ragnar', cli: 'codex', session_id: 's9' });
});

test('a busy operator gets the reports together once it is free', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  let busy = true;
  const { prompts, teardown } = setup([jarvis], {
    prompt: async () => { if (busy) throw Object.assign(new Error('A turn is already in progress.'), { code: 'session_busy' }); },
  });
  t.after(teardown);
  finishTurn(session('host-rolf', 's1', { title: '하나' }), 't1', '첫 번째 끝.');
  finishTurn(session('host-rolf', 's2', { title: '둘' }), 't2', '두 번째 끝.');
  await flush();
  assert.equal(prompts.length, 0, 'queued while the operator talks with the user');
  busy = false;
  // 사용자와의 대화 턴이 끝났다 → 줄 선 보고를 묶어서 보낸다.
  const op = opSession(jarvis);
  event(op, 'turn', { phase: 'started' }, 'user-turn');
  finishTurn(op, 'user-turn', '네, 알겠습니다.');
  await flush();
  assert.equal(prompts.length, 1, 'one prompt for both');
  assert.match(prompts[0].text, /소식 2건/);
  assert.match(prompts[0].text, /1\. 완료 — rolf \/ Codex · '하나'/);
  assert.match(prompts[0].text, /2\. 완료 — rolf \/ Codex · '둘'/);
});

test('an unreachable operator passes the report on; with no one left it is announced directly', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  const friday = operator('friday', 'host-ragnar');
  const offline = new Set(['host-rolf']);
  const { heard, prompts, teardown } = setup([jarvis, friday], {
    prompt: async ({ managerId }) => {
      if (offline.has(managerId)) throw Object.assign(new Error('This Runtime Host is not connected right now.'), { code: 'host_offline' });
    },
  });
  t.after(teardown);
  finishTurn(session('host-rolf', 's1'), 't1', '끝났어요.');
  await flush();
  assert.deepEqual(prompts.map((p) => p.sessionId), ['op-friday'], 'rolf is down — the next operator gets it');
  finishTurn(opSession(friday), prompts[0].turn_id, '롤프 세션이 끝났어요.');
  await flush();
  assert.equal(heard.length, 1);

  offline.add('host-ragnar');
  update({ ...session('host-rolf', 's2'), status: 'error', last_error: 'boom' }, 'turn_failed');
  await flush();
  assert.equal(prompts.length, 1);
  assert.equal(heard.length, 2, 'nobody to report to — said directly instead of dropped');
  assert.equal(heard[1].kind, 'session_turn_failed');
  assert.equal(heard[1].text, "rolf의 Codex 세션 '배포 정리'에서 오류가 났어요.");
});

test('a report waits while the operator\'s host is reconnecting, and moves on when it stays away', async (t) => {
  // 배포로 서버가 다시 뜨면 모든 operator 의 호스트가 잠시 끊긴다 — 그때 다음 후보로 넘기면 아무에게도 닿지 않는다.
  const jarvis = operator('jarvis', 'host-rolf');
  let offline = true;
  const hosts = { 'host-rolf': { last_seen_at: new Date(Date.now() - 20_000) } };
  const { heard, prompts, reports, teardown } = setup([jarvis], {
    hosts,
    prompt: async () => { if (offline) throw Object.assign(new Error('This Runtime Host is not connected right now.'), { code: 'host_offline' }); },
  });
  t.after(teardown);
  finishTurn(session('host-rolf', 's1'), 't1', '끝났어요.');
  await flush();
  assert.deepEqual([prompts.length, heard.length], [0, 0], 'it was here a moment ago — the report waits');
  offline = false;
  await reports.sweep();
  assert.equal(prompts.length, 1, 'delivered once the host is back');
  finishTurn(opSession(jarvis), prompts[0].turn_id, '롤프 세션이 끝났어요.');
  await flush();
  assert.equal(heard.length, 1);

  offline = true;
  finishTurn(session('host-rolf', 's2'), 't2', '이것도 끝났어요.');
  await flush();
  hosts['host-rolf'].last_seen_at = new Date(Date.now() - 4 * 60_000);
  await reports.sweep();
  assert.equal(heard.length, 2, 'no word for minutes — the user hears it directly');
  assert.equal(heard[1].kind, 'session_turn_finished');
});

test('a task that could not be delivered is told to the operator that sent it, else to the user directly', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  const friday = operator('friday', 'host-ragnar', { last_conversation_at: new Date().toISOString() });
  const { heard, prompts, reports, teardown } = setup([jarvis, friday]);
  t.after(teardown);
  const undelivered = {
    kind: 'undelivered', user_id: 'u1', detail: 'The Runtime Host did not reconnect within 30 minutes.', duration_ms: null, at: Date.now(),
    session: { manager_id: 'host-ralf', manager_name: 'ralf', cli: 'codex', cli_label: 'Codex', session_id: 's9', title: '라이트', cwd: '' },
    delegated: { proposal_id: 'p9', operator_id: 'jarvis', operator_name: 'jarvis', task: '라이트를 구워 줘', direct: true },
  };
  const handedOver = [];
  reports.onHandedOver((batch) => handedOver.push(...batch.map((r) => r.delegated?.proposal_id)));
  await reports.submitOrAnnounce(undelivered);
  assert.deepEqual(prompts.map((p) => p.sessionId), ['op-jarvis'], 'to the operator that sent it, not the one talked to last');
  assert.deepEqual(handedOver, ['p9'], 'the sender learns that it was passed on');
  for (const [lang, parts] of [
    ['ko', ['1. 전달 못 함 — ralf / Codex', '전달하지 못한 이유', '네가 시킨 작업(jarvis, 사용자 요청): "라이트를 구워 줘"', '거두기: withdraw_session_prompt_proposal(proposal_id="p9")', '거두기가 거절되면 이미 나간 것이니 다시 보내지 마세요']],
    ['en', ['1. not delivered — ralf / Codex', 'Why it was not delivered', 'Withdraw with: withdraw_session_prompt_proposal(proposal_id="p9")', 'if withdrawing is refused it already went out, so do not send it again']],
  ]) {
    const text = composeReportPrompt([undelivered], lang);
    for (const part of [...parts, undelivered.detail]) assert.ok(text.includes(part), `${lang}: ${part}\n${text}`);
    assert.ok(!text.includes(lang === 'ko' ? '표시가 붙은 건은 네가 다른 세션에 보낸 작업' : 'are results of work you sent'), 'there is no result to summarise');
  }

  // 줄 서 있는 동안 그 세션의 다른 소식이 이것을 대신하지 않고, 이것도 세션의 소식을 대신하지 않는다.
  const news = { ...undelivered, kind: 'finished', delegated: undefined };
  assert.deepEqual(mergeReport(mergeReport([undelivered], news), { ...undelivered, delegated: { ...undelivered.delegated, proposal_id: 'p10' } }).map((r) => r.kind), ['undelivered', 'finished', 'undelivered']);

  // 다시 보냈거나 거둔 작업의 소식은 줄에서 뺀다(jarvis 는 아직 첫 보고 턴을 돌고 있다).
  await reports.submitOrAnnounce({ ...undelivered, delegated: { ...undelivered.delegated, proposal_id: 'p10' } });
  reports.dropTaskNotice('p10');
  finishTurn(opSession(jarvis), prompts[0].turn_id, '랄프가 꺼져 있어 라이트 작업을 맡기지 못했어요.');
  await flush();
  assert.equal(prompts.length, 1);
  assert.equal(heard.at(-1).kind, 'operator_report');

  // operator 에게 닿지 못하면 사용자에게 직접.
  const { heard: direct, reports: alone, teardown: off } = setup([]);
  t.after(off);
  await alone.submitOrAnnounce(undelivered);
  await flush();
  assert.deepEqual([direct.at(-1).kind, direct.at(-1).text], ['session_task_undelivered', "ralf의 Codex 세션 '라이트'에 맡긴 작업을 전달하지 못했어요."]);
});

test('a lost result says so and points at the session instead of asking for the work again', async (t) => {
  const missed = {
    kind: 'result_missed', user_id: 'u1', detail: '', duration_ms: null, at: Date.now(),
    session: { manager_id: 'host-ralf', manager_name: 'ralf', cli: 'codex', cli_label: 'Codex', session_id: 's9', title: '라이트', cwd: '' },
    delegated: { proposal_id: 'p9', operator_id: 'jarvis', operator_name: 'jarvis', task: '라이트를 구워 줘', direct: true },
  };
  for (const [lang, parts, summarise] of [
    ['ko', ['1. 결과 못 받음 — ralf / Codex', '네가 시킨 작업(jarvis, 사용자 요청): "라이트를 구워 줘"', 'get_session_messages', '읽어 보지 않고 같은 일을 다시 보내지 마세요'], '표시가 붙은 건은 네가 다른 세션에 보낸 작업'],
    ['en', ['1. result not received — ralf / Codex', 'Your task (jarvis, user-requested): "라이트를 구워 줘"', 'get_session_messages', 'Do not send the same work again without reading it'], 'are results of work you sent'],
  ]) {
    const text = composeReportPrompt([missed], lang);
    for (const part of [...parts, 'manager_id="host-ralf", cli="codex", session_id="s9"']) assert.ok(text.includes(part), `${lang}: ${part}\n${text}`);
    assert.ok(!text.includes(summarise), 'there is no result to summarise');
  }

  // 그 세션의 다른 소식이 이것을 대신하지 않는다. 늦게라도 온 진짜 결과는 대신한다.
  const other = { ...missed, kind: 'finished', delegated: undefined, detail: '다른 일이 끝났어요.' };
  const late = { ...missed, kind: 'finished', detail: '라이트를 구웠어요.' };
  assert.deepEqual(mergeReport([missed], other).map((r) => r.kind), ['result_missed', 'finished']);
  assert.deepEqual(mergeReport([missed], late).map((r) => r.detail), ['라이트를 구웠어요.']);
  // 이것도 그 세션의 다른 소식을 밀어내지 않는다 — 기다리는 승인 요청이 줄에서 사라지면 operator 가 못 듣는다.
  const waiting = { ...other, kind: 'needs_permission', detail: '' };
  assert.deepEqual(mergeReport([waiting, other], missed).map((r) => r.kind), ['needs_permission', 'finished', 'result_missed']);
  assert.deepEqual(mergeReport([{ ...missed, kind: 'needs_permission' }], missed).map((r) => r.kind), ['result_missed'], 'the same task is told once');

  // 줄에 있는지는 끝을 알리는 보고만 센다 — 승인을 기다린다는 보고는 끝이 아니다.
  const busy = setup([operator('jarvis', 'host-rolf')], { prompt: async () => { throw Object.assign(new Error('busy'), { code: 'session_busy' }); } });
  t.after(busy.teardown);
  await busy.reports.submitOrAnnounce({ ...missed, kind: 'needs_permission' });
  assert.equal(busy.reports.holdsOutcome('p9'), false);
  await busy.reports.submitOrAnnounce(missed);
  assert.equal(busy.reports.holdsOutcome('p9'), true);
  busy.reports.dropTaskNotice('p9'); // 그 일이 다시 이어졌다
  assert.equal(busy.reports.holdsOutcome('p9'), false);

  const { heard, reports, teardown } = setup([]);
  t.after(teardown);
  await reports.submitOrAnnounce(missed);
  await flush();
  assert.deepEqual([heard.at(-1).kind, heard.at(-1).text], ['session_task_result_missed', "ralf의 Codex 세션 '라이트'에 맡긴 작업의 결과를 받지 못했어요. 세션에서 확인해 주세요."]);
});

test('an operator that fails its report turn hands the news back as direct announcements', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  const { heard, prompts, teardown } = setup([jarvis]);
  t.after(teardown);
  finishTurn(session('host-rolf', 's1'), 't1', '배포 끝.');
  await flush();
  const op = opSession(jarvis);
  event(op, 'turn', { phase: 'finished', stop_reason: 'error' }, prompts[0].turn_id);
  update({ ...op, status: 'error' }, 'turn_failed');
  await flush();
  assert.equal(heard.length, 1);
  assert.equal(heard[0].kind, 'session_turn_finished');
  assert.match(heard[0].text, /^rolf의 Codex 세션 '배포 정리' 작업이 끝났어요\. 배포 끝\.$/);
});

test('a decision cannot wait for a busy operator forever', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  const { heard, prompts, reports, teardown } = setup([jarvis], {
    prompt: async () => { throw Object.assign(new Error('busy'), { code: 'session_busy' }); },
  });
  t.after(teardown);
  const s = session('host-rolf', 's1');
  update({ ...s, status: 'awaiting_input' }, 'elicitation');
  await flush();
  await reports.sweep(Date.now() + URGENT_REPORT_WAIT_MS - 5_000);
  assert.equal(heard.length, 0, 'still waiting for the operator');
  await reports.sweep(Date.now() + URGENT_REPORT_WAIT_MS + 1_000);
  await flush();
  assert.equal(prompts.length, 0);
  assert.equal(heard.length, 1);
  assert.equal(heard[0].kind, 'session_needs_input');
  assert.match(heard[0].text, /확인을 기다리고 있어요\.$/);
});

test("operators are not reported to operators; an operator's answer is spoken when you left its page", async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  const friday = operator('friday', 'host-ragnar');
  const { heard, prompts, presence, storedOperators, teardown } = setup([jarvis, friday]);
  t.after(teardown);
  const op = opSession(jarvis);
  update(op, 'prompt');
  event(op, 'turn', { phase: 'started' }, 'u-turn-1');
  finishTurn(op, 'u-turn-1', '오늘 배포는 세 번 있었어요.\n```sh\nlog\n```');
  await flush();
  assert.equal(prompts.length, 0, "an operator's own turn is never a report");
  assert.equal(heard.length, 1);
  assert.equal(heard[0].kind, 'operator_reply');
  assert.equal(heard[0].text, '오늘 배포는 세 번 있었어요.');
  assert.deepEqual(heard[0].target, { type: 'session', manager_id: 'host-rolf', cli: 'claude', session_id: 'op-jarvis' });

  presence.update('u1', 'tab-1', { manager_id: 'host-rolf', cli: 'claude', session_id: 'op-jarvis' }, true);
  event(op, 'turn', { phase: 'started' }, 'u-turn-2');
  finishTurn(op, 'u-turn-2', '네.');
  await flush();
  assert.equal(heard.length, 1, 'the operator page reads it itself');

  // 사용자가 시작한 턴은 "최근 대화" 로 남는다 → 다른 호스트의 세션 보고가 jarvis 로 간다.
  assert.ok(storedOperators().find((o) => o.id === 'jarvis').last_conversation_at, 'the conversation time is kept for the next boot');
  finishTurn(session('host-mac', 's5'), 't5', '맥에서 끝났어요.');
  await flush();
  assert.deepEqual(prompts.map((p) => p.sessionId), ['op-jarvis']);
});

test('the report prompt is bounded and speaks English when configured', () => {
  const long = 'x'.repeat(5000);
  const text = composeReportPrompt([{
    kind: 'finished', user_id: 'u1', detail: long, duration_ms: 125_000, at: 0,
    session: { manager_id: 'h', manager_name: 'rolf', cli: 'claude', cli_label: 'Claude Code', session_id: 's', title: 'Deploy', cwd: '' },
  }], 'en');
  assert.ok(text.startsWith(`${OPERATOR_REPORT_PREFIX} 1 update(s)`));
  assert.match(text, /1\. finished — rolf \/ Claude Code · "Deploy" · 2 min/);
  // 머리말(작업 제안 안내 포함)과 세션 참조를 더해도 5000자 상세가 잘려 한 화면 남짓에 머문다.
  assert.ok(text.length < 2300, 'details are clipped');
  assert.match(text, /…\(truncated\)/);
});

test('the screen recognises the same report prefix and sleep marker the server uses', () => {
  const client = readFileSync(new URL('../../client/src/voice/wake.logic.ts', import.meta.url), 'utf8');
  assert.ok(client.includes(`export const OPERATOR_REPORT_PREFIX = '${OPERATOR_REPORT_PREFIX}';`), 'client folds reports by this exact prefix');
  assert.ok(client.includes("export const SLEEP_MARKER = '[[sleep]]';"), 'client and server agree on the sleep marker');
});

test('after a server restart a session has no driver — its news reaches the operator for the current account owner', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf', { created_by: 'admin-1' });
  const { heard, prompts, teardown } = setup([jarvis]);
  t.after(teardown);
  const orphan = session('host-rolf', 's-orphan', { driver_user_id: null });
  const emit = (reason, over = {}) => activityEvents.emit('agent_session_update', {
    session: { ...orphan, ...over }, reason, driver_user_id: null, timestamp: new Date().toISOString(),
  });
  activityEvents.emit('agent_session_event', {
    manager_id: 'host-rolf', cli: 'codex', session_id: 's-orphan', driver_user_id: null,
    event: { id: 'q', seq: 0, turn_id: 't1', type: 'elicitation_request', payload: { elicitation_id: 'q1', mode: 'form', message: '어느 쪽?', schema: {} }, created_at: new Date().toISOString() },
  });
  emit('elicitation', { status: 'awaiting_input' });
  await flush();
  assert.equal(prompts.length, 1, 'reported even though nobody drives that session right now');
  assert.equal(prompts[0].userId, 'u1', 'the operator works for the account owner even if someone else originally registered it');
  finishTurn(opSession(jarvis), prompts[0].turn_id, '롤프의 세션이 질문을 기다려요.');
  await flush();
  assert.equal(heard.length, 1);
  assert.equal(heard[0].user_id, 'u1');
});

test('a viewed question still invites a cue, with choices explained on request', async (t) => {
  const jarvis = operator('jarvis', 'host-rolf');
  const { heard, prompts, presence, teardown } = setup([jarvis]);
  t.after(teardown);
  const s = session('host-rolf', 's1');
  presence.update('u1', 'tab-1', { manager_id: 'host-rolf', cli: 'codex', session_id: 's1' }, true);
  event(s, 'elicitation_request', { elicitation_id: 'q1', mode: 'form', message: '오늘 저녁 메뉴는?', schema: { properties: { pick: { type: 'string', enum: ['김치찌개', '파스타'] } } } }, 't1');
  update({ ...s, status: 'awaiting_input' }, 'elicitation');
  await flush();
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0].text, /보고 있음/, 'a decision is never filed as "viewed"');
  assert.match(prompts[0].text, /알림음만 보냅니다/);
  assert.match(prompts[0].text, /사용자가 상세를 요청하면.*번호 붙은 선택지를 설명하세요/);
  finishTurn(opSession(jarvis), prompts[0].turn_id, '롤프의 세션이 저녁 메뉴 답변을 기다려요.');
  await flush();
  assert.equal(heard.length, 1, 'decision cues reach the user even when that session is visible');
  assert.equal(heard[0].needs_decision, true);
});

// 작업 제안 — operator 가 시킨 작업의 결과는 시킨 operator 에게 간다(같은 호스트에 더 최근에 대화한 operator 가 있어도).
test('the result of a delegated turn goes back to the operator that proposed it, marked as its task', async (t) => {
  const jarvis = operator('Jarvis', 'host-rolf', { created_by: 'u1' });
  const friday = operator('Friday', 'host-rolf', { last_conversation_at: new Date().toISOString() });
  const proposals = [{ id: 'prop-1', manager_id: 'host-rolf', cli: 'codex', session_id: 's-work', delivered_turn_id: 'delegated-turn', operator_id: 'Jarvis', operator_name: 'Jarvis', text: '전체 테스트를 돌려 줘' }];
  const { prompts, teardown } = setup([jarvis, friday], { proposals });
  t.after(teardown);
  const s = session('host-rolf', 's-work');
  event(s, 'turn', { phase: 'started' }, 'delegated-turn');
  finishTurn(s, 'delegated-turn', '테스트 280개가 모두 통과했어요.');
  await flush();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].sessionId, 'op-Jarvis', 'not Friday, although Friday is on the same host and was talked to more recently');
  assert.match(prompts[0].text, /완료 — rolf \/ Codex · '배포 정리'.* · 네가 시킨 작업/);
  assert.match(prompts[0].text, /네가 시킨 작업\(Jarvis, 사용자 승인\): "전체 테스트를 돌려 줘"/);
  assert.match(prompts[0].text, /결과를 그대로 옮기지 말고/);
  assert.match(prompts[0].text, /첫 문단만 읽힙니다/);
  finishTurn(opSession(jarvis), prompts[0].turn_id, '테스트가 다 통과했어요.');
  await flush();

  // 그 밖의 턴은 평소 순서(같은 호스트 · 최근 대화 → Friday)로 간다.
  event(s, 'turn', { phase: 'started' }, 'own-turn');
  finishTurn(s, 'own-turn', '다른 일도 끝났어요.');
  await flush();
  assert.equal(prompts.at(-1).sessionId, 'op-Friday');
  assert.doesNotMatch(prompts.at(-1).text, /네가 시킨 작업\(/);
});

test('a later report for the same session does not swallow a delegated result still waiting', () => {
  const sess = { manager_id: 'h', manager_name: 'rolf', cli: 'codex', cli_label: 'Codex', session_id: 's', title: '', cwd: '' };
  const base = { user_id: 'u1', session: sess, detail: '', duration_ms: null, at: 0 };
  const delegated = { ...base, kind: 'finished', delegated: { proposal_id: 'p1', operator_id: 'Jarvis', operator_name: 'Jarvis', task: 't' } };
  const queue = mergeReport(mergeReport([], delegated), { ...base, kind: 'needs_input' });
  assert.deepEqual(queue.map((r) => r.kind), ['finished', 'needs_input'], 'the delegated result stays queued');
  assert.deepEqual(mergeReport([{ ...base, kind: 'needs_input' }], { ...base, kind: 'finished' }).map((r) => r.kind), ['finished'], 'ordinary reports still replace each other');
});

// 음성 지원 스위치(사이드바 OPERATORS 의 👂) — 사용자의 단말이 모두 꺼져 있으면 세션 완료·오류를 operator 를 통해
// 전하지 않는다(2026-10-09 사용자 요청). 단말이 하나라도 켜져 있으면 전한다.
test('voice support off on every device stops completion reports to the operator; on resumes them', async (t) => {
  const jarvis = operator('Jarvis', 'host-rolf');
  const { prompts, heard, support, dataSource, log, teardown } = setup([jarvis]);
  t.after(teardown);
  const s = session('host-rolf', 's1');
  let turn = 0;
  const finish = async (answer = '끝났어요.') => {
    const id = `t-${++turn}`;
    event(s, 'turn', { phase: 'started' }, id);
    finishTurn(s, id, answer);
    await flush();
  };
  // 한 번도 알려 온 적이 없으면 예전처럼 보고한다.
  await finish();
  assert.equal(prompts.length, 1, 'never reported — reported as before');
  finishTurn(opSession(jarvis), prompts[0].turn_id, '끝났대요.');
  await flush();

  assert.equal(await support.report('u1', 'laptop', false), false, 'the only device is off — reports stop');
  await finish('꺼 둔 동안 끝난 일');
  assert.equal(prompts.length, 1, 'OFF: nothing reaches the operator');
  const heardWhileOff = heard.length;
  await finish('오류는?');
  assert.equal(heard.length, heardWhileOff, 'OFF: no direct announcement either');

  // 다른 단말이 켜져 있으면 보고한다(OR), 그 단말도 끄면 다시 멈춘다.
  assert.equal(await support.report('u1', 'phone', true), true);
  await finish('폰이 켜져 있을 때');
  assert.equal(prompts.length, 2, 'another device is on — reported');
  finishTurn(opSession(jarvis), prompts[1].turn_id, '알겠어요.');
  await flush();
  await support.report('u1', 'phone', false);
  await finish();
  assert.equal(prompts.length, 2, 'all devices off again — stopped');

  // 서버가 다시 떠도(배포) 끈 상태를 기억한다.
  const restarted = new VoiceSupportService(dataSource, log);
  assert.equal(await restarted.reportsEnabledFor('u1'), false, 'the switch state survives a restart');

  // 켜면 다시 보고한다.
  await support.report('u1', 'laptop', true);
  await finish('다시 켠 뒤');
  assert.equal(prompts.length, 3, 'ON: reports resume');
  assert.match(prompts[2].text, /다시 켠 뒤/);
});

test('with voice support off, approvals/questions and results of the operator\'s own tasks still reach it', async (t) => {
  const jarvis = operator('Jarvis', 'host-rolf');
  const proposals = [{ id: 'prop-1', manager_id: 'host-rolf', cli: 'codex', session_id: 's-task', delivered_turn_id: 'task-turn', operator_id: 'Jarvis', operator_name: 'Jarvis', text: '테스트 돌려 줘' }];
  const { prompts, support, teardown } = setup([jarvis], { proposals });
  t.after(teardown);
  await support.report('u1', 'laptop', false);
  // 승인 대기 — 놓치면 15분 뒤 취소되므로 꺼져 있어도 보고한다.
  const waiting = session('host-rolf', 's-wait');
  event(waiting, 'permission_request', { request_id: 'r1', title: 'Run npm publish', options: [{ option_id: 'ok', name: 'Allow once', kind: 'allow_once' }] }, 'w1');
  update({ ...waiting, status: 'awaiting_permission' }, 'permission');
  await flush();
  assert.equal(prompts.length, 1, 'an approval wait is still reported');
  assert.match(prompts[0].text, /Run npm publish/);
  finishTurn(opSession(jarvis), prompts[0].turn_id, '승인 대기가 있어요.');
  await flush();
  // operator 가 시킨 작업의 결과 — 그 operator 의 일이라 꺼져 있어도 보낸다.
  const task = session('host-rolf', 's-task');
  event(task, 'turn', { phase: 'started' }, 'task-turn');
  finishTurn(task, 'task-turn', '테스트가 다 통과했어요.');
  await flush();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text, /네가 시킨 작업\(Jarvis, 사용자 승인\)/);
});

test('without an operator the switch does not touch direct announcements', async (t) => {
  const { heard, support, teardown } = setup([]);
  t.after(teardown);
  await support.report('u1', 'laptop', false);
  const s = session('host-rolf', 's-direct');
  finishTurn(s, 'd1', '배포가 끝났어요.');
  await flush();
  assert.equal(heard.length, 1, 'no operator registered — the direct announcement is unchanged');
});

test('switch rule: any live device on; stale devices drop out; the last choice decides when none is live', () => {
  const now = Date.parse('2026-10-09T12:00:00.000Z');
  const day = 24 * 60 * 60_000;
  assert.equal(operatorReportsEnabled(undefined, now), true, 'never reported');
  assert.equal(operatorReportsEnabled({ a: { enabled: false, at: now } }, now), false);
  assert.equal(operatorReportsEnabled({ a: { enabled: false, at: now }, b: { enabled: true, at: now - day } }, now), true);
  assert.equal(operatorReportsEnabled({ a: { enabled: false, at: now }, b: { enabled: true, at: now - 8 * day } }, now), false, 'a device silent for over a week drops out');
  assert.equal(operatorReportsEnabled({ a: { enabled: false, at: now - 9 * day }, b: { enabled: true, at: now - 8 * day } }, now), true, 'none live — the latest choice decides');
});


test('reports never route to another account operator or another account user', async t => {
  const { reports, prompts, teardown } = setup([operator('foreign', 'other-host', { account_id: 'ws-other' })]);
  t.after(teardown);
  const report = { kind: 'finished', user_id: 'u1', session: session('host-rolf', 'private-session'), detail: 'private result', duration_ms: 1, at: Date.now() };
  assert.equal(await reports.submit(report), false);
  assert.equal(await reports.submit({ ...report, user_id: 'foreign-user' }), false);
  assert.deepEqual(prompts, []);
});
