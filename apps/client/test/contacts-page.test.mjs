// The contacts page (docs/contacts.md): what opening, leaving, deleting, saving and "is this the same person?" do.
import test from 'node:test';
import assert from 'node:assert/strict';
import { all, contactsPage, keydown, pathIs, pause, person, press, refused, run, shows, typeInto, until } from './helpers/contacts.mjs';
import { contactsApi } from '../src/components/contacts/contactsApi.ts';

const DOHYUN = { id: 'p1', name: '김도현', phone: '010-0000-1234', company: 'Garam' }, SUA = { id: 'p2', name: '이수아', phone: '010-0000-2345' };
const both = () => [person(DOHYUN), person(SUA)];
const goBack = async to => { window.history.back(); await pathIs(to); };
const openMenu = item => press('.contact-head-tools .awb-session-menu-trigger').then(() => press('.contact-menu-item', item));

test('people are opened one after the other on a single step of the history', async t => {
  contactsPage(t, { people: both() });
  await until('the list', () => all('.contact-row').length === 2);
  const steps = window.history.length;
  await press('.contact-row > a', '김도현');
  await until('the card', () => shows('.contact-detail h2', '김도현'));
  assert.equal(all('.contact-actions a')[0].getAttribute('href'), 'tel:01000001234');
  await press('.contact-row > a', '이수아');
  await until('the other card', () => shows('.contact-detail h2', '이수아'));
  assert.deepEqual([window.location.pathname, window.history.length], ['/contacts/p2', steps + 1]);
  await goBack('/contacts');
  assert.equal(all('.contact-detail').length, 0);
});

test('who was deleted can be brought back at once, and is not asked for again when the server tells of it', async t => {
  const { asked, known, tell } = contactsPage(t, { people: both(), answers: { trash: async id => {
    known.set(id, { ...known.get(id), state: 'trash', trash_reason: 'owner' });
    tell({ contact_id: id }); // It overtakes the answer.
    await pause(20);
    return { ok: true };
  } } });
  await press('.contact-row > a', '김도현');
  await openMenu('Move to the trash');
  await pathIs('/contacts');
  await pause(450);
  assert.equal(asked('get').length, 1);
  await until('the list without them', () => all('.contact-row').length === 1);
  await press('.awb-toasts [role="button"]', '김도현 is in the trash.');
  await until('both again', () => all('.contact-row').length === 2);
  assert.equal(known.get('p1').state, 'active');
});

test('somebody opened again from the trash is shown as deleted, and comes back or goes for good', async t => {
  const { asked } = contactsPage(t, { people: both(), slow: 5 });
  await press('.contact-row > a', '김도현');
  await openMenu('Move to the trash');
  await pathIs('/contacts');
  await press('.awb-page-menu .awb-session-menu-trigger');
  await press('.awb-page-menu button', 'Trash (1)');
  await press('.contact-row > a', '김도현');
  assert.equal(all('.contact-detail').length, 0, 'not as they were before, until the answer is here');
  await until('the note', () => shows('.contact-detail [role="note"]', 'In the trash.'));
  assert.equal(shows('.contact-detail button', 'Edit'), false, 'nothing to change in the trash');
  await press('.contact-detail button', 'Put back');
  await until('no note', () => !shows('.contact-detail [role="note"]', 'In the trash.'));
  assert.deepEqual(asked('restore'), [['p1']]);
  await until('the trash without them', () => shows('.contact-list', 'The trash is empty.'));

  await openMenu('Move to the trash');
  await pathIs('/contacts');
  await press('.contact-row > a', '김도현');
  await press('.contact-detail button', 'Delete for good');
  await press('.awb-dialog button', 'Delete');
  await until('the empty trash', () => shows('.contact-list', 'The trash is empty.'));
  assert.deepEqual(asked('purge'), [['p1']]);
});

test('an answer that comes late changes the list, and not who was opened meanwhile', async t => {
  let answer;
  const late = work => async (...args) => { await new Promise(resolve => { answer = resolve; }); return work(...args); };
  const { known } = contactsPage(t, { people: both(), answers: {
    update: late(async (id, values) => { known.set(id, { ...known.get(id), ...values, revision: 2 }); return known.get(id); }),
    trash: late(async id => { known.set(id, { ...known.get(id), state: 'trash', trash_reason: 'owner' }); return { ok: true }; }),
  } });
  await press('.contact-row > a', '김도현');
  await press('.contact-title .contact-star');
  await press('.contact-row > a', '이수아');
  await until('the other card', () => shows('.contact-detail h2', '이수아'));
  answer();
  await until('the star', () => known.get('p1').favorite);
  await pause(80);
  assert.ok(shows('.contact-detail h2', '이수아'));
  assert.equal(window.location.pathname, '/contacts/p2');

  await press('.contact-row > a', '김도현');
  await until('the first card', () => shows('.contact-detail h2', '김도현'));
  await openMenu('Move to the trash');
  await press('.contact-row > a', '이수아');
  await until('the other card', () => shows('.contact-detail h2', '이수아'));
  answer();
  await until('the list without them', () => all('.contact-row').length === 1);
  assert.ok(shows('.contact-detail h2', '이수아'));
  assert.equal(window.location.pathname, '/contacts/p2');
});

