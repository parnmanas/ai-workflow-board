// Agent Session(CLI 직접 세션) 저장소 리더 — 합성 Claude Code / Codex 세션 파일로
// 목록·기록 파싱을 고정한다(docs/agent-sessions.md). 실제 홈은 건드리지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentSessionStore, boundHistoryPayload, claudeToolKind, fitHistoryBytes } from '../dist/lib/agent-session-store.js';

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';
const CODEX_ID = '019d5d74-427c-7d13-b1c4-a54e0081374a';

async function seedHome(t) {
  const root = await mkdtemp(join(tmpdir(), 'awb-session-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const claudeHome = join(root, 'claude');
  const codexHome = join(root, 'codex');
  const projectDir = join(claudeHome, 'projects', '-tmp-work-repo');
  await mkdir(projectDir, { recursive: true });
  const ts = (s) => `2026-09-17T00:00:${String(s).padStart(2, '0')}.000Z`;
  await writeFile(join(projectDir, `${CLAUDE_ID}.jsonl`), jsonl([
    { type: 'queue-operation', operation: 'enqueue', sessionId: CLAUDE_ID, timestamp: ts(0) },
    { type: 'user', uuid: 'u1', sessionId: CLAUDE_ID, cwd: '/tmp/work/repo', timestamp: ts(1), message: { role: 'user', content: 'Fix the failing login test' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: CLAUDE_ID, cwd: '/tmp/work/repo', timestamp: ts(2), message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'look at the throttle' }] } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'a1', sessionId: CLAUDE_ID, cwd: '/tmp/work/repo', timestamp: ts(3), message: { role: 'assistant', content: [{ type: 'text', text: 'Reading the service first.' }] } },
    { type: 'assistant', uuid: 'a3', parentUuid: 'a2', sessionId: CLAUDE_ID, cwd: '/tmp/work/repo', timestamp: ts(4), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'auth.service.ts' } }] } },
    { type: 'user', uuid: 'u2', parentUuid: 'a3', sessionId: CLAUDE_ID, cwd: '/tmp/work/repo', timestamp: ts(5), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'export class AuthService {}' }] } },
    { type: 'user', uuid: 'side', isSidechain: true, sessionId: CLAUDE_ID, cwd: '/tmp/work/repo', timestamp: ts(6), message: { role: 'user', content: 'subagent internal prompt' } },
    { type: 'assistant', uuid: 'a4', parentUuid: 'u2', sessionId: CLAUDE_ID, cwd: '/tmp/work/repo', timestamp: ts(7), message: { role: 'assistant', content: [{ type: 'text', text: 'The bucket is keyed by email.' }] } },
    { type: 'user', uuid: 'u3', parentUuid: 'a4', sessionId: CLAUDE_ID, cwd: '/tmp/work/repo', timestamp: ts(8), message: { role: 'user', content: '<command-name>/clear</command-name>' } },
    { type: 'custom-title', sessionId: CLAUDE_ID, customTitle: 'Login throttle fix' },
  ]));
  // 서브에이전트 파일과 프롬프트 없는 빈 세션은 목록에서 빠진다
  await writeFile(join(projectDir, 'agent-abc.jsonl'), jsonl([{ type: 'user', isSidechain: true, sessionId: 'agent-abc', cwd: '/tmp/work/repo', message: { role: 'user', content: 'x' } }]));
  await writeFile(join(projectDir, 'aaaaaaaa-0000-4000-8000-000000000000.jsonl'), jsonl([{ type: 'queue-operation', operation: 'enqueue', sessionId: 'aaaaaaaa-0000-4000-8000-000000000000' }]));
  // 더 오래된 두 번째 세션(정렬 검증)
  const older = 'bbbbbbbb-0000-4000-8000-000000000000';
  const olderPath = join(projectDir, `${older}.jsonl`);
  await writeFile(olderPath, jsonl([
    { type: 'user', uuid: 'o1', sessionId: older, cwd: '/tmp/work/repo', timestamp: '2026-09-01T00:00:00.000Z', message: { role: 'user', content: 'older session prompt' } },
  ]));
  await utimes(olderPath, new Date('2026-09-01T00:00:00Z'), new Date('2026-09-01T00:00:00Z'));

  const codexDir = join(codexHome, 'sessions', '2026', '09', '17');
  await mkdir(codexDir, { recursive: true });
  await writeFile(join(codexDir, `rollout-2026-09-17T10-00-00-${CODEX_ID}.jsonl`), jsonl([
    { timestamp: ts(0), type: 'session_meta', payload: { id: CODEX_ID, timestamp: ts(0), cwd: '/tmp/work/codex', originator: 'codex_cli_rs' } },
    { timestamp: ts(1), type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'system-ish' }] } },
    { timestamp: ts(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd=/tmp</environment_context>' }] } },
    { timestamp: ts(2), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review the diff and list risks' }] } },
    { timestamp: ts(3), type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'need the diff first' }], content: null } },
    { timestamp: ts(4), type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: '{"command":["git","diff","--stat"]}' } },
    { timestamp: ts(5), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: '3 files changed' } },
    { timestamp: ts(6), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Two risks stand out.' }] } },
    { timestamp: ts(7), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Two risks stand out.' } },
  ]));
  return { root, claudeHome, codexHome, indexPath: join(root, 'index.json') };
}

test('claude: lists sessions newest-first with custom titles, skipping subagent files, empty sessions and sidechains', async (t) => {
  const home = await seedHome(t);
  const store = new AgentSessionStore(home);
  const list = await store.listSessions('claude');
  assert.deepEqual(list.map((s) => s.session_id), [CLAUDE_ID, 'bbbbbbbb-0000-4000-8000-000000000000']);
  assert.equal(list[0].title, 'Login throttle fix', 'custom-title wins over the first prompt');
  assert.equal(list[0].cwd, '/tmp/work/repo');
  assert.equal(list[0].source, 'cli');
  assert.equal(list[0].created_at, '2026-09-17T00:00:00.000Z');
  assert.equal(list[1].title, 'older session prompt');
  assert.equal(await store.findSessionFile('claude', CLAUDE_ID), join(home.claudeHome, 'projects', '-tmp-work-repo', `${CLAUDE_ID}.jsonl`));
  assert.equal(await store.findSessionFile('claude', 'nope'), null);
});

