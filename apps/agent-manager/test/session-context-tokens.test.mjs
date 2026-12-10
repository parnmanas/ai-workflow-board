// 세션의 **지금 컨텍스트 크기**(`context_tokens`) — MCP `list_sessions` / `get_session_info` 가 세션을 고를 때 본다
// (docs/agent-sessions.md "MCP에서 세션 찾기"). 일을 맡기기 전에 컨텍스트가 작은 세션을 고르려는 값이라
// "가장 최근 모델 호출 하나의 입력 쪽(캐시 포함)" 이어야 한다. 여기서 고정하는 것:
//   ① 턴이나 세션의 합계가 아니다 — 마지막 호출 하나다(codex 누적 3.6억 · 창 25.8만 실측).
//   ② 서브에이전트 호출·합성 오류 답은 세지 않는다.
//   ③ 압축 뒤에는 압축 전 크기를 내지 않는다 — CLI 가 남긴 추정치가 있으면 그것, 없으면 모른다.
//   ④ 모르면 칸이 없다(0 이 아니다).
//   ⑤ 목록은 꼬리 1MiB 까지만 읽고, 세션 하나를 묻는 조회는 더 멀리 읽는다. 파일이 바뀌면 다시 읽는다.
// 수치는 이 장비의 ~/.claude/projects · ~/.codex/sessions · opencode.db 에서 본 모양 그대로다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentSessionStore } from '../dist/lib/agent-session-store.js';
import { CONTEXT_SCAN_LIST_BYTES, findLatestLine } from '../dist/lib/agent-session-history.js';
import { sumTokens } from '../dist/lib/session-usage.js';
import { claudeContextTokens, claudeContextTokensOfLine } from '../dist/lib/clis/claude/sessions.js';
import { codexContextTokensOfLine, codexUsageFromInfo } from '../dist/lib/clis/codex/sessions.js';
import { opencodeContextTokens } from '../dist/lib/clis/opencode/sessions.js';

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const ts = (s) => `2026-12-10T00:00:${String(s).padStart(2, '0')}.000Z`;
const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;

async function homes(t) {
  const root = await mkdtemp(join(tmpdir(), 'awb-context-tokens-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const claudeHome = join(root, 'claude');
  const codexHome = join(root, 'codex');
  const claudeDir = join(claudeHome, 'projects', '-work-repo');
  const codexDir = join(codexHome, 'sessions', '2026', '12', '10');
  await mkdir(claudeDir, { recursive: true });
  await mkdir(codexDir, { recursive: true });
  return {
    store: new AgentSessionStore({ claudeHome, codexHome, indexPath: join(root, 'index.json') }),
    claudeFile: (sessionId) => join(claudeDir, `${sessionId}.jsonl`),
    codexFile: (sessionId) => join(codexDir, `rollout-2026-12-10T10-00-00-${sessionId}.jsonl`),
  };
}

const byId = (list) => new Map(list.map((s) => [s.session_id, s]));

// ─── claude ───────────────────────────────────────────────────────────────

const claudeUsage = (input, read, write, output = 10) => ({
  input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: output,
});
const claudePrompt = (sessionId, text = '첫 질문') => (
  { type: 'user', uuid: 'u1', sessionId, cwd: '/work/repo', timestamp: ts(1), message: { role: 'user', content: text } }
);
const claudeCall = (sessionId, usage, extra = {}) => ({
  type: 'assistant', sessionId, timestamp: ts(2),
  message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: '답' }], usage }, ...extra,
});

test('claude 매핑: 호출 하나가 본 컨텍스트는 input + cache read + cache write 다 (input 만 보면 2)', () => {
  assert.equal(claudeContextTokens({ usage: claudeUsage(2, 112463, 347, 835) }), 112812);
  assert.equal(claudeContextTokens({ usage: claudeUsage(0, 0, 0, 0) }), undefined, '0 은 값이 아니다');
  assert.equal(claudeContextTokens({}), undefined);
  assert.equal(claudeContextTokens(null), undefined);
  assert.equal(sumTokens(), undefined);
  assert.equal(sumTokens(0, 'x', null, -5), undefined);
  assert.equal(sumTokens(1, 2.4, undefined), 3);
});

