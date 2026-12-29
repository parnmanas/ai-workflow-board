// Agent Session(CLI 직접 세션) 트랜스크립트/목록 순수 로직 회귀 테스트.
// 실행: node --import tsx --test apps/client/test/agent-session-transcript.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  appendLiveEvent,
  applySlashCommand,
  buildTranscript,
  lastUserInput,
  canConnect,
  canPrompt,
  describeSessionAuth,
  describeSessionStatus,
  isWaitingStatus,
  matchSlashCommands,
  normalizeElicitationSchema,
  pendingInteraction,
  pendingPermission,
  sessionDisplayTitle,
  shouldAutoConnect,
  compactTokens,
  formatReceivedAt,
  usageSummaryParts,
} from '../src/components/sessions/sessionTranscript.logic.ts';
import {
  cwdBaseName,
  groupSessionsByCwd,
  normalizeCwdKey,
  sessionPath,
  sortSessionsByActivity,
  splitRecentCwdGroups,
  splitRecentSessions,
} from '../src/components/sessions/sessionList.logic.ts';
import { withWakeNote } from '../src/voice/wake.logic.ts';
import { composeAppMessage, composeSessionMessage } from '../../server/src/modules/agent-sessions/session-message-text.ts';

let seq = 0;
function ev(type, payload, turn_id = 't1') {
  seq += 1;
  return { id: `e${seq}`, seq, turn_id, type, payload, created_at: `2026-09-17T00:00:${String(seq).padStart(2, '0')}.000Z` };
}

test('buildTranscript merges streamed text chunks per turn and folds tool updates / permission decisions', () => {
  seq = 0;
  const events = [
    ev('user_prompt', { text: 'run tests' }),
    ev('turn', { phase: 'started' }),
    ev('reasoning', { text: 'let me ' }),
    ev('reasoning', { text: 'think' }),
    ev('text', { text: 'Run' }),
    ev('text', { text: 'ning tests' }),
    ev('tool_call', { tool_call_id: 'c1', title: 'Bash', kind: 'execute', input: { cmd: 'npm test' } }),
    ev('permission_request', { request_id: 'p1', tool_call_id: 'c1', title: 'Run npm test', options: [{ option_id: 'a', name: 'Allow', kind: 'allow_once' }, { option_id: 'd', name: 'Deny', kind: 'reject_once' }] }),
    ev('permission_decision', { request_id: 'p1', outcome: 'selected', option_id: 'a', decided_by: 'user' }),
    ev('tool_update', { tool_call_id: 'c1', status: 'completed', output: 'ok' }),
    ev('text', { text: ' done' }),
    ev('usage', { input_tokens: 10, output_tokens: 5, total_tokens: 15 }),
    ev('turn', { phase: 'finished', stop_reason: 'end_turn' }),
  ];
  const blocks = buildTranscript(events);
  assert.deepEqual(blocks.map((b) => b.kind), ['prompt', 'reasoning', 'assistant', 'tool', 'permission', 'assistant', 'usage']);
  assert.equal(blocks[1].text, 'let me think');
  assert.equal(blocks[2].text, 'Running tests', 'consecutive chunks merge');
  assert.equal(blocks[3].status, 'completed');
  assert.equal(blocks[3].output, 'ok');
  assert.equal(blocks[4].decision.option_id, 'a');
  assert.equal(blocks[4].decision.decided_by, 'user');
  assert.equal(blocks[5].text, ' done', 'text after a tool call starts a new assistant block');
  assert.equal(pendingPermission(blocks), null, 'decided permission is not pending');
  assert.ok(!blocks.some((b) => b.kind === 'turn'), 'end_turn is not rendered');
});

test('buildTranscript keeps non-end_turn turn ends, errors and system notes; pending permission is detected', () => {
  seq = 0;
  const events = [
    ev('user_prompt', { text: 'go' }),
    ev('permission_request', { request_id: 'p2', tool_call_id: 'c2', title: 'Edit file', options: [{ option_id: 'a', name: 'Allow', kind: 'allow_always' }] }),
    ev('error', { message: 'boom', code: 'acp_timeout' }),
    ev('turn', { phase: 'finished', stop_reason: 'cancelled' }),
    ev('system', { text: 'Agent process exited (code 1).' }),
  ];
  const blocks = buildTranscript(events);
  assert.deepEqual(blocks.map((b) => b.kind), ['prompt', 'permission', 'error', 'turn', 'system']);
  assert.equal(pendingPermission(blocks)?.requestId, 'p2');
  assert.equal(blocks[2].code, 'acp_timeout');
  assert.equal(blocks[3].stopReason, 'cancelled');
});

test('text chunks from different turns never merge', () => {
  seq = 0;
  const blocks = buildTranscript([ev('text', { text: 'a' }, 't1'), ev('text', { text: 'b' }, 't2')]);
  assert.equal(blocks.length, 2);
});

test('appendLiveEvent appends in arrival order, renumbers display seq, and drops duplicate ids', () => {
  const history = [
    { id: 's:1', seq: 1, turn_id: '', type: 'user_prompt', payload: { text: 'a' }, created_at: '' },
    { id: 's:2', seq: 2, turn_id: '', type: 'text', payload: { text: 'b' }, created_at: '' },
  ];
  // 라이브 seq 는 프로세스마다 1 부터 — 기록의 seq 와 겹쳐도 순서를 바꾸지 않는다
  const withLive = appendLiveEvent(history, { id: 's:live:ab12:1', seq: 1, turn_id: 't', type: 'turn', payload: { phase: 'started' }, created_at: '' });
  assert.deepEqual(withLive.map((e) => e.id), ['s:1', 's:2', 's:live:ab12:1']);
  assert.equal(withLive[2].seq, 3, 'display seq continues after history');
  assert.equal(appendLiveEvent(withLive, { id: 's:live:ab12:1', seq: 1, turn_id: 't', type: 'turn', payload: {}, created_at: '' }), withLive, 'duplicate id is a no-op');
  assert.equal(appendLiveEvent(withLive, { id: '', seq: 9, turn_id: '', type: 'text', payload: {}, created_at: '' }), withLive, 'events without an id are ignored');
});

test('status helpers mirror the server prompt rules', () => {
  assert.equal(canPrompt('ready'), true);
  assert.equal(canPrompt('idle'), true, 'an idle session reopens on prompt');
  assert.equal(canPrompt('closed'), true, 'a stopped session reopens on prompt');
  assert.equal(canPrompt('error'), true);
  assert.equal(canPrompt('busy'), false);
  assert.equal(canPrompt('awaiting_permission'), false);
  assert.equal(canPrompt('starting'), false);
  assert.equal(describeSessionStatus('awaiting_permission').tone, 'attention');
  assert.equal(describeSessionStatus('idle').live, false);
  assert.equal(describeSessionStatus(undefined).label, 'Unknown');
  assert.equal(sessionDisplayTitle({ title: '', cli: 'claude', session_id: '11111111-2222' }), 'Claude Code · 11111111');
  assert.equal(sessionDisplayTitle({ title: 'Fix login', cli: 'claude', session_id: 'x' }), 'Fix login');
});

test('session list helpers: activity sort, canonical paths', () => {
  const sorted = sortSessionsByActivity([
    { cli: 'claude', session_id: 'old', cwd: '/a', title: 'old', created_at: null, updated_at: '2026-09-01T00:00:00Z', source: 'cli' },
    { cli: 'claude', session_id: 'new', cwd: '/a', title: 'new', created_at: null, updated_at: '2026-09-10T00:00:00Z', source: 'cli' },
  ]);
  assert.deepEqual(sorted.map((s) => s.session_id), ['new', 'old']);
  assert.equal(sessionPath('', 'm1', 'claude', 'abc def'), '/sessions/m1/claude/abc%20def');
});

