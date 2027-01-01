// The command palette (Ctrl K) finds people beside the screens (docs/contacts.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mount, React, setupDom } from './helpers/jsdom.mjs';
import { all, keydown, pause, person, run, typeInto, until } from './helpers/contacts.mjs';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { contactsApi } from '../src/components/contacts/contactsApi.ts';
import CommandPalette from '../src/components/shell/CommandPalette.tsx';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';

const h = React.createElement;
const DOHYUN = person({ id: 'p1', name: '김도현', phone: '010-0000-1234', company: 'Garam', title: 'Manager' });

function palette(t, search) {
  const dom = setupDom();
  const before = globalThis.localStorage;
  globalThis.localStorage = dom.window.localStorage;
  const asked = t.mock.method(contactsApi, 'search', search);
  const at = {};
  const Here = () => { Object.assign(at, useLocation()); return null; };
  let view;
  run(() => { view = mount(h(MemoryRouter, null, h(AuthProvider, null, h(CommandPalette, { open: true, onClose() {} }), h(Here)))); });
  t.after(() => { run(() => view.unmount()); globalThis.localStorage = before; dom.cleanup(); });
  return { at, asked: () => asked.mock.calls.map(({ arguments: [query] }) => query), type: text => typeInto(document.querySelector('[role="dialog"] input'), text), enter: () => keydown('Enter', { target: document.querySelector('[role="dialog"] input') }) };
}
const answer = async ({ q }) => ({ people: DOHYUN.name.includes(q) ? [DOHYUN] : [] });

test('a person is found by name and opens with Enter', async t => {
  const { at, asked, type, enter } = palette(t, answer);
  type('김');
  type('김도');
  await until('the person', () => all('[role="option"]', '김도현').length === 1);
  assert.ok(all('[role="option"]', '김도현')[0].textContent.includes('Garam · Manager'));
  assert.deepEqual(asked(), [{ q: '김도', limit: 5 }], 'asked once, for what was typed in the end');
  enter();
  assert.equal(at.pathname, '/contacts/p1');
});

test('an Enter before the answer waits for it; for nobody it asks the assistant, and the words stay out of the address', async t => {
  const { at, type, enter } = palette(t, async query => { await pause(20); return answer(query); });
  type('김도');
  enter();
  assert.equal(at.pathname, '/', 'not handed to the assistant yet');
  await until('the person', () => at.pathname === '/contacts/p1');
  type('누구지');
  enter();
  await until('the assistant', () => at.pathname === '/assistant');
  assert.deepEqual([at.search, at.state.assistantDraft], ['', '누구지']);
});

test('a screen that matches opens at once, and without contacts everything else works', async t => {
  const { at, type, enter } = palette(t, async () => { throw new Error('contact_owner_only'); });
  type('memo');
  enter();
  assert.equal(at.pathname, '/memo');
  type('book a table');
  await pause(200);
  enter();
  assert.equal(at.pathname, '/assistant');
});
