// Past contact, the next time and "People to think of" on the contacts page (docs/contacts.md): what is written down, answered and taken back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { all, contactsPage, pathIs, pause, person, press, refused, run, shows, typeInto, until, written } from './helpers/contacts.mjs';
import { addDays, nextMonth } from '../src/components/contacts/contactDays.ts';
import { localDay } from '../src/inventory/logic.ts';

const TODAY = localDay(), ago = days => addDays(TODAY, -days);
const DOHYUN = { id: 'p1', name: '김도현', phone: '010-0000-1234', company: 'Garam' }, SUA = { id: 'p2', name: '이수아', phone: '010-0000-2345' };
const card = '[aria-label="Past contact"]', line = `${card} .contact-pasts .contact-line`;
const field = selector => document.querySelector(`${card} form ${selector}`);
/** A date or a choice, as the browser reports it. */
const choose = (element, value) => run(() => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value);
  element.dispatchEvent(new window.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
});
const open = (t, options) => { const page = contactsPage(t, { at: '/contacts/p1', ...options }); return until('the history', () => page.asked('history').length > 0).then(() => page); };
const waiting = (what, on, reason = '') => ({ what, on, reason, repeat: '' });

test('the history shows the last few and then the rest; mail leads to the mail page', async t => {
  const past = { p1: [
    { id: 'm1', from: 'mail', kind: 'mail', way: 'in', day: ago(2), at: null, text: 'Estimate', company_id: null }, { id: 'c1', from: 'ai', kind: 'call', day: ago(3), at: null, text: 'Table for four.', call: { status: 'ended', outcome: 'confirmed' } },
    ...[4, 5, 6, 7, 8].map(days => written(`w${days}`, ago(days), `note ${days}`)),
  ] };
  const { asked } = await open(t, { people: [person(DOHYUN)], past });
  await until('five lines', () => all(line).length === 5);
  assert.ok(shows(`${card} h3`, '2 days ago'));
  const [mail, call, meeting] = all(line);
  assert.equal(mail.getAttribute('href'), '/business/mail?message=m1');
  assert.deepEqual([call.tagName, call.querySelector('.contact-past').textContent], ['DIV', 'Call by the AI · Confirmed · Table for four.'], 'what AWB knows by itself cannot be edited');
  assert.equal(meeting.tagName, 'BUTTON');
  await press(`${card} .contact-pasts-more`, '2 more');
  await until('all lines', () => all(line).length === 7);
  assert.equal(shows(`${card} button`, 'more'), false);
  assert.deepEqual(asked('history'), [['p1', 5], ['p1', 55]]);
});

test('a meeting is written down, corrected and deleted in its place', async t => {
  const { asked } = await open(t, { people: [person(DOHYUN)] });
  await until('nothing', () => shows(card, 'Nothing yet.'));
  await press(`${card} button`, 'Note a meeting');
  assert.deepEqual([field('input[type="date"]').value, field('input[type="date"]').max, field('select').value], [TODAY, TODAY, 'meet']);
  assert.equal(document.activeElement === field('textarea'), true, 'the note is written at once');
  typeInto(field('textarea'), ' Lunch. New prices in March. ');
  await press(`${card} form button[type="submit"]`);
  await until('the line', () => all(line).length === 1);
  assert.deepEqual(asked('addLog'), [['p1', { day: TODAY, kind: 'meet', note: 'Lunch. New prices in March.' }]]);
  assert.equal(all(`${card} form`).length, 0);

  await press(line, 'Lunch.');
  choose(field('input[type="date"]'), ago(1));
  choose(field('select'), 'call');
  await press(`${card} form button[type="submit"]`);
  await until('the corrected line', () => shows(line, 'Phone call · Lunch. New prices in March.'));
  assert.ok(shows(`${card} h3`, 'yesterday'));
  const [[, entry, log]] = asked('changeLog');
  assert.deepEqual(log, { day: ago(1), kind: 'call', note: 'Lunch. New prices in March.' });

  await press(line, 'Lunch.');
  await press(`${card} form button`, 'Delete');
  await press('.awb-dialog button', 'Delete');
  await until('nothing again', () => shows(card, 'Nothing yet.'));
  assert.deepEqual(asked('removeLog'), [['p1', entry]]);
});