test('claude: history folds records into transcript events (prompt, reasoning, text, tool call/result), skipping sidechain + command markup', async (t) => {
  const home = await seedHome(t);
  const store = new AgentSessionStore(home);
  const history = await store.readHistory('claude', CLAUDE_ID);
  assert.equal(history.session.title, 'Login throttle fix');
  assert.equal(history.session.cwd, '/tmp/work/repo');
  assert.deepEqual(history.events.map((e) => e.type), ['user_prompt', 'reasoning', 'text', 'tool_call', 'tool_update', 'text']);
  assert.deepEqual(history.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
  assert.ok(history.events.every((e) => e.turn_id === 'u1'), 'all events belong to the first prompt turn');
  assert.equal(history.events[3].payload.tool_call_id, 'toolu_1');
  assert.equal(history.events[3].payload.kind, 'read');
  assert.equal(history.events[4].payload.status, 'completed');
  assert.equal(history.events[4].payload.output, 'export class AuthService {}');
  assert.equal(history.events[0].payload.text, 'Fix the failing login test');
  assert.equal(history.truncated, false);
  assert.equal(claudeToolKind('Bash'), 'execute');
  assert.equal(claudeToolKind('Edit'), 'edit');
});

test('codex: lists rollouts with the first real user prompt and parses function calls / outputs / reasoning', async (t) => {
  const home = await seedHome(t);
  const store = new AgentSessionStore(home);
  const list = await store.listSessions('codex');
  assert.equal(list.length, 1);
  assert.equal(list[0].session_id, CODEX_ID);
  assert.equal(list[0].cwd, '/tmp/work/codex');
  assert.equal(list[0].title, 'Review the diff and list risks', 'environment_context / developer messages are not titles');
  const history = await store.readHistory('codex', CODEX_ID);
  assert.deepEqual(history.events.map((e) => e.type), ['user_prompt', 'reasoning', 'tool_call', 'tool_update', 'text', 'turn']);
  assert.equal(history.events[2].payload.kind, 'execute');
  assert.deepEqual(history.events[2].payload.input, { command: ['git', 'diff', '--stat'] });
  assert.equal(history.events[3].payload.output, '3 files changed');
  assert.equal(history.events[5].payload.stop_reason, 'end_turn');
  assert.equal(history.events[0].turn_id, 'turn-1');
});

test('codex: delegated children stay out of the picker while standalone forks and child history remain available', async (t) => {
  const home = await seedHome(t);
  const dir = join(home.codexHome, 'sessions', '2026', '09', '18');
  await mkdir(dir, { recursive: true });
  const childIds = [
    '01a10e53-a26c-7f41-bd6a-6aa368e9b95c',
    '01a10e53-a26c-7f41-bd6a-6aa368e9b95d',
    '01a10e53-a26c-7f41-bd6a-6aa368e9b95e',
  ];
  const sources = [
    { subagent: { thread_spawn: { parent_thread_id: CODEX_ID, depth: 1, agent_path: '/root/growth_proof' } } },
    { subagent: 'compact' },
    'subagent',
  ];
  const forkId = '01a10e53-a26c-7f41-bd6a-6aa368e9b95f';
  const entries = [...childIds.map((id, i) => ({ id, source: sources[i] })), { id: forkId, source: 'cli' }];
  for (const entry of entries) {
    await writeFile(join(dir, `rollout-2026-09-18T10-00-00-${entry.id}.jsonl`), jsonl([
      { type: 'session_meta', payload: { ...entry, cwd: '/tmp/work/codex', forked_from_id: CODEX_ID } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check the growth proof' }] } },
    ]));
  }
  const store = new AgentSessionStore({ ...home, listLimit: 2 });
  assert.deepEqual(new Set((await store.listSessions('codex')).map((session) => session.session_id)), new Set([CODEX_ID, forkId]));
  for (const childId of childIds) {
    const history = await store.readHistory('codex', childId);
    assert.equal(history.session.session_id, childId, 'filtering the picker must preserve native child transcripts');
    assert.equal(history.events[0].payload.text, 'Check the growth proof');
  }
});

test('awb index: hermes sessions only exist in the index; an indexed claude session keeps its AWB title and source', async (t) => {
  const home = await seedHome(t);
  const store = new AgentSessionStore(home);
  await store.recordAwbSession({ cli: 'hermes', session_id: 'hermes-1', cwd: '/tmp/work/hermes', title: 'Plan the migration' });
  const hermes = await store.listSessions('hermes');
  assert.equal(hermes.length, 1);
  assert.equal(hermes[0].source, 'awb');
  assert.equal(hermes[0].title, 'Plan the migration');
  const hermesHistory = await store.readHistory('hermes', 'hermes-1');
  assert.equal(hermesHistory.session.cwd, '/tmp/work/hermes');
  assert.deepEqual(hermesHistory.events, []);

  await store.recordAwbSession({ cli: 'claude', session_id: CLAUDE_ID, cwd: '/tmp/work/repo', title: 'AWB-given title' });
  const claude = await store.listSessions('claude');
  assert.equal(claude[0].session_id, CLAUDE_ID);
  assert.equal(claude[0].source, 'awb');
  assert.equal(claude[0].title, 'AWB-given title');
  await store.touchAwbSession('claude', CLAUDE_ID, { title: 'Renamed' });
  assert.equal((await store.readHistory('claude', CLAUDE_ID)).session.title, 'Renamed');
  assert.equal((await store.listSessions('claude')).find((s) => s.session_id === CLAUDE_ID).source, 'awb');
  assert.equal((await store.readHistory('claude', 'missing')).session, null);
});

// 긴 세션이 화면에서 "로딩하다 에러" 로 끝나던 사고 (실측: ralf 의 codex 세션 기록 응답이 21.16MiB →
// 서버 JSON 본문 상한 10MB 초과 → 413 → RPC 가 풀리지 않고 40s 뒤 타임아웃).
// 원인은 codex 의 tool 출력이 **문자열이 아니라 content block 배열**로 와서 자르는 갈래를 비껴간 것.
// 자르기는 CLI 별 파서가 아니라 readHistory 한 곳에서 하고, 바이트 상한을 마지막 방어선으로 둔다.
test('history: a codex tool output shaped as an array is bounded like a string one, so one event cannot blow the response', async (t) => {
  const home = await seedHome(t);
  const bigBlocks = Array.from({ length: 400 }, (_, i) => ({ type: 'input_text', text: `line ${i} ` + 'y'.repeat(4000) }));
  const codexDir = join(home.codexHome, 'sessions', '2026', '09', '18');
  const id = '019d5d74-427c-7d13-b1c4-a54e0081374b';
  await mkdir(codexDir, { recursive: true });
  await writeFile(join(codexDir, `rollout-2026-09-18T10-00-00-${id}.jsonl`), jsonl([
    { timestamp: '2026-09-18T00:00:00.000Z', type: 'session_meta', payload: { id, timestamp: '2026-09-18T00:00:00.000Z', cwd: '/tmp/work/codex' } },
    { timestamp: '2026-09-18T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'read everything' }] } },
    { timestamp: '2026-09-18T00:00:02.000Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_big', input: 'text(await tools.exec_command({cmd:"cat huge"}))', status: 'completed' } },
    { timestamp: '2026-09-18T00:00:03.000Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_big', output: bigBlocks } },
    { timestamp: '2026-09-18T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } },
  ]));
  const store = new AgentSessionStore(home);
  const history = await store.readHistory('codex', id);
  const update = history.events.find((e) => e.type === 'tool_update');
  assert.ok(update, 'the tool result is still relayed');
  const bytes = Buffer.byteLength(JSON.stringify(update));
  assert.ok(bytes < 64_000, `the array-shaped output is bounded, not passed through raw: ${bytes} bytes`);
  const whole = Buffer.byteLength(JSON.stringify(history.events));
  assert.ok(whole < 200_000, `the whole response stays small: ${whole} bytes`);
  assert.ok(history.events.some((e) => e.type === 'text' && e.payload.text === 'done'), 'later events survive');
});

test('boundHistoryPayload folds long strings and wide arrays, and falls back to a preview when the shape is still too big', () => {
  const bounded = boundHistoryPayload({ output: 'z'.repeat(50_000), keep: 'short' });
  assert.equal(bounded.keep, 'short');
  assert.ok(String(bounded.output).length < 20_000, 'long strings are truncated');
  assert.match(String(bounded.output), /truncated/);

  const wide = boundHistoryPayload({ blocks: Array.from({ length: 5_000 }, (_, i) => ({ text: `row ${i}` })) });
  assert.ok(Array.isArray(wide.blocks) && wide.blocks.length <= 100, 'wide arrays are capped');

  // 접어도 큰 경우 — 미리보기로 대체하되 내용을 완전히 잃지는 않는다
  const huge = boundHistoryPayload({ blocks: Array.from({ length: 100 }, () => ({ text: 'q'.repeat(2_000) })) });
  assert.equal(huge.truncated, true);
  assert.ok(String(huge.preview).length <= 4_000);
});

test('fitHistoryBytes keeps the newest events within the byte budget and never returns nothing', () => {
  const ev = (i, size) => ({ id: `e${i}`, seq: i, type: 'text', payload: { text: 'x'.repeat(size) } });
  const events = [ev(1, 1000), ev(2, 1000), ev(3, 1000), ev(4, 1000)];
  const kept = fitHistoryBytes(events, 2600);
  assert.ok(kept.length < events.length, 'oldest events are dropped');
  assert.equal(kept.at(-1).id, 'e4', 'the newest event is always kept');
  assert.deepEqual(kept.map((e) => e.id), events.slice(events.length - kept.length).map((e) => e.id), 'the kept window is contiguous and at the end');

  assert.deepEqual(fitHistoryBytes(events, 10_000).map((e) => e.id), ['e1', 'e2', 'e3', 'e4'], 'a generous budget keeps everything');
  const single = fitHistoryBytes([ev(1, 50_000)], 1_000);
  assert.equal(single.length, 1, 'one oversized event still comes through rather than an empty transcript');
});

// ─── 큰 세션: 최근 창만 들고 온다 (BoundedHistory) ─────────────────────────────
//
// 기록 파일은 수백 MB 까지 자란다(실측: codex rollout 353MB). 전부 배열에 쌓은 뒤 잘라내면
// 파일 크기에 비례해 메모리를 먹었다(최대 RSS 586MB). 파싱하면서 창 밖으로 나간 건 즉시 버리고,
// payload 크기도 담는 시점에 자른다. seq/id 는 절대 위치를 유지해야 앞부분이 그대로인 한
// 같은 이벤트가 같은 id 를 갖는다(화면이 라이브 행과 중복을 거르는 근거).
test('BoundedHistory keeps the newest N, counts what it dropped, and reports the absolute offset', async () => {
  const { BoundedHistory } = await import('../dist/lib/agent-session-store.js');
  const window = new BoundedHistory(3);
  assert.deepEqual(window.items(), []);
  assert.equal(window.total, 0);
  for (let i = 1; i <= 10; i += 1) window.push(i);
  assert.deepEqual(window.items(), [8, 9, 10], 'the newest survive');
  assert.equal(window.total, 10, 'everything pushed is counted');
  assert.equal(window.offset, 7, 'the first kept item sat at absolute index 7 (0-based)');

  const unbounded = new BoundedHistory(0);
  unbounded.push('a');
  assert.deepEqual(unbounded.items(), [], 'a zero window keeps nothing');
  assert.equal(unbounded.total, 1, 'but still counts');

  const roomy = new BoundedHistory(100);
  for (let i = 0; i < 5; i += 1) roomy.push(i);
  assert.deepEqual(roomy.items(), [0, 1, 2, 3, 4]);
  assert.equal(roomy.offset, 0, 'nothing dropped → offset 0');
});

test('a long codex session returns only the newest events, numbered by absolute position, with an omission note', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'awb-store-window-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'codex', 'sessions', '2026', '09', '20');
  await mkdir(dir, { recursive: true });
  const sessionId = '01a0aaaa-1111-7000-8000-222233334444';
  const lines = [JSON.stringify({ type: 'session_meta', timestamp: '2026-09-20T00:00:00.000Z', payload: { id: sessionId, cwd: root, timestamp: '2026-09-20T00:00:00.000Z' } })];
  // 300 턴 — 창(10)보다 훨씬 많다. 덩치 큰 tool 출력도 섞어 payload 자르기를 함께 태운다.
  for (let i = 0; i < 300; i += 1) {
    lines.push(JSON.stringify({ type: 'response_item', timestamp: '2026-09-20T00:00:01.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `prompt ${i}` }] } }));
    lines.push(JSON.stringify({ type: 'response_item', timestamp: '2026-09-20T00:00:02.000Z', payload: { type: 'custom_tool_call', call_id: `c${i}`, name: 'exec', status: 'completed', input: 'x'.repeat(50_000) } }));
    lines.push(JSON.stringify({ type: 'response_item', timestamp: '2026-09-20T00:00:03.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer ${i}` }] } }));
  }
  await writeFile(join(dir, `rollout-2026-09-20T00-00-00-${sessionId}.jsonl`), lines.join('\n') + '\n');

  const store = new AgentSessionStore({ claudeHome: join(root, 'claude'), codexHome: join(root, 'codex'), indexPath: join(root, 'index.json'), historyEventLimit: 10 });
  const history = await store.readHistory('codex', sessionId);
  assert.equal(history.truncated, true);
  const note = history.events[0];
  assert.equal(note.type, 'system');
  assert.match(note.payload.text, /Earlier history omitted \(\d+ events\)/);

  const rows = history.events.slice(1);
  assert.equal(rows.length, 10, 'only the window is returned');
  assert.equal(rows.at(-1).payload.text, 'answer 299', 'the newest row is the end of the file');
  assert.equal(rows.at(-1).seq, 900, 'seq is the absolute position, not the position within the window');
  assert.equal(rows.at(-1).id, `${sessionId}:900`);
  assert.ok(rows.every((e, i) => e.seq === rows[0].seq + i), 'seq is contiguous across the window');
  const omitted = Number(/\((\d+) events\)/.exec(note.payload.text)[1]);
  assert.equal(omitted, 900 - rows.length, 'the note counts everything that was dropped, not just the tail');

  const big = rows.find((e) => e.type === 'tool_call');
  assert.ok(big, 'the window still carries tool calls');
  assert.ok(JSON.stringify(big.payload).length < 40_000, 'oversized payloads are cut as they enter the window');
});

// 세션을 **다시 열었을 때도** tool 결과 이미지가 나온다 (실측 2026-10-02).
//
// 증상: PNG 를 Read 한 자리에 이미지 대신 모델용 주석만 나왔다 —
//   [Image: original 3437x674, displayed at 2000x392. Multiply coordinates by 1.72 …]
// 전사는 CLI 홈의 기록 파일에서 다시 만들어지는데, 파서가 tool_result 를 `textOfBlocks` 로
// 텍스트만 뽑아 이미지 블록을 버렸다. 이제 이미지를 보관 통로(`storeImage`)로 넘기고 참조만
// `image` 이벤트로 낸다 — 바이트를 payload 에 실으면 상한에 걸리고 창 안에 blob 이 남는다.
const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

async function seedCodexRollout(home, records) {
  const path = join(home.codexHome, 'sessions', '2026', '09', '17', `rollout-2026-09-17T10-00-00-${CODEX_ID}.jsonl`);
  await writeFile(path, jsonl([
    { type: 'session_meta', payload: { id: CODEX_ID, cwd: '/tmp/work/codex' } },
    ...records.map((record, index) => ({ timestamp: new Date(1_000 * index).toISOString(), ...record })),
  ]));
}

test('codex: replay uses delivery records once, with no false notices from failed sends or questions', async (t) => {
  const home = await seedHome(t);
  const call = (call_id, message, name = 'send_message_to_user_async') => ({ type: 'response_item', payload: {
    type: 'function_call', name, call_id, arguments: JSON.stringify({ message }), status: 'completed',
  } });
  const output = (call_id, accepted, delivered_assistant_message) => ({
    type: 'response_item', payload: { type: 'function_call_output', call_id, output: JSON.stringify({ accepted }) },
    metadata: { delivered_assistant_message },
  });
  const completed = (id, text, extra) => ({ type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'AgentMessage', delivery: 'async', id, content: [{ type: 'Text', text }], ...extra,
  } } });
  const reply = (id, text) => ({ type: 'response_item', payload: {
    type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text }],
  } });
  await seedCodexRollout(home, [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'Proceed' } },
    call('a', 'Draft'), reply('msg', 'Next'), completed('a', 'Sent'), completed('a', 'Sent'),
    output('a', true, 'Sent'), reply('a', 'Sent'),
    call('b', 'Draft'), output('b', true, 'Sent'), call('c', 'Accepted'), output('c', true),
    completed('d', 'Standalone'), output('e', true, 'Only metadata'),
    completed('q', 'Question?', { questions: [{ title: 'Question?' }] }),
    completed('f', 'Other', { delivery: 'sync' }),
    call('failed', 'Rejected'), output('failed', false), call('pending', 'Waiting'),
    call('other', 'Unrelated', 'another_tool'), output('other', true),
  ]);
  const { events } = await new AgentSessionStore(home).readHistory('codex', CODEX_ID);
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => [e.payload.message_id, e.payload.text]), [
    ['a', 'Sent'], [undefined, 'Next'], ['b', 'Sent'], ['c', 'Accepted'], ['d', 'Standalone'], ['e', 'Only metadata'],
  ]);
  assert.deepEqual(events.filter(e => e.type.startsWith('tool_')).map(e => e.payload.tool_call_id),
    ['failed', 'failed', 'pending', 'other', 'other']);
});

