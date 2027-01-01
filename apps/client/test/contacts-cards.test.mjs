// The contacts page (docs/contacts.md): somebody from a business card, and the call AI makes for the owner.
import test from 'node:test';
import assert from 'node:assert/strict';
import { all, chooseFile, click, contactsPage, drawsPictures, pathIs, person, press, refused, shows, typeInto, until } from './helpers/contacts.mjs';
import { api } from '../src/api.ts';

const DOHYUN = { id: 'p1', name: '김도현', phone: '010-0000-1234', company: '가람상사', title: '부장' };
const clear = { unsure: false }, unclear = { unsure: true };
const CARD = {
  name: { value: '서하람', ...clear }, phones: [{ value: '010-0000-4821', type: 'mobile', ...clear }, { value: '02-0000-4800', type: 'work', ...unclear }],
  emails: [{ value: 'haram@example.com', type: 'work', ...unclear }], jobs: [{ company: '가온누리', title: '매니저', ...clear }], addresses: [{ value: '가온구 누리로 12', type: 'work', ...clear }], urls: [], left: 99,
};
const KNOWN = { ...CARD, name: { value: '김도현', ...clear }, phones: [{ value: '010-0000-1234', type: 'mobile', ...clear }], emails: [], addresses: [] };
const marks = () => all('.contact-check').length;
const value = label => document.querySelector(`.contact-form [aria-label="${label}"]:not(select)`).value;
/** To the picker, and both or one of the sides into it. */
async function choose(sides = 1) {
  await press('.contact-ways .contact-chip', 'Photo of a business card');
  for (let side = 1; side <= sides; side++) {
    await until('room for a side', () => all('.contact-scan-add').some(button => !button.disabled));
    chooseFile(document.querySelector('.contact-scan input[type="file"]'));
    await until(`side ${side}`, () => all('.contact-scan figure').length === side);
  }
}
const read = async () => { await press('.contact-scan-go button', 'Read the card'); await until('the form beside the card', () => all('.contact-beside').length === 1); };
const save = () => press('.contact-form-top button', 'Save');

test('a card fills in the form beside its picture; what was hard to read is marked until it is corrected', async t => {
  const { asked, known } = contactsPage(t, { at: '/contacts/new', answers: { readCard: async () => CARD } });
  const turns = drawsPictures(t);
  await choose(2);
  assert.equal(all('.contact-scan-add').length, 0, 'a card has two sides');
  assert.equal(all('.contact-form-top button', 'Save').length, 0, 'there is nothing to save yet');
  await press('button[aria-label="Turn Back side"]');
  await until('the turned picture', () => turns.at(-1) === Math.PI / 2);
  await until('the button', () => all('.contact-scan-go button', 'Read the card').some(button => !button.disabled));
  await read();

  const [[pictures]] = asked('readCard');
  assert.deepEqual(await Promise.all(pictures.map(picture => picture.text())), ['300x200', '200x300'], 'the back is sent as it was turned');
  assert.equal(document.querySelector('.contact-named input').value, '서하람');
  assert.deepEqual(all('.contact-form input[type="tel"]').map(input => input.value), ['010-0000-4821', '02-0000-4800']);
  assert.equal(value('Address'), '가온구 누리로 12', 'an address that was read is not hidden');
  assert.equal(all('.contact-form-photo').length, 0, 'the card is no picture of the person');
  assert.equal(marks(), 2);
  const [, phone] = all('.contact-form input[type="tel"]');
  assert.ok(document.getElementById(phone.getAttribute('aria-describedby')).textContent.includes('Compare this with the picture'));
  typeInto(phone, '02-0000-4801');
  await until('one mark less', () => marks() === 1);

  await press('.contact-view .contact-chip', 'Back side');
  assert.equal(document.querySelector('.contact-view img').alt, 'Back side');
  await press('.contact-view-pane button');
  assert.equal(all('.contact-view-pane[data-large]').length, 1);
  await save();
  await until('the person', () => shows('.contact-detail h2', '서하람'));
  const [[fields, kept, to]] = asked('addCard');
  assert.deepEqual(fields, {
    name: '서하람', phones: [{ value: '010-0000-4821', type: 'mobile' }, { value: '02-0000-4801', type: 'work' }], emails: [{ value: 'haram@example.com', type: 'work' }],
    addresses: [{ value: '가온구 누리로 12', type: 'work' }], jobs: [{ company: '가온누리', department: '', title: '매니저' }],
  });
  assert.deepEqual([kept.length, to, known.size], [2, undefined, 1]);
  assert.equal(asked('create').length, 0);
  assert.equal(all('.contact-kept img').length, 2, 'the card can be seen again');
});

