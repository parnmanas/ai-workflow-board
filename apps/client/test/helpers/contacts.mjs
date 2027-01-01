// The contacts page (docs/contacts.md) on its real providers, with made-up people in place of the server.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import * as jsdom from './jsdom.mjs';
import { installFakeEventSource } from './boardStream.mjs';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider } from '../../src/contexts/AuthContext.tsx';
import { BoardStreamProvider } from '../../src/contexts/BoardStreamContext.tsx';
import { ConfirmProvider } from '../../src/contexts/ConfirmContext.tsx';
import { ToastProvider } from '../../src/contexts/ToastContext.tsx';
import { contactsApi } from '../../src/components/contacts/contactsApi.ts';
import { localDay } from '../../src/inventory/logic.ts';

registerHooks({ load: (url, context, next) => url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context) });
const { default: ContactsPage } = await import('../../src/components/contacts/ContactsPage.tsx');

const { mount, React, setupDom } = jsdom;
const h = React.createElement;
/** Only what a hand does waits for the page. In between the page works on by itself, as it does in a browser. */
const byHand = work => (...args) => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try { return work(...args); } finally { globalThis.IS_REACT_ACT_ENVIRONMENT = false; }
};
export const [click, keydown, run, typeInto] = [jsdom.click, jsdom.keydown, jsdom.run, jsdom.typeInto].map(byHand);
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export const all = (selector, text = '') => [...document.querySelectorAll(selector)].filter(element => element.textContent.includes(text));
export const shows = (selector, text) => all(selector, text).length > 0;
export async function until(what, check) {
  for (let turn = 0; turn < 150; turn++) { if (check()) return; await pause(10); }
  assert.fail(`waited in vain: ${what}`);
}
/** Presses the first of these as soon as it is there and can be pressed. */
export async function press(selector, text = '') {
  const ready = () => all(selector, text).find(element => !element.disabled);
  await until(`${selector} "${text}"`, () => !!ready());
  click(ready());
  await pause(0);
}
/** The page can lag behind the address for a moment; a hand is slower than that. */
let shownAt = '';
function Address() { const { pathname } = useLocation(); React.useEffect(() => { shownAt = pathname; }); return null; }
export const pathIs = async path => until(`the address ${path}`, () => window.location.pathname === path && shownAt === path);
export const refused = (code, status = 400) => Object.assign(new Error(code), { code, status });

/** An entry that was written down by hand, as the server answers it. */
export const written = (id, day, text = '', kind = 'meet') => ({ id, from: 'written', kind, day, at: '', text });

const key = { phone: value => `phone:${value.replace(/\D/g, '')}`, email: value => `email:${value}` };
/** Somebody as the server answers. Only made-up numbers and addresses. */
export function person({ id, name, phone = '', email = '', company = '', title = '', state = 'active', sources = ['google'], ...rest }) {
  const from = value => value ? [{ value, sources }] : [];
  return {
    id, state, revision: 1, name, company, title, phone, email, sources, group: name[0], memo: '', tags: [], favorite: false, photo: null, own_photo: false, notice: '', next: null, birthday_on: '', due: [], trashed_at: null, trash_reason: state === 'trash' ? 'owner' : '',
    view: {
      name, names: [], nicknames: [], reading: '', addresses: [], urls: [], birthday: null, extras: [], notes: [], groups: [],
      phones: from(phone).map(item => ({ ...item, key: key.phone(phone), type: 'mobile' })), emails: from(email).map(item => ({ ...item, key: key.email(email), type: 'work' })),
      jobs: company ? [{ key: `job:${company}`, company, department: '', title, sources }] : [],
    },
    records: sources.map((source, at) => ({ id: `${id}-r${at}`, source, from: '', missing: false, added_at: '2027-01-02T03:00:00.000Z', card: [], name, company, phone, email })),
    ...rest,
  };
}

