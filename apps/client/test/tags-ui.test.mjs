// Tags on lists and open items (docs/tags.md): one row filters any list, one field edits any item in place.
import { ui } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, click, typeInto, keydown, assertFocused, React, act } from './helpers/jsdom.mjs';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { api } from '../src/api.ts';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import { TagChips, TagEditor, useTagFilter } from '../src/components/common/Tags.tsx';
import ActionManager from '../src/components/admin/ActionManager.tsx';

const h = React.createElement;
const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const texts = (root, selector) => [...root.querySelectorAll(selector)].map((node) => node.textContent);
/** An answer that comes when the test says so. */
function later() {
  let settle;
  const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  return { promise, ...settle };
}

function screen(t, element, { url = '/things', tags = [] } = {}) {
  const dom = setupDom();
  const before = { storage: globalThis.localStorage, audio: globalThis.Audio };
  globalThis.localStorage = dom.window.localStorage;
  // Neither exists in jsdom as browsers have it.
  window.HTMLElement.prototype.scrollIntoView = () => {};
  document.hasFocus = () => true;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  t.mock.method(api, 'listTags', async () => ({ tags }));
  let address;
  function Address() { const at = useLocation(); address = at.pathname + at.search; return null; }
  const tree = (inner) => h(MemoryRouter, { initialEntries: [url] }, h(ToastProvider, null, inner, h(Address)));
  const view = mount(tree(element));
  t.after(() => { view.unmount(); dom.cleanup(); globalThis.localStorage = before.storage; globalThis.Audio = before.audio; });
  return { root: view.container, show: (next) => view.rerender(tree(next)), address: () => address };
}

const THINGS = [{ id: 'a', tags: ['web', 'Tool'] }, { id: 'b', tags: ['Web'] }, { id: 'c', tags: [] }, { id: 'd' }];
function List({ items, ready = true }) {
  const { tag, shown, filter } = useTagFilter(items, ready);
  return h('div', { 'data-tag': tag }, filter, shown.map((item) => h('p', { key: item.id }, item.id, h(TagChips, { tags: item.tags }))));
}
const chip = (root, name) => [...root.querySelectorAll('.awb-tag-filter button')].find((node) => node.textContent === name);
const rows = (root) => [...root.querySelectorAll('p')].map((node) => node.firstChild.textContent);

test('one row of tags filters a list, most used first, and the choice is in the address', (t) => {
  const { root, address } = screen(t, h(List, { items: THINGS }));
  assert.deepEqual(texts(root, '.awb-tag-filter button'), [ui('All'), '#web', '#Tool']);
  assert.deepEqual(rows(root), ['a', 'b', 'c', 'd']);
  assert.deepEqual(texts(root, 'p .awb-tag'), ['#web', '#Tool', '#Web'], 'a thing without tags draws nothing');
  click(chip(root, '#web'));
  assert.equal(address(), '/things?tag=web');
  assert.deepEqual(rows(root), ['a', 'b'], 'whatever the case');
  assert.equal(chip(root, '#web').getAttribute('aria-pressed'), 'true');
  assert.equal(chip(root, ui('All')).getAttribute('aria-pressed'), 'false');
  click(chip(root, '#Tool'));
  assert.deepEqual(rows(root), ['a']);
  click(chip(root, '#Tool'));
  assert.equal(address(), '/things', 'the chosen tag again shows all');
  assert.deepEqual(rows(root), ['a', 'b', 'c', 'd']);
});

test('a tag from the address waits for the list, and goes when nothing carries it any more', (t) => {
  const { root, show } = screen(t, h(List, { items: [], ready: false }), { url: '/things?tag=WEB&q=1' });
  assert.equal(root.firstChild.dataset.tag, 'WEB');
  assert.equal(Boolean(root.querySelector('.awb-tag-filter')), false, 'no row without tags');
  show(h(List, { items: THINGS }));
  assert.deepEqual(rows(root), ['a', 'b']);
  show(h(List, { items: THINGS.slice(2) }));
  assert.deepEqual(rows(root), ['c', 'd'], 'not an empty list without a button to leave it');
});

const input = (root) => root.querySelector('.awb-tag-editor input');
const add = (root) => root.querySelector('.awb-tag--add');
const enter = (root, text) => { typeInto(input(root), text); keydown('Enter', { target: input(root) }); };