test('a card of somebody who is here is theirs only when the owner says so', async t => {
  const { asked, known } = contactsPage(t, { at: '/contacts/new', people: [person(DOHYUN)], answers: { readCard: async () => KNOWN } });
  drawsPictures(t);
  await choose();
  await read();
  await save();
  await until('the question', () => shows('.contact-sheet', 'Is this card theirs?'));
  assert.ok(shows('.contact-sheet .contact-pair-one', '가람상사 · 부장 · 010-0000-1234'));
  await press('.contact-sheet-close');
  await until('the form again', () => all('.contact-sheet').length === 0);
  assert.equal(known.get('p1').records.length, 1, 'a question that was closed saves nothing');
  assert.equal(document.querySelector('.contact-named input').value, '김도현');

  await save();
  await press('.contact-sheet button', 'Yes, add it');
  await pathIs('/contacts/p1');
  await until('the person', () => shows('.contact-detail h2', '김도현') && all('.contact-kept').length === 1);
  assert.deepEqual(asked('addCard').map(([, , to]) => to), [undefined, undefined, 'p1']);
  assert.ok(shows('.awb-toasts', '김도현 was here already.'));
});

test('somebody else with the same name and number becomes a person of their own', async t => {
  const { asked, known } = contactsPage(t, { at: '/contacts/new', people: [person(DOHYUN)], answers: { readCard: async () => KNOWN } });
  drawsPictures(t);
  await choose();
  await read();
  await save();
  await press('.contact-sheet button', 'No, somebody else');
  await pathIs('/contacts/new1');
  assert.deepEqual([asked('addCard').at(-1)[2], known.size], ['new', 2]);
});

test('a card that cannot be read is typed in beside its picture, and nothing chosen is lost without a question', async t => {
  const reasons = ['contact_card_blank', 'contact_card_quota'];
  const { asked } = contactsPage(t, { at: '/contacts/new', answers: { readCard: async () => { throw refused(reasons.shift(), 422); } } });
  drawsPictures(t);
  await choose();
  await press('.contact-scan-go button', 'Read the card');
  await until('the reason', () => shows('.contact-scan [role="alert"]', 'There is nothing to read in this picture.'));
  await press('.contact-scan-go button', 'Read the card');
  await until('the next reason', () => shows('.contact-scan [role="alert"]', 'The OpenAI usage limit was reached'));
  await press('.contact-scan .contact-link', 'Type it in beside the picture');
  await until('the form beside the card', () => all('.contact-beside').length === 1);
  await save();
  assert.ok(shows('.contact-form [role="alert"]', 'Enter a name, number or mail address.'));
  await press('.contact-form-top button', 'Cancel');
  await press('.awb-dialog button', 'Keep editing');

  // Another picture, and back again: what was typed in stays.
  typeInto(document.querySelector('.contact-named input'), '서하람');
  await press('.contact-view .contact-link', 'Choose again');
  await press('.contact-scan button[aria-label="Remove Front side"]');
  assert.equal(all('.contact-scan figure').length, 0);
  await press('.contact-ways .contact-chip', 'Type it in');
  assert.equal(document.querySelector('.contact-named input').value, '서하람');
  await save();
  await until('the person', () => shows('.contact-detail h2', '서하람'));
  assert.deepEqual([asked('create').length, asked('addCard').length], [1, 0], 'without a picture there is no card');
});

for (const [who, needs, permissions, words, link] of [
  ['an administrator', 'key', ['admin.access'], 'Enter it in the voice settings', 1], ['anybody else', 'key', [], 'Ask an administrator to enter it', 0], ['somebody without the right', 'right', [], 'An administrator has to let you use voice first', 0],
]) test(`before a card can be read, ${who} is told what is missing`, async t => {
  contactsPage(t, { at: '/contacts/new', permissions, answers: { cardStatus: async () => ({ needs, left: 100, limit: 100 }) } });
  await press('.contact-ways .contact-chip', 'Photo of a business card');
  await until('what is missing', () => shows('.contact-callout', words));
  assert.equal(all('.contact-callout a[href="/admin/voice"]').length, link);
  assert.equal(all('.contact-scan').length, 0);
});

test('the pictures of a card can be deleted; the person and what was read stay', async t => {
  const one = person({ ...DOHYUN, sources: ['google', 'card'] });
  one.records[1].card = ['front', 'back'];
  const { asked } = contactsPage(t, { at: '/contacts/p1', people: [one] });
  await press('.contact-kept');
  await until('the card', () => shows('.contact-sheet', 'Delete the pictures'));
  assert.ok(document.querySelector('.contact-sheet img').src.endsWith('/front'));
  await press('.contact-sheet .contact-link', 'Delete the pictures');
  await press('.awb-dialog button', 'Cancel');
  assert.equal(asked('removeCard').length, 0);
  await press('.contact-sheet .contact-link', 'Delete the pictures');
  await press('.awb-dialog button', 'Delete');
  await until('the line is gone', () => all('.contact-kept').length === 0 && all('.contact-sheet').length === 0);
  assert.deepEqual(asked('removeCard'), [['p1', 'p1-r1']]);
  assert.ok(shows('.contact-source', 'Business card'));
});