test('cwdBaseName 은 표시용 마지막 경로 요소를 뽑는다 — POSIX·Windows·후행 구분자·빈 입력', () => {
  assert.equal(cwdBaseName(''), '(unknown)', '빈 cwd 는 자리표시자로 대체된다');
  assert.equal(cwdBaseName('/a/b'), 'b');
  assert.equal(cwdBaseName('/a/b/'), 'b', '후행 구분자는 무시한다');
  assert.equal(cwdBaseName('a/b'), 'b', '상대 경로도 마지막 요소를 뽑는다');
  assert.equal(cwdBaseName('C:\\a\\b'), 'b', 'Windows 구분자');
  assert.equal(cwdBaseName('C:\\a\\b\\'), 'b', 'Windows 후행 구분자');
  assert.equal(cwdBaseName('C:/a\\b'), 'b', '혼합 구분자도 마지막 요소를 뽑는다');
  assert.equal(cwdBaseName('C:\\a/b\\'), 'b', '혼합 구분자 + 후행 구분자');
  assert.equal(cwdBaseName('project'), 'project', '구분자가 없으면 입력이 곧 이름이다');
  // 루트는 후행 구분자를 떼고 나면 남는 요소가 없어 cwd 원문으로 되돌아간다.
  // '(unknown)' 이 아니라 '/' 인 것이 이 폴백의 유일한 관측 지점이다.
  assert.equal(cwdBaseName('/'), '/');
});

// groupSessionsByCwd 픽스처 — 실제 페이로드 모양(AgentSessionSummary 필수 필드)을 유지한다.
// updated_at 은 전부 다르게 둔다: 동률 tie-break 은 열거 순서에 의존해 단언 대상이 아니다.
function sessionsByCliFixture() {
  return {
    claude: [
      { cli: 'claude', session_id: 'alpha-claude', cwd: '/repo/alpha', title: 'alpha (claude)', created_at: null, updated_at: '2026-09-01T00:00:00Z', source: 'cli' },
      { cli: 'claude', session_id: 'beta-claude', cwd: '/repo/beta', title: 'beta (claude)', created_at: null, updated_at: '2026-09-09T00:00:00Z', source: 'cli' },
    ],
    codex: [
      { cli: 'codex', session_id: 'alpha-codex', cwd: '/repo/alpha', title: 'alpha (codex)', created_at: null, updated_at: '2026-09-05T00:00:00Z', source: 'cli' },
      { cli: 'codex', session_id: 'blank-cwd', cwd: '', title: 'cwd 가 빈 문자열', created_at: null, updated_at: '2026-09-03T00:00:00Z', source: 'cli' },
      { cli: 'codex', session_id: 'no-cwd', title: 'cwd 키 자체가 없음', created_at: null, updated_at: '2026-09-02T00:00:00Z', source: 'cli' },
    ],
  };
}

test('groupSessionsByCwd 는 그룹을 각 그룹 최신 세션 기준 내림차순으로 놓는다', () => {
  const groups = groupSessionsByCwd(sessionsByCliFixture());
  assert.deepEqual(
    groups.map((g) => g.cwd),
    ['/repo/beta', '/repo/alpha', ''],
    'beta(09-09) > alpha(09-05) > 빈 cwd(09-03) — 사이드바와 목록 페이지가 공유하는 그룹 경계',
  );
  assert.deepEqual(groups.map((g) => g.cwdLabel), ['beta', 'alpha', '(unknown)']);
});

test('groupSessionsByCwd 는 그룹 안에서 CLI 가 섞여도 updated_at 내림차순을 지키고 cli 를 보존한다', () => {
  const alpha = groupSessionsByCwd(sessionsByCliFixture()).find((g) => g.cwd === '/repo/alpha');
  // cli 는 sessionPath 가 URL 을 만드는 데 쓰므로 그룹핑을 거쳐도 살아남아야 한다.
  assert.deepEqual(
    alpha.sessions.map((s) => [s.cli, s.session_id]),
    [['codex', 'alpha-codex'], ['claude', 'alpha-claude']],
  );
});

test('groupSessionsByCwd 는 cwd 가 빈 문자열이거나 없는 세션을 하나의 (unknown) 그룹으로 묶는다', () => {
  const unknown = groupSessionsByCwd(sessionsByCliFixture()).filter((g) => g.cwd === '');
  assert.equal(unknown.length, 1, '빈 cwd 와 누락 cwd 가 그룹을 나눠 가지면 안 된다');
  assert.equal(unknown[0].cwdLabel, '(unknown)');
  assert.deepEqual(unknown[0].sessions.map((s) => s.session_id), ['blank-cwd', 'no-cwd']);
});

function winSess(session_id, cwd, updated_at) {
  return { cli: 'claude', session_id, cwd, title: session_id, created_at: null, updated_at, source: 'cli' };
}

test('normalizeCwdKey 는 Windows 표기 차이(구분자·대소문자·후행 슬래시)를 통일한다', () => {
  const key = normalizeCwdKey('C:\\proj\\app');
  assert.equal(key, 'c:/proj/app');
  assert.equal(normalizeCwdKey('C:/proj/app'), key, '/ 와 \\ 는 같다');
  assert.equal(normalizeCwdKey('c:\\PROJ\\app\\'), key, '대소문자·후행 슬래시도 같다');
  assert.equal(normalizeCwdKey('C:/proj//app'), key, '중복 슬래시도 같다');
});

test('normalizeCwdKey 는 POSIX 경로의 대소문자를 보존한다', () => {
  assert.equal(normalizeCwdKey('/repo/Alpha'), '/repo/Alpha', 'Linux 는 대소문자를 구분한다');
  assert.equal(normalizeCwdKey('/repo/alpha/'), '/repo/alpha', '후행 슬래시만 걷어 낸다');
  assert.equal(normalizeCwdKey(''), '', '빈 cwd 는 그대로 둔다');
});

test('groupSessionsByCwd 는 표기만 다른 같은 Windows 폴더를 한 그룹으로 묶는다', () => {
  const groups = groupSessionsByCwd({
    claude: [
      winSess('w-back', 'C:\\proj\\app', '2026-09-10T00:00:00Z'),
      winSess('w-fwd', 'C:/proj/app', '2026-09-09T00:00:00Z'),
    ],
    codex: [
      { ...winSess('w-case', 'c:\\PROJ\\app\\', '2026-09-08T00:00:00Z'), cli: 'codex' },
    ],
  });
  assert.equal(groups.length, 1, '구분자·대소문자·후행 슬래시가 달라도 한 그룹이다');
  assert.deepEqual(groups[0].sessions.map((s) => s.session_id), ['w-back', 'w-fwd', 'w-case']);
});

test('groupSessionsByCwd 는 POSIX 경로의 대소문자는 다른 폴더로 본다', () => {
  const groups = groupSessionsByCwd({
    claude: [
      winSess('upper', '/repo/Alpha', '2026-09-10T00:00:00Z'),
      winSess('lower', '/repo/alpha', '2026-09-09T00:00:00Z'),
    ],
  });
  assert.equal(groups.length, 2, 'Linux 에서는 대소문자가 다른 폴더이다');
});

// ─── 질문/폼(elicitation) · plan · slash command ────────────────────────────────