test('the tags of an open item are changed in place, one request at a time with the newest choice', async (t) => {
  const saves = [];
  const onSave = (next) => { const answer = later(); saves.push({ next, ...answer }); return answer.promise; };
  const editor = (tags) => h(TagEditor, { tags, kind: 'project', onSave });
  const { root, show } = screen(t, editor(['game']), { tags: [
    { tag: 'everywhere', count: 9, kinds: { resource: 9 } }, { tag: 'steam', count: 2, kinds: { project: 2 } }, { tag: 'game', count: 1, kinds: { project: 1 } },
  ] });
  assert.equal(Boolean(input(root)), false);
  click(add(root));
  await flush();
  assertFocused(input(root), 'typing can start at once');
  assert.deepEqual(texts(root, '[role=option]'), ['#steam', '#everywhere'], 'those of projects first, without the ones it has');
  enter(root, 'new');
  assert.deepEqual(texts(root, '.awb-tags .awb-tag'), ['#game', '#new', ui('+ Tag')], 'shown before the answer');
  enter(root, 'two');
  enter(root, 'three');
  assert.deepEqual(saves.map((save) => save.next), [['game', 'new']], 'nothing overtakes');
  await act(async () => { saves[0].resolve(); });
  assert.deepEqual(saves.slice(1).map((save) => save.next), [['game', 'new', 'two', 'three']], 'the choices in between are skipped');
  show(editor(['game', 'new']));
  assert.deepEqual(texts(root, '.awb-tags .awb-tag').slice(0, -1), ['#game', '#new', '#two', '#three'], 'the first answer does not take the others back');
  show(editor(['game', 'new', 'two', 'three']));
  await act(async () => { saves[1].resolve(); });
  assert.equal(saves.length, 2);

  click(root.querySelector(`button[aria-label="${ui('태그 {0} 제거', { 0: 'game' })}"]`));
  await flush();
  assert.deepEqual(saves[2].next, ['new', 'two', 'three']);
  assertFocused(input(root), 'the pressed button is gone, the field stays open');
  keydown('Escape', { target: input(root) });
  assert.equal(Boolean(input(root)), false);
  assertFocused(add(root), 'back where it was opened');
  await act(async () => { saves[2].resolve(); });
});

test('a half-typed tag is kept when the field is left, and tags that could not be saved are taken back', async (t) => {
  let problem = null;
  const saves = [];
  const { root } = screen(t, h('div', null, h('button', { id: 'elsewhere' }), h(TagEditor, { tags: ['game'], kind: 'host', onSave: async (next) => { saves.push(next); if (problem) throw problem; } })));
  click(root.querySelector('.awb-tag'));
  await flush();
  typeInto(input(root), 'half');
  await act(async () => { root.querySelector('#elsewhere').focus(); });
  assert.deepEqual(saves, [['game', 'half']]);
  assert.equal(Boolean(input(root)), false);
  assertFocused(root.querySelector('#elsewhere'), 'the focus is not pulled back');

  problem = new Error('no connection');
  click(add(root));
  await flush();
  enter(root, 'lost');
  await flush();
  assert.deepEqual(texts(root, '.awb-tags .awb-tag').slice(0, -1), ['#game']);
  assert.match(document.body.textContent, /no connection/);
});

test('a field takes any tag also where the known ones cannot be read', async (t) => {
  for (const answer of [async () => [], async () => null, async () => { throw new Error('404'); }]) {
    const saves = [];
    const { root } = screen(t, h(TagEditor, { tags: [], kind: 'qa', onSave: async (next) => { saves.push(next); } }));
    t.mock.method(api, 'listTags', answer);
    click(add(root));
    await flush();
    enter(root, 'first');
    await flush();
    assert.deepEqual(saves, [['first']]);
  }
});

const action = (id, name, tags) => ({
  id, account_id: 'w', name, description: '', prompt: 'go', target_agent_id: 'agent-a', target_agent_ids: ['agent-a'], tags,
  schedule_cron: '', trigger: '', trigger_label: '', enabled: true, max_runs: 10, last_run_at: null, workspace_folder: '', repo_ref: null, checkout_mode: 'reuse',
  created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
});

test('actions: filtered by tag, a new one starts with that tag, and an open one can be tagged, edited and deleted', async (t) => {
  t.mock.method(api, 'listActions', async () => [action('one', 'Deploy', ['ops']), action('two', 'Trailer', ['video'])]);
  t.mock.method(api, 'listActionRuns', async () => []);
  const updates = [];
  t.mock.method(api, 'updateAction', async (id, body) => { updates.push([id, body]); return action(id, 'Deploy', body.tags); });
  const { root } = screen(t, h(AuthProvider, null, h(ActionManager, { accountId: 'w' })), { url: '/actions?tag=ops' });
  await flush();
  const button = (label) => [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === ui(label));
  const names = () => ['Deploy', 'Trailer'].filter((name) => root.textContent.includes(name));
  assert.deepEqual(names(), ['Deploy']);
  click(button('+ New Action'));
  assert.equal(texts(document, `[role=dialog] [aria-label="${ui('태그 {0} 제거', { 0: 'ops' })}"]`).length, 1);
  click(button('Cancel'));
  click(button('History'));
  await flush();
  click(add(root));
  await flush();
  enter(root, 'night');
  await flush();
  assert.deepEqual(updates, [['one', { account_id: 'w', tags: ['ops', 'night'] }]], 'the tags and nothing else');
  assert.deepEqual(texts(root, '.awb-tag-editor .awb-tags .awb-tag').slice(0, -1), ['#ops', '#night']);
  click(button('Edit'));
  assert.equal(document.querySelector('[role=dialog] h2').textContent, ui('Edit Action'));
  click(button('Cancel'));
  click(button('Delete'));
  assert.match(document.querySelector('[role=dialog]').textContent, /Deploy/);
});