test('claude 목록: 마지막 main-chain 호출 하나의 입력이다 — 턴 합계도, 서브에이전트도, 합성 오류 답도 아니다', async (t) => {
  const h = await homes(t);
  const A = id('a');
  await writeFile(h.claudeFile(A), jsonl([
    claudePrompt(A),
    // 한 턴에 API 호출이 두 번(tool 왕복). 전사는 둘을 합쳐 보여 주지만 컨텍스트는 합치면 두 번 센다.
    claudeCall(A, claudeUsage(2, 11590, 24187, 346)),
    { type: 'user', sessionId: A, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    claudeCall(A, claudeUsage(3, 36000, 500, 50)),
    claudeCall(A, claudeUsage(9, 900000, 0), { isSidechain: true }),
    { ...claudeCall(A, claudeUsage(0, 0, 0, 0)), message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }], usage: claudeUsage(0, 0, 0, 0) } },
    // 본문에 "usage" 라는 글자가 있어도 usage 로 읽지 않는다.
    { type: 'user', sessionId: A, timestamp: ts(4), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: '{"usage":{"input_tokens":777777}}' }] } },
    { type: 'last-prompt', sessionId: A, lastPrompt: '첫 질문' },
  ]));
  const B = id('b');
  await writeFile(h.claudeFile(B), jsonl([claudePrompt(B, '답이 아직 없는 세션')]));

  const list = byId(await h.store.listSessions('claude'));
  assert.equal(list.get(A).context_tokens, 36503, '마지막 호출: 3 + 36000 + 500');
  assert.equal('context_tokens' in list.get(B), false, '모르면 칸이 없다 — 0 이 아니다');
  assert.equal(await h.store.readContextTokens('claude', A), 36503);
  assert.equal(await h.store.readContextTokens('claude', B), undefined);
  assert.equal(await h.store.readContextTokens('claude', id('f')), undefined, '없는 세션');
  assert.equal(await h.store.readContextTokens('claude', '../escape'), undefined);
  assert.equal(await h.store.readContextTokens('hermes', A), undefined, '기록 저장소가 없는 CLI');
});

test('claude 압축: 경계 뒤에 답이 없으면 압축 전 크기를 내지 않는다 — 추정치(postTokens) 또는 모름', async (t) => {
  const h = await homes(t);
  const A = id('a');
  const boundary = (meta) => ({ type: 'system', subtype: 'compact_boundary', sessionId: A, timestamp: ts(5), compactMetadata: meta });
  await writeFile(h.claudeFile(A), jsonl([
    claudePrompt(A),
    claudeCall(A, claudeUsage(2, 205000, 409)),
    boundary({ trigger: 'manual', preTokens: 205411, postTokens: 10655 }),
    { type: 'user', isCompactSummary: true, sessionId: A, timestamp: ts(6), message: { role: 'user', content: 'This session is being continued …' } },
  ]));
  assert.equal(byId(await h.store.listSessions('claude')).get(A).context_tokens, 10655, 'Claude Code 가 경계에 남긴 압축 뒤 추정치');

  // 압축 뒤 첫 답이 오면 그 호출의 실제 입력이 값이다. 파일이 바뀌었으니 캐시된 답을 쓰지 않는다.
  await appendFile(h.claudeFile(A), jsonl([claudeCall(A, claudeUsage(3, 46000, 1500))]));
  assert.equal(byId(await h.store.listSessions('claude')).get(A).context_tokens, 47503);
  assert.equal(await h.store.readContextTokens('claude', A), 47503);

  // 추정치를 남기지 않는 버전: 앞의 205,411 은 낡은 값이라 쓰지 않는다.
  const B = id('b');
  await writeFile(h.claudeFile(B), jsonl([
    claudePrompt(B),
    claudeCall(B, claudeUsage(2, 205000, 409)),
    { ...boundary({ trigger: 'auto', preTokens: 205411 }), sessionId: B },
  ]));
  assert.equal('context_tokens' in byId(await h.store.listSessions('claude')).get(B), false);
  assert.equal(await h.store.readContextTokens('claude', B), undefined);
});

test('claude 큰 꼬리: 목록은 1MiB 까지만 읽고, 세션 하나를 묻는 조회는 더 멀리 읽는다', async (t) => {
  const h = await homes(t);
  const A = id('a');
  const filler = 'x'.repeat(300 * 1024);
  await writeFile(h.claudeFile(A), jsonl([
    claudePrompt(A),
    claudeCall(A, claudeUsage(4, 88000, 0)),
    // 마지막 호출 뒤로 큰 tool 결과만 1.5MiB — 끊긴 턴이나 진행 중인 턴에서 생긴다.
    ...Array.from({ length: 5 }, (_, i) => ({ type: 'user', sessionId: A, timestamp: ts(10 + i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: filler }] } })),
  ]));
  assert.ok(5 * filler.length > CONTEXT_SCAN_LIST_BYTES);
  assert.equal('context_tokens' in byId(await h.store.listSessions('claude')).get(A), false, '목록은 파일을 통째로 읽지 않는다');
  assert.equal(await h.store.readContextTokens('claude', A), 88004, '조회 하나는 더 거슬러 간다');
  assert.equal(byId(await h.store.listSessions('claude')).get(A).context_tokens, 88004, '한 번 찾은 답은 파일이 그대로인 동안 목록도 쓴다');
});

