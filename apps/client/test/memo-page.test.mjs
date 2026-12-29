import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { act, click, mount, React, setupDom, typeInto } from './helpers/jsdom.mjs';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { BoardStreamProvider } from '../src/contexts/BoardStreamContext.tsx';
import { ConfirmProvider } from '../src/contexts/ConfirmContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import { memoApi } from '../src/components/memo/memoApi.ts';

globalThis.Element = window.Element; // The drag-and-drop library asks for it as soon as it is loaded.
registerHooks({ load: (url, context, next) => url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context) });
const { default: MemoPage } = await import('../src/components/memo/MemoPage.tsx');

const h = React.createElement;
const pause = ms => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

/** The board at its own address. `answers` replaces calls to the server. */
function board(t, answers = {}, memos = []) {
  const dom = setupDom({ url: 'http://localhost/memo' });
  globalThis.localStorage = dom.window.localStorage;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  const lock = { set: false, open_until: null, retry_at: null, can_reset: true };
  for (const [name, answer] of Object.entries({ list: async () => ({ memos, next_offset: null, labels: [], lock }), ...answers })) t.mock.method(memoApi, name, answer);
  const page = h(MemoPage);
  const routes = h(Routes, null, h(Route, { path: '/memo', element: page }), h(Route, { path: '/memo/:memoId', element: page }));
  const view = mount([BrowserRouter, ToastProvider, ConfirmProvider, AuthProvider, BoardStreamProvider].reduceRight((inner, Outer) => h(Outer, null, inner), routes));
  t.after(() => { view.unmount(); dom.cleanup(); });
}

async function newMemo() {
  await pause(0);
  click([...document.querySelectorAll('button')].find(button => button.textContent.includes('New memo')));
  await pause(0);
  assert.equal(window.location.pathname, '/memo/new');
}

/** `leave` closes the memo; resolves when the address is the board's again. */
const returned = leave => act(async () => {
  const back = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
  leave();
  await back;
  await new Promise(resolve => setTimeout(resolve, 0));
});

const memo = fields => ({
  id: 'm1', title: '', color: '', labels: [], pinned: false, locked: false, state: 'active', trashed_at: null, edited_at: '', edited_by: '', revision: 1,
  excerpt: '', more: false, checks: { done: 0, total: 0 }, files: [], body: '', created_at: '', ...fields,
});

test('a new memo whose first save ends while it closes stays closed', async t => {
  let saved;
  board(t, { create: fields => new Promise(resolve => { saved = () => resolve(memo(fields)); }) });
  await newMemo();
  typeInto(document.querySelector('.memo-title-field'), 'Plan');
  await pause(900);
  assert.ok(saved, 'the first save is on its way');
  // The address goes back at once and the screen follows a moment later; in `act` the screen waits until the save has ended.
  window.addEventListener('popstate', () => saved(), { once: true });
  await returned(() => document.querySelector('.memo-layer [aria-label="Close"]').click());
  assert.equal(window.location.pathname, '/memo');
  assert.equal(document.querySelectorAll('.memo-layer').length, 0);
  assert.equal(document.querySelectorAll('.memo-card').length, 1, 'the memo is on the board');
});

test('the second click of a double click that opened a memo does nothing; a click beside it closes it', async t => {
  board(t);
  await newMemo();
  const press = (what, detail) => ['mousedown', 'click'].filter(type => document.querySelector(what).dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail })));
  act(() => {
    const through = press('.memo-layer', 2);
    assert.equal(through.length, 0, 'the caret stays in the text');
    press('.memo-editor [aria-label="Tags"]', 2);
  });
  await pause(50);
  assert.equal(window.location.pathname, '/memo/new');
  assert.equal(document.querySelectorAll('.memo-panel').length, 0, 'no button was pressed');
  act(() => { press('.memo-editor [aria-label="Tags"]', 1); });
  assert.equal(document.querySelectorAll('.memo-panel').length, 1);
  await returned(() => press('.memo-layer', 1));
  assert.equal(window.location.pathname, '/memo');
  assert.equal(document.querySelectorAll('.memo-layer').length, 0);
});

test('a card pressed twice before the screen follows opens its memo once', async t => {
  board(t, { get: async () => memo({ title: 'Plan' }) }, [memo({ title: 'Plan' })]);
  await pause(0);
  const card = document.querySelector('.memo-card-open');
  act(() => { click(card); click(card); });
  await pause(0);
  assert.equal(document.querySelector('.memo-title-field')?.value, 'Plan');
  await returned(() => document.querySelector('.memo-layer [aria-label="Close"]').click());
  assert.equal(window.location.pathname, '/memo');
  assert.equal(document.querySelectorAll('.memo-layer').length, 0);
});