test('what cannot be saved stays in the form and says why', async t => {
  await open(t, { people: [person(DOHYUN)], answers: { addLog: async () => { throw refused('contact_future_day'); } } });
  await press(`${card} button`, 'Note a meeting');
  typeInto(field('textarea'), 'Lunch');
  await press(`${card} form button[type="submit"]`);
  await until('the problem', () => all(`${card} [role="alert"]`).length === 1);
  assert.equal(field('textarea').value, 'Lunch');
  await press(`${card} form button`, 'Cancel');
  assert.equal(all(`${card} form`).length, 0);
});

test('the next time has a day, a reason and how often; it is changed and taken away', async t => {
  const { asked, known } = await open(t, { people: [person(DOHYUN)] });
  await press(`${card} button`, 'Plan the next time');
  assert.equal(all(`${card} .contact-chip[aria-pressed="true"]`, 'Next week').length, 1);
  await press(`${card} .contact-chip`, 'Tomorrow');
  choose(field('select'), 'month');
  typeInto(field('input:not([type])'), 'Estimate');
  await press(`${card} form button[type="submit"]`);
  await until('the day', () => shows(`${card} .contact-next`, 'Estimate · Every month'));
  assert.equal(shows(`${card} .contact-links`, 'Plan the next time'), false, 'one at a time');

  await press(`${card} .contact-next button`, 'Change');
  assert.deepEqual([field('input[type="date"]').value, field('select').value, field('input:not([type])').value], [addDays(TODAY, 1), 'month', 'Estimate']);
  await press(`${card} .contact-chip`, 'In a month');
  await press(`${card} form button[type="submit"]`);
  await until('the other day', () => known.get('p1').next.on === nextMonth(TODAY));

  await press(`${card} .contact-next button`, 'Change');
  await press(`${card} form button`, 'Delete');
  await until('no day', () => all(`${card} .contact-next`).length === 0);
  assert.deepEqual(asked('setNext'), [['p1', { on: addDays(TODAY, 1), reason: 'Estimate', repeat: 'month' }], ['p1', { on: nextMonth(TODAY), reason: 'Estimate', repeat: 'month' }], ['p1', null]]);
});

test('a day that waits stands over the person until it is answered, and the answer can be taken back', async t => {
  const { asked, known } = await open(t, { people: [person({ ...DOHYUN, next: { on: ago(3), reason: 'Estimate', repeat: '' }, due: [waiting('date', ago(3), 'Estimate')] })] });
  await until('the day', () => shows('.contact-due', 'Day to get in touch · 3 days ago · Estimate'));
  await press('.contact-due button', 'Got in touch');
  await until('no day', () => all('.contact-due').length === 0);
  assert.deepEqual(asked('addLog'), [['p1', { kind: 'contact', note: 'Estimate' }]], 'the day is the server\'s');
  await until('the line', () => shows(line, 'In touch · Estimate'));
  await press('.awb-toasts [role="button"]', 'Tap here to undo.');
  await until('no line', () => all(line).length === 0);
  const [[id, , undo]] = asked('removeLog');
  assert.deepEqual([id, undo], ['p1', true]);
  assert.equal(known.get('p1').due.length, 0);
});

test('a day is put off with one press, a birthday is skipped', async t => {
  const { asked } = await open(t, { people: [person({ ...DOHYUN, next: { on: TODAY, reason: 'Estimate', repeat: 'month' }, due: [waiting('date', TODAY, 'Estimate')] }), person({ ...SUA, due: [waiting('birthday', ago(1))] })] });
  await press('.contact-due button', 'Put off');
  await press('.contact-due .contact-chip', 'Next week');
  await until('no day', () => all('.contact-due').length === 0);
  assert.deepEqual(asked('setNext'), [['p1', { on: addDays(TODAY, 7) }]], 'the reason and how often stay as they are');
  await press('.contact-row > a', '이수아');
  await until('the birthday', () => shows('.contact-due', 'Birthday · yesterday'));
  await press('.contact-due button', 'Skip');
  await until('no birthday', () => all('.contact-due').length === 0);
  assert.deepEqual(asked('skipDue'), [[['p2']]]);
});

