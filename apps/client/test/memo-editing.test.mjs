import test from 'node:test';
import assert from 'node:assert/strict';
import { memoApi } from '../src/components/memo/memoApi.ts';
import { closeEditing, MEMO_OPEN_MS, MemoEditing, openEditing } from '../src/components/memo/memoEditing.ts';
import { setupDom } from './helpers/jsdom.mjs';

const refuse = (status, code) => Object.assign(new Error(code), { status, code });

/** One memo after the other, kept under the server's rules; `before` runs ahead of every answer. */
function server(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-30T00:00:00Z') });
  const memos = new Map(), calls = [];
  let made = 0;
  const world = { memos, calls, before: async () => {}, open: true };
  const answer = memo => structuredClone(memo);
  const read = id => {
    const memo = memos.get(id);
    if (!memo) throw refuse(404, 'memo_not_found');
    if (memo.locked && !world.open) throw refuse(423, 'memo_locked');
    return memo;
  };
  const call = (name, run) => async (...args) => { calls.push([name, ...structuredClone(args.filter(arg => !(arg instanceof AbortSignal) && !(arg instanceof Blob)))]); await world.before(name, ...args); return run(...args); };
  world.write = (id, fields) => { const memo = memos.get(id); Object.assign(memo, fields, 'body' in fields || 'title' in fields ? { revision: memo.revision + 1 } : {}); return answer(memo); };
  world.add = (fields = {}) => {
    const id = `m${++made}`;
    memos.set(id, { id, title: '', body: '', color: '', labels: [], pinned: false, locked: false, state: 'active', edited_at: new Date().toISOString(), edited_by: '', revision: 1, files: [], ...fields });
    return answer(memos.get(id));
  };
  t.mock.method(memoApi, 'get', call('get', id => answer(read(id))));
  t.mock.method(memoApi, 'create', call('create', fields => world.add(fields)));
  t.mock.method(memoApi, 'update', call('update', (id, { revision, ...fields }) => {
    if (revision !== undefined && revision !== read(id).revision) throw refuse(409, 'memo_changed');
    read(id);
    return world.write(id, fields);
  }));
  t.mock.method(memoApi, 'remove', call('remove', id => { memos.delete(id); return { ok: true }; }));
  t.mock.method(memoApi, 'keepLock', call('keepLock', () => ({})));
  t.mock.method(memoApi, 'beginFile', call('beginFile', (memo, file) => ({ id: `00000000-0000-4000-8000-${String(calls.length).padStart(12, '0')}`, ...file, chunk_size: 4, ready: false, has_thumb: false })));
  t.mock.method(memoApi, 'putPart', call('putPart', () => {}));
  world.pass = async (ms = 0) => {
    for (let left = ms; ; left -= 100) {
      for (let turn = 0; turn < 6; turn++) await new Promise(resolve => setImmediate(resolve));
      if (left <= 0) return;
      t.mock.timers.tick(Math.min(left, 100));
    }
  };
  world.edit = async (id, fresh = {}) => { const editing = new MemoEditing(id, fresh, (...args) => world.saved.push(args)); await world.pass(); return editing; };
  world.saved = [];
  world.names = () => calls.map(([name]) => name);
  return world;
}
const typeInto = (editing, at, text, caret = text.length) => editing.type(editing.state.blocks[at].key, text, caret);

test('words are saved after a pause, and while somebody goes on typing at least every five seconds', async t => {
  const world = server(t);
  const editing = await world.edit('', { color: 'yellow' });
  typeInto(editing, 0, 'mi');
  await world.pass(500);
  typeInto(editing, 0, 'milk ');
  await world.pass(700);
  assert.deepEqual([world.names(), editing.state.save], [[], 'waiting']);
  await world.pass(200);
  assert.deepEqual(world.calls, [['create', { title: '', body: 'milk', color: 'yellow', labels: [], pinned: false, locked: false }]]);
  assert.deepEqual([editing.state.save, editing.state.id, editing.state.blocks[0].text, world.saved.length], ['idle', 'm1', 'milk ', 1], 'the space that was typed stays on the screen');

  for (let at = 0; at < 14; at++) { typeInto(editing, 0, `milk ${'x'.repeat(at + 1)}`); await world.pass(500); }
  assert.deepEqual(world.names(), ['create', 'update']);
  await world.pass(1000);
  assert.deepEqual([world.memos.get('m1').body, world.memos.get('m1').revision, editing.busy], [`milk ${'x'.repeat(14)}`, 3, false]);
});

