// operator 지침의 원본 — docs/voice-operator.md "지침".
//
// 지침은 서버 한 곳에 있다: 고정 부분 + 계정마다 고치는 운영 지침. 내용 해시가 판(version)이고, operator 세션을
// (다시) 띄울 수 있는 요청마다 `operator_instructions { version, text }` 로 실려 Agent Manager 로 간다.
//   1. 같은 입력이면 같은 글 · 같은 판, 글이 달라지면 판이 달라진다. 모델 이름은 등급 설정으로 채운다.
//   2. 고정 부분이 말로 대화하는 규칙 · 작업 보고 · 직접 위임 · 잠들기 표시를 담는다(예전에 화면이 갖고 있던 것).
//      AGENTS.md 에 옮겨 적으라는 말은 없고, 작업 폴더 파일보다 이 지침이 우선이라고 적는다.
//   3. 기본 운영 지침이 위임 규칙이다 — 프로젝트의 완료 기본값과 문맥 크기를 본다.
//   4. REST: 계정의 운영 지침을 읽고 고치고 기본값으로 되돌린다. 남의 계정은 못 본다.
//   5. 운영 지침이나 등급 설정을 고치면 그 계정 operator 의 다음 요청에 새 판이 실린다. 다른 계정은 그대로다.
//
// 실행: node --test --test-force-exit test/operator-instructions.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAgent, createUser, createAccount, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import {
  composeOperatorInstructions,
  DEFAULT_OPERATOR_GUIDANCE,
  DEFAULT_OPERATOR_MODEL_TIERS,
  fillModelTiers,
  OPERATOR_GUIDANCE_MAX_CHARS,
  OPERATOR_SLEEP_MARKER,
  operatorFixedInstructions,
} from '../dist/modules/voice/operator-instructions.js';
import { OPERATOR_REPORT_PREFIX } from '../dist/modules/voice/operator-report.js';

process.env.PORT = process.env.TEST_SERVER_PORT || '0';

async function call(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body, text };
}

test('the same input gives the same text and version; any change gives another version', () => {
  const a = composeOperatorInstructions('자비스', DEFAULT_OPERATOR_GUIDANCE);
  const b = composeOperatorInstructions('자비스', DEFAULT_OPERATOR_GUIDANCE);
  assert.deepEqual(a, b);
  assert.match(a.version, /^[0-9a-f]{12}$/);
  assert.ok(a.text.endsWith(`(operator 지침 v${a.version})`), 'the text names its own version');
  assert.notEqual(composeOperatorInstructions('프라이데이', DEFAULT_OPERATOR_GUIDANCE).version, a.version, 'the name is part of the text');
  assert.notEqual(composeOperatorInstructions('자비스', `${DEFAULT_OPERATOR_GUIDANCE}\n- 하나 더`).version, a.version);
  assert.notEqual(composeOperatorInstructions('자비스', DEFAULT_OPERATOR_GUIDANCE, { ...DEFAULT_OPERATOR_MODEL_TIERS, top: 'Next 9' }).version, a.version, 'a model tier change is a new version');
  // 줄 끝 공백 같은 차이는 같은 글이다.
  assert.equal(composeOperatorInstructions('자비스', `${DEFAULT_OPERATOR_GUIDANCE}  \r\n`).version, a.version);
  // 운영 지침을 비우면 고정 부분만 나간다.
  const bare = composeOperatorInstructions('자비스', '');
  assert.ok(!bare.text.includes('운영 지침\n'), 'no empty section');
  assert.ok(bare.text.startsWith('[AWB Operator 지침]\n'));
});