test('findLatestLine: 줄 단위로 거꾸로 훑는다 — 조각보다 긴 줄, 여러 바이트 문자, 쓰는 중인 마지막 줄', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'awb-latest-line-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'log.jsonl');
  const long = '가'.repeat(200 * 1024); // 600KiB 한 줄 — 64KiB 첫 조각보다 길고 3바이트 문자가 조각 경계에 걸린다
  const lines = ['{"n":1}', '{"n":2}', JSON.stringify({ n: 3, text: long }), '{"n":4}', '{"n":5'];
  await writeFile(path, lines.join('\n'));
  const size = Buffer.byteLength(lines.join('\n'));
  const seen = [];
  const pick = (want) => (line) => {
    let rec;
    try { rec = JSON.parse(line); } catch { return undefined; }
    seen.push(rec.n);
    if (rec.n === 3) assert.equal(rec.text, long, '긴 줄이 깨지지 않고 한 번에 온다');
    return rec.n === want ? rec.n : undefined;
  };
  assert.equal(await findLatestLine(path, size, size, pick(1)), 1);
  assert.deepEqual(seen, [4, 3, 2, 1], '끝에서부터, 줄마다 한 번씩 — 잘린 마지막 줄은 건너뛴다');
  seen.length = 0;
  assert.equal(await findLatestLine(path, size, size, pick(4)), 4);
  assert.deepEqual(seen, [4], '찾으면 멈춘다');
  seen.length = 0;
  assert.equal(await findLatestLine(path, size, 100 * 1024, pick(1)), undefined, '상한 안에 없으면 모른다');
  assert.deepEqual(seen, [4], '시작을 못 본 줄은 넘기지 않는다');
  await writeFile(path, '');
  assert.equal(await findLatestLine(path, 0, 1024, () => 1), undefined);
});

// ─── codex ────────────────────────────────────────────────────────────────

const codexUsage = (input, cached, output, total = input + output) => ({
  input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: total,
});
const codexHead = (sessionId) => [
  { timestamp: ts(0), type: 'session_meta', payload: { id: sessionId, timestamp: ts(0), cwd: '/work/codex' } },
  { timestamp: ts(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '리뷰해줘' }] } },
];
const tokenCount = (last, total, s = 2) => ({
  timestamp: ts(s), type: 'event_msg',
  payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last, model_context_window: 258400 }, rate_limits: null },
});
const CUMULATIVE = codexUsage(364854579, 361063936, 655249, 365509828);

test('codex 매핑: 컨텍스트는 마지막 호출의 입력이다 — 세션 누적이 아니다', () => {
  const usage = codexUsageFromInfo({ total_token_usage: CUMULATIVE, last_token_usage: codexUsage(149813, 144384, 24), model_context_window: 258400 });
  assert.equal(usage.context_tokens, 149813, '누적 365,509,828 을 실으면 창(258,400)의 천 배가 넘는다');
  assert.equal(usage.context_window, 258400);
  assert.equal(usage.input_tokens, 149813 - 144384, '전사의 조각은 그대로다(캐시 제외 입력)');
  assert.equal(usage.total_tokens, 149837);
  // 압축 직후 codex 가 남기는 모양: 호출 없이 추정치만 있다.
  assert.equal(codexUsageFromInfo({ total_token_usage: CUMULATIVE, last_token_usage: codexUsage(0, 0, 0, 42230) }).context_tokens, 42230);
  // 마지막 호출을 모르면(누적만 있으면) 컨텍스트도 모른다.
  assert.equal(codexUsageFromInfo({ total_token_usage: CUMULATIVE }).context_tokens, undefined);
});

