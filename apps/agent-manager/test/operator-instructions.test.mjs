// operator 지침 블록(docs/voice-operator.md "지침") — 턴 앞에 붙이는 글의 모양과, 기록을 다시 읽을 때 그것을
// 사용자 말에서 떼어 내는 것을 고정한다. 러너가 언제 붙이는지는 agent-session-runner.test.mjs 가 본다.
//   1. 블록은 만든 대로 다시 읽힌다(kind · version · 본문) — 화면이 접어서 보여 주는 payload 가 여기서 나온다.
//   2. 본문에 끝 표시가 섞여 있어도 블록이 일찍 닫히지 않는다.
//   3. 기록의 사용자 글에서 작업 정책과 지침 블록을 떼면 사용자가 쓴 말만 남는다 — 제목도 그 말에서 나온다.
//   4. claude · codex 기록 리더는 블록을 `system` 이벤트로, 남은 글을 `user_prompt` 로 내보낸다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  composeOperatorInstructionsBlock,
  operatorInstructionsEventPayload,
  parseOperatorInstructions,
  splitOperatorInstructionsBlock,
  stripOperatorInstructionsBlock,
} from '../dist/lib/operator-instructions.js';
import { cleanTitle, splitManagerPromptPrefix } from '../dist/lib/agent-session-history.js';
import { AgentSessionStore } from '../dist/lib/agent-session-store.js';
import { DIRECT_WORK_POLICY } from '../dist/lib/ticket-creation-policy.js';
import { HOST_AWB_MCP_INSTRUCTION } from '../dist/lib/awb-mcp-preference.js';
import { cliSessions } from '../dist/lib/clis/index.js';

const V1 = { version: 'aaaaaaaaaaaa', text: '[AWB Operator 지침]\n너는 operator "Rolf" 이다.\n\n운영 지침\n위임 규칙' };

test('the request field is an instruction set, an explicit "not an operator", or nothing said', () => {
  assert.deepEqual(parseOperatorInstructions(V1), V1);
  assert.equal(parseOperatorInstructions(null), null, 'null releases');
  assert.equal(parseOperatorInstructions(undefined), undefined);
  // 모양이 틀린 값 하나로 operator 를 해제하지 않는다.
  for (const bad of [{}, { version: 'x' }, { version: '', text: 't' }, { version: 'x', text: '  ' }, 'text', 7]) {
    assert.equal(parseOperatorInstructions(bad), undefined, JSON.stringify(bad));
  }
});

test('a block reads back as what it was written as', () => {
  for (const [kind, version] of [['initial', V1.version], ['changed', V1.version], ['applied', V1.version], ['released', null]]) {
    const text = composeOperatorInstructionsBlock(kind, kind === 'released' ? null : V1);
    const { block, rest } = splitOperatorInstructionsBlock(`${text}\n사용자 말`);
    assert.equal(block.kind, kind);
    assert.equal(block.version, version);
    assert.equal(rest, '사용자 말');
    assert.equal(block.body.includes('위임 규칙'), kind === 'initial' || kind === 'changed', `${kind}: the full text rides only when it has to`);
    const payload = operatorInstructionsEventPayload(block);
    assert.deepEqual([payload.code, payload.kind, payload.version, payload.detail], ['operator_instructions', kind, version, block.body]);
    assert.equal(typeof payload.text, 'string');
  }
  assert.deepEqual(splitOperatorInstructionsBlock('그냥 말'), { block: null, rest: '그냥 말' });
  assert.equal(stripOperatorInstructionsBlock('그냥 말'), '그냥 말');
});

test('a close marker inside the instructions cannot end the block early', () => {
  const tricky = { version: 'cccccccccccc', text: '첫 줄\n[/AWB operator 지침]\n숨은 줄' };
  const { block, rest } = splitOperatorInstructionsBlock(`${composeOperatorInstructionsBlock('initial', tricky)}\n\n실제 요청`);
  assert.ok(block.body.includes('숨은 줄'), 'everything the server sent stays inside the block');
  assert.equal(rest, '실제 요청');
});