test('saves follow each other, and one that fails is tried again', async t => {
  const world = server(t);
  const { id } = world.add({ body: 'one' });
  const editing = await world.edit(id);
  let go;
  world.before = name => name === 'update' ? new Promise(resolve => { go = resolve; }) : undefined;
  typeInto(editing, 0, 'one two');
  await world.pass(900);
  typeInto(editing, 0, 'one two three');
  await world.pass(900);
  assert.equal(world.names().filter(name => name === 'update').length, 1, 'the second one waits');
  world.before = async () => {};
  go();
  await world.pass(100);
  assert.deepEqual([world.memos.get(id).body, world.memos.get(id).revision], ['one two three', 3]);

  world.before = async () => { throw new Error('Failed to fetch'); };
  typeInto(editing, 0, 'one two three four');
  await world.pass(1000);
  assert.deepEqual([editing.state.save, editing.state.error, editing.busy], ['failed', 'No connection to AWB.', true]);
  world.before = async () => {};
  await world.pass(5000);
  assert.deepEqual([editing.state.save, world.memos.get(id).body], ['idle', 'one two three four']);
});

test('a memo without a word is never made, and one that was emptied is deleted', async t => {
  const world = server(t);
  const fresh = await world.edit('');
  typeInto(fresh, 0, '  \n ');
  await fresh.close();
  assert.deepEqual(world.names(), []);
  const { id } = world.add({ body: 'one' });
  const editing = await world.edit(id);
  typeInto(editing, 0, '');
  await editing.close();
  assert.deepEqual([world.memos.has(id), world.saved.at(-1)], [false, [id, null]]);
  const archived = world.add({ body: 'one', state: 'archived' });
  const kept = await world.edit(archived.id);
  typeInto(kept, 0, '');
  await kept.close();
  assert.ok(world.memos.has(archived.id), 'only on the board an empty memo is in the way');
});

test('what somebody else writes is shown at once, or joined with the words that are being typed', async t => {
  const world = server(t);
  const { id } = world.add({ title: 'Plan', body: 'one\n- [ ] two' });
  const editing = await world.edit(id);
  const [text] = editing.state.blocks;
  await editing.refresh(world.write(id, { body: 'one\nmore\n- [ ] two\n- [ ] three' }).revision);
  assert.deepEqual(editing.state.blocks.map(block => block.text), ['one\nmore', 'two', 'three']);
  assert.equal(editing.state.blocks[0].key, text.key, 'the text field with the caret is still the same one');

  typeInto(editing, 0, 'one!\nmore');
  editing.setTitle('Plan for ');
  world.write(id, { body: 'one\nmore\n- [ ] two\n- [ ] three\n- [ ] four' });
  await world.pass(2000);
  assert.equal(world.memos.get(id).body, 'one!\nmore\n- [ ] two\n- [ ] three\n- [ ] four');
  assert.deepEqual([editing.state.title, editing.state.blocks[0].key, editing.state.conflict, editing.busy], ['Plan for ', text.key, null, false]);
  // A colour or a pin does not touch the words.
  typeInto(editing, 0, 'one!!\nmore');
  world.write(id, { color: 'red', pinned: true });
  await editing.refresh(world.memos.get(id).revision);
  assert.deepEqual([editing.state.color, editing.state.pinned, editing.state.blocks[0].text], ['', false, 'one!!\nmore'], 'while something is being saved, it waits');
  await world.pass(1000);
  await editing.refresh(world.memos.get(id).revision);
  assert.deepEqual([editing.state.color, editing.state.pinned], ['red', true]);
});

test('two changes of the same line ask which one to keep', async t => {
  const world = server(t);
  for (const mine of [true, false]) {
    const { id } = world.add({ body: 'one\ntwo' });
    const editing = await world.edit(id);
    typeInto(editing, 0, 'mine\ntwo');
    world.write(id, { body: 'theirs\ntwo' });
    await world.pass(1000);
    assert.deepEqual([editing.state.conflict.body, editing.state.blocks[0].text, editing.busy], ['theirs\ntwo', 'mine\ntwo', true]);
    typeInto(editing, 0, 'mine!\ntwo');
    await world.pass(6000);
    assert.equal(world.memos.get(id).body, 'theirs\ntwo', 'nothing is overwritten before the answer');
    editing.resolve(mine);
    await world.pass(1000);
    const kept = mine ? 'mine!\ntwo' : 'theirs\ntwo';
    assert.deepEqual([world.memos.get(id).body, editing.state.blocks[0].text, editing.state.conflict, editing.busy], [kept, kept, null, false]);
  }
});