test('codex: reopening restores attached, tool-returned and generated images from the native rollout', async (t) => {
  const { AgentSessionRunner } = await import('../dist/lib/agent-session-runner.js');
  const home = await seedHome(t);
  const url = `data:image/png;base64,${PNG_1x1}`;
  const image = { type: 'input_image', image_url: url, detail: 'original' };
  const text = (text) => ({ type: 'input_text', text });
  const response = (payload) => ({ type: 'response_item', payload });
  const user = (content) => response({ type: 'message', role: 'user', content });
  await seedCodexRollout(home, [
    user([text('<image name=[Image #1] path="/tmp/sample.png">'), image, text('</image>'), text('Check the screenshot')]),
    { type: 'event_msg', payload: { type: 'user_message', message: 'Check the screenshot', images: [url] } },
    response({ type: 'function_call', name: 'view_image', call_id: 'view', arguments: '{}' }),
    response({ type: 'function_call_output', call_id: 'view', output: [image, text('Screenshot read')] }),
    user([image]),
    response({ type: 'custom_tool_call', name: 'exec', call_id: 'custom', input: 'show image' }),
    response({ type: 'custom_tool_call_output', call_id: 'custom', output: [image] }),
    response({ type: 'image_generation_call', id: 'generate', status: 'completed', result: PNG_1x1 }),
    response({ type: 'message', role: 'assistant', content: [
      { type: 'output_text', text: 'Here it is' }, image, { type: 'output_text', text: 'Done' },
    ] }),
  ]);
  const store = new AgentSessionStore(home);
  const runner = new AgentSessionRunner({ url: 'http://127.0.0.1:0', apiKey: 'k' }, {
    getManagerId: () => 'm', store, sessionHomesDir: join(home.root, 'session-homes'), idleMinutes: 0,
  });
  t.after(() => runner.stopAll());
  const history = await store.readHistory('codex', CODEX_ID);
  assert.deepEqual(history.events.map(e => e.type), [
    'user_prompt', 'image', 'tool_call', 'tool_update', 'image', 'image', 'tool_call', 'tool_update', 'image', 'image',
    'text', 'image', 'text',
  ]);
  assert.equal(history.events[0].payload.text, 'Check the screenshot');
  assert.equal((await store.listSessions('codex'))[0].title, 'Check the screenshot');
  assert.deepEqual(history.events[3].payload.output, [text('Screenshot read')]);
  assert.ok(!JSON.stringify(history.events).includes(PNG_1x1));
  const images = history.events.filter(e => e.type === 'image');
  assert.deepEqual(images.map(e => [e.turn_id, e.payload.from, e.payload.tool_call_id]), [
    ['turn-1', 'user', undefined], ['turn-1', 'agent', 'view'], ['turn-2', 'user', undefined],
    ['turn-2', 'agent', 'custom'], ['turn-2', 'agent', 'generate'], ['turn-2', 'agent', undefined],
  ]);
  const ref = images[0].payload.image_ref;
  assert.match(ref, /^[a-f0-9]{32}$/);
  assert.ok(images.every(e => e.payload.image_ref === ref && e.payload.mime_type === 'image/png'));
  assert.equal((await runner.readStoredImage('codex', CODEX_ID, ref))?.base64, PNG_1x1);
  assert.equal(await runner.readStoredImage('codex', 'another-session', ref), null);
  assert.deepEqual((await store.readHistory('codex', CODEX_ID)).events, history.events);
});

