import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { csv } from './helpers/contacts.mjs';
import { FakeGoogle, WRITE } from './helpers/fake-google.mjs';
import { ago, line, MINUTE, mobile, openGoogleWrites } from './helpers/google-writes.mjs';
import { until } from './helpers/until.mjs';

const { ContactSourcesService } = await import('../dist/modules/contacts/contact-sources.service.js');
const { LogService } = await import('../dist/services/log.service.js');

// docs/contacts.md — what the owner changes in AWB, saved at Google as well. Against a stand-in for Google that cannot delete
// anybody and takes one write at a time. Everybody here is made up.

describe('Contacts: saving at Google', { timeout: 180_000 }, () => {
  let google, lab, me, ds, service, writer, good, sources, connection, begin, back, connect, sync, person, card, edit, add, numbers, row, make, writes, status, allow, settled, quiet, review, turnOn, save, run, close;

  before(async () => {
    ({ lab, me, ds, service, writer, good, sources, connection, begin, back, connect, sync, person, card, edit, add, numbers, row, make, writes, status, allow, settled, quiet, review, turnOn, save, run, close } = await openGoogleWrites(() => google));
  });
  beforeEach(async () => {
    google = new FakeGoogle();
    google.pageSize = 1000;
    await lab.wipe();
  });
  after(() => close());

  test('writing has a permission of its own, and a no leaves everything as it was', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'] });
    await connect();
    const { id, write: before } = await connection();
    assert.deepEqual(before, { mode: '', allowed: false, error: '', left: 0, busy: false, written: 0, undoable: 0 });
    assert.deepEqual(await me('PUT', `/connections/${id}/writes`, { mode: 'on', revision: 0 }).then(({ status, body }) => [status, body]), [409, { error: 'contact_google_consent' }]);

    const { url, cookie } = await begin({ write: id });
    const asked = new URL(url).searchParams;
    assert.deepEqual(['scope', 'login_hint', 'prompt', 'include_granted_scopes'].map(key => asked.get(key)), [`openid email ${WRITE}`, 'google-1', 'consent', 'false']);
    assert.equal((await back(`?state=${asked.get('state')}&error=access_denied`, cookie)).headers.get('location'), '/contacts?connect=write_denied');
    const answer = async () => { const { url, cookie } = await begin({ write: id }); return (await back(google.consent(url), cookie)).headers.get('location'); };
    google.scope = 'openid email';
    assert.equal(await answer(), '/contacts?connect=write_scope');
    google.scope = null;
    google.account = { sub: 'google-2', email: 'other@example.com' };
    assert.equal(await answer(), '/contacts?connect=write_account');
    google.account = { sub: 'google-1', email: 'me@example.com' };
    await good(sync());
    assert.deepEqual([(await sources()).google.length, (await connection()).status, await status()], [1, 'connected', before], 'reading goes on as before');

    await allow();
    await writer.tick();
    assert.deepEqual([await status(), google.writes], [{ ...before, mode: 'review', allowed: true }, []]);
    // Connected once more only to read: then nothing is written either.
    await connect();
    assert.deepEqual(await status(), before);
  });

  test('everything that would change is shown first, and only a yes to exactly that counts', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234', '02-0000-1000'], org: '가람상사' });
    google.put('2', '박지훈', { phones: ['010-0000-5678'] });
    google.put('3', '정민', { phones: ['010-0000-4444'], groups: ['r'] });
    await connect();
    await edit('이수아', { name: '이수아 부장', phones: [mobile('010-0000-9999')], removed: [(await card('이수아')).view.phones[0].key], memo: '남의 메모', tags: ['꼬리표'] });
    await edit('박지훈', { memo: '남의 메모', favorite: true });
    await edit('정민', { emails: [{ value: 'min@example.com', type: 'work' }] });
    await add({ name: '새사람', phones: [mobile('010-0000-7777')], memo: '남의 메모' });
    await add({ name: '박지훈', phones: [mobile('010-0000-8888')] });
    await good(me('POST', '/import?source=file', csv(['이름', '휴대폰'], ['파일사람', '010-0000-6666'])));
    await allow();

    const names = list => list.map(item => item.name);
    // What AWB knows of Google is a while old: it is asked first.
    google.edit('2', { phoneNumbers: [{ value: '010-0000-5678', type: 'mobile' }], organizations: [{ name: '나무전자' }] });
    await make({ synced_at: ago(6).toISOString() });
    const early = await writes('/review');
    assert.deepEqual([early.busy, early.changes], [true, []]);
    const list = await review();
    assert.equal((await good(me('POST', '/search', { q: '나무전자' }))).total, 1);
    assert.deepEqual(list.changes.map(({ name, out, steps }) => [name, out, ...steps.map(line)]), [
      ['이수아 부장', false, 'name: 이수아 → 이수아 부장', 'phone: 010-0000-1234 → 010-0000-9999'], ['정민', false, 'email: - → min@example.com'],
    ]);
    assert.deepEqual(list.added.map(({ name, out, steps }) => [name, out, ...steps.map(line)]), [['새사람', false, 'name: - → 새사람', 'phone: - → 010-0000-7777']]);
    assert.deepEqual([list.others.map(({ name, sources }) => [name, sources]), list.undecided, list.busy], [[['파일사람', ['file']]], 1, false], 'the two 박지훈 may be one: the owner answers that first');
    assert.ok(!/메모|꼬리표/.test(JSON.stringify(list)));

    const [{ id: sua }] = list.changes, [{ id: file }] = list.others;
    await edit('정민', { memo: '그사이 바뀜' });
    const { id } = await connection();
    assert.deepEqual(await me('PUT', `/connections/${id}/writes`, { mode: 'on', revision: list.revision, leave: [sua] }).then(({ status, body }) => [status, body]), [409, { error: 'contact_review_changed' }]);
    await writer.tick();
    assert.deepEqual([google.writes, (await status()).mode], [[], 'review']);

    assert.deepEqual(await turnOn({ leave: [sua], take: [file] }), { mode: 'on', allowed: true, error: '', left: 0, busy: false, written: 3, undoable: 1 });
    assert.deepEqual(google.all(), ['박지훈 | 010-0000-5678 | 나무전자', '새사람 | 010-0000-7777', '이수아 | 010-0000-1234 02-0000-1000 | 가람상사', '정민 | 010-0000-4444', '파일사람 | 010-0000-6666']);
    assert.deepEqual(google.writes.map(({ method, path, fields }) => [method, path, fields]), [['PATCH', 'people/3:updateContact', ['emailAddresses']], ['POST', 'people:createContact', null], ['POST', 'people:createContact', null]]);
    assert.ok(!/메모|꼬리표|바뀜/.test(JSON.stringify(google.writes)), 'a memo and tags stay here');
    const log = await writes();
    assert.deepEqual([log.total, log.undoable, log.writes.map(({ kind, state, person }) => [kind, state, person.name]), names(log.out)], [3, 1, [['new', 'done', '파일사람'], ['new', 'done', '새사람'], ['change', 'done', '정민']], ['이수아 부장']]);
    assert.ok(log.writes[0].google_id && !log.writes[0].google_id.includes('/'));

    // These are two people, says the owner: now the new one goes there as well.
    const two = (await good(me('POST', '/search', { q: '박지훈' }))).people.map(({ id }) => id);
    await good(me('POST', '/separate', { ids: two }));
    await writer.tick();
    await quiet();
    assert.deepEqual(google.all().filter(text => text.startsWith('박지훈')), ['박지훈 | 010-0000-5678 | 나무전자', '박지훈 | 010-0000-8888']);
  });

  test('from then on a change goes there by itself, and comes back as nothing new', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'], org: '가람상사' });
    google.put('2', '박지훈', { phones: ['010-0000-5678'] });
    await connect();
    await allow();
    await turnOn();
    google.log = [];
    await save('박지훈', { memo: '메모' });
    assert.equal(google.log.length, 0, 'nothing of this is for Google, so it is not asked');

    // Google's lists follow only some minutes later.
    google.lag = true;
    await edit('이수아', { phones: [mobile('010-0000-9999')], jobs: [{ company: '가람상사', title: '부장' }] });
    await add({ name: '새사람', phones: [mobile('010-0000-7777')] });
    await writer.tick();
    await quiet();
    const there = ['박지훈 | 010-0000-5678', '새사람 | 010-0000-7777', '이수아 | 010-0000-1234 010-0000-9999 | 가람상사'];
    const here = async () => [await numbers('이수아'), (await card('이수아')).title, (await person('새사람')).sources, (await person('새사람')).notice, (await good(me('POST', '/search', {}))).total];
    const mine = [['010-0000-1234', '010-0000-9999'], '부장', ['manual', 'google'], '', 3];
    assert.deepEqual([google.all(), google.writes.length, await here()], [there, 2, mine]);
    await good(sync());
    google.expired = true;
    await good(sync());
    assert.deepEqual(await here(), mine, 'even a list of everybody that does not have it yet takes nothing back');
    google.expired = false;
    google.settle();
    await good(sync());
    const { added, joined, changed, removed, kept } = (await connection()).last_result;
    assert.deepEqual([added, joined, changed, removed, kept, await here()], [0, 0, 0, 0, 0, mine]);
    await writer.tick();
    assert.deepEqual([google.all(), google.writes.length, (await row()).write_next_at], [there, 2, null]);

    // The number goes again, in one more write.
    google.lag = false;
    await save('이수아', { removed: [(await card('이수아')).view.phones.find(phone => phone.value.endsWith('9999')).key] });
    assert.deepEqual([google.all()[2], google.writes.length], ['이수아 | 010-0000-1234 | 가람상사', 3]);
  });

  test('what the owner changed at Google in the meantime comes in first', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'], org: '가람상사' });
    await connect();
    await allow();
    await turnOn();
    google.edit('1', { organizations: [{ name: '나무전자' }] });
    await save('이수아', { phones: [mobile('010-0000-9999')] });
    assert.deepEqual([google.all(), (await person('이수아')).company], [['이수아 | 010-0000-1234 010-0000-9999 | 나무전자'], '나무전자']);
    // In the very moment between reading and writing.
    google.onWrite = () => { google.onWrite = null; google.edit('1', { emailAddresses: [{ value: 'sua@example.com', type: 'work' }] }); };
    await save('이수아', { name: '이수아 이사' });
    assert.deepEqual([google.all(), google.people.get('1').person.emailAddresses[0].value, (await card('이수아')).email], [['이수아 이사 | 010-0000-1234 010-0000-9999 | 나무전자'], 'sua@example.com', 'sua@example.com']);
    assert.deepEqual((await writes()).writes.map(({ state, steps }) => [state, ...steps.map(line)]), [['done', 'name: 이수아 → 이수아 이사'], ['done', 'phone: - → 010-0000-9999']], 'an attempt that changed nothing is no entry');
  });

  test('the later word counts, on whichever side it was said', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'] });
    google.put('2', '정민', { phones: ['010-0000-4444'], groups: ['r'] });
    await connect();
    await allow();
    await turnOn();
    await save('이수아', { name: '이수아 부장', phones: [mobile('010-0000-9999')] });
    await save('정민', { phones: [mobile('010-0000-3333')] });
    // At Google the owner takes the number away and writes another name.
    google.edit('1', { phoneNumbers: [{ value: '010-0000-1234', type: 'mobile' }], names: [{ givenName: '이수아 이사' }] });
    await good(sync());
    await writer.tick();
    assert.deepEqual([await numbers('이수아'), (await card('이수아')).name, google.all()[0]], [['010-0000-1234'], '이수아 이사', '이수아 이사 | 010-0000-1234']);
    // Remember's app puts its card back as it was. That is no word of the owner: AWB keeps theirs, and does not quarrel over it.
    google.edit('2', { phoneNumbers: [{ value: '010-0000-4444', type: 'mobile' }] });
    const count = google.writes.length;
    await good(sync());
    await writer.tick();
    assert.deepEqual([await numbers('정민'), google.writes.length], [['010-0000-3333', '010-0000-4444'], count]);
    // And AWB's later word goes there again.
    await save('이수아', { name: '이수아 대표' });
    assert.equal(google.all()[0], '이수아 대표 | 010-0000-1234');
  });

  test('somebody who is gone at Google is not added again, and nobody is deleted there', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'] });
    google.put('2', '박지훈', { phones: ['010-0000-5678'] });
    google.put('3', '정민', { phones: ['010-0000-4444'] });
    await connect();
    await allow();
    await turnOn();
    await save('이수아', { phones: [mobile('010-0000-9999')] });
    // Whom the owner deleted at Google and keeps in AWB is not somebody new.
    await edit('정민', { memo: '남길 사람' });
    google.remove('3');
    await good(sync());
    await good(me('POST', `/${(await person('정민')).id}/keep`));
    await writer.tick();
    await quiet();
    // They can be picked again like anybody of another source.
    const { added, others } = await review();
    assert.deepEqual([(await person('정민')).sources, added, others.map(({ name, sources }) => [name, sources])], [['manual'], [], [['정민', ['manual']]]]);
    // Deleted in AWB: at Google they stay.
    await good(me('DELETE', `/${(await person('박지훈')).id}`));
    await writer.tick();
    await quiet();
    assert.deepEqual(google.all(), ['박지훈 | 010-0000-5678', '이수아 | 010-0000-1234 010-0000-9999']);
    // Deleted at Google while AWB has something to write: what AWB knows stays here, and is not sent again.
    google.remove('1');
    await edit('이수아', { emails: [{ value: 'sua@example.com', type: 'work' }] });
    await writer.tick();
    await service.tick();
    await quiet();
    assert.deepEqual([google.all(), (await card('이수아')).email, (await person('이수아')).sources], [['박지훈 | 010-0000-5678'], 'sua@example.com', ['manual', 'google']]);
    const { others: two } = await review();
    assert.deepEqual([(await person('이수아')).notice, two.map(({ name }) => name)], ['gone', ['이수아', '정민']]);
    await turnOn({ take: [two[0].id] });
    assert.deepEqual([google.all(), (await person('이수아')).notice], [['박지훈 | 010-0000-5678', '이수아 | 010-0000-9999 010-0000-1234'], ''], 'as AWB shows them: what was typed comes before what is left of a source');
  });

  test('values that Google refuses leave one person out; three in a row are a fault of ours', async () => {
    for (const [n, name] of ['가', '나', '다', '라', '마'].entries()) google.put(String(n + 1), `${name}온`, { phones: [`010-0000-100${n}`] });
    await connect();
    await allow();
    await turnOn();
    const refuse = (...ids) => ({ path, json }) => ids.includes(/people\/(\d)/.exec(path)?.[1]) ? json({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'secret text of Google' } }, 400) : undefined;
    google.onWrite = refuse('2');
    for (const name of ['가온', '나온', '다온']) await edit(name, { emails: [{ value: 'mail@example.com', type: 'work' }] });
    await writer.tick();
    assert.equal((await quiet()).error, '');
    const log = await writes();
    assert.deepEqual([log.writes.map(({ state, person }) => [person.name, state]), log.out.map(({ name }) => name)], [[['다온', 'done'], ['나온', 'refused'], ['가온', 'done']], ['나온']]);
    const before = google.writes.length;
    await save('나온', { emails: [{ value: 'other@example.com', type: 'work' }] });
    assert.equal(google.writes.length, before, 'left out until the owner says otherwise');
    google.onWrite = null;
    await writes('/back', 'POST', { ids: [(await person('나온')).id] });
    await quiet();
    assert.deepEqual([google.people.get('2').person.emailAddresses.map(mail => mail.value), (await writes()).out], [['mail@example.com', 'other@example.com'], []]);

    google.onWrite = refuse('1', '2', '3', '4', '5');
    for (const name of ['가온', '나온', '다온', '라온', '마온']) await edit(name, { urls: [{ value: 'https://example.com', type: 'work' }] });
    await writer.tick();
    const stopped = await quiet();
    assert.deepEqual([stopped.error, stopped.mode, (await writes()).out.map(({ name }) => name)], ['refused', 'on', ['가온', '나온', '다온']], 'the other two are still to be written');
    assert.ok(Date.parse((await row()).write_next_at) > Date.now() + 50 * MINUTE);
    assert.ok(!JSON.stringify(lab.app.get(LogService).query({})).includes('secret text of Google'));
  });

  test('when an answer is lost nothing is written twice, and nobody is added twice', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'] });
    await connect();
    await allow();
    await turnOn();
    google.lost = true;
    assert.deepEqual([(await save('이수아', { phones: [mobile('010-0000-9999')] })).error, google.all()], ['unavailable', ['이수아 | 010-0000-1234 010-0000-9999']]);
    assert.equal((await writes()).total, 0, 'whether it is there is not known yet');
    await make({ write_next_at: ago(1).toISOString() });
    await writer.tick();
    await quiet();
    assert.deepEqual([google.writes.length, (await writes()).writes.map(({ state }) => state), await numbers('이수아')], [1, ['done'], ['010-0000-1234', '010-0000-9999']]);

    // Somebody new: Google is not asked to add them again before its list has had time to show them.
    google.lag = true;
    google.lost = true;
    await add({ name: '새사람' });
    await writer.tick();
    for (let n = 0; n < 3; n++) { await make({ write_next_at: ago(1).toISOString() }); await writer.tick(); }
    assert.deepEqual([google.writes.length, google.all().length, (await writes()).total], [2, 2, 1]);
    google.settle();
    await ds.getRepository('ContactWrite').update({ state: 'sending' }, { created_at: ago(20) });
    await good(sync());
    assert.deepEqual([(await person('새사람')).sources, (await good(me('POST', '/search', {}))).total], [['manual', 'google'], 2], 'the import knows them by the id AWB gave them');
    await make({ write_next_at: ago(1).toISOString() });
    await writer.tick();
    await quiet();
    assert.deepEqual([google.writes.length, google.all().length, (await writes()).writes.map(({ kind, state }) => `${kind} ${state}`).sort()], [2, 2, ['change done', 'new done']]);

    // Never arrived at all: then it is sent once more.
    google.lag = false;
    google.onWrite = () => { google.onWrite = null; throw new Error('the line broke'); };
    await add({ name: '또한명', phones: [mobile('010-0000-6666')] });
    await writer.tick();
    assert.equal(google.all().length, 2);
    // Google's lists can be an hour behind: until then nobody knows.
    for (const minutes of [20, 70]) {
      assert.deepEqual([google.all().length, (await writes()).total], [2, 2]);
      await ds.getRepository('ContactWrite').update({ state: 'sending' }, { created_at: ago(minutes) });
      await good(sync());
      if (minutes === 20) { await make({ write_next_at: ago(1).toISOString() }); await writer.tick(); }
    }
    await make({ write_next_at: ago(1).toISOString() });
    await writer.tick();
    await quiet();
    assert.deepEqual([google.all().length, (await writes()).total], [3, 3]);
  });

  test('a write can be taken back for thirty days, as far as Google still has what AWB wrote', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'], org: '가람상사', groups: ['f'] });
    google.put('2', '박지훈', { phones: ['010-0000-5678'] });
    google.edit('1', { names: [{ familyName: '이', givenName: '수아', phoneticFamilyName: 'Lee' }], phoneNumbers: [{ value: '01000001234', type: 'mobile', canonicalForm: '+821000001234' }] });
    await connect();
    const was = structuredClone(google.people.get('1').person);
    await allow();
    await turnOn();
    await save('이수아', { name: '이수아 부장', phones: [mobile('010-0000-9999')], removed: [(await card('이수아')).view.phones[0].key] });
    await save('이수아', { name: '이수아 이사', jobs: [{ company: '가람상사', title: '이사' }] });
    await save('박지훈', { name: '박지훈 차장' });
    await add({ name: '새사람', phones: [mobile('010-0000-7777')] });
    await writer.tick();
    await quiet();
    const log = await writes();
    assert.deepEqual([log.total, log.undoable, log.writes.map(({ person, steps }) => [person.name, ...steps.map(line)])], [4, 3, [
      ['새사람', 'name: - → 새사람', 'phone: - → 010-0000-7777'], ['박지훈 차장', 'name: 박지훈 → 박지훈 차장'], ['이수아 이사', 'name: 이수아 부장 → 이수아 이사', 'job: 가람상사 → 가람상사/이사'], ['이수아 이사', 'name: 이수아 → 이수아 부장', 'phone: 010-0000-1234 → 010-0000-9999'],
    ]]);
    // At Google somebody has written another mail address since: that stays.
    google.edit('1', { emailAddresses: [{ value: 'sua@example.com', type: 'work' }] });
    // The first of two: what came after it at the same entry goes back before it.
    await writes('/undo', 'POST', { ids: [log.writes[3].id] });
    assert.equal((await quiet()).error, '');
    const now = google.people.get('1').person;
    assert.deepEqual([now.names[0].displayName, now.names[0].phoneticFamilyName, now.phoneNumbers, now.organizations.map(({ name, title }) => [name, title]), now.emailAddresses[0].value], ['이수아', 'Lee', was.phoneNumbers, [['가람상사', undefined]], 'sua@example.com']);
    assert.deepEqual([google.all(), (await writes()).undoable, (await writes()).out.map(({ name }) => name)], [['박지훈 차장 | 010-0000-5678', '새사람 | 010-0000-7777', '이수아 | 01000001234 | 가람상사'], 1, ['이수아 이사']]);
    // AWB keeps what the owner wrote, and leaves this person alone at Google.
    assert.deepEqual([(await person('이수아')).name, await numbers('이수아')], ['이수아 이사', ['010-0000-9999']]);
    const count = google.writes.length;
    await save('이수아', { name: '이수아 대표' });
    await good(sync());
    await writer.tick();
    assert.deepEqual([google.writes.length, (await card('이수아')).name], [count, '이수아 대표']);

    // Everything else, also when writing is switched off: then nothing new goes there with it. What was added stays: AWB deletes nobody.
    await writes('', 'PUT', { mode: '' });
    await edit('새사람', { emails: [{ value: 'new@example.com', type: 'work' }] });
    await writes('/undo', 'POST', {});
    await quiet();
    assert.deepEqual([google.all(), (await writes()).writes.map(({ kind, state }) => [kind, state])], [['박지훈 | 010-0000-5678', '새사람 | 010-0000-7777', '이수아 | 01000001234 | 가람상사'], [['new', 'done'], ['change', 'undone'], ['change', 'undone'], ['change', 'undone']]]);
    assert.ok(![...google.people.values()].some(({ person }) => person.emailAddresses?.some(mail => mail.value === 'new@example.com')));
    // After thirty days nothing of it is left here.
    const sources = lab.app.get(ContactSourcesService);
    await sources.sweep(Date.now() + 29 * 24 * 60 * MINUTE);
    assert.equal((await writes()).total, 4);
    await sources.sweep(Date.now() + 31 * 24 * 60 * MINUTE);
    assert.equal((await writes()).total, 0);
  });

  test('the switch, an import and disconnecting stop the writing between two people', async () => {
    for (let n = 1; n <= 6; n++) google.put(String(n), `직원${n}`, { phones: [`010-0000-200${n}`] });
    await connect();
    await allow();
    for (let n = 1; n <= 6; n++) await edit(`직원${n}`, { emails: [{ value: `p${n}@example.com`, type: 'work' }] });
    const { id } = await connection();
    const start = async () => { const { revision } = await review(); await writes('', 'PUT', { mode: 'on', revision }); };
    let go;
    /** The n-th write from now waits until `go` is called. */
    const holdAt = n => { const gate = new Promise(resolve => { go = resolve; }); google.onWrite = async () => { if (--n === 0) await gate; }; };

    holdAt(2);
    await start();
    await until(() => google.writes.length === 2);
    const during = await connection();
    assert.deepEqual([during.busy, during.write.busy, during.write.left > 0], [false, true, true]);
    assert.equal((await me('PUT', `/connections/${id}/writes`, { mode: '' })).body.google[0].write.mode, '');
    go();
    await until(async () => !(await status()).busy);
    await writer.tick();
    assert.deepEqual([google.writes.length, (await status()).left, (await row()).write_next_at], [2, 0, null]);

    // "Import now" while AWB writes: the import is next, and the writing goes on after it.
    holdAt(1);
    await start();
    await until(() => google.writes.length === 3);
    await good(me('POST', `/connections/${id}/sync`, {}));
    go();
    await until(async () => !(await row()).lease_until);
    await writer.tick();
    assert.deepEqual([google.writes.length, (await status()).busy], [3, true], 'nothing is written while an import is due');
    const { synced_at } = await row();
    await service.tick();
    assert.notEqual((await row()).synced_at, synced_at);
    await quiet();
    assert.equal(google.writes.length, 6);

    for (let n = 1; n <= 3; n++) await edit(`직원${n}`, { name: `직원${n} 님` });
    holdAt(1);
    const running = writer.tick();
    await until(() => google.writes.length === 7);
    const ending = me('DELETE', `/connections/${id}?purge=1`);
    await until(async () => !(await row()).write_mode);
    go();
    assert.equal((await ending).status, 200);
    await running;
    assert.deepEqual([google.writes.length, (await sources()).google, await ds.getRepository('ContactWrite').count(), google.all().length], [7, [], 0, 6]);
  });

  test('what goes wrong is said, waited for, or needs the owner', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'] });
    await connect();
    await allow();
    await turnOn();
    const minutes = async () => { const { write_next_at: at } = await row(); return at && Math.round((Date.parse(at) - Date.now()) / MINUTE); };
    await edit('이수아', { name: '이수아 부장' });
    for (const [answer, status, headers, code, wait] of [
      [{ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }, 429, { 'retry-after': '600' }, 'rate_limited', 10], [{}, 503, {}, 'unavailable', 5], [{ error: { code: 403, status: 'PERMISSION_DENIED' } }, 403, {}, 'scope', null],
    ]) {
      google.onWrite = ({ json }) => json(answer, status, headers);
      // After a 503 it is not known whether the change arrived. Ten minutes later it is.
      await ds.getRepository('ContactWrite').update({ state: 'sending' }, { created_at: ago(11) });
      await make({ write_next_at: ago(1).toISOString(), write_error: '' });
      await writer.tick();
      const now = await connection();
      assert.deepEqual([now.write.error, now.write.mode, await minutes(), now.status], [code, 'on', wait, 'connected'], 'reading goes on');
    }
    google.onWrite = null;
    await writer.tick();
    assert.equal(google.all()[0], '이수아 | 010-0000-1234', 'nobody is asked again until the owner allows it');
    await allow();
    await quiet();
    assert.deepEqual([google.all()[0], (await status()).error, (await status()).mode], ['이수아 부장 | 010-0000-1234', '', 'on']);

    // The consent ended: the import says so first, and nothing is written.
    google.end();
    await make({ synced_at: ago(60).toISOString() });
    await edit('이수아', { name: '이수아 이사' });
    const count = google.writes.length;
    await writer.tick();
    assert.deepEqual([(await connection()).last_error, google.writes.length], ['reconnect', count]);
    await allow();
    await writer.tick();
    await quiet();
    assert.equal(google.all()[0], '이수아 이사 | 010-0000-1234');
  });

  test('of several entries of one person nothing is joined at Google, and a second address book takes nobody twice', async () => {
    const other = new FakeGoogle();
    other.account = { sub: 'google-2', email: 'work@example.com' };
    service.fetchImpl = (input, init) => (other.knows(input, init) ? other : google).fetch(input, init);
    try {
      google.put('1', '이수아', { phones: ['010-0000-1234'] });
      google.put('2', '이수아', { phones: ['010-0000-1234', '02-0000-1000'] });
      google.put('3', '수아', { phones: ['010-0000-3333'] });
      await connect();
      await allow();
      await turnOn();
      const [a, b] = [await person('이수아'), (await good(me('POST', '/search', { q: '수아' }))).people.find(({ name }) => name === '수아')];
      const { person: kept } = await good(me('POST', '/merge', { ids: [a.id, b.id], name: '이수아' }));
      await writer.tick();
      await quiet();
      assert.deepEqual([google.all().length, google.writes.every(({ path }) => path.endsWith(':updateContact'))], [3, true]);
      // A number taken away goes from each entry; a new one comes to the first only.
      await save('이수아', { phones: [mobile('010-0000-9999')], removed: [kept.view.phones.find(phone => phone.value === '010-0000-1234').key] });
      const phones = [...google.people.values()].map(({ person }) => person.phoneNumbers.map(phone => phone.value).join(' '));
      assert.deepEqual([phones.join(' ').includes('1234'), phones.join(' ').split('9999').length - 1, google.all().length], [false, 1, 3]);

      // A second Google account, where AWB writes too.
      other.put('x', '박지훈', { phones: ['010-0000-5678'] });
      const { url, cookie } = await begin();
      await back(other.consent(url), cookie);
      await settled();
      const { id } = (await sources()).google[1];
      // SQLite's clock has whole seconds, and the two came within one.
      await ds.getRepository('ContactConnection').update({ id }, { created_at: new Date(Date.now() + MINUTE) });
      const way = await begin({ write: id });
      assert.equal((await back(other.consent(way.url), way.cookie)).headers.get('location'), '/contacts?connect=review');
      await settled();
      const there = await good(me('GET', `/connections/${id}/writes/review`));
      assert.deepEqual([there.changes, there.added, there.others.map(({ name }) => name)], [[], [], ['이수아']], 'whom the first account has is offered here, and not taken');
      await good(me('PUT', `/connections/${id}/writes`, { mode: 'on', revision: there.revision }));
      await add({ name: '새사람', phones: [mobile('010-0000-7777')] });
      await edit('박지훈', { name: '박지훈 차장' });
      await run();
      await run();
      assert.deepEqual([google.all().filter(text => text.startsWith('새')).length, other.all()], [1, ['박지훈 차장 | 010-0000-5678']]);
    } finally { service.fetchImpl = (...args) => google.fetch(...args); }
  });

  test('only the owner sees and decides it, and neither log nor event tells who it was about', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'] });
    await connect();
    await allow();
    await turnOn();
    await save('이수아', { name: '이수아 부장', phones: [mobile('010-0000-9999')] });
    const { id } = await connection();
    const { writes: [entry] } = await writes();
    const own = `/connections/${id}/writes`;
    for (const [method, path, body] of [['GET', own], ['GET', `${own}/review`], ['PUT', own, { mode: '' }], ['POST', `${own}/undo`, { ids: [entry.id] }], ['POST', `${own}/back`, { ids: [entry.person.id] }]]) {
      assert.deepEqual([(await lab.as(null)(method, path, body)).status, (await lab.as(lab.admin)(method, path, body)).status, (await lab.as(lab.admin, lab.foreign.id)(method, path, body)).status], [401, 403, 404], `${method} ${path}`);
    }
    assert.equal((await me('GET', `${own}/review`)).headers.get('cache-control'), 'no-store');
    for (const wrong of [{ mode: 'on' }, { mode: 'review' }, { mode: 'on', revision: 1, leave: ['이수아'] }]) assert.deepEqual(await me('PUT', own, wrong).then(({ status, body }) => [status, body]), [400, { error: 'contact_input' }]);
    assert.ok(!/이수아|0000-?9999|0000-?1234/.test(JSON.stringify(lab.app.get(LogService).query({}))));
  });
});