/** This DOM draws nothing. Every picture is 300 × 200 here; answers the angles the canvas was turned by. */
export function drawsPictures(t) {
  const before = { Image: globalThis.Image, createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL }, turns = [];
  let urls = 0;
  globalThis.Image = class { naturalWidth = 300; naturalHeight = 200; async decode() {} };
  Object.assign(URL, { createObjectURL: () => `blob:picture${++urls}`, revokeObjectURL() {} });
  Object.assign(window.HTMLCanvasElement.prototype, {
    getContext: () => ({ fillRect() {}, drawImage() {}, translate() {}, rotate(angle) { turns.push(angle); } }),
    toBlob(done) { done(new Blob([`${this.width}x${this.height}`], { type: 'image/jpeg' })); },
  });
  t.after(() => { globalThis.Image = before.Image; Object.assign(URL, { createObjectURL: before.createObjectURL, revokeObjectURL: before.revokeObjectURL }); });
  return turns;
}
/** Puts a picture into a file field. */
export function chooseFile(field) {
  Object.defineProperty(field, 'files', { value: [new Blob(['x'])], configurable: true });
  run(() => field.dispatchEvent(new window.Event('change', { bubbles: true })));
}

/** Opens the page. `past` is what is written down of whom, newest first. `calls` lists what the page asked the server for; `answers` replaces answers, `slow` delays them; `tell` is an event of the server. */
export function contactsPage(t, { at = '/contacts', people = [], past = {}, soon = [], answers = {}, slow = 0, permissions = [], account = '', app = null } = {}) {
  const dom = setupDom({ url: `http://localhost${at}` });
  const stream = installFakeEventSource();
  const before = { fetch: globalThis.fetch, localStorage: globalThis.localStorage, Audio: globalThis.Audio };
  globalThis.localStorage = dom.window.localStorage;
  localStorage.setItem('auth_token', 'token');
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  const me = { id: 'u1', name: 'Tester', email: 'me@example.com', role: 'user', status: 'active', permissions: [], resolved_permissions: permissions, accounts: account ? [{ id: account, name: 'Mine' }] : [] };
  globalThis.fetch = async url => { const body = String(url).includes('/auth/me') ? me : {}; return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }; };
  if (app) window.AwbAndroid = app;

  const known = new Map(people.map(one => [one.id, one]));
  const logs = new Map(Object.entries(past)), notice = { time: '09:00', zone: 'Asia/Seoul', birthdays: 'all', ahead: 0 };
  const calls = [];
  const find = id => { const one = known.get(id); if (!one) throw refused('contact_not_found', 404); return one; };
  const change = (id, values) => { const one = { ...find(id), ...values }; one.revision++; known.set(id, one); return { ...one }; };
  const count = state => [...known.values()].filter(one => one.state === state).length;
  const write = (id, work) => logs.set(id, work(logs.get(id) ?? []).sort((a, b) => b.day.localeCompare(a.day)));
  const dueList = () => {
    const due = [...known.values()].filter(one => one.state === 'active').flatMap(({ id, name, company, title, photo, due }) => due.map(item => ({ id, name, company, title, photo, ...item })));
    return { today: localDay(), people: new Set(due.map(({ id }) => id)).size, due, soon, notice: { ...notice } };
  };
  const server = {
    search: async ({ q = '', state = 'active' }) => {
      const people = [...known.values()].filter(one => state === 'gone' ? one.notice === 'gone' : one.state === state && one.name.includes(q));
      return { people, total: people.length, next_offset: null, counts: { active: count('active'), trash: count('trash'), gone: 0 } };
    },
    filters: async () => ({ companies: [], tags: [], favorites: 0 }),
    suggestions: async () => ({ total: 0, pairs: [] }),
    get: async id => ({ ...find(id) }),
    create: async fields => { const one = person({ id: `new${known.size}`, name: fields.name ?? '', sources: ['manual'], memo: fields.memo ?? '', tags: fields.tags ?? [] }); known.set(one.id, one); return { ...one, existed: false }; },
    update: async (id, { name, memo, favorite, tags }) => change(id, { ...(name === undefined ? {} : { name }), ...(memo === undefined ? {} : { memo }), ...(favorite === undefined ? {} : { favorite }), ...(tags === undefined ? {} : { tags }) }),
    setPhoto: async id => change(id, { photo: 'ph1', own_photo: true }),
    cardStatus: async () => ({ needs: '', left: 100, limit: 100 }),
    readCard: async () => { throw refused('contact_card_failed', 502); },
    addCard: async ({ name = '', phones = [], memo = '', tags = [] }, pictures, to) => {
      const same = [...known.values()].find(one => one.name === name && one.phone === phones[0]?.value);
      if (same && !to) { const { id, name, company, title, phone, photo } = same; return { same: { id, name, company, title, phone, photo } }; }
      const card = { id: `c${calls.length}`, source: 'card', from: '', missing: false, added_at: '2027-01-02T03:00:00.000Z', card: pictures.map((_, at) => `side${at}`), name, company: '', phone: phones[0]?.value ?? '', email: '' };
      if (to && to !== 'new') return { ...change(to, { records: [...find(to).records, card] }), existed: true };
      const one = { ...person({ id: `new${known.size}`, name, phone: card.phone, sources: ['card'], memo, tags }), records: [card] };
      known.set(one.id, one);
      return { ...one, existed: false };
    },
    removeCard: async (id, record) => change(id, { records: find(id).records.map(one => one.id === record ? { ...one, card: [] } : one) }),
    trash: async id => { change(id, { state: 'trash', trash_reason: 'owner' }); return { ok: true }; },
    restore: async id => change(id, { state: 'active', trash_reason: '' }),
    purge: async id => { known.delete(id); return { deleted: 1 }; },
    history: async (id, limit) => { const items = logs.get(id) ?? []; return { items: items.slice(0, limit), total: items.length, last: items[0] ?? null }; },
    addLog: async (id, { day = localDay(), kind = 'meet', note = '' }) => {
      const entry = `e${calls.length}`;
      write(id, items => [written(entry, day, note, kind), ...items]);
      return { ...change(id, { due: [] }), entry };
    },
    changeLog: async (id, entry, { day, kind, note }) => { write(id, items => items.map(item => item.id === entry ? { ...item, day, kind, text: note } : item)); return change(id, {}); },
    removeLog: async (id, entry) => { write(id, items => items.filter(item => item.id !== entry)); change(id, {}); return { ok: true }; },
    setNext: async (id, next) => change(id, { next: next && { reason: '', repeat: '', ...find(id).next, ...next }, due: [] }),
    due: async () => dueList(),
    skipDue: async ids => { for (const id of ids) change(id, { due: find(id).due.filter(({ what }) => what !== 'birthday') }); return dueList(); },
    setNotice: async values => { Object.assign(notice, values); return { ok: true }; },
  };
  for (const [name, answer] of Object.entries({ ...server, ...answers })) t.mock.method(contactsApi, name, async (...args) => { calls.push([name, ...args]); if (slow) await pause(slow); return answer(...args); });

  const page = h(ContactsPage);
  const routes = h(React.Fragment, null, h(Address), h(Routes, null, h(Route, { path: '/contacts', element: page }), h(Route, { path: '/contacts/:contactId', element: page }), h(Route, { path: '*', element: h('i') })));
  const view = byHand(mount)([BrowserRouter, ToastProvider, ConfirmProvider, AuthProvider, BoardStreamProvider].reduceRight((inner, Outer) => h(Outer, null, inner), routes));
  t.after(() => { byHand(view.unmount)(); stream.uninstall(); Object.assign(globalThis, before); dom.cleanup(); });
  return {
    calls, known,
    asked: name => calls.filter(([call]) => call === name).map(([, ...args]) => args),
    tell: (event, name = 'contact_update') => run(() => { stream.FakeEventSource.instances.at(-1).emit(name, { user_id: 'u1', ...(name === 'contact_update' ? { change: 'people', contact_id: '' } : {}), ...event }); }),
  };
}