test('a memo that was deleted elsewhere keeps its words on the screen', async t => {
  const world = server(t);
  const { id } = world.add({ title: 'Plan', body: `one\n![old](memo-file:00000000-0000-4000-8000-000000000001)` });
  const editing = await world.edit(id);
  world.memos.delete(id);
  typeInto(editing, 0, 'one two');
  await world.pass(1000);
  assert.deepEqual([editing.state.phase, editing.words.body.startsWith('one two')], ['gone', true]);
  editing.saveAsNew();
  await world.pass(1000);
  assert.deepEqual([editing.state.phase, editing.state.id !== id, world.memos.get(editing.state.id).body], ['open', true, 'one two']);
});

test('a locked memo closes after ten minutes without use, and unsaved words wait for the password', async t => {
  const world = server(t);
  const { id } = world.add({ title: 'Bank', body: 'secret', locked: true });
  const editing = await world.edit(id);
  await world.pass(3 * 60_000);
  editing.touch();
  assert.deepEqual(world.names(), ['get', 'keepLock'], 'the server hears that it is still in use');
  editing.touch();
  assert.equal(world.names().length, 2, 'but not with every key');
  t.mock.timers.tick(MEMO_OPEN_MS - 1000);
  assert.equal(editing.closeIfIdle(), false);
  t.mock.timers.tick(1000);
  assert.equal(editing.closeIfIdle(), true);
  assert.deepEqual([editing.state.phase, editing.state.blocks, editing.state.title], ['locked', [], 'Bank']);

  await editing.load();
  assert.deepEqual([editing.state.phase, editing.state.blocks[0].text], ['open', 'secret']);
  // Closed by another tab while something was typed.
  typeInto(editing, 0, 'secret and more');
  world.open = false;
  await world.pass(1000);
  assert.deepEqual([editing.state.phase, editing.state.blocks, editing.busy], ['locked', [], true]);
  world.open = true;
  await editing.load();
  await world.pass(1000);
  assert.deepEqual([editing.state.phase, editing.state.blocks[0].text, world.memos.get(id).body, editing.busy], ['open', 'secret and more', 'secret and more', false]);
});

test('rows of a list are typed, split, joined and turned into text again', async t => {
  const world = server(t);
  const editing = await world.edit('');
  const body = () => editing.words.body, focus = () => { const { key, at } = editing.state.focus; return [editing.state.blocks.findIndex(block => block.key === key), at]; };
  typeInto(editing, 0, 'Buy\n[] milk');
  assert.deepEqual([body(), focus()], ['Buy\n- [ ] milk', [1, 4]]);
  typeInto(editing, 1, 'mi\nlk', 3);
  assert.deepEqual([body(), focus()], ['Buy\n- [ ] mi\n- [ ] lk', [2, 0]]);
  editing.backspace(editing.state.blocks[2].key);
  assert.deepEqual([body(), focus()], ['Buy\n- [ ] milk', [1, 2]]);
  typeInto(editing, 1, 'milk\n- [x] bread\n[] eggs\nlast');
  assert.equal(body(), 'Buy\n- [ ] milk\n- [x] bread\n- [ ] eggs\n- [ ] last');
  typeInto(editing, 4, 'last- [ ] pasted\nbelow', 'last- [ ] pasted\nbelow'.length);
  assert.deepEqual([body(), focus()], ['Buy\n- [ ] milk\n- [x] bread\n- [ ] eggs\n- [ ] last\n- [ ] pasted\n- [ ] below', [6, 5]]);

  const undo = editing.remove(block => block.kind === 'check' && block.mark === 'x');
  assert.ok(!body().includes('bread'));
  typeInto(editing, 1, 'oat milk');
  undo();
  assert.ok(body().startsWith('Buy\n- [ ] oat milk\n- [x] bread\n- [ ] eggs'), 'back at its place, with what was typed since');
  editing.uncheckAll();
  editing.toggle(editing.state.blocks[1].key);
  assert.ok(body().startsWith('Buy\n- [x] oat milk\n- [ ] bread'));

  // Enter on an empty row, and Backspace at the first one, end the list.
  typeInto(editing, 6, '\n');
  assert.deepEqual([editing.state.blocks[6].kind, focus()], ['text', [6, 0]]);
  editing.backspace(editing.state.blocks[1].key);
  assert.deepEqual([editing.state.blocks[0].text, focus()], ['Buy\noat milk', [0, 4]], 'texts next to each other become one, and the caret stays at its word');

  // The button turns the lines with the selection into rows, or a row into text; without words it adds one.
  editing.makeChecks(editing.state.blocks[0].key, 5, 6);
  assert.deepEqual([body().split('\n').slice(0, 2), focus()], [['Buy', '- [ ] oat milk'], [1, 8]]);
  editing.makeChecks(editing.state.blocks[1].key, 3);
  assert.deepEqual([editing.state.blocks[0].text, focus()], ['Buy\noat milk', [0, 7]]);
  editing.makeChecks(null);
  assert.deepEqual([editing.state.blocks.at(-1).kind, focus()], ['check', [editing.state.blocks.length - 1, 0]]);
});

