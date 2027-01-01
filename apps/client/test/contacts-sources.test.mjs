// "Import and connect" (docs/contacts.md): Google, the phone, files, who may look, and the backup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { all, contactsPage, pathIs, press, run, shows, until } from './helpers/contacts.mjs';

const NONE = { added: 0, joined: 0, changed: 0, same: 0, trashed: 0, removed: 0, kept: 0 };
const no = { people: 0, latest: null };
const sources = fields => ({ google_ready: true, google: [], phones: [], files: { phone: no, remember: no, file: no }, remember_cards: 0, remember_by_google: 0, agent_access: 'all', ...fields });
const connection = fields => ({
  id: 'g1', provider: 'google', label: 'me@example.com', status: 'connected', last_error: '', synced_at: new Date(Date.now() - 600_000).toISOString(), last_result: null, busy: false, device_id: '', people: 312,
  write: { mode: '', allowed: false, error: '', left: 0, busy: false, written: 0 }, ...fields,
});
const origin = title => all('.contact-origin').find(section => section.getAttribute('aria-label') === title);
const choose = (select, value) => run(() => {
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(select, value);
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
});

/** The window over the page. `state` is what the server says about the sources; change it and the next answer differs. */
async function openWindow(t, state, { answers = {}, ...options } = {}) {
  const page = contactsPage(t, { ...options, answers: { sources: async () => state, ...answers } });
  await press('.contact-wide', 'Import and connect');
  await until('the sources', () => all('.contact-origin').length === 4);
  return page;
}

for (const [who, permissions, words] of [['an administrator', ['admin.access'], 'Enter the Google client in the settings first.'], ['anybody else', [], 'An administrator has to set up Google first.']]) {
  test(`before Google is set up, ${who} is told what to do`, async t => {
    await openWindow(t, sources({ google_ready: false }), { permissions });
    assert.ok(origin('Google contacts').textContent.includes(words));
    assert.equal(origin('Google contacts').querySelectorAll('button').length, 0, 'no button that could not work');
    assert.equal(origin('Google contacts').querySelectorAll('a[href="/admin/settings"]').length, permissions.length);
  });
}

test('connecting leads to Google, and the way back says how it ended', async t => {
  const { asked } = await openWindow(t, sources(), { answers: { startGoogle: async () => ({ url: `${window.location.href}#google` }) } });
  await press('.contact-origin button', 'Connect');
  await until('the way out', () => window.location.hash === '#google');
  assert.deepEqual(asked('startGoogle'), [['en', undefined]], 'only to read');
});

test('back from Google without the permission, the window says so and the address is clean', async t => {
  contactsPage(t, { at: '/contacts?connect=scope', answers: { sources: async () => sources({ google: [connection({ status: 'error', last_error: 'scope', people: 0 })] }) } });
  await until('the reason', () => shows('.contact-sheet [role="alert"]', 'AWB did not get the permission to read contacts.'));
  await until('the clean address', () => window.location.search === '');
  await until('the way to try again', () => shows('.contact-origin button', 'Connect again'));
  assert.equal(shows('.contact-origin button', 'Import now'), false);
});

test('disconnecting asks what becomes of the people', async t => {
  const state = sources({ google: [connection()] });
  const { asked } = await openWindow(t, state, { answers: { disconnect: async () => sources({ google: [connection({ status: 'disconnected' })] }) } });
  await press('.contact-links button', 'Disconnect');
  assert.ok(shows('.contact-callout', 'Disconnect me@example.com? What about its 312 people?'));
  await press('.contact-callout button', 'Keep them');
  assert.deepEqual(asked('disconnect'), [['g1', false]]);
  await until('what is left', () => shows('.contact-origin', '312 people · Not connected'));
  assert.ok(shows('.contact-origin button', 'Connect'));
});

test('cards of Remember that come through Google are counted as cards', async t => {
  await openWindow(t, sources({ google: [connection()], remember_cards: 97, remember_by_google: 96 }));
  assert.ok(origin('Remember').textContent.includes('Comes through Google'));
  assert.ok(origin('Remember').textContent.includes('97 cards · For older cards, upload the file Remember exports'));
});