test('a form left while it is being saved does not come back', async t => {
  let answer;
  const { asked, known } = contactsPage(t, { people: both(), answers: { create: async fields => {
    await new Promise(resolve => { answer = resolve; });
    known.set('p3', person({ id: 'p3', name: fields.name, sources: ['manual'] }));
    return { ...known.get('p3'), existed: false };
  } } });
  await press('.contact-wide', 'New contact');
  typeInto(document.querySelector('.contact-field input'), '윤새봄');
  await press('.contact-form button[type="submit"]');
  await goBack('/contacts');
  await until('the question', () => all('.awb-dialog').length === 1);
  answer();
  await until('the list with them', () => all('.contact-row').length === 3);
  await press('.awb-dialog button', 'Keep editing');
  await pause(50);
  assert.equal(all('.contact-form').length, 0);
  assert.equal(window.location.pathname, '/contacts');
  assert.equal(asked('create').length, 1);
});

test('an empty form says what is missing; a changed one asks before it closes', async t => {
  const { asked } = contactsPage(t, { people: both() });
  await press('.contact-wide', 'New contact');
  await until('the form', () => all('.contact-form').length === 1);
  await press('.contact-form button[type="submit"]');
  assert.ok(shows('.contact-form [role="alert"]', 'Enter a name, number or mail address.'));
  assert.equal(asked('create').length, 0);

  typeInto(document.querySelector('.contact-field input'), '윤새봄');
  await press('.contact-form-top button', 'Cancel');
  await press('.awb-dialog button', 'Keep editing');
  assert.equal(document.querySelector('.contact-field input').value, '윤새봄');
  // The back button of a phone asks the same. The address has changed by then, and comes back with the form.
  window.history.back();
  await press('.awb-dialog button', 'Keep editing');
  await pathIs('/contacts/new');
  assert.equal(document.querySelector('.contact-field input').value, '윤새봄');
  await press('.contact-form button[type="submit"]');
  await pathIs('/contacts/new2');
  await until('the card', () => shows('.contact-detail h2', '윤새봄'));
  assert.deepEqual(asked('create'), [[{ name: '윤새봄' }]]);
  await goBack('/contacts');
});

test('a picture that fails leaves one person behind, not two', async t => {
  let fails = true;
  const { asked, known } = contactsPage(t, { at: '/contacts/new', answers: { setPhoto: async id => { if (fails) { fails = false; throw new TypeError('Failed to fetch'); } return known.get(id); } } });
  const old = globalThis.Image;
  globalThis.Image = class { naturalWidth = 10; naturalHeight = 20; async decode() {} };
  Object.assign(URL, { createObjectURL: () => 'blob:picture', revokeObjectURL() {} });
  Object.assign(window.HTMLCanvasElement.prototype, { getContext: () => ({ fillRect() {}, drawImage() {} }), toBlob(done) { done(new Blob(['x'], { type: 'image/jpeg' })); } });
  t.after(() => { globalThis.Image = old; });

  typeInto(document.querySelector('.contact-field input'), '윤새봄');
  const file = document.querySelector('.contact-form input[type="file"]');
  Object.defineProperty(file, 'files', { value: [new Blob(['x'])] });
  run(() => file.dispatchEvent(new window.Event('change', { bubbles: true })));
  await until('the picture', () => all('.contact-form-photo img').length === 1);
  await press('.contact-form button[type="submit"]');
  await until('the problem', () => shows('.contact-form [role="alert"]', 'No connection to AWB.'));
  await press('.contact-form button[type="submit"]');
  await until('the card', () => shows('.contact-detail h2', '윤새봄'));
  assert.equal(asked('create').length, 1);
  assert.equal(known.size, 1);
  assert.deepEqual(asked('setPhoto').map(([id]) => id), ['new0', 'new0']);
});

test('an edit over a change from elsewhere asks once more and then adds to it', async t => {
  let first = true;
  const { asked, known } = contactsPage(t, { people: both(), answers: { update: async (id, changes) => {
    if (first) { first = false; known.set(id, { ...known.get(id), revision: 7 }); throw refused('contact_changed', 409); }
    known.set(id, { ...known.get(id), name: changes.name });
    return known.get(id);
  } } });
  await press('.contact-row > a', '김도현');
  await press('.contact-head-tools button', 'Edit');
  typeInto(document.querySelector('.contact-field input'), '김도현 부장');
  await press('.contact-form button[type="submit"]');
  await until('the question', () => shows('.contact-form [role="alert"]', 'This contact was changed meanwhile.'));
  await press('.contact-form button[type="submit"]');
  await until('the card', () => shows('.contact-detail h2', '김도현 부장'));
  assert.deepEqual(asked('update'), [['p1', { name: '김도현 부장', revision: 1 }], ['p1', { name: '김도현 부장', revision: 7 }]]);
  assert.equal(window.location.pathname, '/contacts/p1');
});