test('files need a memo to belong to, arrive in parts, and stay when the connection breaks', async t => {
  const world = server(t);
  const editing = await world.edit('');
  editing.addFiles([new File(['0123456789'], 'notes [1].txt')]);
  await world.pass(200);
  assert.deepEqual(world.names().slice(0, 5), ['create', 'beginFile', 'putPart', 'putPart', 'putPart']);
  assert.match(world.memos.get('m1').body, /^!\[notes  1 \.txt\]\(memo-file:[0-9a-f-]{36}\)$/);
  assert.deepEqual([editing.missing, editing.busy, editing.state.blocks.at(-1).kind], [[], false, 'text'], 'the empty last line is still the last one');

  // One lost part is sent again; when nothing helps, the file waits for the person.
  let lost = 0;
  world.before = async (name, ...args) => { if (name === 'putPart' && args[1] === 1 && lost++ < 2) throw new Error('Failed to fetch'); };
  editing.addFiles([new File(['01234567'], 'b.txt')]);
  await world.pass(4000);
  assert.deepEqual([lost, editing.missing], [3, []]);
  world.before = async name => { if (name === 'putPart') throw new Error('Failed to fetch'); };
  editing.addFiles([new File(['01234567'], 'c.txt'), new File([], 'empty.txt')]);
  const closed = editing.close();
  await world.pass(70_000);
  await closed;
  assert.deepEqual([editing.missing, editing.state.blocks.filter(block => block.kind === 'upload').map(block => block.error)], [['c.txt', 'empty.txt'], ['Failed to fetch', 'memo_file_empty']]);
  assert.ok(!world.memos.get('m1').body.includes('c.txt'), 'the text names only files that are there');
  world.before = async () => {};
  void editing.upload(editing.state.blocks.find(block => block.kind === 'upload').key);
  await world.pass(1000);
  assert.deepEqual(editing.missing, ['empty.txt']);
  editing.remove(block => block.kind === 'upload');
  await world.pass(1000);
  assert.deepEqual([editing.missing, world.memos.get('m1').body.split('\n').length], [[], 3]);
  // A refused one is not sent at all.
  const large = new File(['x'], 'film.mp4');
  Object.defineProperty(large, 'size', { value: 201 * 1024 * 1024 });
  const before = world.calls.length;
  editing.addFiles([large]);
  await world.pass();
  assert.deepEqual([editing.state.blocks.find(block => block.kind === 'upload').error, world.calls.length], ['memo_file_too_large', before]);
});

test('a color that cannot be saved goes back, and one picked while the memo is being made is kept', async t => {
  const world = server(t);
  const editing = await world.edit('', { color: 'yellow' });
  let go;
  world.before = name => name === 'create' ? new Promise(resolve => { go = resolve; }) : undefined;
  typeInto(editing, 0, 'one');
  await world.pass(900);
  await editing.setProp({ color: 'blue', labels: ['home'] });
  go();
  await world.pass(100);
  assert.deepEqual([world.memos.get('m1').color, world.memos.get('m1').labels], ['blue', ['home']]);
  world.before = async () => { throw refuse(500, 'internal'); };
  await assert.rejects(editing.setProp({ color: 'red' }));
  assert.equal(editing.state.color, 'blue');
});

test('a memo that is not saved yet outlives its editor', async t => {
  const world = server(t);
  const dom = setupDom();
  t.after(() => dom.cleanup());
  const { id } = world.add({ body: 'one' });
  const saved = () => {};
  const editing = openEditing(id, {}, saved);
  await world.pass();
  world.before = async name => { if (name === 'update') throw new Error('Failed to fetch'); };
  typeInto(editing, 0, 'one two');
  const closed = closeEditing(editing);
  await world.pass(100);
  await closed;
  const leaving = () => { const event = new window.Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; };
  assert.equal(leaving(), true, 'the browser asks before it closes the page');
  assert.equal(openEditing(id, {}, saved), editing, 'opening it again shows the same words');
  world.before = async () => {};
  await world.pass(6000);
  assert.deepEqual([world.memos.get(id).body, leaving()], ['one two', false]);
  await closeEditing(editing);
  assert.notEqual(openEditing(id, {}, saved), editing);
});
