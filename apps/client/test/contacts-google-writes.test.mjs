// "Save my changes to Google too" (docs/contacts.md): the switch of a Google account, everything that would change, and the way back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { all, contactsPage, press, refused, run, shows, typeInto, until } from './helpers/contacts.mjs';

const no = { people: 0, latest: null };
const sources = (write = {}, fields = {}) => ({
  google_ready: true, phones: [], files: { phone: no, remember: no, file: no }, remember_cards: 0, remember_by_google: 0, agent_access: 'all',
  google: [{
    id: 'g1', provider: 'google', label: 'me@example.com', status: 'connected', last_error: '', synced_at: new Date(Date.now() - 600_000).toISOString(), last_result: null, busy: false, device_id: '', people: 312, ...fields,
    write: { mode: '', allowed: true, error: '', left: 0, busy: false, written: 0, ...write },
  }],
});
const who = (id, name, company = '') => ({ id, name, company, photo: null });
const step = (field, from, to) => ({ field, from: from && { value: from, type: 'mobile' }, to: to && { value: to, type: 'mobile' } });
const DOHYUN = { ...who('p1', '김도현', 'Garam'), out: false, steps: [step('phone', '010-0000-1234', '010-0000-9999'), step('email', 'old@example.com', null), { field: 'job', from: { value: 'Garam', title: 'Clerk' }, to: { value: 'Garam', department: 'Sales', title: 'Manager' } }] };
const SUA = { ...who('p2', '이수아'), out: false, steps: [step('name', '이수아', '이수아 님')] };
const SAEBOM = { ...who('p3', '윤새봄', 'Pureun'), out: false, steps: [step('name', null, '윤새봄'), step('phone', null, '010-0000-4401')] };
const review = fields => ({ busy: false, revision: 7, changes: [DOHYUN, SUA], added: [SAEBOM], others: [{ ...who('p4', '박지훈', 'Namu'), sources: ['phone'] }], undecided: 0, ...fields });

const toggle = () => document.querySelector('.contact-switch');
const pick = name => all('.contact-pick', name)[0].querySelector('input');
const tick = name => run(() => pick(name).click());
const sheets = () => all('.contact-sheet').map(sheet => sheet.querySelector('h2').textContent);
const words = element => [...element.querySelectorAll('.contact-step')].map(line => [...line.children].map(part => part.textContent).join(': '));

/** The window "Import and connect". `state` is what the server says; change it and the next answer differs. */
async function openWindow(t, state, answers = {}) {
  const page = contactsPage(t, { answers: { sources: async () => state.now, ...answers } });
  await press('.contact-wide', 'Import and connect');
  await until('the switch', () => !!toggle());
  return page;
}

test('before AWB may write there, the switch asks for the permission of that account', async t => {
  const { asked } = await openWindow(t, { now: sources({ allowed: false }) }, { startGoogle: async () => ({ url: `${window.location.href}#google` }) });
  assert.deepEqual([toggle().checked, all('.contact-write-state').length, shows('.contact-write', 'Google asks once more')], [false, 0, false]);
  run(() => toggle().click());
  assert.equal(shows('.contact-write .contact-callout', 'Google asks once more whether AWB may change your contacts.'), true);
  assert.equal(toggle().checked, false, 'nothing is on yet');
  await press('.contact-write .contact-callout button', 'Cancel');
  assert.equal(all('.contact-write .contact-callout').length, 0);
  run(() => toggle().click());
  await press('.contact-write .contact-callout button', 'Allow at Google');
  await until('the way out', () => window.location.hash === '#google');
  assert.deepEqual(asked('startGoogle'), [['en', 'g1']]);
});