test('replayed questions keep one card and cannot reopen an answered request', () => {
  seq = 0;
  const question = { elicitation_id: 'q1', mode: 'form', message: 'Which environment?' };
  const events = [
    ev('elicitation_request', question),
    ev('text', { text: 'Still ' }),
    ev('elicitation_request', question),
    ev('text', { text: 'working.' }),
  ];
  let blocks = buildTranscript(events);
  assert.equal(blocks.filter((b) => b.kind === 'elicitation').length, 1);
  assert.deepEqual(blocks.filter((b) => b.kind === 'assistant').map((b) => b.text), ['Still working.'], 'replay does not split the ongoing response');
  events.push(ev('elicitation_decision', { elicitation_id: 'q1', action: 'accept', content: { env: 'dev' } }));
  events.push(ev('elicitation_request', question));
  blocks = buildTranscript(events);
  const cards = blocks.filter((b) => b.kind === 'elicitation');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].key, events[0].id, 'form identity and position stay stable');
  assert.deepEqual(cards[0].decision.content, { env: 'dev' });
  assert.equal(pendingInteraction(blocks), null);

  blocks = buildTranscript([...events, ev('elicitation_request', { ...question, elicitation_id: 'q2' })]);
  assert.equal(blocks.filter((b) => b.kind === 'elicitation').length, 2, 'different requests with the same wording remain separate');
  assert.equal(pendingInteraction(blocks)?.elicitationId, 'q2');
});

test('async questions stay answerable without hiding an earlier blocking question or permission', () => {
  seq = 0;
  const asyncQuestion = ev('elicitation_request', { elicitation_id: 'async', mode: 'form', async: true, message: 'Preference?' });
  const asyncBlocks = buildTranscript([asyncQuestion]);
  assert.equal(asyncBlocks[0].async, true);
  assert.equal(asyncBlocks[0].decision, null);
  assert.equal(pendingInteraction(asyncBlocks), null, 'an async question does not tell the composer that work is blocked');
  for (const [type, payload, idKey] of [
    ['elicitation_request', { elicitation_id: 'blocking', mode: 'form' }, 'elicitationId'],
    ['permission_request', { request_id: 'blocking' }, 'requestId'],
  ]) {
    const events = [ev(type, payload), asyncQuestion,
      ev('elicitation_request', { elicitation_id: 'answered', mode: 'form' }),
      ev('elicitation_decision', { elicitation_id: 'answered', action: 'decline' })];
    assert.equal(pendingInteraction(buildTranscript(events))?.[idKey], 'blocking', 'later async or answered cards cannot hide an unanswered blocking request');
  }
});

test('only the identified native question mirror is removed; surrounding work and other turns remain', () => {
  const echo = 'Which team member?\n- Builder\n- Reviewer';
  const event = (id, type, payload, turn_id = 'turn') => ({ id, type, payload, turn_id, seq: 1, created_at: '' });
  for (const questionFirst of [false, true]) {
    const question = event('question', 'elicitation_request', { elicitation_id: 'call_q', async: true, echo_text: echo, message: 'Which team member?' });
    const text = event('text', 'text', { text: `Work before.\n${echo}\nWork after.` });
    const blocks = buildTranscript([
      ...(questionFirst ? [question, text] : [text, question]),
      event('quoted', 'text', { text: echo }, 'other-turn'),
    ]);
    assert.deepEqual(blocks.filter(b => b.kind === 'assistant').map(b => b.text), ['Work before.\n\nWork after.', echo]);
  }
});

test('buildTranscript folds an elicitation decision into its question card, and pendingInteraction sees form questions but not url ones', () => {
  seq = 0;
  const schema = { type: 'object', title: 'Deployment target', properties: { env: { type: 'string', title: 'Environment', enum: ['dev', 'prod'] }, notes: { type: 'string', title: 'Notes' } }, required: ['env'] };
  const events = [
    ev('user_prompt', { text: 'deploy' }),
    ev('elicitation_request', { elicitation_id: 'e1', mode: 'form', message: 'Which environment?', schema, tool_call_id: 'c1' }),
  ];
  let blocks = buildTranscript(events);
  const card = blocks.find((b) => b.kind === 'elicitation');
  assert.ok(card, 'question card exists');
  assert.equal(card.mode, 'form');
  assert.equal(card.message, 'Which environment?');
  assert.deepEqual(card.schema.fields.map((f) => [f.name, f.type, f.required, f.choices?.map((c) => c.value) ?? null]), [['env', 'string', true, ['dev', 'prod']], ['notes', 'string', false, null]]);
  assert.equal(pendingInteraction(blocks)?.elicitationId, 'e1', 'an unanswered form question is the pending interaction');

  blocks = buildTranscript([...events, ev('elicitation_decision', { elicitation_id: 'e1', action: 'accept', content: { env: 'prod' }, decided_by: 'user' })]);
  const answered = blocks.find((b) => b.kind === 'elicitation');
  assert.deepEqual(answered.decision, { action: 'accept', content: { env: 'prod' }, decided_by: 'user' });
  assert.equal(pendingInteraction(blocks), null, 'answered question is no longer pending');
  assert.equal(blocks.filter((b) => b.kind === 'system').length, 0, 'decision folded, no stray system note');

  // url 방식은 기다리지 않는다 — 카드만 남고 elicitation/complete 로 닫힌다
  const urlBlocks = buildTranscript([
    ev('elicitation_request', { elicitation_id: 'u1', mode: 'url', message: 'Sign in', url: 'https://example.com/login' }),
  ]);
  assert.equal(urlBlocks[0].mode, 'url');
  assert.equal(urlBlocks[0].url, 'https://example.com/login');
  assert.equal(pendingInteraction(urlBlocks), null, 'url elicitations do not block the composer');
  // permission 은 여전히 pendingInteraction 이다
  const perm = buildTranscript([ev('permission_request', { request_id: 'p1', tool_call_id: 'c1', title: 'Run', description: 'Reason: tests', options: [{ option_id: 'a', name: 'Allow', kind: 'allow_once' }] })]);
  assert.equal(pendingInteraction(perm)?.kind, 'permission');
  assert.equal(perm[0].description, 'Reason: tests', 'permission description is kept for the card');
  assert.equal(pendingPermission(perm)?.requestId, 'p1');
});

test('plan rows in the same turn replace each other; plans in different turns stay separate', () => {
  seq = 0;
  const blocks = buildTranscript([
    ev('plan', { entries: [{ content: 'Ask', priority: 'high', status: 'in_progress' }, { content: 'Deploy', priority: 'medium', status: 'pending' }] }, 't1'),
    ev('text', { text: 'working' }, 't1'),
    ev('plan', { entries: [{ content: 'Ask', priority: 'high', status: 'completed' }, { content: 'Deploy', priority: 'medium', status: 'in_progress' }] }, 't1'),
    ev('plan', { entries: [{ content: 'Next turn plan', priority: 'low', status: 'pending' }] }, 't2'),
  ]);
  const plans = blocks.filter((b) => b.kind === 'plan');
  assert.equal(plans.length, 2, 'one plan per turn');
  assert.deepEqual(plans[0].entries.map((e) => e.status), ['completed', 'in_progress'], 'the latest plan of the turn wins in place');
  assert.equal(blocks.indexOf(plans[0]), 0, 'the plan keeps its original position');
  assert.equal(plans[1].entries[0].content, 'Next turn plan');
});

test('normalizeElicitationSchema handles oneOf titles, multi-select arrays, numbers and booleans', () => {
  const view = normalizeElicitationSchema({
    type: 'object',
    properties: {
      size: { type: 'string', title: 'Size', oneOf: [{ const: 's', title: 'Small' }, { const: 'l', title: 'Large' }] },
      tags: { type: 'array', title: 'Tags', items: { type: 'string', enum: ['a', 'b'] } },
      count: { type: 'integer', minimum: 1, maximum: 5, default: 2 },
      ok: { type: 'boolean', default: true },
    },
    required: ['size'],
  });
  assert.deepEqual(view.fields.find((f) => f.name === 'size').choices, [{ value: 's', label: 'Small' }, { value: 'l', label: 'Large' }]);
  assert.deepEqual(view.fields.find((f) => f.name === 'tags').choices, [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }]);
  const count = view.fields.find((f) => f.name === 'count');
  assert.equal(count.type, 'integer');
  assert.equal(count.minimum, 1);
  assert.equal(count.maximum, 5);
  assert.equal(count.defaultValue, 2);
  assert.equal(count.title, 'count', 'missing title falls back to the property name');
  assert.equal(view.fields.find((f) => f.name === 'ok').defaultValue, true);
  assert.equal(normalizeElicitationSchema(null), null);
});