test('their people go only when that is chosen', async t => {
  const { asked } = await openWindow(t, sources({ google: [connection()] }), { answers: { disconnect: async () => sources() } });
  await press('.contact-links button', 'Disconnect');
  await press('.contact-callout button', 'Delete them too');
  assert.deepEqual(asked('disconnect'), [['g1', true]]);
});

test('a source that lost more than half of its people waits for a word', async t => {
  const { asked } = await openWindow(t, sources({ google: [connection({ status: 'error', last_error: 'many_gone' })] }), { answers: { sync: async () => sources({ google: [connection({ people: 3 })] }) } });
  assert.ok(shows('.contact-origin [role="alert"]', 'More than half of the people are gone there'));
  await press('.contact-origin [role="alert"] button', 'That is right, apply it');
  assert.deepEqual(asked('sync'), [['g1', true]]);
  await until('the new number', () => shows('.contact-origin', '3 people'));
  assert.equal(all('.contact-origin [role="alert"]').length, 0);
});

test('a file is shown before it comes in; an unknown column can be named; the import can be taken back', async t => {
  const state = sources();
  const people = [
    { outcome: 'added', name: '윤새봄', company: 'Pureun', phone: '010-0000-4401', email: '' },
    { outcome: 'joined', name: '김도현', company: 'Garam', phone: '010-0000-1234', email: '', with: { name: '김도현', company: 'Garam', sources: ['google', 'phone'] } },
  ];
  const counts = { ...NONE, added: 1, joined: 1 };
  const { asked } = await openWindow(t, state, { answers: {
    preview: async (file, source, columns) => ({
      format: 'csv', empty: 2, total: 2, counts, people,
      columns: [{ index: 0, header: 'Name', sample: '윤새봄', field: 'name', known: true }, { index: 5, header: 'Remark 2', sample: 'met in May', field: columns.get(5) ?? 'skip', known: columns.has(5) }],
    }),
    import: async () => { state.files = { ...state.files, remember: { people: 2, latest: { id: 'i1', source: 'remember', state: 'done', counts, created_at: new Date().toISOString(), can_undo: true } } }; return { id: 'i1', counts }; },
    undoImport: async () => { state.files = { ...state.files, remember: no }; return { removed: 1, kept: 1 }; },
  } });
  run(() => [...origin('Remember').querySelectorAll('button')].find(button => button.textContent === 'Upload a file').click());
  const input = document.querySelector('.contact-sheet input[type="file"]');
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'people.csv')] });
  run(() => input.dispatchEvent(new window.Event('change', { bubbles: true })));
  await until('the preview', () => all('.contact-preview li').length === 2);
  assert.ok(shows('.contact-lead', '1 new · 1 merged'));
  assert.ok(shows('.contact-preview li', 'with 김도현, Garam (Google, Phone)'));
  assert.ok(shows('.contact-sheet', 'Rows left out because they have no name or number: 2'));
  assert.equal(asked('import').length, 0, 'nothing has come in yet');

  choose(document.querySelector('.contact-columns-card select'), 'note');
  await until('the preview for it', () => asked('preview').length === 2);
  await until('the column where it was', () => shows('section.contact-columns-card', 'Remark 2'));
  await press('.contact-sheet-bar button', 'Import 2 people');
  await until('the note about it', () => shows('.awb-toasts', 'Imported: 1 new · 1 merged'));
  for (const [, source, columns] of [asked('preview')[1], asked('import')[0]]) assert.deepEqual([source, [...columns]], ['remember', [[5, 'note']]]);

  await until('the way back', () => shows('.contact-origin', '1 new · 1 merged'));
  await press('.contact-origin button', 'Undo this import');
  await until('the note about that', () => shows('.awb-toasts', 'The import is undone · 1 people removed · 1 stayed because you wrote something about them'));
  assert.deepEqual(asked('undoImport'), [['i1']]);
  assert.equal(shows('.contact-origin button', 'Undo this import'), false);
});