test('back from Google, everything that would change is shown, and only what stays ticked is saved', async t => {
  const state = { now: sources({ mode: 'review' }) }, answer = { now: { ...review(), busy: true, changes: [], added: [], others: [] } };
  const { asked, tell } = contactsPage(t, { at: '/contacts?connect=review', answers: {
    sources: async () => state.now, reviewWrites: async () => answer.now, writeFrom: async () => state.now = sources({ mode: 'on', busy: true, left: 3 }),
  } });
  await until('the window', () => shows('.contact-sheet', 'Reading what Google has now…'));
  assert.equal(all('.contact-sheet-bar button', 'Turn on')[0].disabled, true);
  answer.now = review({ undecided: 2 });
  tell({ change: 'connections' });
  await until('the people', () => all('.contact-pick').length === 3);
  assert.deepEqual(words(all('.contact-pick', '김도현')[0]), ['Phone number: 010-0000-1234 → 010-0000-9999', 'Mail address: old@example.comis removed', 'Company: Garam · Clerk → Garam · Sales · Manager']);
  assert.deepEqual([...all('.contact-pick', '김도현')[0].querySelectorAll('del, ins')].map(({ tagName, textContent }) => [tagName, textContent]).slice(0, 2), [['DEL', '010-0000-1234'], ['INS', '010-0000-9999']]);
  assert.deepEqual(words(all('.contact-pick', '윤새봄')[0]), ['Full name: 윤새봄', 'Phone number: 010-0000-4401']);
  assert.ok(shows('.contact-callout', '2 new people may be here already'));
  assert.ok(shows('.contact-sheet-bar button', 'Save 3 people to Google'));

  tick('이수아');
  assert.equal(shows('.contact-pick', '박지훈'), false, 'people of other sources wait behind their number');
  run(() => document.querySelector('.contact-sheet details summary').click());
  await until('the others', () => shows('.contact-pick', '박지훈'));
  assert.equal(pick('박지훈').checked, false, 'nobody goes to Google unasked');
  tick('박지훈');
  await press('.contact-sheet-bar button', 'Save 3 people to Google');
  await until('the end of the window', () => sheets().length === 1);
  assert.deepEqual(asked('writeFrom'), [['g1', 7, ['p2'], ['p4']]]);
  assert.deepEqual([toggle().checked, document.querySelector('.contact-write-state').textContent], [true, 'Saving to Google · 3 people left']);
  assert.equal(asked('stopWrites').length, 0);
});

test('the type of a number is said where only that changes, and a left out person is not ticked', async t => {
  const only = { ...who('p5', '정민'), out: true, steps: [{ field: 'phone', from: { value: '010-0000-5555', type: 'mobile' }, to: { value: '010-0000-5555', type: 'work' } }, { field: 'phone', from: null, to: { value: '010-0000-6666', type: 'other', label: '가게' } }, { field: 'birthday', from: null, to: { value: '1990-01-02' } }] };
  const { asked } = await openWindow(t, { now: sources() }, { reviewWrites: async () => review({ changes: [only], added: [], others: [] }), writeFrom: async () => sources({ mode: 'on' }) });
  run(() => toggle().click());
  await until('the person', () => shows('.contact-pick', '정민'));
  assert.deepEqual(words(all('.contact-pick', '정민')[0]), ['Phone number: 010-0000-5555 (Mobile) → 010-0000-5555 (Work phone)', ': 010-0000-6666', 'Birthday: January 2, 1990']);
  assert.equal(pick('정민').checked, false);
  tick('정민');
  await press('.contact-sheet-bar button', 'Save 1 people to Google');
  await until('the answer', () => sheets().length === 1);
  assert.deepEqual(asked('writeFrom'), [['g1', 7, [], ['p5']]], 'who was left out is taken in again');
});

test('with nothing to change the switch is only turned on, and "Not now" leaves it off', async t => {
  const state = { now: sources({ mode: 'review' }) };
  const { asked } = await openWindow(t, state, { reviewWrites: async () => review({ changes: [], added: [], others: [] }), stopWrites: async () => state.now = sources() });
  await press('.contact-write .contact-callout button', 'See what would change');
  await until('the words', () => shows('.contact-sheet .contact-lead', 'Nothing changes now.'));
  assert.ok(shows('.contact-sheet-bar button', 'Turn on'));
  await press('.contact-sheet-bar button', 'Not now');
  await until('the line of the account', () => all('.contact-write .contact-callout').length === 0);
  assert.deepEqual([sheets(), asked('stopWrites'), asked('writeFrom'), toggle().checked], [['Import and connect'], [['g1']], [], false]);
});

test('when somebody changed meanwhile the list is read again, and what was ticked stays', async t => {
  let revision = 7;
  const { asked } = await openWindow(t, { now: sources() }, {
    reviewWrites: async () => review({ revision }), writeFrom: async (_id, seen) => { if (seen === 7) { revision = 8; throw refused('contact_review_changed', 409); } return sources({ mode: 'on', written: 2 }); },
  });
  run(() => toggle().click());
  await until('the people', () => all('.contact-pick').length === 3);
  tick('이수아');
  await press('.contact-sheet-bar button', 'Save 2 people to Google');
  await until('why not', () => shows('.contact-sheet [role="alert"]', 'Your contacts changed meanwhile.'));
  assert.equal(pick('이수아').checked, false);
  await press('.contact-sheet-bar button', 'Save 2 people to Google');
  await until('the end', () => sheets().length === 1);
  assert.deepEqual(asked('writeFrom').map(([, seen, leave]) => [seen, leave]), [[7, ['p2']], [8, ['p2']]]);
});