test('awaiting_input is a waiting status: labelled, blocks prompting, and counts as waiting', () => {
  assert.equal(describeSessionStatus('awaiting_input').label, 'Needs your input');
  assert.equal(describeSessionStatus('awaiting_input').tone, 'attention');
  assert.equal(canPrompt('awaiting_input'), false);
  assert.equal(isWaitingStatus('awaiting_input'), true);
  assert.equal(isWaitingStatus('awaiting_permission'), true);
  assert.equal(isWaitingStatus('busy'), false);
});

test('slash command matching is active only while the command name is being typed', () => {
  const commands = [
    { name: 'review', description: 'Review', input_hint: 'focus' },
    { name: 'compact', description: 'Compact' },
    { name: 'review-branch', description: 'Review a branch' },
  ];
  assert.deepEqual(matchSlashCommands('/', commands).matches.map((c) => c.name), ['compact', 'review', 'review-branch'], 'bare slash lists everything, sorted');
  assert.deepEqual(matchSlashCommands('/re', commands).matches.map((c) => c.name), ['review', 'review-branch']);
  assert.deepEqual(matchSlashCommands('/RE', commands).matches.map((c) => c.name), ['review', 'review-branch'], 'case-insensitive');
  assert.equal(matchSlashCommands('/review focus here', commands).active, false, 'a space after the name means arguments — popup closes');
  assert.equal(matchSlashCommands('hello /re', commands).active, false, 'only a leading slash counts');
  assert.equal(matchSlashCommands('/re', []).active, false, 'no commands, no popup');
  assert.equal(applySlashCommand(commands[0]), '/review ', 'commands that take input get a trailing space');
  assert.equal(applySlashCommand(commands[1]), '/compact');
});

test('entering a session page auto-connects only idle sessions; closed/error keep a manual Connect', () => {
  assert.equal(shouldAutoConnect('idle'), true, 'idle → open it so model/mode settings arrive');
  for (const status of ['closed', 'error', 'starting', 'ready', 'busy', 'awaiting_permission', 'awaiting_input']) {
    assert.equal(shouldAutoConnect(status), false, `${status} is not auto-connected`);
  }
  assert.deepEqual(['idle', 'closed', 'error'].map(canConnect), [true, true, true]);
  assert.deepEqual(['starting', 'ready', 'busy', 'awaiting_permission', 'awaiting_input'].map(canConnect), [false, false, false, false, false]);
});

test('a tool_call that arrives already completed/failed (codex mcp startup) is never shown as running', () => {
  seq = 0;
  const blocks = buildTranscript([
    ev('tool_call', { tool_call_id: 'mcp_startup.awb', title: 'mcp__awb__startup', kind: 'other', status: 'failed' }),
    ev('tool_call', { tool_call_id: 'c1', title: 'Read', kind: 'read' }),
  ]);
  assert.equal(blocks[0].kind, 'tool');
  assert.equal(blocks[0].status, 'failed', 'initial status is honoured');
  assert.equal(blocks[1].status, 'in_progress', 'calls without a status still start as running');
});

// ─── 라이브 창(window) — 오래 켜 둔 세션이 무한히 자라지 않는다 ────────────────
test('appendLiveEvent keeps only the most recent window and says how many it dropped', () => {
  seq = 0;
  let events = [];
  for (let i = 0; i < 5; i += 1) events = appendLiveEvent(events, ev('text', { text: `t${i}` }), 3);
  assert.equal(events.length, 4, 'window of 3 plus the marker');
  assert.equal(events[0].type, 'system');
  assert.equal(events[0].payload.dropped, 2);
  assert.match(events[0].payload.text, /Earlier messages trimmed \(2 events\)/);
  assert.deepEqual(events.slice(1).map((e) => e.payload.text), ['t2', 't3', 't4'], 'the newest rows survive');

  // 계속 흘러도 마커는 하나뿐이고 누적 개수만 올라간다
  events = appendLiveEvent(events, ev('text', { text: 't5' }), 3);
  assert.equal(events.filter((e) => e.type === 'system').length, 1, 'one marker, not one per trim');
  assert.equal(events[0].payload.dropped, 3);
  assert.deepEqual(events.slice(1).map((e) => e.payload.text), ['t3', 't4', 't5']);
  assert.ok(events.slice(1).every((e, i) => e.seq === events[i + 1].seq), 'kept rows keep their display seq');

  // 상한 안에서는 아무것도 버리지 않는다(기본 동작)
  let small = [];
  for (let i = 0; i < 3; i += 1) small = appendLiveEvent(small, ev('text', { text: `s${i}` }), 10);
  assert.equal(small.length, 3);
  assert.equal(small.some((e) => e.id === 'live:trimmed'), false);
});

test('the trim marker renders as a system note and does not disturb folding', () => {
  seq = 0;
  let events = [];
  for (let i = 0; i < 4; i += 1) events = appendLiveEvent(events, ev('text', { text: `chunk${i} ` }, 't1'), 2);
  const blocks = buildTranscript(events);
  assert.equal(blocks[0].kind, 'system', 'the marker is a plain system note');
  assert.match(blocks[0].text, /Earlier messages trimmed/);
  const assistant = blocks.find((b) => b.kind === 'assistant');
  assert.equal(assistant.text, 'chunk2 chunk3 ', 'surviving chunks of the same turn still merge');
});