test('codex: the large image allowance applies only to user attachments on reopen', async t => {
  const home = await seedHome(t);
  const bytes = Buffer.concat([Buffer.from(PNG_1x1, 'base64'), Buffer.alloc(8 * 1024 * 1024)]);
  const image = { type: 'input_image', image_url: 'data:image/png;base64,' + bytes.toString('base64') };
  await seedCodexRollout(home, [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [image] } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'view', output: [image] } },
  ]);
  const store = new AgentSessionStore(home);
  const calls = [];
  store.setImageSink(async (cli, sid, base64, from) => {
    calls.push([cli, sid, Buffer.byteLength(base64, 'base64'), from]);
    return { ref: 'test-image', size: bytes.length };
  });
  const history = await store.readHistory('codex', CODEX_ID);
  assert.deepEqual(calls, [['codex', CODEX_ID, bytes.length, 'user']]);
  assert.equal(history.events.find(event => event.type === 'image').payload.from, 'user');
});

test('codex: legacy image echoes reconstruct a prompt once, including at the end of a rollout', async (t) => {
  const home = await seedHome(t);
  const url = `data:image/png;base64,${PNG_1x1}`;
  const echo = { type: 'event_msg', payload: { type: 'user_message', message: '', images: [url] } };
  const model = { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_image', file_id: 'opaque' }] } };
  const finished = { type: 'event_msg', payload: { type: 'task_complete' } };
  await seedCodexRollout(home, [
    echo, model, finished, model, echo, finished,
    { type: 'response_item', payload: { type: 'image_generation_call', id: 'g1', result: PNG_1x1 } },
    { type: 'event_msg', payload: { type: 'image_generation_end', call_id: 'g1', result: PNG_1x1 } },
    echo,
  ]);
  const store = new AgentSessionStore(home);
  store.setImageSink(async () => ({ ref: 'png', size: 76 }));
  assert.equal((await store.listSessions('codex'))[0].title, '1 image(s)');
  const { events } = await store.readHistory('codex', CODEX_ID);
  assert.deepEqual(events.filter(e => e.type === 'image').map(e => [e.turn_id, e.payload.from]), [
    ['turn-1', 'user'], ['turn-2', 'user'], ['turn-2', 'agent'], ['turn-3', 'user'],
  ]);
  const noSink = await new AgentSessionStore(home).readHistory('codex', CODEX_ID);
  assert.deepEqual(noSink.events.map(e => e.type), ['turn', 'turn']);
  assert.ok(!JSON.stringify(noSink.events).includes(PNG_1x1));
});

test('codex: rejects unusable image blocks without leaking them into tool output or losing later events', async (t) => {
  const home = await seedHome(t);
  const images = [
    'https://example.invalid/image.png', 'data:image/png;base64,bm90IGFuIGltYWdl',
    `data:image/svg+xml;base64,${PNG_1x1}`, `data:image/jpeg;base64,${PNG_1x1}`,
    `data:image/png;base64,${PNG_1x1}!`, `data:image/png;base64,${'A'.repeat(4 * Math.ceil(8 * 1024 * 1024 / 3) + 4)}`,
  ];
  await seedCodexRollout(home, [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'Look' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'bad', output: images.map(image_url => ({ type: 'input_image', image_url })) } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'Done' } },
  ]);
  const store = new AgentSessionStore(home);
  let stored = 0;
  store.setImageSink(async () => { stored++; return { ref: 'unused', size: 1 }; });
  const { events } = await store.readHistory('codex', CODEX_ID);
  assert.equal(stored, 0);
  assert.deepEqual(events.map(e => e.type), ['user_prompt', 'tool_update', 'text']);
  assert.deepEqual(events[1].payload.output, []);
  assert.equal(events[2].payload.text, 'Done');
});