test('among many others a name is typed, and "Tick all" means those who are shown', async t => {
  const others = Array.from({ length: 30 }, (_, at) => ({ ...who(`o${at}`, `Worker ${at}`, at % 2 ? 'Garam' : 'Namu'), sources: ['phone', 'remember'] }));
  const { asked } = await openWindow(t, { now: sources() }, { reviewWrites: async () => review({ changes: [], added: [], others }), writeFrom: async () => sources({ mode: 'on' }) });
  run(() => toggle().click());
  await until('their number', () => shows('.contact-sheet summary', 'Others who are not at Google: 30'));
  run(() => document.querySelector('.contact-sheet details summary').click());
  await until('all of them', () => all('.contact-pick').length === 30);
  typeInto(document.querySelector('.contact-sheet input[type="search"]'), 'garam 2');
  assert.deepEqual(all('.contact-pick-text').map(text => text.textContent), ['Worker 21Garam', 'Worker 23Garam', 'Worker 25Garam', 'Worker 27Garam', 'Worker 29Garam']);
  await press('.contact-pick-all button', 'Tick all');
  assert.ok(shows('.contact-pick-all button', 'Untick all'));
  tick('Worker 29');
  typeInto(document.querySelector('.contact-sheet input[type="search"]'), 'nobody');
  assert.ok(shows('.contact-pick-all', 'Nobody matches.'));
  await press('.contact-sheet-bar button', 'Save 4 people to Google');
  assert.deepEqual(asked('writeFrom'), [['g1', 7, [], ['o21', 'o23', 'o25', 'o27']]]);
});

test('turning it off is one press', async t => {
  const state = { now: sources({ mode: 'on' }) };
  const { asked } = await openWindow(t, state, { stopWrites: async () => state.now = sources() });
  assert.deepEqual([toggle().checked, document.querySelector('.contact-write-state').textContent], [true, 'What you change is there within a minute']);
  run(() => toggle().click());
  await until('off', () => !toggle().checked);
  assert.deepEqual([asked('stopWrites'), asked('reviewWrites')], [[['g1']], []]);
});

test('what went wrong is said; where Google ended the permission, it is asked for again', async t => {
  const state = { now: sources({ mode: 'on', error: 'rate_limited' }) };
  const { asked, tell } = await openWindow(t, state, { startGoogle: async () => ({ url: `${window.location.href}#google` }) });
  assert.ok(shows('.contact-write [role="alert"]', 'Google asked to wait. Saving continues by itself.'));
  assert.equal(shows('.contact-write button', 'Allow it again'), false);
  state.now = sources({ mode: 'on', error: 'scope' });
  tell({ change: 'connections' });
  await press('.contact-write [role="alert"] button', 'Allow it again');
  await until('the way out', () => window.location.hash === '#google');
  assert.deepEqual(asked('startGoogle'), [['en', 'g1']]);
});

test('an account that must be connected again keeps its permission to write, and then just goes on', async t => {
  const state = { now: sources({ mode: 'on' }, { status: 'error', last_error: 'reconnect' }) };
  const { asked } = await openWindow(t, state, { startGoogle: async () => ({ url: `${window.location.href}#google` }) });
  await press('.contact-origin button', 'Connect again');
  await until('the question', () => asked('startGoogle').length === 1);
  assert.deepEqual(asked('startGoogle'), [['en', 'g1']]);
});
test('back from Google where AWB wrote before, there is nothing to look at first', async t => {
  const { asked } = contactsPage(t, { at: '/contacts?connect=review', answers: { sources: async () => sources({ mode: 'on', written: 3 }) } });
  await until('the good news', () => shows('.contact-callout[role="status"]', 'Google is connected.'));
  assert.deepEqual([sheets(), asked('reviewWrites')], [['Import and connect'], []]);
});
for (const [reason, words] of [['write_denied', 'You did not allow it'], ['write_scope', 'The permission to change contacts was not ticked'], ['write_account', 'That was another Google account.']]) {
  test(`a way to Google that ended with "${reason}" says so`, async t => {
    contactsPage(t, { at: `/contacts?connect=${reason}`, answers: { sources: async () => sources({ allowed: false }) } });
    await until('the reason', () => shows('.contact-sheet [role="alert"]', words));
    assert.equal(shows('.contact-sheet', 'Google is connected.'), false);
  });
}