// ─── 세션 계정 표시 ────────────────────────────────────────────────────────────
test('describeSessionAuth renders the account line, and says nothing when the adapter did not report', () => {
  assert.equal(describeSessionAuth(null), null, 'not reported → draw nothing (it is not the same as logged out)');
  assert.equal(describeSessionAuth(undefined), null);

  const operator = describeSessionAuth({ source: 'operator', kind: 'account', label: 'Claude Max', account: { email: 'parn@example.com', organization: 'KakaoVX' } });
  assert.equal(operator.text, 'Claude Max · parn@example.com');
  assert.match(operator.title, /Runtime Host's own CLI login/);
  assert.match(operator.title, /KakaoVX/);
  assert.equal(operator.tone, 'muted');

  const bound = describeSessionAuth({ source: 'credential', kind: 'api_key', label: 'Anthropic API key', detail: 'ANTHROPIC_API_KEY' }, 'team key');
  assert.equal(bound.text, 'Anthropic API key · ANTHROPIC_API_KEY', 'detail wins over the email for the second part');
  assert.match(bound.title, /account credential "team key"/);

  const loggedOut = describeSessionAuth({ source: 'operator', kind: 'none', label: 'Not logged in' });
  assert.equal(loggedOut.text, 'Not logged in');
  assert.equal(loggedOut.tone, 'danger', 'a known logged-out state is worth noticing');

  const bare = describeSessionAuth({ source: 'operator', kind: 'gateway', label: '' });
  assert.equal(bare.text, 'gateway', 'falls back to the kind when the adapter sent no label');
});

// ─── 최근 창(3일) — 세션 행과 작업 폴더가 같은 규칙을 쓴다 ─────────────────────
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-09-21T12:00:00.000Z');
const sess = (id, agoDays, cwd = '/repo') => ({ cli: 'codex', session_id: id, cwd, title: id, created_at: null, updated_at: new Date(NOW - agoDays * DAY).toISOString(), source: 'cli' });

test('splitRecentSessions keeps the last 3 days and folds the rest, but never shows an empty list', () => {
  const mixed = [sess('a', 0), sess('b', 2.9), sess('c', 3.1), sess('d', 30)];
  const split = splitRecentSessions(mixed, NOW);
  assert.deepEqual(split.visible.map((s) => s.session_id), ['a', 'b']);
  assert.deepEqual(split.hidden.map((s) => s.session_id), ['c', 'd']);

  const allOld = [sess('x', 10), sess('y', 20)];
  const oldSplit = splitRecentSessions(allOld, NOW);
  assert.deepEqual(oldSplit.visible.map((s) => s.session_id), ['x'], 'the newest one still shows');
  assert.deepEqual(oldSplit.hidden.map((s) => s.session_id), ['y']);

  assert.deepEqual(splitRecentSessions([], NOW), { visible: [], hidden: [] });
  const undated = [{ session_id: 'n' }];
  assert.deepEqual(splitRecentSessions(undated, NOW).visible.map((s) => s.session_id), ['n'], 'a session with no timestamp is not hidden away on its own');
});

test('splitRecentCwdGroups folds working folders whose newest session is older than the window', () => {
  const groups = groupSessionsByCwd({
    codex: [sess('fresh', 1, '/repo/active'), sess('stale', 9, '/repo/archive'), sess('older', 40, '/repo/ancient')],
  });
  assert.deepEqual(groups.map((g) => g.cwd), ['/repo/active', '/repo/archive', '/repo/ancient'], 'newest folder first');
  const split = splitRecentCwdGroups(groups, NOW);
  assert.deepEqual(split.visible.map((g) => g.cwd), ['/repo/active'], 'only folders touched in the window stay open');
  assert.deepEqual(split.hidden.map((g) => g.cwd), ['/repo/archive', '/repo/ancient']);

  // 폴더 안에 최근 세션이 하나라도 있으면 그 폴더는 최근이다
  const mixedFolder = groupSessionsByCwd({ codex: [sess('new', 0.5, '/repo/mixed'), sess('old', 40, '/repo/mixed')] });
  assert.deepEqual(splitRecentCwdGroups(mixedFolder, NOW).visible.map((g) => g.cwd), ['/repo/mixed']);

  // 전부 오래됐으면 가장 최신 폴더 하나는 남긴다 — 빈 목록을 보여 주지 않는다
  const allOld = groupSessionsByCwd({ codex: [sess('a', 8, '/repo/one'), sess('b', 20, '/repo/two')] });
  const oldSplit = splitRecentCwdGroups(allOld, NOW);
  assert.deepEqual(oldSplit.visible.map((g) => g.cwd), ['/repo/one']);
  assert.deepEqual(oldSplit.hidden.map((g) => g.cwd), ['/repo/two']);

  assert.deepEqual(splitRecentCwdGroups([], NOW), { visible: [], hidden: [] });
});

// ─── 토큰 사용량 표시 (운영 보고 2026-09-26: claude 가 제대로 안 나온다) ────────
//
// claude 의 `input_tokens` 는 캐시 히트를 제외한 신규 입력이라 보통 한 자릿수다. 예전
// 화면은 in/out/total 만 찍었고 claude 는 total 을 주지 않아 "tokens in 2 · out 346 ·
// total 0" 처럼 나왔다 — 실제로 쓴 3.6만 토큰이 화면에서 사라져 있었다.

// usage 이벤트가 **스트리밍 중인 텍스트 사이에** 와도 문장이 쪼개지지 않는다 (실측 2026-10-01).
//
// 증상: 세션 대화에 이런 것이 나왔다 —
//
//   …제가 셸에서 하면 이 세션이 끊
//   465k tokens
//   465k tokens
//   깁니다).
//
// `text` 병합 조건은 "직전 블록이 같은 턴의 assistant" 다. 예전에는 usage 를 도착 순서대로
// push 했기 때문에, 턴 도중에 온 usage 가 그 체인을 끊어 뒤따르는 청크가 **새 assistant
// 블록**이 됐다 — 한 문장이 토큰 줄을 사이에 두고 두 조각으로 갈렸다. 한 턴에 usage 가
// 여러 번 오면 토큰 줄도 그만큼 중복됐다.
//
// usage 는 턴 단위 메타데이터이므로 흐름에서 빼고 그 턴의 끝에 하나만 놓는다.
test('턴 도중에 온 usage 가 텍스트를 쪼개지 않고, 턴당 한 줄만 남는다', () => {
  seq = 0;
  const events = [
    ev('user_prompt', { text: 'q' }),
    ev('text', { text: '이 세션이 끊' }),
    // 스트리밍 도중 도착 — 여기가 예전에 문장을 자른 지점이다.
    ev('usage', { input_tokens: 1, output_tokens: 2, total_tokens: 400000 }),
    ev('usage', { input_tokens: 1, output_tokens: 3, total_tokens: 465000 }),
    ev('text', { text: '깁니다).' }),
  ];
  const blocks = buildTranscript(events);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['prompt', 'assistant', 'usage'],
    'usage 는 턴 끝에 하나만 — 흐름 중간에 끼지 않는다',
  );
  assert.equal(blocks[1].text, '이 세션이 끊깁니다).', '문장이 이어져야 한다');
  assert.equal(blocks[2].totalTokens, 465000, '누적값이므로 마지막 usage 가 답이다');
});

test('여러 턴이 섞여도 usage 는 각 턴의 끝에 하나씩 붙는다', () => {
  seq = 0;
  const events = [
    ev('user_prompt', { text: 'q1' }, 't1'),
    ev('text', { text: 'a' }, 't1'),
    ev('usage', { total_tokens: 100 }, 't1'),
    ev('text', { text: 'b' }, 't1'),
    ev('user_prompt', { text: 'q2' }, 't2'),
    ev('text', { text: 'c' }, 't2'),
    ev('usage', { total_tokens: 200 }, 't2'),
  ];
  const blocks = buildTranscript(events);
  assert.deepEqual(blocks.map((b) => b.kind), ['prompt', 'assistant', 'usage', 'prompt', 'assistant', 'usage']);
  assert.equal(blocks[1].text, 'ab', '같은 턴의 청크는 usage 를 건너뛰고 이어진다');
  assert.equal(blocks[2].totalTokens, 100);
  assert.equal(blocks[5].totalTokens, 200);
});

test('붙일 블록이 없는 usage 도 버리지 않는다', () => {
  seq = 0;
  const blocks = buildTranscript([ev('usage', { total_tokens: 7 })]);
  assert.deepEqual(blocks.map((b) => b.kind), ['usage']);
  assert.equal(blocks[0].totalTokens, 7);
});

// 에이전트가 내보낸 이미지 (실측 2026-10-01: "이미지를 보여달라" 고 해도 아무것도 안 나왔다).
//
// 원인은 AWB 가 ACP content block 에서 `.text` 만 읽은 것 — 이미지 블록에는 `.text` 가 없어
// 빈 문자열이 되어 **조용히 사라졌다**(acp-client.ts). 어댑터는 실제로
// `{type:'image', data:<base64>, mimeType}` 을 agent_message_chunk 에 실어 보낸다.
//
// 바이트는 이벤트에 싣지 않는다: base64 는 원본의 1.33배라 스크린샷 한 장이 payload 상한을
// 넘기고, 넘기면 `{truncated:true}` 로 바뀌어 또 사라진다. 그래서 이벤트는 참조만 싣고
// 화면이 전용 엔드포인트에서 바이트를 받는다.
test('image 이벤트는 참조·mime·크기를 블록으로 만든다 — 바이트는 싣지 않는다', () => {
  seq = 0;
  const blocks = buildTranscript([
    ev('text', { text: '여기 스크린샷입니다:' }),
    ev('image', { image_ref: 'ab12cd34-ef56', mime_type: 'image/png', size: 524288 }),
  ]);
  assert.deepEqual(blocks.map((b) => b.kind), ['assistant', 'image']);
  const img = blocks[1];
  assert.equal(img.imageRef, 'ab12cd34-ef56');
  assert.equal(img.mimeType, 'image/png');
  assert.equal(img.size, 524288);
  assert.equal(img.uri, '');
});