test('an address from before people were merged leads to who they are now', async t => {
  contactsPage(t, { at: '/contacts/old', people: both(), answers: { get: async () => person(DOHYUN) } });
  await until('the card', () => shows('.contact-detail h2', '김도현'));
  await pathIs('/contacts/p1');
});

test('a memo half written when somebody else is opened is kept', async t => {
  const { asked, known } = contactsPage(t, { people: both() });
  await press('.contact-row > a', '김도현');
  await press('.contact-card-top button', 'Write a memo');
  typeInto(document.querySelector('.contact-memo-edit textarea'), 'no coffee');
  await press('.contact-row > a', '이수아');
  await until('the memo', () => known.get('p1').memo === 'no coffee');
  assert.deepEqual(asked('update'), [['p1', { memo: 'no coffee', revision: 1 }]]);
});

test('the search goes to the server a moment after the last letter, and its first answer opens with Enter', async t => {
  const { asked } = contactsPage(t, { people: both() });
  await until('the list', () => all('.contact-row').length === 2);
  const field = document.querySelector('.contact-find input');
  typeInto(field, '이');
  typeInto(field, '이수');
  await until('one row', () => all('.contact-row').length === 1);
  assert.deepEqual(asked('search').map(([query]) => query.q), ['', '이수']);
  keydown('Enter', { target: field });
  await pathIs('/contacts/p2');
});

test('"is this the same person?" goes from pair to pair: later, different, one contact', async t => {
  const pair = (a, b) => ({ people: [person({ id: a, name: a, phone: '010-0000-1111', sources: ['google'] }), person({ id: b, name: b, phone: '010-0000-1111', email: `${b}@example.com`, sources: ['remember'] })], reason: 'phone' });
  const open = [pair('a1', 'a2'), pair('b1', 'b2'), pair('c1', 'c2')];
  const answers = {
    suggestions: async (offset = 0) => ({ total: open.length, pairs: open.slice(offset) }),
    separate: async ids => { open.splice(open.findIndex(({ people }) => people[0].id === ids[0]), 1); return { ok: true }; },
    merge: async ids => { open.splice(open.findIndex(({ people }) => people[0].id === ids[0]), 1); return { person: person({ id: ids[0], name: 'c2' }), joined_records: ['c2-r0'] }; },
    split: async () => ({}),
  };
  const { asked } = contactsPage(t, { people: both(), answers });
  await press('.contact-banner button', 'Have a look');
  const at = place => until(`pair ${place}`, () => shows('.contact-sheet-note', place));
  await at('1 / 3');
  await press('.contact-sheet button', 'Ask me later');
  await at('2 / 3');
  assert.ok(shows('.contact-pair', 'b1'));
  await press('.contact-sheet-bar button', 'Different people');
  await at('3 / 3');
  assert.deepEqual(asked('separate'), [[['b1', 'b2']]]);
  await press('.contact-choices label', 'c2');
  await press('.contact-choices label', 'c2@example.com');
  await press('.contact-sheet-bar button', 'Merge');
  await until('the end', () => shows('.contact-sheet', '1 are left for later.'));
  assert.deepEqual(asked('merge'), [[['c1', 'c2'], 'c2', ['email:c2@example.com']]]);
  await press('.awb-toasts [role="button"]', 'c2 is one contact now.');
  assert.deepEqual(asked('split'), [['c1', ['c2-r0']]], 'the toast takes them apart again');
});

test('search words, names and file names stand in no address', async t => {
  const before = { fetch: globalThis.fetch, localStorage: globalThis.localStorage };
  const sent = [];
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.fetch = async (url, init = {}) => { sent.push([decodeURIComponent(String(url)), init.body]); return { ok: true, status: 200, json: async () => ({}), blob: async () => new Blob([]) }; };
  t.after(() => Object.assign(globalThis, before));
  await contactsApi.search({ q: '김도현 010-0000-1234' });
  await contactsApi.brief('김도현');
  await contactsApi.create({ name: '김도현' });
  await contactsApi.merge(['a', 'b'], '김도현', ['phone:01000001234']);
  await contactsApi.preview(new File(['x'], '김도현.vcf'), 'phone', new Map([[3, 'note']]));
  await contactsApi.backup('xlsx', 'ko');
  assert.equal(sent.length, 6);
  for (const [url] of sent) assert.doesNotMatch(url, /김도현|0000/);
  assert.match(sent[0][1], /김도현/);
  assert.equal(sent[4][0], '/api/contacts/import/preview?source=phone&map=3:note');
});