test('what was saved can be taken back one by one or all at once; who was added is only shown at Google', async t => {
  const at = new Date(Date.now() - 300_000).toISOString();
  const entry = (id, person, fields) => ({ id, kind: 'change', state: 'done', at, google_id: `c${id}`, person, steps: [step('phone', '010-0000-1234', '010-0000-9999')], ...fields });
  const log = { total: 60, undoable: 2, out: [{ ...who('p9', '최하늘', 'Haneul'), out: true, steps: [step('name', '하늘 이사', '최하늘'), step('phone', '010-0000-5555', null)] }], writes: [
    entry('w1', who('p1', '김도현', 'Garam')), entry('w2', who('p3', '윤새봄'), { kind: 'new', google_id: 'c55 &' }), entry('w3', null), entry('w4', who('p5', '정민'), { state: 'undone' }), entry('w5', who('p6', '서지우'), { state: 'refused' }),
  ] };
  const state = { now: sources({ mode: 'on', written: 60 }) };
  const { asked, tell } = await openWindow(t, state, {
    writes: async () => structuredClone(log), writeAgain: async () => { log.out = []; return state.now; },
    undoWrites: async (_id, ids) => { for (const write of log.writes) if (write.state === 'done' && write.kind === 'change' && (!ids || ids.includes(write.id))) write.state = 'undo'; log.undoable = log.writes.filter(({ state, kind }) => state === 'done' && kind === 'change').length; return state.now; },
  });
  await press('.contact-write-state button', 'What was saved');
  await until('the list', () => all('.contact-pick').length === 5);
  const line = name => all('.contact-pick', name)[0];
  assert.ok(line('김도현').textContent.includes('5 minutes ago'));
  const link = line('윤새봄').querySelector('a');
  assert.deepEqual([link.textContent, link.href, link.target, link.rel], ['Open at Google', 'https://contacts.google.com/person/c55%20%26?authuser=me%40example.com', '_blank', 'noopener noreferrer']);
  assert.ok(line('윤새봄').textContent.includes('Added there · 5 minutes ago'));
  assert.ok(line('Deleted contact'));
  assert.deepEqual(['정민', '서지우'].map(name => [line(name).lastElementChild.textContent, line(name).querySelectorAll('button').length]), [['Taken back', 0], ['Google did not take it', 0]]);

  await press('.contact-pick button', 'Take back');
  await press('.awb-dialog button', 'Cancel');
  assert.equal(asked('undoWrites').length, 0);
  await press('.contact-pick button', 'Take back');
  await press('.awb-dialog button', 'Take back');
  await until('the answer', () => shows('.contact-pick', 'Going back…'));
  assert.equal(shows('.contact-log-top button', 'Take back all'), false, 'for one the button beside it is enough');
  log.writes[0].state = 'undone';
  tell({ change: 'connections' });
  await until('the end of it', () => !shows('.contact-pick', 'Going back…'));

  log.undoable = 2;
  tell({ change: 'connections' });
  await press('.contact-log-top button', 'Take back all');
  assert.ok(shows('.awb-dialog', 'Take back all 2 changes?'));
  await press('.awb-dialog button', 'Take back');
  await until('the question', () => asked('undoWrites').length === 2);
  assert.deepEqual(asked('undoWrites'), [['g1', ['w1']], ['g1', undefined]]);

  run(() => document.querySelector('.contact-sheet details summary').click());
  await until('who is left out', () => shows('.contact-pick', '최하늘'));
  assert.deepEqual(words(line('최하늘')), ['Full name: 하늘 이사 → 최하늘', 'Phone number: 010-0000-5555is removed'], 'what "Save again" would do is said first');
  await press('.contact-pick button', 'Save again');
  await until('nobody', () => !shows('.contact-sheet summary', 'Not saved to Google'));
  assert.deepEqual(asked('writeAgain'), [['g1', ['p9']]]);

  assert.deepEqual(asked('writes').at(-1), ['g1', 50]);
  await press('.contact-pasts-more', '55 more');
  await until('more of it', () => asked('writes').some(([, limit]) => limit === 200));
});