test('어댑터가 URL 로 준 외부 이미지는 uri 로 들어온다', () => {
  seq = 0;
  const blocks = buildTranscript([ev('image', { uri: 'https://example.com/a.png', mime_type: 'image/png' })]);
  assert.equal(blocks[0].kind, 'image');
  assert.equal(blocks[0].uri, 'https://example.com/a.png');
  assert.equal(blocks[0].imageRef, '');
});

test('이미지는 텍스트 병합을 깨지 않는다 — 앞뒤 문장이 각자 이어진다', () => {
  seq = 0;
  const blocks = buildTranscript([
    ev('text', { text: '먼저 ' }),
    ev('text', { text: '이것:' }),
    ev('image', { image_ref: 'r1', mime_type: 'image/png', size: 10 }),
    ev('text', { text: '다음은 ' }),
    ev('text', { text: '저것:' }),
  ]);
  assert.deepEqual(blocks.map((b) => b.kind), ['assistant', 'image', 'assistant']);
  assert.equal(blocks[0].text, '먼저 이것:');
  assert.equal(blocks[2].text, '다음은 저것:', '이미지 뒤의 청크도 자기들끼리 병합된다');
});

test('usage 줄은 캐시를 포함한 합계를 보여 준다 — claude 의 "in 2" 가 전부가 아니다', () => {
  const claude = {
    inputTokens: 2,
    outputTokens: 346,
    cachedReadTokens: 11590,
    cacheWriteTokens: 24187,
    totalTokens: 36125,
    contextTokens: 0,
    contextWindow: 0,
    costUsd: 0,
  };
  const parts = usageSummaryParts(claude);
  assert.equal(parts[0], '36.1k tokens', '합계가 먼저 — 실제로 쓴 양이다');
  assert.ok(parts.some((p) => p.includes('cache 35.8k')), '캐시가 보여야 합이 설명된다');
  assert.ok(parts.some((p) => p.includes('in 2')), '신규 입력도 그대로 보여 준다');
});

test('usage 줄은 측정되지 않은 값을 0 으로 찍지 않는다', () => {
  const nothing = usageSummaryParts({
    inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cacheWriteTokens: 0,
    totalTokens: 0, contextTokens: 0, contextWindow: 0, costUsd: 0,
  });
  assert.deepEqual(nothing, [], '아무것도 모르면 아무것도 말하지 않는다 — "0 tokens" 는 거짓이다');

  const codex = usageSummaryParts({
    inputTokens: 3198, outputTokens: 207, cachedReadTokens: 12160, cacheWriteTokens: 0,
    totalTokens: 15565, contextTokens: 15565, contextWindow: 258400, costUsd: 0,
  });
  assert.ok(codex.some((p) => p === 'ctx 15.6k/258k'), '컨텍스트 점유를 아는 CLI 는 함께 보여 준다');
  assert.ok(!codex.some((p) => p.includes('$')), '비용을 모르는 CLI 에 $0 을 찍지 않는다');

  const opencode = usageSummaryParts({
    inputTokens: 1200, outputTokens: 300, cachedReadTokens: 9000, cacheWriteTokens: 400,
    totalTokens: 10900, contextTokens: 0, contextWindow: 0, costUsd: 0.0123,
  });
  assert.ok(opencode.some((p) => p === '$0.012'), '비용을 아는 CLI 는 비용도 보여 준다');
});

test('buildTranscript 는 usage payload 의 캐시·컨텍스트 조각을 잃지 않는다', () => {
  const blocks = buildTranscript([
    ev('usage', {
      input_tokens: 2, output_tokens: 346, cached_read_tokens: 11590, cache_write_tokens: 24187,
      total_tokens: 36125, context_tokens: 36125, context_window: 200000, cost_usd: 0.42,
    }),
  ]);
  const usage = blocks.find((b) => b.kind === 'usage');
  assert.equal(usage.cachedReadTokens, 11590);
  assert.equal(usage.cacheWriteTokens, 24187);
  assert.equal(usage.contextWindow, 200000);
  assert.equal(usage.costUsd, 0.42);

  // 예전 매니저(캐시·total 없이 보내던 버전)와도 섞여 돌아간다 — total 을 조각으로 채운다.
  const legacy = buildTranscript([ev('usage', { input_tokens: 100, output_tokens: 20 })]);
  assert.equal(legacy.find((b) => b.kind === 'usage').totalTokens, 120);
});

test('compactTokens 는 자리수를 읽기 쉽게 줄인다', () => {
  assert.equal(compactTokens(0), '0');
  assert.equal(compactTokens(950), '950');
  assert.equal(compactTokens(1200), '1.2k');
  assert.equal(compactTokens(35777), '35.8k');
  assert.equal(compactTokens(258400), '258k');
  assert.equal(compactTokens(12000), '12k', '소수점 .0 은 붙이지 않는다');
  assert.equal(compactTokens(1_050_000), '1.05M');
});

// 토큰 줄에 "언제 받은 응답인지" 를 붙인다 — 오래 띄워 둔 세션에서 어느 응답이 언제였는지를 줄 하나로
// 가늠하게 한다. 시각은 그 턴의 **마지막** usage 가 도착한 때다(usage 는 누적값이라 턴 끝에 마지막이 온다).
test('usage 블록은 그 턴의 마지막 usage 시각을 받은 시각으로 든다', () => {
  seq = 0;
  const blocks = buildTranscript([
    ev('user_prompt', { text: 'q' }),
    ev('text', { text: 'a' }),
    ev('usage', { total_tokens: 100 }),
    ev('usage', { total_tokens: 200 }), // seq 4 → 00:00:04
  ]);
  const usage = blocks.find((b) => b.kind === 'usage');
  assert.equal(usage.receivedAt, '2026-09-17T00:00:04.000Z');
});

test('formatReceivedAt: 오늘이면 시각만, 다른 날이면 날짜까지, 모르면 빈 문자열', () => {
  const at = new Date(2026, 9, 2, 14, 3, 27); // 로컬 시각
  assert.equal(formatReceivedAt(at.toISOString(), new Date(2026, 9, 2, 20, 0, 0)), '14:03:27');
  assert.equal(formatReceivedAt(at.toISOString(), new Date(2026, 9, 3, 9, 0, 0)), '10/2 14:03');
  assert.equal(formatReceivedAt(''), '');
  assert.equal(formatReceivedAt('not-a-date'), '');
});

test('trimmed history usage stays before the new response instead of becoming its footer', () => {
  seq = 0;
  const oldTool = ev('tool_call', { tool_call_id: 'old-tool', title: 'Bash' }, 'old');
  const oldUsage = {
    ...ev('usage', { input_tokens: 471, output_tokens: 140, cached_read_tokens: 797169, total_tokens: 797780, cost_usd: 0.001669438 }, 'old'),
    created_at: '2026-10-03T04:34:39.421Z',
  };
  const recent = { ...ev('text', { text: 'New response' }, 'new'), created_at: '2026-10-03T14:40:00Z' };
  const trimmed = appendLiveEvent([oldTool, oldUsage], recent, 2);
  const blocks = buildTranscript(trimmed);
  assert.deepEqual(blocks.map((b) => b.kind), ['system', 'usage', 'assistant']);
  assert.equal(blocks[1].receivedAt, oldUsage.created_at);
  assert.equal(blocks[2].createdAt, recent.created_at);
});

test('usage-only turns keep input order and the last sample without sorting separate seq spaces', () => {
  seq = 0;
  const rows = [
    ev('text', { text: 'Earlier' }, 'a'),
    ev('usage', { total_tokens: 100 }, 'a'),
    ev('usage', { total_tokens: 200 }, 'b'),
    ev('usage', { total_tokens: 300 }, 'b'),
    ev('text', { text: 'Later' }, 'c'),
    ev('usage', { total_tokens: 400 }, 'c'),
    ev('usage', { total_tokens: 500 }, 'd'),
  ];
  rows.forEach((row, i) => { row.seq = i < 4 ? 100 + i : i - 3; });
  const blocks = buildTranscript(rows);
  assert.deepEqual(blocks.map((b) => [b.kind, b.turnId, b.totalTokens]), [
    ['assistant', 'a', undefined], ['usage', 'a', 100], ['usage', 'b', 300],
    ['assistant', 'c', undefined], ['usage', 'c', 400], ['usage', 'd', 500],
  ]);
});