test('codex 목록: 마지막 token_count 의 last_token_usage.input_tokens — 누적도 턴 합계도 아니다', async (t) => {
  const h = await homes(t);
  const A = id('a');
  await writeFile(h.codexFile(A), jsonl([
    ...codexHead(A),
    tokenCount(codexUsage(144385, 144000, 130), codexUsage(364704766, 360919552, 655225, 365359991)),
    { timestamp: ts(3), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '두 가지 위험' }] } },
    // 턴 값(turn_token_usage)은 그 턴 호출들의 합이다 — 2,821,703 은 컨텍스트가 아니다.
    { timestamp: ts(4), type: 'token_usage_record', payload: { usage: codexUsage(149813, 144384, 24), turn_token_usage: codexUsage(2821703, 2689920, 7564), thread_token_usage: CUMULATIVE } },
    tokenCount(codexUsage(149813, 144384, 24), CUMULATIVE, 5),
    // 한도만 실린 token_count(info 없음)는 건너뛴다.
    { timestamp: ts(6), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 68 } } } },
    { timestamp: ts(7), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } },
  ]));
  // token_count 없이 호출 기록만 남은 꼬리: 그 호출(`usage`)의 입력이다.
  const B = id('b');
  await writeFile(h.codexFile(B), jsonl([
    ...codexHead(B),
    { timestamp: ts(4), type: 'token_usage_record', payload: { usage: codexUsage(34582, 13440, 231), turn_token_usage: codexUsage(10545510, 10400000, 9000), thread_token_usage: CUMULATIVE } },
  ]));
  const C = id('c');
  await writeFile(h.codexFile(C), jsonl(codexHead(C)));

  const list = byId(await h.store.listSessions('codex'));
  assert.equal(list.get(A).context_tokens, 149813);
  assert.equal(list.get(B).context_tokens, 34582);
  assert.equal('context_tokens' in list.get(C), false);
  assert.equal(await h.store.readContextTokens('codex', A), 149813);
  assert.equal(await h.store.readContextTokens('codex', C), undefined);

  // 전사의 usage 줄도 같은 값을 싣는다(예전: 누적 → "ctx 365.5M/258.4k").
  const usages = (await h.store.readHistory('codex', A)).events.filter((e) => e.type === 'usage');
  assert.equal(usages.at(-1).payload.context_tokens, 149813);
  assert.equal(usages.at(-1).payload.context_window, 258400);
});

test('codex 압축: 압축 뒤 추정치를 쓰고, 추정치가 없으면 압축 전 크기를 내지 않는다', async (t) => {
  const h = await homes(t);
  const compacted = { timestamp: ts(3), type: 'compacted', payload: { message: '', replacement_history: [{ type: 'message', role: 'user', content: 'x'.repeat(4096) }], window_number: 2 } };
  const A = id('a');
  await writeFile(h.codexFile(A), jsonl([
    ...codexHead(A),
    tokenCount(codexUsage(244084, 242432, 390), codexUsage(10000000, 9900000, 286965, 10286965)),
    compacted,
    { timestamp: ts(4), type: 'turn_context', payload: { model: 'gpt-x' } },
    tokenCount(codexUsage(0, 0, 0, 42230), codexUsage(10000000, 9900000, 286965, 10286965), 5),
  ]));
  const B = id('b');
  await writeFile(h.codexFile(B), jsonl([
    ...codexHead(B),
    tokenCount(codexUsage(244084, 242432, 390), codexUsage(10000000, 9900000, 286965, 10286965)),
    compacted,
  ]));
  const list = byId(await h.store.listSessions('codex'));
  assert.equal(list.get(A).context_tokens, 42230, 'codex 가 압축 직후 남기는 추정치(input 0 · total 42,230)');
  assert.equal('context_tokens' in list.get(B), false, '244,084 는 압축 전 크기다');
  assert.equal(codexContextTokensOfLine(JSON.stringify(compacted)), null, '압축 레코드에서 멈춘다');
  assert.equal(codexContextTokensOfLine('{"type":"response_item","payload":{"type":"message"}}'), undefined);
  assert.equal(claudeContextTokensOfLine('{"type":"user","message":{"role":"user","content":"hi"}}'), undefined);
});

// ─── opencode ─────────────────────────────────────────────────────────────

const opencodeStore = (respond) => new AgentSessionStore({ indexPath: join(tmpdir(), `awb-context-idx-${process.pid}-${Math.random().toString(16).slice(2)}.json`), opencodeQuery: async (sql) => respond(sql) });
const opencodeRow = (sessionId, lastCall) => ({ id: sessionId, directory: '/work/oc', title: sessionId, time_created: 1791000000000, time_updated: 1791000600000, last_call: lastCall });
const TOKENS = { total: 293331, input: 1530, output: 516, reasoning: 228, cache: { write: 0, read: 291057 } };

