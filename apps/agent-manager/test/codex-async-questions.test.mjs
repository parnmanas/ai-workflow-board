import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexAsyncQuestion } from '../dist/lib/clis/codex/async-questions.js';
import { watchCodexRollout } from '../dist/lib/clis/codex/rollout-watcher.js';
import { codexAsyncForm } from './fixtures/codex-async-elicitation.mjs';

const record = (id = 'call-question') => ({ type: 'event_msg', payload: { type: 'item_completed', item: {
  type: 'AgentMessage', id, delivery: 'async', questions: [{ title: '어떤 설명을 먼저 듣고 싶으세요?', options: ['짧은 요약', '자세한 설명'] }],
} } });

test('native async messages become selectable questions, ordinary messages stay ordinary', () => {
  const question = codexAsyncQuestion(record());
  assert.equal(question.id, 'call-question');
  assert.equal(question.toolCallId, 'call-question');
  assert.ok(!question.schema.properties.q_1_note.title.includes(question.message), 'the optional note must not repeat the question');
  assert.deepEqual(question.schema.properties.q_1.oneOf.map((v) => v.const), ['짧은 요약', '자세한 설명', '__other__']);
  assert.deepEqual(question.schema.required, ['q_1']);
  assert.equal(codexAsyncQuestion({ ...record(), type: 'response_item' }), null);
  const ordinary = record();
  delete ordinary.payload.item.delivery;
  assert.equal(codexAsyncQuestion(ordinary), null);
});

test('watcher reads newly appended native questions once, including split UTF-8 writes; close stops it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'awb-codex-questions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'rollout.jsonl');
  await writeFile(path, JSON.stringify(record('old')) + '\n');
  const received = [];
  const watcher = await watchCodexRollout(async () => path, (q) => received.push(q));
  t.after(() => watcher.close());
  await watcher.poll();
  assert.deepEqual(received, [], 'resuming does not repeat a previous question');
  const bytes = Buffer.from(JSON.stringify(record()) + '\n');
  const split = bytes.indexOf(Buffer.from('어')) + 1;
  await appendFile(path, bytes.subarray(0, split));
  await watcher.poll();
  assert.equal(received.length, 0);
  await appendFile(path, bytes.subarray(split));
  await watcher.poll();
  assert.equal(received[0].message, '어떤 설명을 먼저 듣고 싶으세요?');
  await appendFile(path, bytes);
  await watcher.poll();
  assert.equal(received.length, 1, 'duplicate completed items do not ask twice');
  watcher.close();
  await appendFile(path, JSON.stringify(record('after-close')) + '\n');
  await watcher.poll();
  assert.equal(received.length, 1);
});

test('watcher finds the rollout created after session/new', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'awb-codex-questions-new-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let path = null;
  const received = [];
  const watcher = await watchCodexRollout(async () => path, (q) => received.push(q));
  t.after(() => watcher.close());
  await watcher.poll();
  path = join(root, 'rollout.jsonl');
  await writeFile(path, JSON.stringify(record()) + '\n');
  await watcher.poll();
  assert.equal(received.length, 1);
});

test('the native watcher owns only explicitly marked Codex async forms, including before the first record', async (t) => {
  const watcher = await watchCodexRollout(async () => null, () => {});
  t.after(() => watcher.close());
  assert.equal(watcher.ownsElicitation(codexAsyncForm), true);
  assert.equal(watcher.ownsElicitation({ ...codexAsyncForm, _meta: undefined }), false, 'blocking questions remain answerable through ACP');
  assert.equal(watcher.ownsElicitation({ ...codexAsyncForm, _meta: { codex: { delivery: 'sync' } } }), false);
  assert.equal(watcher.ownsElicitation({ ...codexAsyncForm, _meta: { delivery: 'async' } }), false, 'unrelated ACP metadata is not a duplicate');
  assert.equal(watcher.ownsElicitation({ ...codexAsyncForm, mode: 'url' }), false);
  watcher.close();
  assert.equal(watcher.ownsElicitation(codexAsyncForm), false);
});

test('Codex live tool images survive partial writes and large records without replaying old or user images', async t => {
  const root = await mkdtemp(join(tmpdir(), 'awb-codex-view-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'rollout.jsonl');
  const line = payload => JSON.stringify({ type: 'response_item', payload }) + '\n';
  const data = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(350000)]).toString('base64');
  const image = { type: 'input_image', image_url: 'data:image/png;base64,' + data };
  const output = (id, block = image) => line({ type: 'function_call_output', call_id: id, output: [block] });
  await writeFile(path, output('old'));
  const tools = [];
  const watcher = await watchCodexRollout(async () => path, () => {}, event => tools.push(event));
  t.after(() => watcher.close());
  const bytes = output('new');
  await appendFile(path, line({ type: 'message', role: 'user', content: [image] }) + bytes.slice(0, 320000));
  await watcher.poll();
  assert.equal(tools.length, 0);
  await appendFile(path, bytes.slice(320000) + output('bad', { ...image, image_url: 'data:image/png;base64,AAA=' }));
  await watcher.poll();
  await watcher.poll();
  assert.deepEqual(tools.map(e => [e.type, e.toolCallId, e.mime]), [['tool_image', 'new', 'image/png']]);
  assert.ok(tools[0].base64 === data);
});