async function seedImageSession(t, home) {
  const id = '11111111-2222-4333-8444-666666666666';
  const dir = join(home.claudeHome, 'projects', '-tmp-work-img');
  await mkdir(dir, { recursive: true });
  const ts = (s) => `2026-10-02T00:00:${String(s).padStart(2, '0')}.000Z`;
  await writeFile(join(dir, `${id}.jsonl`), jsonl([
    { type: 'user', uuid: 'u1', sessionId: id, cwd: '/tmp/work/img', timestamp: ts(1), message: { role: 'user', content: 'show me the concept' } },
    { type: 'assistant', uuid: 'a1', sessionId: id, timestamp: ts(2), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_img', name: 'Read', input: { file_path: 'E:\\concept.png' } }] } },
    { type: 'user', uuid: 'u2', sessionId: id, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_img', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1x1 } },
      { type: 'text', text: '[Image: original 3437x674, displayed at 2000x392. Multiply coordinates by 1.72 to map to original image.]' },
    ] }] } },
    { type: 'assistant', uuid: 'a2', sessionId: id, timestamp: ts(4), message: { role: 'assistant', content: [{ type: 'text', text: 'Here it is.' }] } },
  ]));
  return id;
}

test('claude history: tool 결과 이미지는 보관 후 참조만 image 이벤트로 — 바이트는 이벤트에 없다', async (t) => {
  const home = await seedHome(t);
  const id = await seedImageSession(t, home);
  const store = new AgentSessionStore(home);
  const stored = [];
  store.setImageSink(async (cli, sessionId, base64) => {
    stored.push({ cli, sessionId, base64 });
    return { ref: 'ref-from-runner', size: Buffer.from(base64, 'base64').length };
  });
  const history = await store.readHistory('claude', id);
  const types = history.events.map((e) => e.type);
  const at = types.indexOf('tool_update');
  assert.equal(types[at + 1], 'image', 'tool 카드 바로 뒤에 이미지가 온다');
  const image = history.events[at + 1];
  assert.deepEqual(
    { ref: image.payload.image_ref, mime: image.payload.mime_type, tool: image.payload.tool_call_id },
    { ref: 'ref-from-runner', mime: 'image/png', tool: 'toolu_img' },
  );
  assert.equal(stored.length, 1);
  assert.deepEqual([stored[0].cli, stored[0].sessionId, stored[0].base64], ['claude', id, PNG_1x1]);
  assert.equal(JSON.stringify(history.events).includes(PNG_1x1), false, '바이트는 어떤 이벤트에도 실리지 않는다');
  assert.ok(history.events.some((e) => e.type === 'text' && e.payload.text === 'Here it is.'), '뒤 이벤트는 그대로');
});