test('opencode 매핑: tokens.input + cache.read + cache.write', () => {
  assert.equal(opencodeContextTokens(TOKENS), 292587, 'input 만 보면 1,530 이다');
  assert.equal(opencodeContextTokens({ input: 1200, cache: { read: 9000, write: 400 } }), 10600);
  assert.equal(opencodeContextTokens({ input: 0, output: 0, cache: { read: 0, write: 0 } }), undefined);
  assert.equal(opencodeContextTokens(null), undefined);
});

test('opencode 목록: 같은 질의로 세션마다 마지막 assistant 메시지의 tokens 를 읽는다', async () => {
  const sqls = [];
  const store = opencodeStore((sql) => {
    sqls.push(sql);
    return JSON.stringify([
      // `opencode db` 는 중첩 JSON 을 문자열로 준다.
      opencodeRow('ses_recent', JSON.stringify({ tokens: TOKENS, summary: null })),
      // 마지막 호출이 압축 요약이면 그 입력(548,062)은 압축 전 대화 전체다.
      opencodeRow('ses_compacted', JSON.stringify({ tokens: { input: 548062, output: 2487, cache: { read: 0, write: 0 } }, summary: 1 })),
      opencodeRow('ses_no_answer', null),
      opencodeRow('ses_object', { tokens: { input: 10, cache: { read: 90, write: 0 } }, summary: null }),
    ]);
  });
  const list = byId(await store.listSessions('opencode'));
  assert.equal(sqls.length, 1, '질의 하나 — 질의마다 opencode 프로세스가 하나 든다');
  assert.match(sqls[0], /FROM message m WHERE m\.session_id = session\.id/);
  assert.match(sqls[0], /json_extract\(m\.data, '\$\.role'\) = 'assistant'/);
  assert.match(sqls[0], /ORDER BY m\.time_created DESC, m\.id DESC LIMIT 1\) AS last_call FROM session/);
  assert.ok(!sqls[0].includes('\n'), 'SQL 은 한 줄이다(Windows 명령행 인자)');
  assert.equal(list.get('ses_recent').context_tokens, 292587);
  assert.equal('context_tokens' in list.get('ses_compacted'), false);
  assert.equal('context_tokens' in list.get('ses_no_answer'), false);
  assert.equal(list.get('ses_object').context_tokens, 100);
});

test('opencode 목록: 컨텍스트 열 때문에 질의가 깨지면 열 없이 다시 물어 목록은 살린다', async () => {
  const sqls = [];
  const store = opencodeStore((sql) => {
    sqls.push(sql);
    if (sql.includes('last_call')) throw Object.assign(new Error('opencode exited 1: no such table: message'), { code: 'EEXIT' });
    return JSON.stringify([opencodeRow('ses_old_schema', undefined)]);
  });
  const list = await store.listSessions('opencode');
  assert.equal(sqls.length, 2);
  assert.deepEqual(list.map((s) => s.session_id), ['ses_old_schema']);
  assert.equal('context_tokens' in list[0], false);

  // opencode 가 없거나 멎었으면 다시 묻지 않는다(같은 실패를 한 번 더 기다릴 뿐이다).
  for (const code of ['ENOENT', 'ETIMEDOUT']) {
    let calls = 0;
    const gone = opencodeStore(() => { calls += 1; throw Object.assign(new Error(code), { code }); });
    assert.deepEqual(await gone.listSessions('opencode'), []);
    assert.equal(calls, 1, code);
  }
});

test('opencode 세션 하나: 그 세션의 마지막 호출만 질의한다', async () => {
  const sqls = [];
  const store = opencodeStore((sql) => {
    sqls.push(sql);
    return JSON.stringify([{ last_call: sql.includes("'ses_recent'") ? JSON.stringify({ tokens: TOKENS, summary: null }) : null }]);
  });
  assert.equal(await store.readContextTokens('opencode', 'ses_recent'), 292587);
  assert.match(sqls[0], /m\.session_id = 'ses_recent'/);
  assert.equal(await store.readContextTokens('opencode', 'ses_empty'), undefined);
  const before = sqls.length;
  assert.equal(await store.readContextTokens('opencode', "x' OR '1'='1"), undefined);
  assert.equal(sqls.length, before, '세션 id 형식이 아니면 SQL 을 던지지 않는다');
  const broken = opencodeStore(() => { throw new Error('boom'); });
  assert.equal(await broken.readContextTokens('opencode', 'ses_recent'), undefined, '못 읽으면 모른다 — throw 하지 않는다');
});
