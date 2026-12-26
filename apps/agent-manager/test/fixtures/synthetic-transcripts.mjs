// 합성 CLI 기록 — 전사 풀이가 앞뒤 줄을 봐야 하는 것들을 고루 섞는다. 파일은 시험이 만들고 지운다.
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';

export const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 매직 바이트는 PNG 이고 내용은 다른 이미지 — 크기를 정할 수 있다(4의 배수 글자). */
function png(rand, chars) {
  const head = PNG.slice(0, 32);
  const body = Math.floor(rand() * 1e9).toString(36).padEnd(12, 'A');
  return (head + body.repeat(Math.ceil(chars / body.length))).slice(0, Math.max(64, chars - (chars % 4)));
}

function* clock() {
  for (let i = 0; ; i += 1) yield new Date(Date.UTC(2026, 11, 1) + i * 1000).toISOString();
}

const WORDS = ['로그인', '배포', '테스트를 다시 돌립니다', 'error', 'fix', '기록', 'const x = 1;', '🙂', 'a "quoted" word', '줄\n바꿈'];
const prose = (rand, n) => Array.from({ length: 1 + Math.floor(rand() * n) }, () => WORDS[Math.floor(rand() * WORDS.length)]).join(' ');

export function* claudeRecords({ seed = 1, turns = 40, toolBytes = 4000, imageChars = 400, callsPerTurn = 8 } = {}) {
  const rand = random(seed);
  const time = clock();
  let n = 0;
  const id = (p) => `${p}-${seed}-${n += 1}`;
  const base = () => ({ uuid: id('uuid'), cwd: '/tmp/synthetic', timestamp: time.next().value });
  const usage = () => ({ input_tokens: 1 + Math.floor(rand() * 5), output_tokens: Math.floor(rand() * 900), cache_read_input_tokens: Math.floor(rand() * 90000), cache_creation_input_tokens: Math.floor(rand() * 900) });
  const say = (content, extra = {}) => ({ ...base(), type: 'assistant', message: { role: 'assistant', content, usage: usage() }, ...extra });
  yield { type: 'queue-operation', operation: 'enqueue' };
  if (seed % 2) yield say([{ type: 'text', text: 'before the first prompt' }]);
  for (let turn = 0; turn < turns; turn += 1) {
    const kind = rand();
    const text = `prompt ${turn} ${prose(rand, 30)}`;
    if (kind < 0.5) yield { ...base(), type: 'user', message: { role: 'user', content: text } };
    else if (kind < 0.65) yield { ...base(), type: 'user', message: { role: 'user', content: `[AWB operator 지침 v${turn}]\n지침 ${turn}\n[/AWB operator 지침]\n${rand() < 0.5 ? text : ''}` } };
    else if (kind < 0.8) yield { ...base(), type: 'user', message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png(rand, imageChars) } }, { type: 'text', text }, { type: 'text', text: 'second part' }] } };
    else yield { ...base(), type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<command-name>/x</command-name>' }, { type: 'text', text }] } };
    const calls = Math.floor(rand() * callsPerTurn);
    for (let call = 0; call < calls; call += 1) {
      const callId = id('toolu');
      const blocks = [{ type: 'tool_use', id: callId, name: ['Read', 'Bash', 'mcp__x__y'][call % 3], input: { file_path: prose(rand, 5) } }];
      if (rand() < 0.5) blocks.unshift({ type: 'thinking', thinking: prose(rand, 60) });
      yield say(blocks);
      if (rand() < 0.2) yield { ...say([{ type: 'text', text: 'sub agent' }]), isSidechain: true };
      if (rand() < 0.2) yield { type: 'attachment', attachment: { note: prose(rand, 20) } };
      const content = [{ type: 'text', text: `${prose(rand, 10)} ${'x'.repeat(Math.floor(rand() * toolBytes))}` }];
      if (rand() < 0.3) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png(rand, imageChars) } });
      const result = [{ type: 'tool_result', tool_use_id: callId, content, ...(rand() < 0.1 ? { is_error: true } : {}) }];
      if (rand() < 0.08) result.push({ type: 'text', text: rand() < 0.5 ? '[Request interrupted by user for tool use]' : `steer ${turn}.${call}` });
      yield { ...base(), type: 'user', message: { role: 'user', content: result } };
      // 모델에게만 보낸 글 — tool 결과 뒤면 같은 턴, 모델의 말 뒤면 새 턴이다.
      if (rand() < 0.15) yield { ...base(), type: 'user', isMeta: true, message: { role: 'user', content: '[Image: original 10x10]' } };
      if (rand() < 0.12) {
        yield { ...base(), type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 1000 + call, postTokens: 100 } };
        if (rand() < 0.5) yield { type: 'attachment', attachment: {} };
        yield { ...base(), type: 'user', isCompactSummary: true, message: { role: 'user', content: `This session is being continued from a previous conversation.\n\nSummary:\n${prose(rand, 50)}\nContinue the conversation from where it left off.` } };
      }
    }
    if (rand() < 0.9) yield say([{ type: 'text', text: `answer ${turn} ${prose(rand, 80)}` }]);
    if (rand() < 0.25) {
      yield { ...base(), type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Continue from where you left off.' }] } };
      yield say([{ type: 'text', text: 'continued' }]);
    }
    if (rand() < 0.1) yield { ...base(), type: 'user', message: { role: 'user', content: '[Request interrupted by user]' } };
    if (rand() < 0.1) yield { raw: '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"cut off' };
    if (rand() < 0.1) yield { raw: '' };
  }
}