test('claude history: 보관 통로가 없으면 이미지를 건너뛰고 나머지는 그대로 읽는다', async (t) => {
  const home = await seedHome(t);
  const id = await seedImageSession(t, home);
  const history = await new AgentSessionStore(home).readHistory('claude', id);
  assert.equal(history.events.some((e) => e.type === 'image'), false);
  assert.ok(history.events.some((e) => e.type === 'tool_update'));
});

// 컨텍스트가 차면 Claude Code 가 앞 대화를 요약해 user 행(`isCompactSummary`)으로 남긴다 — 모델에게 넘기는 글이라
// 사람이 친 말이 아니다. 예전에는 "This session is being continued …" 전문이 사용자 말풍선으로 나오고 턴이 갈렸다
// (실측 2026-11-03). 이제 라이브 어댑터와 같은 `Compact conversation` 카드로 접는다.
async function seedClaudeSession(home, id, rows) {
  const dir = join(home.claudeHome, 'projects', '-tmp-work-compact');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${id}.jsonl`), jsonl(rows.map((r) => ({ sessionId: id, cwd: '/tmp/work/compact', ...r }))));
}

test('claude history: 압축 요약은 사용자 프롬프트가 아니라 같은 턴의 Compact conversation 카드다', async (t) => {
  const home = await seedHome(t);
  const id = '11111111-2222-4333-8444-777777777777';
  const ts = (s) => `2026-11-03T00:00:${String(s).padStart(2, '0')}.000Z`;
  const body = [
    '1. Primary Request: refactor the session store.',
    '2. Quoted notice: "',
    'If you need specific details from before compaction" was discussed — a quotation must not cut the summary.',
    '3. Next step: split the reader.',
  ].join('\n');
  const summary = [
    'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.',
    '',
    'Summary:',
    body,
    '',
    'If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: /home/u/.claude/projects/x/abc.jsonl',
    'Continue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary.',
    '',
    'The messages after this summary are the most recent messages from before compaction, kept verbatim.',
  ].join('\n');
  await seedClaudeSession(home, id, [
    { type: 'user', uuid: 'u1', promptId: 'p1', timestamp: ts(1), message: { role: 'user', content: 'Refactor the session store' } },
    { type: 'assistant', uuid: 'a1', timestamp: ts(2), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'store.ts' } }] } },
    { type: 'user', uuid: 'u2', promptId: 'p1', timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'export class Store {}' }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'b1', timestamp: ts(4), compactMetadata: { trigger: 'auto', preTokens: 967042, postTokens: 14482, durationMs: 96174, preservedMessages: { uuids: ['u1'] } } },
    { type: 'attachment', uuid: 'att1', timestamp: ts(4) },
    { type: 'user', uuid: 's1', promptId: 'p1', isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: ts(5), message: { role: 'user', content: summary } },
    { type: 'assistant', uuid: 'a2', timestamp: ts(6), message: { role: 'assistant', content: [{ type: 'text', text: 'Picking up the refactor.' }] } },
    { type: 'user', uuid: 'u3', promptId: 'p2', timestamp: ts(7), message: { role: 'user', content: 'thanks' } },
  ]);
  const store = new AgentSessionStore(home);
  const history = await store.readHistory('claude', id);
  assert.deepEqual(history.events.filter((e) => e.type === 'user_prompt').map((e) => e.payload.text), ['Refactor the session store', 'thanks']);
  const card = history.events.find((e) => e.type === 'tool_call' && e.payload.tool_call_id === 'b1');
  assert.deepEqual(
    { title: card.payload.title, kind: card.payload.kind, input: card.payload.input, turn: card.turn_id },
    { title: 'Compact conversation', kind: 'think', input: { trigger: 'automatic', preTokens: 967042, postTokens: 14482, durationMs: 96174 }, turn: 'u1' },
    '라이브 카드와 같은 제목·kind, 압축 사실은 입력, 턴은 압축을 부른 프롬프트의 것',
  );
  const update = history.events.find((e) => e.type === 'tool_update' && e.payload.tool_call_id === 'b1');
  assert.equal(update.payload.status, 'completed');
  assert.equal(update.payload.output, body, '머리말과 모델용 지시문을 떼고 요약 본문만 — 본문 안의 인용은 남는다');
  const after = history.events.find((e) => e.type === 'text' && e.payload.text === 'Picking up the refactor.');
  assert.equal(after.turn_id, 'u1', '압축 뒤 이어진 답은 같은 턴');
  assert.equal(history.session.title, 'Refactor the session store');
});

test('claude history: 모델에게만 보낸 isMeta 글은 그리지 않고, 모델이 말을 마친 뒤 온 것이면 턴만 나눈다', async (t) => {
  const home = await seedHome(t);
  const id = '11111111-2222-4333-8444-888888888888';
  const ts = (s) => `2026-11-03T00:01:${String(s).padStart(2, '0')}.000Z`;
  await seedClaudeSession(home, id, [
    { type: 'user', uuid: 'm0', isMeta: true, timestamp: ts(0), message: { role: 'user', content: 'Continue from where you left off.' } },
    { type: 'user', uuid: 'u1', timestamp: ts(1), message: { role: 'user', content: 'Check the login page screenshot' } },
    { type: 'assistant', uuid: 'a1', timestamp: ts(2), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s', name: 'Read', input: { file_path: 'shot.png' } }] } },
    { type: 'user', uuid: 'u2', timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s', content: 'ok' }] } },
    { type: 'user', uuid: 'm1', isMeta: true, timestamp: ts(4), message: { role: 'user', content: [{ type: 'text', text: '[Image: original 1080x2400, displayed at 900x2000. Multiply coordinates by 1.2 to map to original image.]' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: ts(5), message: { role: 'assistant', content: [{ type: 'text', text: 'The button is misaligned.' }] } },
    { type: 'user', uuid: 'm2', isMeta: true, timestamp: ts(6), message: { role: 'user', content: 'Another Claude session sent a message: <cross-session-message from="uds:/tmp/x.sock">ping</cross-session-message>' } },
    { type: 'assistant', uuid: 'a3', timestamp: ts(7), message: { role: 'assistant', content: [{ type: 'text', text: 'Replied to the other session.' }] } },
  ]);
  const store = new AgentSessionStore(home);
  const history = await store.readHistory('claude', id);
  assert.deepEqual(history.events.filter((e) => e.type === 'user_prompt').map((e) => e.payload.text), ['Check the login page screenshot']);
  const shown = JSON.stringify(history.events);
  for (const hidden of ['Continue from where you left off', '[Image: original', 'Another Claude session']) {
    assert.equal(shown.includes(hidden), false, `${hidden} 는 사람이 친 말이 아니다`);
  }
  const turnOf = (text) => history.events.find((e) => e.type === 'text' && e.payload.text === text).turn_id;
  assert.equal(turnOf('The button is misaligned.'), 'u1', 'tool 결과 뒤의 주석은 턴을 가르지 않는다');
  assert.equal(turnOf('Replied to the other session.'), 'm2', '답을 마친 뒤 온 글은 새 턴 — 앞 답과 한 말풍선으로 붙지 않게');
  assert.equal((await store.listSessions('claude')).find((s) => s.session_id === id).title, 'Check the login page screenshot');
});

test('runner 가 기록 이미지 통로를 건다 — 기록에서 읽은 이미지를 image RPC 로 다시 받을 수 있다', async (t) => {
  const { AgentSessionRunner } = await import('../dist/lib/agent-session-runner.js');
  const home = await seedHome(t);
  const id = await seedImageSession(t, home);
  const scratch = await mkdtemp(join(tmpdir(), 'awb-session-scratch-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const store = new AgentSessionStore(home);
  const runner = new AgentSessionRunner(
    { url: 'http://127.0.0.1:0', apiKey: 'k' },
    { getManagerId: () => 'm', store, sessionHomesDir: join(scratch, 'session-homes'), idleMinutes: 0 },
  );
  t.after(() => runner.shutdown?.());
  const history = await store.readHistory('claude', id);
  const image = history.events.find((e) => e.type === 'image');
  assert.ok(image, '런너가 통로를 걸었으면 기록에서 이미지가 나온다');
  assert.match(image.payload.image_ref, /^[a-f0-9]{32}$/, '라이브와 같은 내용 주소 참조');
  const back = await runner.readStoredImage('claude', id, image.payload.image_ref);
  assert.equal(back?.base64, PNG_1x1, '보관된 바이트가 image RPC 로 그대로 돌아온다');
});


test('concurrent title updates, turn touches and session creation preserve all index entries', async (t) => {
  const home = await seedHome(t);
  const store = new AgentSessionStore(home);
  const ids = Array.from({ length: 20 }, (_, i) => `title-${i}`);
  await Promise.all(ids.map((session_id) => store.recordAwbSession({ cli: 'hermes', session_id, cwd: '/work', title: 'Original' })));
  await Promise.all(ids.flatMap((id) => [
    store.touchAwbSession('hermes', id, { title: `CLI title ${id}` }),
    store.touchAwbSession('hermes', id),
  ]));
  const histories = await Promise.all(ids.map((id) => store.readHistory('hermes', id)));
  assert.deepEqual(histories.map((h) => h.session?.title), ids.map((id) => `CLI title ${id}`));
});

test('codex policy records do not become the title or visible prompts', async (t) => {
  const { DIRECT_WORK_POLICY } = await import('../dist/lib/ticket-creation-policy.js');
  const home = await seedHome(t);
  const path = join(home.codexHome, 'sessions', '2026', '09', '17', `rollout-2026-09-17T10-00-00-${CODEX_ID}.jsonl`);
  const policy = `${DIRECT_WORK_POLICY}\n\nSession Git workflow: main. Working directory: /tmp/work/codex. Base branch: main.`;
  await writeFile(path, jsonl([
    { type: 'session_meta', payload: { id: CODEX_ID, cwd: '/tmp/work/codex' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: policy }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: policy }, { type: 'input_text', text: 'Original task' }] } },
  ]));
  const store = new AgentSessionStore(home);
  assert.equal((await store.listSessions('codex'))[0].title, 'Original task');
  const history = await store.readHistory('codex', CODEX_ID);
  assert.equal(history.session.title, 'Original task');
  assert.deepEqual(history.events.filter((e) => e.type === 'user_prompt').map((e) => e.payload.text), ['Original task']);
});

test('session info: the newest recorded model, effort and mode per field, read from the end of the record', async (t) => {
  const home = await seedHome(t);
  const projectDir = join(home.claudeHome, 'projects', '-tmp-work-repo');
  const id = 'cccccccc-0000-4000-8000-000000000000';
  const filler = 'x'.repeat(300 * 1024);
  // 권한 모드는 사람이 쓴 프롬프트에만 실린다 — 큰 tool 출력 뒤로 1MiB 조각보다 앞에 있어도 찾아야 한다.
  await writeFile(join(projectDir, `${id}.jsonl`), jsonl([
    { type: 'user', sessionId: id, cwd: '/tmp/work/repo', timestamp: '2026-10-01T00:00:00.000Z', permissionMode: 'plan', version: '2.1.1', message: { role: 'user', content: 'Plan the migration' } },
    { type: 'assistant', sessionId: id, timestamp: '2026-10-01T00:00:01.000Z', requestedModel: 'sonnet', effort: 'low', message: { role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'first' }] } },
    { type: 'user', sessionId: id, cwd: '/tmp/work/repo', timestamp: '2026-10-01T00:00:02.000Z', permissionMode: 'bypassPermissions', gitBranch: 'feat/x', message: { role: 'user', content: 'Go ahead' } },
    ...Array.from({ length: 5 }, (_, i) => ({ type: 'user', sessionId: id, timestamp: `2026-10-01T00:00:0${3 + i}.000Z`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: filler }] } })),
    { type: 'assistant', sessionId: id, timestamp: '2026-10-01T00:01:00.000Z', requestedModel: 'opus', effort: 'xhigh', version: '2.1.9', entrypoint: 'sdk-ts', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'done' }] } },
    { type: 'assistant', sessionId: id, timestamp: '2026-10-01T00:01:01.000Z', requestedModel: 'opus', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] } },
    { type: 'assistant', isSidechain: true, sessionId: id, timestamp: '2026-10-01T00:01:02.000Z', requestedModel: 'haiku', message: { role: 'assistant', model: 'claude-haiku-5-5', content: [] } },
  ]));
  const store = new AgentSessionStore(home);
  const claude = await store.readSessionInfo('claude', id);
  assert.equal(claude.session.title, 'Plan the migration');
  assert.equal(claude.session.cwd, '/tmp/work/repo');
  assert.equal(claude.session.created_at, '2026-10-01T00:00:00.000Z');
  assert.deepEqual(claude.settings, {
    model: 'opus', effort: 'xhigh', mode: 'bypassPermissions', cli_version: '2.1.9', git_branch: 'feat/x', client: 'sdk-ts',
    last_record_at: '2026-10-01T00:01:01.000Z',
  }, 'a synthetic answer falls back to the requested model; subagent records are ignored');

  await writeFile(join(home.codexHome, 'sessions', '2026', '09', '17', `rollout-2026-09-17T10-00-00-${CODEX_ID}.jsonl`), jsonl([
    { timestamp: '2026-09-17T00:00:00.000Z', type: 'session_meta', payload: { id: CODEX_ID, timestamp: '2026-09-17T00:00:00.000Z', cwd: '/tmp/work/codex', originator: 'codex_cli_rs', cli_version: '0.165.0', git: { branch: 'main' } } },
    { timestamp: '2026-09-17T00:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-old', effort: 'low', approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' } } },
    { timestamp: '2026-09-17T00:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review the diff' }] } },
    { timestamp: '2026-09-17T00:00:03.000Z', type: 'turn_context', payload: { model: 'gpt-new', approval_policy: 'never', sandbox_policy: { type: 'danger-full-access' }, collaboration_mode: { mode: 'plan', settings: { reasoning_effort: 'max' } } } },
    { timestamp: '2026-09-17T00:00:04.000Z', type: 'event_msg', payload: { type: 'task_complete' } },
  ]));
  const codex = await store.readSessionInfo('codex', CODEX_ID);
  assert.equal(codex.session.title, 'Review the diff');
  assert.deepEqual(codex.settings, {
    model: 'gpt-new', effort: 'max', mode: 'never', sandbox: 'danger-full-access', collaboration_mode: 'plan',
    cli_version: '0.165.0', git_branch: 'main', client: 'codex_cli_rs', last_record_at: '2026-09-17T00:00:04.000Z',
  });

  assert.deepEqual(await store.readSessionInfo('claude', 'dddddddd-0000-4000-8000-000000000000'), { session: null, settings: null });
  assert.deepEqual(await store.readSessionInfo('claude', '../escape'), { session: null, settings: null });
});

test('Codex code mode preserves the nested ImageView card and associates the outer exec image once', async t => {
  const home = await seedHome(t);
  const view = { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'ImageView', id: 'exec-child', path: 'file:///tmp/view.png' } } };
  await seedCodexRollout(home, [
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'outer', input: 'image(...)' } },
    view, view,
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'outer', output: [
      { type: 'input_text', text: 'Read screenshot' }, { type: 'input_image', image_url: 'data:image/png;base64,' + PNG_1x1 },
    ] } },
  ]);
  const store = new AgentSessionStore(home);
  store.setImageSink(async () => ({ ref: 'preview', size: 75 }));
  const { events } = await store.readHistory('codex', CODEX_ID);
  assert.deepEqual(events.map(e => [e.type, e.payload.tool_call_id]), [
    ['tool_call', 'outer'], ['tool_call', 'exec-child'], ['tool_update', 'outer'], ['image', 'exec-child'],
  ]);
  assert.equal(events[1].payload.status, 'completed');
  assert.match(events[1].payload.title, /View Image .*view.png/);
  assert.equal(events[2].payload.output[0].text, 'Read screenshot');
  assert.equal(events[3].payload.image_ref, 'preview');
});