test('received time converts the reported UTC record to the browser timezone once', () => {
  const originalTz = process.env.TZ;
  try {
    const at = '2026-10-03T04:34:39.421Z';
    const now = new Date('2026-10-03T14:40:00Z');
    process.env.TZ = 'Asia/Seoul';
    assert.equal(formatReceivedAt(at, now), '13:34:39');
    assert.equal(formatReceivedAt('2026-10-03T13:34:39.421+09:00', now), '13:34:39');
    process.env.TZ = 'UTC';
    assert.equal(formatReceivedAt(at, now), '04:34:39');
  } finally {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  }
});

test('automatic continuation notices have their own block, preserving text and turn identity', () => {
  const notice = '[Your previous response had no visible output. Please continue and produce a user-visible response.]';
  const automatic = ev('user_prompt', { text: `  ${notice}\n` }, 'automatic-turn');
  const blocks = buildTranscript([automatic]);
  assert.equal(blocks[0].kind, 'automatic_prompt');
  assert.equal(blocks[0].text, automatic.payload.text);
  assert.equal(blocks[0].turnId, 'automatic-turn');
  assert.equal(blocks[0].createdAt, automatic.created_at);
  assert.equal(buildTranscript([ev('user_prompt', { text: notice.replace(' Please', '\nPlease') })])[0].kind, 'automatic_prompt');
});

test('ordinary continuation requests, quoted notices and known user echoes stay user prompts', () => {
  const notice = '[Your previous response had no visible output. Please continue and produce a user-visible response.]';
  const events = [
    ev('user_prompt', { text: 'Please continue.' }),
    ev('user_prompt', { text: `Why do I see ${notice}?` }),
    ev('user_prompt', { text: `> ${notice}` }),
    ev('user_prompt', { text: `${notice} Explain this.` }),
    { ...ev('user_prompt', { text: notice }), id: 'local:user-turn' },
  ];
  assert.deepEqual(buildTranscript(events).map((b) => b.kind), events.map(() => 'prompt'));
});

// ─── 프롬프트 출처 구분 — 직접 입력과 시스템·다른 세션을 같은 말풍선으로 그리지 않는다 ──

test('user_prompt 는 출처별로 origin 을 갖는다 — 직접 입력과 자동·다른 세션 보고를 구분한다', () => {
  seq = 0;
  const blocks = buildTranscript([
    ev('user_prompt', { text: 'hello' }, 't1'),
    ev('user_prompt', { text: '[AWB 작업 보고] 다른 세션 소식 1건입니다.\n\n1. 완료' }, 't2'),
    ev('user_prompt', { text: '[AWB 오퍼레이터 작업] Jarvis — 사용자 승인\n테스트 돌려줘' }, 't3'),
    ev('user_prompt', { text: 'User answer to your asynchronous question (abc):\nQ\n{"a":1}' }, 't4'),
    ev('user_prompt', { text: '[AWB 재개] Agent Manager 가 재시작(업데이트)되면서 이 세션의 직전 턴이 중간에 끊겼습니다.' }, 't5'),
  ]);
  assert.deepEqual(blocks.map((b) => b.origin), ['user', 'operator-report', 'operator-task', 'async-answer', 'restart-resume']);
  assert.equal(blocks[1].report, true);
  assert.equal(blocks[2].operatorTask, 'Jarvis');
  assert.equal(blocks[2].text, '테스트 돌려줘', 'operator 작업은 앞머리를 떼고 본문만 둔다');
});

test('음성으로 깨워서 보낸 첫 요청은 voice origin 이다', () => {
  seq = 0;
  const blocks = buildTranscript([ev('user_prompt', { text: withWakeNote('안녕') }, 't1')]);
  assert.equal(blocks[0].kind, 'prompt');
  assert.equal(blocks[0].origin, 'voice');
  assert.equal(blocks[0].voice, true);
  assert.equal(blocks[0].text, '안녕');
});

test('last user input follows direct and voice messages, skipping automatic prompts and relays', () => {
  const prompt = text => ev('user_prompt', { text });
  const automated = [
    '[AWB 작업 보고] 다른 세션 소식 1건입니다.',
    '[AWB 오퍼레이터 작업] Jarvis — 사용자 승인\n테스트 돌려줘',
    '[AWB 재개] 중단된 턴을 이어서 진행하세요.',
    composeSessionMessage({ manager_id: 'host', cli: 'codex', session_id: 's1' }, '', 'Another session'),
    composeAppMessage('ChatGPT', 'From the app'),
    '[AWB host session check · hourly check]\nUse the Runtime Host AWB MCP to call get_skill.',
    'User answer to your asynchronous question (test):\n{}',
    '[Your previous response had no visible output. Please continue and produce a user-visible response.]',
  ].map(prompt);
  const last = events => lastUserInput(buildTranscript(events));
  assert.equal(last(automated), null);
  assert.equal(last([prompt('First'), prompt('Second'), ...automated]).text, 'Second');
  assert.equal(last([prompt('Typed'), prompt(withWakeNote('Voice')), ...automated]).text, 'Voice');
  assert.equal(last([...automated, { ...prompt('Sent now'), id: 'local:latest' }]).text, 'Sent now');
});

test('이미지는 턴 안의 위치로 보낸 주체를 단다 — 프롬프트 전은 내가 보낸 것, 답 뒤는 에이전트 것', () => {
  seq = 0;
  const blocks = buildTranscript([
    ev('user_prompt', { text: '봐줘' }, 't1'),
    ev('image', { image_ref: 'r1', mime_type: 'image/png', size: 10 }, 't1'),
    ev('text', { text: '응' }, 't1'),
    ev('image', { image_ref: 'r2', mime_type: 'image/png', size: 10 }, 't1'),
    ev('image', { image_ref: 'r3', mime_type: 'image/png', size: 10 }, 't2'),
  ]);
  assert.deepEqual(blocks.map((b) => [b.kind, b.from ?? b.origin ?? '']), [
    ['prompt', 'user'], ['image', 'user'], ['assistant', ''], ['image', 'agent'], ['image', 'agent'],
  ]);
});

test('payload 에 명시된 이미지 출처는 추정을 덮어쓰지 않는다', () => {
  seq = 0;
  const blocks = buildTranscript([
    ev('user_prompt', { text: '봐줘' }, 't1'),
    ev('image', { image_ref: 'r1', mime_type: 'image/png', size: 10, from: 'agent' }, 't1'),
  ]);
  assert.equal(blocks.find((b) => b.kind === 'image').from, 'agent');
});

test('a prompt sent during streaming does not split the running answer or its Markdown', () => {
  for (const [head, tail] of [
    ['단순 전달이면 부담이 ', '작을 수 있습니다.'],
    ['| 방식 | 영향 |\n| --- | --- |\n| Workers | 부담이 ', '작을 수 있습니다. |\n\n뒤 문장.'],
    ['```js\nconst value = ', '42;\n```'],
    ['\\[\\frac{1}{', '2}\\]'],
  ]) {
    seq = 0;
    let events = [];
    const first = ev('text', { text: head }, 'running');
    const prompt = { ...ev('user_prompt', { text: '도메인 처리만 workers 로 만들 수도 있어?' }, 'steering'), id: 'local:steering' };
    for (const event of [first, prompt, ev('text', { text: tail }, 'running')]) events = appendLiveEvent(events, event);
    const blocks = buildTranscript(events);
    assert.deepEqual(blocks.map(b => b.kind), ['assistant', 'prompt']);
    assert.equal(blocks[0].text, head + tail);
    assert.equal(blocks[0].key, first.id, 'the original answer keeps its DOM identity');
    assert.equal(blocks[0].createdAt, first.created_at);
    assert.equal(blocks[1].text, prompt.payload.text);
  }
});