/** AWB's phone line, and the calls that were made with it. */
function phoneLine(t, connected, calls = []) {
  const made = [];
  const answers = {
    voicePhoneOptions: async () => ({ enabled: connected, default_provider: 'none', monthly_call_limit: 100, providers: { openai: connected, gemini: false, elevenlabs: false } }),
    voicePhoneCalls: async () => ({ calls }), voicePhoneCall: async (_, id) => calls.find(call => call.id === id),
    startVoicePhoneCall: async (_, input) => { const call = { ...input, id: `call${made.length}`, status: 'dialing', outcome: 'unconfirmed', summary: null, created_at: '2027-01-02T03:00:00.000Z' }; made.push(input); calls.unshift(call); return call; },
  };
  for (const [name, answer] of Object.entries(answers)) t.mock.method(api, name, answer);
  return made;
}
const ACCOUNT = { permissions: ['voice.call'], account: 'a1' };

test('without a phone line the call of the AI stands in the menu and says what it needs', async t => {
  phoneLine(t, false);
  contactsPage(t, { at: '/contacts/p1', people: [person(DOHYUN)], ...ACCOUNT });
  await until('the person', () => all('.contact-actions a').length === 2);
  await press('.contact-head-tools .awb-session-menu-trigger');
  await press('.contact-menu-item', 'AI calls for you');
  await until('what it needs', () => shows('.contact-sheet .contact-callout', 'This needs a phone line first'));
  assert.ok(shows('.contact-sheet .contact-callout', 'Ask an administrator to connect it.'));
  assert.equal(all('.contact-sheet form, .contact-actions button').length, 0);
});

test('with a phone line it is a button of its own: a number of the person, what it is about, and the usual last step', async t => {
  const made = phoneLine(t, true, [{ id: 'old', provider: 'openai', destination: '+82200000000', objective: '다른 사람', conditions: '', status: 'ended', outcome: 'confirmed', summary: null, created_at: '2027-01-01T03:00:00.000Z' }]);
  const one = person(DOHYUN);
  one.view.phones.push({ value: '02-0000-5678', key: 'phone:0200005678', type: 'work', sources: ['google'] }, { value: '02-0000-5679', key: 'phone:0200005679', type: 'work_fax', sources: ['google'] });
  const { asked } = contactsPage(t, { at: '/contacts/p1', people: [one], ...ACCOUNT });
  await press('.contact-actions button', 'AI calls for you');
  await until('the window', () => shows('.contact-sheet h2', 'AI calls 김도현'));
  const number = document.querySelector('.contact-sheet select[aria-label="Destination number"]');
  assert.deepEqual([...number.options].map(option => option.text), ['Mobile · 010-0000-1234', 'Work phone · 02-0000-5678'], 'nobody answers a fax');
  assert.ok(!shows('.contact-sheet', '다른 사람'), 'calls to others are not listed here');
  const place = () => all('.contact-sheet button[type="submit"]')[0];
  assert.ok(place().disabled, 'AI does not call without a word of what it is about');
  typeInto(document.querySelector('.contact-sheet textarea[aria-label="Call objective"]'), '토요일 저녁 7시에 네 명 예약');
  await until('the button', () => !place().disabled);
  assert.equal(made.length, 0);
  click(place());
  await until('the call', () => shows('.contact-sheet li', '토요일 저녁 7시에 네 명 예약'));
  assert.deepEqual(made.map(({ request_id, ...call }) => call), [{ provider: 'openai', destination: '+821000001234', objective: '토요일 저녁 7시에 네 명 예약', conditions: '' }]);
  const before = asked('history').length;
  await press('.contact-sheet-close');
  await until('the history is read again', () => asked('history').length > before);
});

test('while a call goes on its line in the history is read again by itself', async t => {
  phoneLine(t, true);
  const wait = globalThis.setTimeout;
  globalThis.setTimeout = (work, ms, ...rest) => wait(work, ms === 10_000 ? 20 : ms, ...rest);
  t.after(() => { globalThis.setTimeout = wait; });
  let turn = 0;
  const call = (status, outcome) => ({ id: 'c1', from: 'ai', kind: 'call', day: '2027-01-02', at: '12:00', text: '예약', way: 'out', call: { status, outcome } });
  const { asked } = contactsPage(t, { at: '/contacts/p1', people: [person(DOHYUN)], ...ACCOUNT, answers: { history: async () => { const item = ++turn < 3 ? call('connected', 'unconfirmed') : call('ended', 'confirmed'); return { items: [item], total: 1, last: item }; } } });
  await until('how far it is', () => shows('.contact-pasts', 'Call by the AI · Connected · 예약'));
  await until('what came of it', () => shows('.contact-pasts', 'Call by the AI · Confirmed · 예약'));
  const read = asked('history').length;
  await new Promise(resolve => wait(resolve, 80));
  assert.equal(asked('history').length, read, 'a call that has ended is not asked for again');
});