test('model names come from the tier setting, never from the text', () => {
  assert.doesNotMatch(DEFAULT_OPERATOR_GUIDANCE, /Fable|Opus|Sonnet|Haiku/, 'the default guidance names tiers, not models');
  for (const tier of ['top', 'high', 'standard', 'light']) assert.ok(DEFAULT_OPERATOR_GUIDANCE.includes(`{{model.${tier}}}`), tier);
  const text = composeOperatorInstructions('자비스', DEFAULT_OPERATOR_GUIDANCE, { top: 'T-1', high: 'H-1', standard: 'S-1', light: 'L-1' }).text;
  assert.match(text, /최상위 모델\(T-1\)이나 그 바로 아래\(H-1\)/);
  assert.match(text, /단순한 일은 S-1 나 L-1/);
  assert.doesNotMatch(text, /\{\{model\./, 'every placeholder was filled');
  assert.equal(fillModelTiers('{{model.top}} / {{ model.light }} / {{model.unknown}}', DEFAULT_OPERATOR_MODEL_TIERS),
    `${DEFAULT_OPERATOR_MODEL_TIERS.top} / ${DEFAULT_OPERATOR_MODEL_TIERS.light} / {{model.unknown}}`, 'a typo stays visible instead of vanishing');
});

test('the fixed part carries the voice rules, work reports, the rules for sending work and the sleep marker', () => {
  const text = operatorFixedInstructions('자비스');
  assert.match(text, /operator "자비스"/);
  assert.match(text, /"헤이 자비스"/);
  assert.match(text, /부르기만 하면 "네, 듣고 있어요. 말씀하세요."/);
  assert.match(text, /요약을 1~3문장/);
  assert.match(text, /소리로는 \*\*그 첫 문단만\*\* 읽힌다/);
  assert.match(text, /rolf\/ralf\/ragnar/);
  assert.match(text, /복창하고 "네" 같은 명시적인 확인/);
  // 작업 보고 — 서버가 보내는 그 머리말, 번호 붙은 선택지, 답 전하기 도구.
  assert.ok(text.includes(`"${OPERATOR_REPORT_PREFIX}" 로 시작하는 메시지`), 'it names the exact prefix the server sends');
  assert.match(text, /answer_session_permission \/ answer_session_question 도구로 그 세션에 전하고/);
  assert.match(text, /1번 → "일반"/);
  // 답 전하기와 작업 지시 보내기는 다른 규칙이다 — 섞이지 않게 항목을 나눠 적는다.
  const [reports, sending] = [text.slice(text.indexOf('\n작업 보고\n'), text.indexOf('\n다른 세션에 일 시키기\n')), text.slice(text.indexOf('\n다른 세션에 일 시키기\n'), text.indexOf('\n대화를 마칠 때\n'))];
  assert.ok(reports.length > 0 && sending.length > 0, 'both sections are there, in this order');
  // 답 전하기 — 권한 모드가 무엇이든 사용자가 말로 정한 턴에서만.
  assert.match(reports, /보고만 보고 다른 세션의 권한 요청을 승인하거나 질문에 답하지 않는다/);
  assert.match(reports, /answer_session_permission · answer_session_question 과, 제안을 말로 승인받아 보내는 send_session_prompt_proposal 은 사용자가 말로 정한 그 턴에서만 쓴다/);
  assert.match(reports, /이 세션의 권한 모드가 무엇이든 사용자의 말이 없는 턴에서는 AWB 가 거절한다/);
  assert.doesNotMatch(reports, /send_session_message/, 'the report section does not speak about sending work');
  // 작업 지시 — 사용자가 시킨 일은 바로, 사용자의 말이 없는 턴에서는 권한 모드에 따라.
  assert.match(sending, /사용자가 직접 시킨 일은 사용자가 말한 그 턴에서 send_session_message 로 바로 보낸다/);
  assert.match(sending, /권한을 묻지 않는 모드\(claude 의 bypassPermissions, codex 의 agent-full-access\)면 send_session_message 로 바로 보낸다/);
  assert.match(sending, /사용자 승인을 기다리지 않으며, 기록과 받는 세션에는 "자동 전송" 으로 남는다/);
  assert.match(sending, /그 밖의 모드면 AWB 가 send_session_message 를 operator_requires_proposal 로 거절한다\. propose_session_prompt 로/);
  assert.match(sending, /어느 모드인지 모르면 send_session_message 를 먼저 쓰고, 거절되면 제안한다/);
  // 되돌리기 어려운 일은 묻지 않는 모드에서도 바로 보내지 않는다.
  assert.match(sending, /되돌리기 어려운 일은 권한 모드와 상관없이 사용자의 말이 없는 턴에서 바로 보내지 않는다\. propose_session_prompt 로 제안만 남기고/);
  assert.match(sending, /사용자의 말 없이 이어서 보내는 것은 3번까지다\. message_chain_limit/);
  assert.match(sending, /"네가 시킨 작업" 표시와 함께 작업 보고로 돌아온다/);
  assert.doesNotMatch(text, /보고 턴에서는 제안만 할 수 있다/, 'the old rule is gone — an operator that reads it keeps proposing');
  assert.match(text, /사용자의 말이 없는 턴에서는 확인을 받을 수 없으니 하지 않는다/);
  // 잠들기 표시 — 화면이 찾는 그 글자.
  assert.ok(text.includes(OPERATOR_SLEEP_MARKER));
  const client = readFileSync(new URL('../../client/src/voice/wake.logic.ts', import.meta.url), 'utf8');
  assert.ok(client.includes(`'${OPERATOR_SLEEP_MARKER}'`), 'the screen looks for the same marker');
  assert.match(text, /"고마워, 그리고 하나 더" 처럼 이어지는 말이면 붙이지 않는다/);
  // 지침은 파일에 옮겨 적지 않는다 — 원본은 서버에 있고, 작업 폴더 파일보다 우선이다.
  assert.match(text, /AGENTS\.md·CLAUDE\.md 같은 파일과 내용이 다르면 이 시스템 지침이 우선이다/);
  assert.doesNotMatch(text, /AGENTS\.md 에 남겨 두라/);
  assert.match(text, /\[AWB operator 지침 v…\]/, 'it explains the block a changed version arrives in');
});

test('the default operating guidance is the delegation rules', () => {
  const g = DEFAULT_OPERATOR_GUIDANCE;
  assert.ok(g.startsWith('위임 규칙\n'));
  assert.match(g, /list_projects 의 host_folders/);
  assert.match(g, /list_sessions\(cwd\).*문맥이 작은\(context_tokens\) 세션/);
  assert.match(g, /open_session 으로 새로 연다/);
  assert.match(g, /확인을 다시 받지 않고 그 턴에서 send_session_message 로 바로 보낸다/);
  assert.match(g, /effort 는 high 이상/);
  assert.match(g, /completion_default — commit: 커밋까지만 하고 push 하지 않는다 · push: push 까지 · deploy: 배포까지/);
  assert.match(g, /"끝나면 결과가 operator 에게 작업 보고로 간다"/);
  assert.match(g, /완료 기본값이 deploy 인 프로젝트의 배포는 확인 없이 맡긴다/);
  assert.match(g, /사용자의 말이 없는 턴\(작업 보고 등\)에서는 확인을 받을 수 없으니 바로 보내지 말고 propose_session_prompt 로 제안한다/);
  assert.ok(g.length < OPERATOR_GUIDANCE_MAX_CHARS);
});

test('an account edits its operating guidance, and its operators get the new version on their next request', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const base = `http://localhost:${port}`;

  const mine = await createAccount(app, getDataSourceToken, 'operator-guidance-mine');
  const theirs = await createAccount(app, getDataSourceToken, 'operator-guidance-theirs');
  const admin = await createUser(app, getDataSourceToken, { name: 'admin', role: 'admin' });
  const session = app.get(AuthService).createSession(admin.id);
  const headers = (accountId) => ({ Authorization: `Bearer ${session}`, 'X-Account-Id': accountId, 'Content-Type': 'application/json' });
  const accessible = await call(`${base}/api/voice/operators/guidance?account_id=${theirs.id}`, { headers: headers(mine.id) });

  const hosts = {};
  for (const account of [mine, theirs]) {
    const host = await createAgent(app, getDataSourceToken, account.id, { name: `host-${account.id.slice(0, 4)}`, type: 'manager' });
    const beat = await call(`${base}/api/agent/instance-heartbeat`, {
      method: 'POST', headers: { 'X-Agent-Key': runtimeHostKeyForAgent(host.id), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instance_id: `inst-${host.id}`, agent_id: host.id, host_id: host.id, mode: 'manager', hostname: host.name, plugin_version: 'test',
        cli: 'claude', cli_adapters: ['claude', 'codex'], acp_session_clis: ['claude', 'codex'], pid: 4242, started_at: new Date().toISOString(),
      }),
    });
    assert.ok(beat.status < 300, beat.text);
    hosts[account.id] = host;
  }
  const requests = [];
  const onRequest = (payload) => requests.push(payload);
  activityEvents.on('agent_session_request', onRequest);
  t.after(() => activityEvents.removeListener('agent_session_request', onRequest));

  // 4. 읽기 — 고치지 않았으면 기본값(위임 규칙)이다.
  const initial = await call(`${base}/api/voice/operators/guidance`, { headers: headers(mine.id) });
  assert.equal(initial.status, 200, initial.text);
  assert.deepEqual([initial.body.account_id, initial.body.is_default, initial.body.guidance, initial.body.max_chars],
    [mine.id, true, DEFAULT_OPERATOR_GUIDANCE, OPERATOR_GUIDANCE_MAX_CHARS]);
  assert.deepEqual(initial.body.model_tiers, DEFAULT_OPERATOR_MODEL_TIERS);
  assert.equal(initial.body.default_guidance, DEFAULT_OPERATOR_GUIDANCE);

  const register = async (account, name, sessionId) => {
    const res = await call(`${base}/api/voice/operators`, {
      method: 'POST', headers: headers(account.id),
      body: JSON.stringify({ name, manager_id: hosts[account.id].id, cli: 'claude', session_id: sessionId, title: name }),
    });
    assert.equal(res.status, 201, res.text);
  };
  // 한 사용자가 두 계정에 접근할 수 있는가는 fixture 에 달렸다 — 접근할 수 있을 때만 두 번째 계정을 견준다.
  const twoAccounts = accessible.status === 200;
  await register(mine, 'Jarvis', 'op-mine');
  if (twoAccounts) await register(theirs, 'Friday', 'op-theirs');
  let turn = 0;
  const instructionsOf = async (account, sessionId) => {
    const before = requests.length;
    const res = await call(`${base}/api/agent-sessions/hosts/${hosts[account.id].id}/claude/sessions/${sessionId}/prompt`, {
      method: 'POST', headers: headers(account.id), body: JSON.stringify({ text: `요청 ${++turn}` }),
    });
    assert.equal(res.status, 202, res.text);
    const sent = requests.slice(before).find((r) => r.op === 'prompt' && r.session_id === sessionId);
    assert.ok(sent, 'the prompt went to the host');
    // 다음 프롬프트를 받게 턴을 끝낸다.
    const relay = (events, state) => call(`${base}/api/agent/sessions/${hosts[account.id].id}/claude/${sessionId}/events`, {
      method: 'POST', headers: { 'X-Agent-Key': runtimeHostKeyForAgent(hosts[account.id].id), 'Content-Type': 'application/json' },
      body: JSON.stringify({ manager_id: hosts[account.id].id, events, state }),
    });
    await relay([{ type: 'turn', payload: { phase: 'started' }, turn_id: sent.turn_id }], { status: 'busy', reason: 'turn_started' });
    await relay([{ type: 'turn', payload: { phase: 'finished', stop_reason: 'end_turn' }, turn_id: sent.turn_id }], { status: 'ready', reason: 'turn_finished' });
    return sent.operator_instructions;
  };

  const v1 = await instructionsOf(mine, 'op-mine');
  assert.deepEqual(v1, composeOperatorInstructions('Jarvis', DEFAULT_OPERATOR_GUIDANCE), 'the request carries exactly the composed text');
  assert.equal(await instructionsOf(mine, 'plain-session'), null, 'a session that is not an operator is told so');
  const theirV1 = twoAccounts ? await instructionsOf(theirs, 'op-theirs') : null;

  // 고친다 — 저장한 글이 그대로 돌아오고, 그 계정 operator 의 다음 요청에 새 판이 실린다.
  const edited = '위임 규칙\n- 코딩은 {{model.top}} 세션에 맡긴다.   \n- 결과는 한 문장으로 전한다.';
  const saved = await call(`${base}/api/voice/operators/guidance`, { method: 'PUT', headers: headers(mine.id), body: JSON.stringify({ guidance: edited }) });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual([saved.body.is_default, saved.body.guidance], [false, '위임 규칙\n- 코딩은 {{model.top}} 세션에 맡긴다.\n- 결과는 한 문장으로 전한다.']);
  const v2 = await instructionsOf(mine, 'op-mine');
  assert.notEqual(v2.version, v1.version);
  assert.ok(v2.text.includes(`코딩은 ${DEFAULT_OPERATOR_MODEL_TIERS.top} 세션에 맡긴다.`), 'placeholders are filled when the text is composed');
  assert.ok(!v2.text.includes('list_projects'), 'the edited guidance replaced the default');
  if (twoAccounts) assert.deepEqual(await instructionsOf(theirs, 'op-theirs'), theirV1, 'another account keeps its own guidance');

  // 등급 설정을 바꾸면 그것도 새 판이다(Admin Settings).
  const tier = await call(`${base}/api/admin/settings`, { method: 'PATCH', headers: headers(mine.id), body: JSON.stringify({ settings: { 'operator.model_tier.top': 'Next 9' } }) });
  assert.ok(tier.status < 300, tier.text);
  const v3 = await instructionsOf(mine, 'op-mine');
  assert.notEqual(v3.version, v2.version);
  assert.ok(v3.text.includes('코딩은 Next 9 세션에 맡긴다.'));
  assert.equal((await call(`${base}/api/voice/operators/guidance`, { headers: headers(mine.id) })).body.model_tiers.top, 'Next 9');

  // 거절되는 입력.
  const tooLong = await call(`${base}/api/voice/operators/guidance`, { method: 'PUT', headers: headers(mine.id), body: JSON.stringify({ guidance: '가'.repeat(OPERATOR_GUIDANCE_MAX_CHARS + 1) }) });
  assert.deepEqual([tooLong.status, tooLong.body.error], [413, 'guidance_too_long']);
  const missing = await call(`${base}/api/voice/operators/guidance`, { method: 'PUT', headers: headers(mine.id), body: JSON.stringify({}) });
  assert.deepEqual([missing.status, missing.body.error], [400, 'guidance_required']);
  const wrongType = await call(`${base}/api/voice/operators/guidance`, { method: 'PUT', headers: headers(mine.id), body: JSON.stringify({ guidance: 7 }) });
  assert.deepEqual([wrongType.status, wrongType.body.error], [400, 'guidance_invalid']);
  const foreign = await call(`${base}/api/voice/operators/guidance?account_id=00000000-0000-4000-8000-000000000000`, { headers: headers(mine.id) });
  assert.deepEqual([foreign.status, foreign.body.error], [403, 'account_access_denied'], 'guidance of an account you cannot see is not readable');
  assert.equal((await instructionsOf(mine, 'op-mine')).version, v3.version, 'a refused save changes nothing');

  // 기본값으로 되돌린다 — null, 또는 기본값과 같은 글.
  const restored = await call(`${base}/api/voice/operators/guidance`, { method: 'PUT', headers: headers(mine.id), body: JSON.stringify({ guidance: null }) });
  assert.deepEqual([restored.status, restored.body.is_default, restored.body.guidance], [200, true, DEFAULT_OPERATOR_GUIDANCE]);
  await call(`${base}/api/voice/operators/guidance`, { method: 'PUT', headers: headers(mine.id), body: JSON.stringify({ guidance: edited }) });
  const sameAsDefault = await call(`${base}/api/voice/operators/guidance`, { method: 'PUT', headers: headers(mine.id), body: JSON.stringify({ guidance: `${DEFAULT_OPERATOR_GUIDANCE}\n` }) });
  assert.equal(sameAsDefault.body.is_default, true, 'saving the default text keeps following the default');
  assert.deepEqual(await instructionsOf(mine, 'op-mine'), composeOperatorInstructions('Jarvis', DEFAULT_OPERATOR_GUIDANCE, { ...DEFAULT_OPERATOR_MODEL_TIERS, top: 'Next 9' }));
});