test('interleaved turns and thought/metadata updates append to their own active text segments', () => {
  seq = 0;
  const blocks = buildTranscript([
    ev('text', { text: '첫 ' }, 't1'),
    ev('user_prompt', { text: '추가 입력' }, 't2'),
    ev('reasoning', { text: '생각 ' }, 't1'),
    ev('text', { text: '둘째 ' }, 't2'),
    ev('plan', { entries: [{ content: '계획', status: 'in_progress' }] }, 't1'),
    ev('system', { text: '안내' }, 't2'),
    ev('usage', { total_tokens: 10 }, 't1'),
    ev('text', { text: '문장' }, 't1'),
    ev('reasoning', { text: '계속' }, 't1'),
    ev('text', { text: '답변' }, 't2'),
  ]);
  assert.deepEqual(blocks.filter(b => b.kind === 'assistant').map(b => [b.turnId, b.text]), [['t1', '첫 문장'], ['t2', '둘째 답변']]);
  assert.deepEqual(blocks.filter(b => b.kind === 'reasoning').map(b => b.text), ['생각 계속']);
  assert.equal(blocks.filter(b => b.kind === 'usage').length, 1);
});

test('actual response boundaries keep separate answers even if a turn id is reused', () => {
  for (const [type, payload] of [
    ['turn', { phase: 'finished', stop_reason: 'end_turn' }],
    ['turn', { phase: 'started' }],
    ['user_prompt', { text: '새 질문' }],
    ['tool_call', { tool_call_id: 'c1' }],
    ['tool_update', { tool_call_id: 'trimmed-call', status: 'completed' }],
    ['image', { image_ref: 'image1' }],
    ['permission_request', { request_id: 'p1' }],
    ['elicitation_request', { elicitation_id: 'q1' }],
    ['error', { message: 'interrupted' }],
  ]) {
    for (const turnId of ['t1', '']) {
      seq = 0;
      const blocks = buildTranscript([ev('text', { text: 'before' }, turnId), ev(type, payload, turnId), ev('text', { text: 'after' }, turnId)]);
      assert.deepEqual(blocks.filter(b => b.kind === 'assistant').map(b => b.text), ['before', 'after'], `${type}, turn=${turnId}`);
    }
  }
});

test('unidentified turns are only merged when adjacent, never across another prompt', () => {
  seq = 0;
  const blocks = buildTranscript([
    ev('text', { text: 'old' }, ''),
    ev('user_prompt', { text: 'new question' }, 't2'),
    ev('text', { text: 'new' }, ''),
    ev('text', { text: ' answer' }, ''),
  ]);
  assert.deepEqual(blocks.filter(b => b.kind === 'assistant').map(b => b.text), ['old', 'new answer']);
});

test('late Codex image results stay under the matching View Image tool and do not split streaming text', () => {
  const view = id => ev('tool_call', { tool_call_id: id, title: 'View Image /tmp/shot.png', input: { path: '/tmp/shot.png' }, status: 'completed', kind: 'read' });
  const image = id => ev('image', { image_ref: id, tool_call_id: id, mime_type: 'image/png' });
  const blocks = buildTranscript([view('a'), view('b'), ev('text', { text: 'looks ' }), image('b'), image('a'), ev('text', { text: 'good' })]);
  assert.deepEqual(blocks.map(b => b.kind), ['tool', 'image', 'tool', 'image', 'assistant']);
  assert.deepEqual([blocks[1].imageRef, blocks[3].imageRef], ['a', 'b']);
  assert.equal(blocks[4].text, 'looks good');
  assert.equal(blocks[0].localPreview, undefined);
  const partial = buildTranscript([image('a')]);
  assert.equal(partial[0].imageRef, 'a');
});

test('only completed legacy View Image reads with matching absolute local paths use the host preview', () => {
  const preview = (path, patch = {}) => buildTranscript([ev('tool_call', {
    tool_call_id: 'a', title: 'View Image ' + path, input: { path }, status: 'completed', kind: 'read', ...patch,
  })])[0].localPreview;
  for (const path of ['/tmp/img 1.png', 'C:/work/image.jpg', 'E:\\folder\\img.webp']) assert.equal(preview(path), path);
  for (const path of ['https://example.com/img.png', '//server/img.png', '/tmp/x.svg', '/tmp/x.md', 'relative.png']) assert.equal(preview(path), undefined);
  for (const patch of [{ status: 'failed' }, { title: 'Read file' }, { title: 'View Image /tmp/b.png' }, { image_source: 'rollout' }]) {
    assert.equal(preview('/tmp/a.png', patch), undefined);
  }
});

test('async notices remain separate from text and appear once across a history/live overlap', () => {
  const notice = (id, text, delivery) => ev('text', { message_id: id, text, delivery }, delivery ? 'turn-1' : 'live');
  const replay = notice('call_1', 'Ready', 'async');
  const first = notice('call_1', 'Re');
  const last = notice('call_1', 'ady');
  for (const rows of [[first, last], [replay, first, last], [first, replay, last]]) {
    const blocks = buildTranscript([ev('text', { text: 'Before' }, 'live'), ...rows, notice('call_2', 'Ready'),
      ev('text', { text: 'After' }, 'live')]);
    assert.deepEqual(blocks.map(b => b.text), ['Before', 'Ready', 'Ready', 'After']);
    assert.ok(blocks.every(b => b.kind === 'assistant'));
  }
});

test('older manager restores only a confirmed send_message_to_user_async in its original position', () => {
  const call = (id, title = 'send_message_to_user_async') => ev('tool_call', {
    tool_call_id: id, title, input: { message: 'Proceed **now**' }, status: 'completed',
  });
  const done = (id, output = '{"accepted":true}', status = 'completed') => ev('tool_update', { tool_call_id: id, status, output });
  const rows = [ev('text', { text: 'Before' }), call('call_1'), done('call_1'), ev('text', { text: 'After' }),
    call('call_2'), done('call_2', { accepted: false }), call('call_3'), done('call_3', undefined, 'failed'),
    call('call_4', 'request_user_input_async'), done('call_4'), call('call_5'), call('call_6'), done('call_6', 'bad')];
  const blocks = buildTranscript(rows);
  assert.deepEqual(blocks.slice(0, 3).map(b => [b.kind, b.text]), [
    ['assistant', 'Before'], ['assistant', 'Proceed **now**'], ['assistant', 'After'],
  ]);
  assert.equal(blocks[1].key, rows[1].id);
  assert.deepEqual(blocks.slice(3).map(b => b.toolCallId), ['call_2', 'call_3', 'call_4', 'call_5', 'call_6']);
});

test('an async notice survives a simultaneous question with the same wording and a partial history', () => {
  const text = 'Confirm?';
  const notice = ev('text', { message_id: 'call_send', text });
  const echo = ev('text', { message_id: 'call_ask', text });
  const question = ev('elicitation_request', { elicitation_id: 'call_ask', async: true, echo_text: text, message: text });
  const call = ev('tool_call', { tool_call_id: 'call_send', title: 'send_message_to_user_async', input: { message: text } }, 'history');
  const output = ev('tool_update', { tool_call_id: 'call_send', status: 'completed', output: { accepted: true } }, 'history');
  for (const rows of [[call, notice], [notice, call, output], [call, output, notice]]) {
    const blocks = buildTranscript([...rows, echo, question]);
    assert.deepEqual(blocks.map(b => b.kind), ['assistant', 'elicitation']);
    assert.equal(blocks[0].text, text);
  }
});
