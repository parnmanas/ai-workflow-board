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

test('a new memo whose first save ends while it closes stays closed', async t => {
  const dom = setupDom({ url: 'http://localhost/memo' });
  globalThis.localStorage = dom.window.localStorage;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  const lock = { set: false, open_until: null, retry_at: null, can_reset: true };
  t.mock.method(memoApi, 'list', async () => ({ memos: [], next_offset: null, labels: [], lock }));
  let saved;
  t.mock.method(memoApi, 'create', fields => new Promise(resolve => { saved = () => resolve({
    id: 'm1', title: '', color: '', labels: [], pinned: false, locked: false, state: 'active', trashed_at: null, edited_at: '', edited_by: '', revision: 1,
    excerpt: '', more: false, checks: { done: 0, total: 0 }, files: [], body: '', created_at: '', ...fields,
  }); }));
  const page = h(MemoPage);
  const routes = h(Routes, null, h(Route, { path: '/memo', element: page }), h(Route, { path: '/memo/:memoId', element: page }));
  const view = mount([BrowserRouter, ToastProvider, ConfirmProvider, AuthProvider, BoardStreamProvider].reduceRight((inner, Outer) => h(Outer, null, inner), routes));
  t.after(() => { view.unmount(); dom.cleanup(); });
  await pause(0);
  click([...document.querySelectorAll('button')].find(button => button.textContent.includes('New memo')));
  await pause(0);
  assert.equal(window.location.pathname, '/memo/new');
  typeInto(document.querySelector('.memo-title-field'), 'Plan');
  await pause(900);
  assert.ok(saved, 'the first save is on its way');
  // The address goes back at once and the screen follows a moment later; in `act` the screen waits until the save has ended.
  await act(async () => {
    const back = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
    document.querySelector('.memo-layer [aria-label="Close"]').click();
    await back;
    saved();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  assert.equal(window.location.pathname, '/memo');
  assert.equal(document.querySelectorAll('.memo-layer').length, 0);
  assert.equal(document.querySelectorAll('.memo-card').length, 1, 'the memo is on the board');
});