export function* codexRecords({ seed = 1, sessionId, turns = 40, toolBytes = 4000, imageChars = 400, callsPerTurn = 8, compactedBytes = 20_000 } = {}) {
  const rand = random(seed);
  const time = clock();
  let n = 0;
  const id = (p) => `${p}-${seed}-${n += 1}`;
  const rec = (type, payload, extra = {}) => ({ timestamp: time.next().value, type, payload, ...extra });
  const item = (payload, extra) => rec('response_item', payload, extra);
  const event = (payload) => rec('event_msg', payload);
  const image = (chars = imageChars) => ({ type: 'input_image', image_url: `data:image/png;base64,${png(rand, chars)}` });
  const tokens = () => ({ input_tokens: 1000 + Math.floor(rand() * 90000), cached_input_tokens: Math.floor(rand() * 900), output_tokens: Math.floor(rand() * 900), total_tokens: 95000 });
  yield rec('session_meta', { id: sessionId, cwd: '/tmp/synthetic', timestamp: '2026-12-01T00:00:00.000Z' });
  yield item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] });
  yield item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x</environment_context>' }] });
  for (let turn = 0; turn < turns; turn += 1) {
    if (rand() < 0.9) yield event({ type: 'task_started', turn_id: id('native') });
    const text = `prompt ${turn} ${prose(rand, 30)}`;
    const kind = rand();
    const withImage = [{ type: 'input_text', text: '<image name=[Image #1]>' }, image(), { type: 'input_text', text: '</image>' }, { type: 'input_text', text }];
    const echo = event({ type: 'user_message', message: text, images: [image().image_url] });
    if (kind < 0.6) yield item({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
    else if (kind < 0.7) yield item({ type: 'message', role: 'user', content: withImage });
    else if (kind < 0.8) { yield item({ type: 'message', role: 'user', content: withImage }); yield echo; }
    else if (kind < 0.9) { yield echo; yield item({ type: 'message', role: 'user', content: [{ type: 'input_image', file_id: 'opaque' }] }); }
    else yield item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `[AWB operator 지침 v${turn}]\n지침\n[/AWB operator 지침]\n${text}` }] });
    if (rand() < 0.5) yield event({ type: 'user_message', message: text, images: [] });
    const calls = Math.floor(rand() * callsPerTurn);
    for (let call = 0; call < calls; call += 1) {
      const callId = id('call');
      if (rand() < 0.4) yield item({ type: 'reasoning', summary: [{ type: 'summary_text', text: prose(rand, 40) }] });
      const what = rand();
      if (what < 0.25) {
        // 알림: 호출 → (AgentMessage) → 결과. 전달이 확인되면 호출 행이 답으로 바뀐다.
        const message = `notice ${turn}.${call}`;
        yield item({ type: 'function_call', name: 'send_message_to_user_async', call_id: callId, arguments: JSON.stringify({ message }) });
        if (rand() < 0.5) yield event({ type: 'token_count', info: { last_token_usage: tokens() } });
        const said = rand();
        if (said < 0.5) yield event({ type: 'item_completed', item: { type: 'AgentMessage', id: callId, delivery: 'async', content: [{ type: 'Text', text: message }] } });
        yield item({ type: 'function_call_output', call_id: callId, output: said < 0.8 ? '{"accepted":true}' : 'failed: no user' });
      } else if (what < 0.5) {
        yield item({ type: 'custom_tool_call', name: 'exec', call_id: callId, input: 'text(1)', status: 'completed' });
        const views = Math.floor(rand() * 3);
        for (let view = 0; view < views; view += 1) yield event({ type: 'item_completed', item: { type: 'ImageView', id: id('view'), path: `/tmp/${view}.png` } });
        const images = Array.from({ length: rand() < 0.5 ? 1 : views }, () => image());
        yield item({ type: 'custom_tool_call_output', call_id: callId, output: [{ type: 'input_text', text: 'y'.repeat(Math.floor(rand() * toolBytes)) }, ...images] });
      } else if (what < 0.6) {
        const generated = png(rand, imageChars);
        yield item({ type: 'image_generation_call', id: callId, status: 'completed', result: generated });
        if (rand() < 0.7) yield event({ type: 'image_generation_end', call_id: callId, result: generated });
      } else if (what < 0.7) {
        yield item({ type: 'local_shell_call', call_id: callId, action: { command: ['ls', '-l'] } });
      } else {
        yield item({ type: 'function_call', name: call % 2 ? 'view_image' : 'shell', call_id: callId, arguments: '{"command":["git","diff"]}' });
        yield item({ type: 'function_call_output', call_id: callId, output: call % 2 ? [image(), { type: 'input_text', text: 'read' }] : 'z'.repeat(Math.floor(rand() * toolBytes)) });
      }
      yield event({ type: 'token_count', info: rand() < 0.9 ? { last_token_usage: tokens(), model_context_window: 258400 } : null,
        rate_limits: { limit_id: 'codex', primary: { used_percent: turn, window_minutes: 300, resets_at: 1_800_000_000 } } });
      if (rand() < 0.1) yield rec('compacted', { message: '', replacement_history: ['h'.repeat(compactedBytes)] });
      if (rand() < 0.1) yield item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `steer ${turn}.${call}` }] });
    }
    yield item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer ${turn} ${prose(rand, 80)}` }, ...(rand() < 0.1 ? [image()] : [])] });
    if (rand() < 0.1) yield { raw: '{"timestamp":"2026-12-01T00:00:00.000Z","type":"response_item","payload":{"type":"mess' };
    if (rand() < 0.85) yield event({ type: rand() < 0.9 ? 'task_complete' : 'turn_aborted' });
  }
}

/** 줄 단위로 쓴다. `minBytes` 까지 `more(round)` 를 이어 쓰고, `giant(write)` 는 첫 회차 뒤에 거대한 한 줄을 조각내 쓴다. */
export async function writeTranscript(path, records, { minBytes = 0, more, giant } = {}) {
  const out = createWriteStream(path);
  let bytes = 0;
  const write = async (chunk) => {
    bytes += Buffer.byteLength(chunk);
    if (!out.write(chunk)) await once(out, 'drain');
  };
  const each = async (rows) => { for (const row of rows) await write(`${row.raw ?? JSON.stringify(row)}\n`); };
  await each(records);
  for (let round = 1; bytes < minBytes; round += 1) {
    await each(more(round));
    if (giant && round === 1) await giant(write);
  }
  out.end();
  await once(out, 'finish');
  return bytes;
}