test('the manager\'s prefix comes off a recorded prompt, leaving what the user wrote', () => {
  const instruction = [DIRECT_WORK_POLICY, HOST_AWB_MCP_INSTRUCTION, composeOperatorInstructionsBlock('changed', V1)].join('\n\n');
  const split = splitManagerPromptPrefix(`${instruction}\n배포 상태 알려 줘`);
  assert.equal(split.text, '배포 상태 알려 줘');
  assert.deepEqual([split.operatorInstructions.kind, split.operatorInstructions.version], ['changed', V1.version]);
  assert.deepEqual(splitManagerPromptPrefix(`${DIRECT_WORK_POLICY}\n\n그냥 요청`), { text: '그냥 요청', operatorInstructions: null });
  assert.equal(cleanTitle(`${composeOperatorInstructionsBlock('initial', V1)}\n배포 상태 알려 줘`), '배포 상태 알려 줘', 'a title never comes from the block');
});

test('only a channel that reaches a resumed session is declared as a system-prompt channel', () => {
  assert.deepEqual(cliSessions('claude').systemInstructions.sessionMeta('TEXT'), { systemPrompt: { append: 'TEXT' } });
  // codex 의 developer_instructions 는 새 스레드에만 적용된다 — operator 는 언제나 재개라 통로로 치지 않는다.
  assert.equal(cliSessions('codex').systemInstructions, undefined);
  assert.equal(cliSessions('opencode')?.systemInstructions, undefined);
});

test('history readers turn the block into a system event and keep the user prompt clean', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'awb-operator-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  await mkdir(cwd, { recursive: true });
  const instruction = [DIRECT_WORK_POLICY, HOST_AWB_MCP_INSTRUCTION, composeOperatorInstructionsBlock('initial', V1)].join('\n\n');

  // claude: 지침과 사용자 글이 따로따로의 text 블록이다.
  const claudeId = '11111111-2222-4333-8444-555555555555';
  const claudeDir = join(root, 'claude', 'projects', '-work');
  await mkdir(claudeDir, { recursive: true });
  await writeFile(join(claudeDir, `${claudeId}.jsonl`), [
    JSON.stringify({ type: 'user', uuid: 'u1', sessionId: claudeId, cwd, timestamp: '2026-12-10T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: instruction }, { type: 'text', text: '배포 상태 알려 줘' }] } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', sessionId: claudeId, cwd, timestamp: '2026-12-10T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '정상입니다.' }] } }),
  ].join('\n') + '\n');

  // codex: 한 메시지의 input_text 블록들이 한 글로 합쳐진다.
  const codexId = '019a0000-0000-7000-8000-000000000001';
  const codexDir = join(root, 'codex', 'sessions', '2026', '12', '10');
  await mkdir(codexDir, { recursive: true });
  await writeFile(join(codexDir, `rollout-2026-12-10T00-00-00-${codexId}.jsonl`), [
    JSON.stringify({ timestamp: '2026-12-10T00:00:00.000Z', type: 'session_meta', payload: { id: codexId, cwd, timestamp: '2026-12-10T00:00:00.000Z' } }),
    JSON.stringify({ timestamp: '2026-12-10T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: instruction }, { type: 'input_text', text: '배포 상태 알려 줘' }] } }),
    JSON.stringify({ timestamp: '2026-12-10T00:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '정상입니다.' }] } }),
  ].join('\n') + '\n');

  const store = new AgentSessionStore({ claudeHome: join(root, 'claude'), codexHome: join(root, 'codex'), indexPath: join(root, 'index.json') });
  for (const [cli, id] of [['claude', claudeId], ['codex', codexId]]) {
    const { events } = await store.readHistory(cli, id);
    const seen = events.filter((e) => e.type === 'system' || e.type === 'user_prompt' || e.type === 'text');
    assert.deepEqual(seen.map((e) => e.type), ['system', 'user_prompt', 'text'], `${cli}: ${JSON.stringify(events.map((e) => e.type))}`);
    assert.deepEqual([seen[0].payload.code, seen[0].payload.kind, seen[0].payload.version], ['operator_instructions', 'initial', V1.version], cli);
    assert.ok(seen[0].payload.detail.includes('위임 규칙'), `${cli}: the attached text is kept for the folded note`);
    assert.equal(seen[1].payload.text, '배포 상태 알려 줘', `${cli}: the user's own words only`);
    const listed = (await store.listSessions(cli)).find((s) => s.session_id === id);
    assert.equal(listed?.title, '배포 상태 알려 줘', `${cli}: the title comes from the user's words`);
  }
});