/** The Android app's side of the bridge. It knows the requests that have an answer. */
function androidApp(answers) {
  let listener;
  const sent = [];
  return { sent, onmessage: null, addEventListener(_type, listen) { listener = listen; }, postMessage(raw) {
    const message = JSON.parse(raw);
    sent.push(message);
    const answer = answers[message.type];
    setTimeout(() => listener({ data: JSON.stringify(answer ? { id: message.id, ok: true, result: answer(message) } : { id: message.id, ok: false, error: 'unknown_type' }) }), 0);
  } };
}

test('an app that cannot read the contacts of the phone shows how to upload them', async t => {
  const app = androidApp({});
  await openWindow(t, sources(), { app });
  await until('the question to the app', () => app.sent.some(({ type }) => type === 'contacts.status'));
  assert.ok(origin('Phone contacts').textContent.includes('Upload the file the phone exports'));
  assert.equal(shows('.contact-origin button', 'Connect this phone'), false);
});

test('an app that can gets the address and a token of its own', async t => {
  let connected = false;
  const state = sources();
  const app = androidApp({
    'contacts.status': () => ({ connected, device_id: 'device-1', device_name: 'My phone', syncing: false, last_error: '' }),
    'contacts.connect': () => { connected = true; state.phones = [connection({ id: 'c1', provider: 'phone', label: 'My phone', device_id: 'device-1', people: 103 })]; return {}; },
    'contacts.disconnect': () => { connected = false; return {}; },
  });
  const { asked } = await openWindow(t, state, { app, answers: { connectPhone: async () => ({ id: 'c1', token: 'awbc_made-up' }), disconnect: async () => { state.phones = []; return state; } } });
  await press('.contact-origin button', 'Connect this phone');
  await until('the phone', () => shows('.contact-origin', 'My phone · 103 people'));
  assert.deepEqual(asked('connectPhone'), [['device-1', 'My phone']]);
  const { ingest_url, token } = app.sent.find(({ type }) => type === 'contacts.connect');
  assert.deepEqual([ingest_url, token], ['http://localhost/api/contacts/ingest', 'awbc_made-up']);
  await press('.contact-links button', 'Disconnect');
  await press('.contact-callout button', 'Keep them');
  await until('the app lets go too', () => !connected);
  await until('the first button again', () => shows('.contact-origin button', 'Connect this phone'));
});

test('who may see the contacts is chosen here, and a backup is one press', async t => {
  const { asked } = await openWindow(t, sources(), { answers: { setAgentAccess: async access => sources({ agent_access: access }), backup: async () => new Blob(['x']) } });
  const select = document.querySelector('#contact-access');
  assert.equal(select.value, 'all');
  choose(select, 'operator');
  await until('the choice', () => select.value === 'operator' && !select.disabled);
  assert.deepEqual(asked('setAgentAccess'), [['operator']]);

  // The file is named after the day it is here, which is another one than in London at this moment.
  const zone = process.env.TZ;
  process.env.TZ = new Date().getUTCHours() < 12 ? 'Etc/GMT+12' : 'Etc/GMT-14';
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const files = [];
  Object.assign(URL, { createObjectURL: () => '#file', revokeObjectURL() {} });
  window.HTMLAnchorElement.prototype.click = function () { files.push(this.download); };
  await press('.contact-option button', 'VCF');
  await until('the file', () => files.length === 1);
  assert.equal(files[0], `awb-contacts-${new Intl.DateTimeFormat('sv').format(new Date())}.vcf`);
  assert.ok(!files[0].includes(new Date().toISOString().slice(0, 10)));
  assert.deepEqual(asked('backup'), [['vcf', 'en']]);
});

test('the back button closes the window and nothing else', async t => {
  await openWindow(t, sources());
  const steps = window.history.length;
  window.history.back();
  await until('the page', () => all('.contact-sheet').length === 0);
  await pathIs('/contacts');
  assert.equal(window.history.length, steps);
});