test('over the list one note has its button, two share a line', async t => {
  let pairs = 0;
  const due = [waiting('birthday', TODAY)];
  const { tell } = contactsPage(t, { people: [person({ ...DOHYUN, due }), person({ ...SUA, due })], answers: { suggestions: async () => ({ total: pairs, pairs: [] }) } });
  await until('the note', () => shows('.contact-banner', 'People to think of · 2'));
  assert.deepEqual([all('.contact-banner').length, all('.contact-notes').length, all('.contact-banner button').length], [1, 0, 1]);
  pairs = 6;
  tell({});
  await until('both', () => all('.contact-notes > button').length === 2);
  assert.deepEqual(all('.contact-notes > button').map(note => note.textContent), ['People to think of · 2', 'Same person? · 6']);
  await press('.contact-notes > button', 'People to think of');
  await until('the window', () => shows('.contact-sheet h2', 'People to think of'));
});

test('the notice of the day leads to everybody who waits; birthdays are skipped together, and a name opens', async t => {
  const soon = [{ id: 'p1', name: '김도현', company: 'Garam', title: '', photo: null, what: 'date', on: addDays(TODAY, 7), reason: 'Estimate', repeat: 'month' }];
  const people = [person({ ...DOHYUN, due: [waiting('birthday', TODAY)] }), person({ ...SUA, due: [waiting('birthday', ago(1))] }), person({ id: 'p3', name: '정우진', due: [waiting('date', ago(4), 'Camera')] })];
  const { asked } = contactsPage(t, { at: '/contacts?due=1', people, soon });
  await until('the window', () => all('.contact-waiting > li').length === 3);
  assert.equal(window.location.search, '', 'the address does not open it again');
  assert.ok(shows('[aria-label="The next 30 days"] .contact-line', '김도현 · Estimate · Every month'));
  await press('.contact-sheet button', 'Skip all 2 birthdays');
  await until('one left', () => all('.contact-waiting > li').length === 1);
  assert.deepEqual(asked('skipDue'), [[['p1', 'p2']]]);
  await until('the note says one', () => shows('.contact-banner', 'People to think of · 1'));
  await press('.contact-waiting .contact-waiting-who', '정우진');
  await pathIs('/contacts/p3');
  await until('the card', () => shows('.contact-detail h2', '정우진'));
  assert.equal(all('.contact-sheet').length, 0);
});

test('the hour of the notice is sent once it is typed, with the zone of this browser', async t => {
  const { asked } = contactsPage(t, { at: '/contacts?due=1', people: [person(DOHYUN)] });
  await until('the window', () => shows('.contact-sheet', 'Nobody is waiting.'));
  const time = () => document.querySelector('.contact-setting input[type="time"]');
  for (const typed of ['01:00', '18:00', '18:30']) choose(time(), typed);
  assert.equal(asked('setNotice').length, 0, 'not for every digit');
  await until('the hour', () => asked('setNotice').length === 1);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.deepEqual(asked('setNotice'), [[{ time: '18:30', zone }]]);
  await until('the saved hour', () => time().value === '18:30');
  const [birthdays] = all('.contact-setting select');
  choose(birthdays, 'none');
  await until('no days in advance', () => all('.contact-setting select').length === 1);
  assert.deepEqual(asked('setNotice').at(-1), [{ birthdays: 'none' }]);
});

test('a page that stays open learns of the day from its notice, and reads a history again that changed elsewhere', async t => {
  const { asked, known, tell } = await open(t, { people: [person(DOHYUN), person(SUA)] });
  await until('nobody', () => asked('due').length === 1);
  known.set('p2', { ...known.get('p2'), due: [waiting('birthday', TODAY)] });
  tell({ id: 'a1', kind: 'session_turn_finished', text: '', target: { type: 'session' } }, 'voice_announcement');
  await pause(60);
  assert.equal(asked('due').length, 1, 'other announcements are not about people');
  tell({ id: 'a2', kind: 'contact_day', text: '', target: { type: 'contacts' } }, 'voice_announcement');
  await until('the note', () => shows('.contact-banner', 'People to think of · 1'));
  const before = asked('history').length;
  tell({ change: 'history', contact_id: 'p1' });
  await until('the history again', () => asked('history').length > before);
  assert.equal(asked('search').length, 1, 'the list is the same');
});

test('in the trash a history can be read, and is not written', async t => {
  await open(t, { people: [person({ ...DOHYUN, state: 'trash' })], past: { p1: [written('w1', ago(3), 'Lunch')] } });
  await until('the line', () => all(line).length === 1);
  assert.equal(all(`${card} button`).length, 0);
});
