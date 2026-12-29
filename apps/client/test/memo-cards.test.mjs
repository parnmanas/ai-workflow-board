import test from 'node:test';
import assert from 'node:assert/strict';
import { act, click, mount, React, setupDom, typeInto } from './helpers/jsdom.mjs';
import { MemoryRouter } from 'react-router-dom';
import { memoApi } from '../src/components/memo/memoApi.ts';
import { cardHeight, MemoCard, memoName, toColumns } from '../src/components/memo/MemoCard.tsx';
import { MemoPasswordForm } from '../src/components/memo/MemoPassword.tsx';

const file = (name, mime, more = {}) => ({ id: name, name, mime, size: 1, chunk_size: 1, ready: true, has_thumb: false, width: null, height: null, duration: null, pages: null, ...more });
const card = (fields = {}) => ({
  id: 'm1', title: '', color: '', labels: [], pinned: false, locked: false, state: 'active', trashed_at: null, edited_at: '2026-12-30T00:00:00Z', edited_by: '',
  revision: 1, excerpt: '', more: false, checks: { done: 0, total: 0 }, files: [], ...fields,
});

function show(t, fields, actions = {}) {
  const dom = setupDom();
  const view = mount(React.createElement(MemoryRouter, null, React.createElement(MemoCard, { card: card(fields), onCheck() {}, onPin() {}, onMove() {}, onDelete() {}, ...actions })));
  t.after(() => { view.unmount(); dom.cleanup(); });
  return view.container.querySelector('article');
}

test('a card without a title is named by its first words or its first file', () => {
  assert.equal(memoName(card({ title: 'Plan', excerpt: 'words' })), 'Plan');
  assert.equal(memoName(card({ excerpt: '\n- [ ] milk\nbread' })), 'milk');
  assert.equal(memoName(card({ files: [file('beach.png', 'image/png')] })), 'beach.png');
  assert.equal(memoName(card({ locked: true })), 'Locked memo');
  assert.equal(memoName(card()), 'Empty memo');
});

test('a locked card shows its title and tags, and nothing else that came with it', t => {
  const node = show(t, { title: 'Bank', locked: true, labels: ['home'], excerpt: 'secret words', files: [file('secret.pdf', 'application/pdf')].slice(1) });
  assert.match(node.textContent, /Bank/);
  assert.match(node.textContent, /#home/);
  assert.doesNotMatch(node.textContent, /secret words/);
});

test('a card shows four pictures and three other files, and counts the rest', t => {
  const pictures = Array.from({ length: 6 }, (_, at) => file(`${at}.png`, 'image/png', { has_thumb: true }));
  const others = Array.from({ length: 5 }, (_, at) => file(`${at}.zip`, 'application/zip'));
  const node = show(t, { files: [...pictures, ...others] });
  assert.equal(node.querySelectorAll('.memo-thumb').length, 4);
  assert.equal(node.querySelector('.memo-thumb-more').textContent, '+2');
  assert.deepEqual([...node.querySelectorAll('.memo-chip')].map(chip => chip.textContent.slice(-5)), ['0.zip', '1.zip', '2.zip', '+2']);
});

test('ticking a box on a card names its row; in the trash nothing can be ticked', t => {
  const ticks = [];
  const fields = { excerpt: 'Buy\n- [ ] milk\n- [x] bread', checks: { done: 1, total: 2 } };
  const node = show(t, fields, { onCheck: (memo, line, text, done) => ticks.push([memo.id, line, text, done]) });
  for (const box of node.querySelectorAll('input[type=checkbox]')) act(() => box.click());
  assert.deepEqual(ticks, [['m1', 1, 'milk', true], ['m1', 2, 'bread', false]]);
  assert.equal(node.querySelector('.memo-card-count').getAttribute('aria-label'), '1 of 2 done');
  const trashed = show(t, { ...fields, state: 'trash' });
  assert.ok([...trashed.querySelectorAll('input[type=checkbox]')].every(box => box.disabled));
  assert.equal(trashed.querySelectorAll('[aria-label="Pin to the top"]').length, 0);
});

test('cards are spread over the columns evenly, newest first', () => {
  const long = card({ id: 'long', excerpt: Array.from({ length: 12 }, (_, at) => `line ${at}`).join('\n') });
  const short = id => card({ id, excerpt: 'one line' });
  const columns = toColumns([long, short('a'), short('b'), short('c')], 2, 240);
  assert.deepEqual(columns.map(cards => cards.map(({ id }) => id)), [['long'], ['a', 'b', 'c']]);
  assert.ok(cardHeight(long, 240) > cardHeight(short('a'), 240) * 3);
  assert.ok(cardHeight(card({ excerpt: '긴 글이 여러 줄로 나뉩니다'.repeat(6) }), 240) > cardHeight(card({ excerpt: 'x'.repeat(40) }), 240), 'Korean letters are wider');
  assert.deepEqual(toColumns([], 3, 240), [[], [], []]);
});

test('the memo password: a wrong one, too many tries, and a new one after signing in again', async t => {
  const dom = setupDom();
  const lock = { set: true, open_until: null, retry_at: null, can_reset: true };
  const calls = [];
  let answer;
  t.mock.method(memoApi, 'openLock', async password => { calls.push(['open', password]); return answer; });
  t.mock.method(memoApi, 'setPassword', async (...args) => { calls.push(['set', ...args]); return answer; });
  let done = 0;
  const locks = [];
  const view = mount(React.createElement(MemoPasswordForm, { task: 'open', lock, onLock: now => locks.push(now), onDone: () => { done++; } }));
  t.after(() => { view.unmount(); dom.cleanup(); });
  const { container } = view;
  const send = async password => {
    typeInto(container.querySelector('input:not([type=checkbox])'), password);
    await act(async () => { container.querySelector('form').requestSubmit(); await new Promise(resolve => setImmediate(resolve)); });
  };
  answer = { ok: false, lock };
  await send('wrong');
  assert.equal(container.querySelector('[role=alert]').textContent, 'That is not the memo password.');
  answer = { ok: false, lock: { ...lock, retry_at: '2026-12-30T01:23:00Z' } };
  await send('wrong');
  assert.match(container.querySelector('[role=alert]').textContent, /^Too many wrong tries\. Try again after .*:23/);

  const [help] = container.querySelectorAll('.memo-help');
  assert.equal(container.querySelector('.memo-password-help').hidden, true, 'the explanation is behind the question mark');
  click(help);
  assert.equal(container.querySelector('.memo-password-help').hidden, false);

  click([...container.querySelectorAll('button')].find(button => button.textContent === 'Set a new password'));
  answer = { ok: true, lock: { ...lock, open_until: '2026-12-30T00:10:00Z' } };
  await send('open sesame');
  assert.deepEqual(calls, [['open', 'wrong'], ['open', 'wrong'], ['set', 'open sesame', undefined]]);
  assert.deepEqual([done, locks.length], [1, 3]);
});
