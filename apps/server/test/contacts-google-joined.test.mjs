import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { ago, MINUTE, emptyGoogle, mobile, openGoogleWrites } from './helpers/google-writes.mjs';

const { ContactSourcesService } = await import('../dist/modules/contacts/contact-sources.service.js');

// docs/contacts.md, "합치고 나누기" and "구글에도 저장" — several people on one card, while AWB writes at Google. Nothing of one person
// may stay with another once they are told apart, here or there. Everybody here is made up.

describe('Contacts: Google, and people who are one for a while', { timeout: 180_000 }, () => {
  let google, lab, me, ds, writer, good, sync, person, card, edit, add, numbers, make, writes, review, turnOn, quiet, save, start, run, takeBack, log, differences, keyOf, correct, merge, split, everybody, close;
  const fresh = async () => { google = emptyGoogle(); await lab.wipe(); };
  const at = id => google.people.get(id).person;
  /** More than thirty days go by: what was written until now cannot be taken back any more. */
  const later = () => lab.app.get(ContactSourcesService).sweep(Date.now() + 31 * 24 * 60 * MINUTE);
  /** Something happens in AWB at the very moment when the first write of this minute is on its way. The next minutes follow. */
  const during = async what => { const { go, here } = google.holdAt(1), running = writer.tick(); await here; await what(); go(); await running; google.onWrite = null; await quiet(); return run(); };

  before(async () => {
    ({ lab, me, ds, writer, good, sync, person, card, edit, add, numbers, make, writes, review, turnOn, quiet, save, start, run, takeBack, log, differences, keyOf, correct, merge, split, everybody, close } = await openGoogleWrites(() => google));
  });
  beforeEach(fresh);
  after(() => close());

  test('two people who were joined by mistake are at Google as they were, once they are two again', async () => {
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    google.put('2', '이수아', { phones: ['010-0000-2222'] });
    await start();
    const was = google.all();
    // One of the two is called that at Google already, and the other keeps their name there.
    let joined = await merge(['이수아', '김민지'], '이수아');
    await run();
    assert.deepEqual([google.all(), google.writes], [was, []]);
    await split(joined);
    // A name that none of them has goes into the first entry, and from there again. Here each has their own at once.
    joined = await merge(['이수아', '김민지'], '민지와 수아');
    await run();
    assert.deepEqual(google.all(), ['민지와 수아 | 010-0000-1111', '이수아 | 010-0000-2222']);
    const { person: one, other } = await split(joined);
    assert.deepEqual([[one.name, other.name].sort(), google.all()[0]], [['김민지', '이수아'], '민지와 수아 | 010-0000-1111']);
    await run();
    assert.deepEqual([google.all(), (await person('김민지')).sources, await log()], [was, ['google'], [['change', 'undone', 'name: 김민지 → 민지와 수아']]]);
    // Also when they are told apart while it is on its way there.
    joined = await merge(['이수아', '김민지'], '민지와 수아');
    await during(() => split(joined));
    assert.deepEqual([google.all(), (await person('김민지')).name], [was, '김민지']);

    // One of them is only in AWB: what was written for both goes from the one, and the other is added.
    await fresh();
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await start();
    await add({ name: '이수아', phones: [mobile('010-0000-2222')], emails: [{ value: 'sua@example.com', type: 'work' }] });
    joined = await merge(['김민지', '이수아'], '김민지');
    await run();
    assert.deepEqual([google.all(), at('1').emailAddresses.length], [['김민지 | 010-0000-1111 010-0000-2222'], 1]);
    // With the switch off nothing goes back by itself. AWB knows whose it is, and the list says what would change.
    await writes('', 'PUT', { mode: '' });
    await split(joined);
    assert.deepEqual([google.all(), await numbers('김민지'), (await card('김민지')).view.emails], [['김민지 | 010-0000-1111 010-0000-2222'], ['010-0000-1111'], []]);
    assert.deepEqual(await differences(), [['김민지', 'phone: 010-0000-2222 → -', 'email: sua@example.com → -'], ['이수아', 'name: - → 이수아', 'phone: - → 010-0000-2222', 'email: - → sua@example.com']]);
    await turnOn();
    assert.deepEqual([google.all(), at('1').emailAddresses], [['김민지 | 010-0000-1111', '이수아 | 010-0000-2222'], []]);

    // Both were only in AWB, and went there as one.
    await fresh();
    google.put('1', '가나다', { phones: ['010-0000-0001'] });
    await start();
    await add({ name: '김민지', phones: [mobile('010-0000-1111')] });
    await add({ name: '이수아', phones: [mobile('010-0000-2222')] });
    joined = await merge(['김민지', '이수아'], '김민지');
    await run();
    assert.deepEqual(google.all(), ['가나다 | 010-0000-0001', '김민지 | 010-0000-1111 010-0000-2222']);
    await split(joined);
    await run();
    assert.deepEqual(google.all(), ['가나다 | 010-0000-0001', '김민지 | 010-0000-1111', '이수아 | 010-0000-2222']);
  });

  test('a number taken away from one of two people stays the other\'s, joined and apart', async () => {
    // Whoever has a memo is the one who stays.
    for (const stays of ['김민지', '박서준']) {
      await fresh();
      google.put('1', '김민지', { phones: ['010-0000-1111', '02-0000-1000'] });
      google.put('2', '박서준', { phones: ['010-0000-2222', '02-0000-1000'] });
      await start();
      await edit(stays, { memo: '메모' });
      await save('박서준', { removed: [await keyOf('박서준', '02-0000-1000')] });
      const was = google.all(), count = google.writes.length;
      assert.deepEqual(was, ['김민지 | 010-0000-1111 02-0000-1000', '박서준 | 010-0000-2222']);
      const joined = await merge(['김민지', '박서준'], '김민지');
      await run();
      assert.deepEqual([google.all(), google.writes.length, await numbers('김민지')], [was, count, ['010-0000-1111', '010-0000-2222', '02-0000-1000']], stays);
      await split(joined);
      await run();
      assert.deepEqual([google.all(), google.writes.length, await numbers('김민지'), await numbers('박서준')], [was, count, ['010-0000-1111', '02-0000-1000'], ['010-0000-2222']], stays);
    }
  });

  test('what was left out when they were joined comes back; what was taken away since then stays away from both', async () => {
    google.put('1', '김민지', { phones: ['010-0000-1111', '02-0000-1000'] });
    google.put('2', '박서준', { phones: ['010-0000-2222', '02-0000-1000'] });
    await start();
    const was = google.all();
    let joined = await merge(['김민지', '박서준'], '김민지', [await keyOf('박서준', '010-0000-2222')]);
    await run();
    assert.deepEqual(google.all(), ['김민지 | 010-0000-1111 02-0000-1000', '박서준 | 02-0000-1000']);
    await split(joined);
    await run();
    assert.deepEqual(google.all(), was);

    joined = await merge(['김민지', '박서준'], '김민지');
    await save('김민지', { removed: [await keyOf('김민지', '02-0000-1000')] });
    const without = ['김민지 | 010-0000-1111', '박서준 | 010-0000-2222'], count = google.writes.length;
    assert.deepEqual(google.all(), without);
    await split(joined);
    await run();
    assert.deepEqual([google.all(), google.writes.length, await numbers('김민지'), await numbers('박서준')], [without, count, ['010-0000-1111'], ['010-0000-2222']]);
    // All of it taken back: it is there at both, and stays there.
    await takeBack();
    await edit('김민지', { memo: '메모' });
    await run();
    assert.deepEqual(google.all(), was);
  });

  test('what is corrected on a card of two belongs to whom it was about, and each of them is called what they were', async () => {
    // Both are at Google. The one with a memo is who stays.
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    google.put('2', '이수아', { phones: ['010-0000-2222'] });
    await start();
    await edit('김민지', { memo: '메모' });
    let joined = await merge(['김민지', '이수아'], '김민지');
    await correct('김민지', '010-0000-2222', { phones: [mobile('010-0000-2229')] });
    await split(joined);
    await run();
    assert.deepEqual([google.all(), await everybody()], [['김민지 | 010-0000-1111', '이수아 | 010-0000-2229'], { 김민지: '010-0000-1111', 이수아: '010-0000-2229' }]);

    // One of them was typed in here, and is at Google by now.
    const withGuest = async (more = {}) => {
      await fresh();
      google.put('1', '김민지', { phones: ['010-0000-1111'] });
      await start();
      await edit('김민지', { memo: '메모' });
      await add({ name: '이수아', phones: [mobile('010-0000-2222')], ...more });
    };
    await withGuest();
    await run();
    joined = await merge(['김민지', '이수아'], '김민지');
    await correct('김민지', '010-0000-1111', { phones: [mobile('010-0000-1119')] });
    await split(joined);
    await run();
    assert.deepEqual([google.all(), await everybody()], [['김민지 | 010-0000-1119', '이수아 | 010-0000-2222'], { 김민지: '010-0000-1119', 이수아: '010-0000-2222' }]);

    // Or was never there: the number stood in the entry of the other one.
    await withGuest({ nickname: '수아' });
    joined = await merge(['김민지', '이수아'], '김민지');
    await run();
    await correct('김민지', '010-0000-2222', { phones: [mobile('010-0000-2229')] });
    assert.deepEqual(google.all(), ['김민지 | 010-0000-1111 010-0000-2229']);
    await save('김민지', { name: '김민지 부장' });
    await split(joined);
    await run();
    assert.deepEqual([google.all(), await everybody()], [['김민지 부장 | 010-0000-1111', '이수아 | 010-0000-2229'], { '김민지 부장': '010-0000-1111', 이수아: '010-0000-2229' }]);

    // Called what the other one is called: that is only the name for both of them.
    await withGuest();
    joined = await merge(['김민지', '이수아'], '김민지');
    await save('김민지', { name: '이수아' });
    assert.deepEqual(google.all(), ['이수아 | 010-0000-1111 010-0000-2222']);
    await split(joined);
    assert.deepEqual(await everybody(), { 김민지: '010-0000-1111', 이수아: '010-0000-2222' });
    await run();
    assert.deepEqual(google.all(), ['김민지 | 010-0000-1111', '이수아 | 010-0000-2222']);
    // At Google it is the name of whose entry it is, and the other one is called that as before.
    await withGuest();
    joined = await merge(['김민지', '이수아'], '김민지');
    await run();
    google.edit('1', { names: [{ givenName: '이수아' }] });
    await good(sync());
    const { person: one, other } = await split(joined);
    assert.deepEqual([one, other].map(({ name, phone }) => `${name} ${phone}`).sort(), ['이수아 010-0000-1111', '이수아 010-0000-2222']);
    await withGuest();
    joined = await merge(['김민지', '이수아'], '이수아');
    await run();
    google.edit('1', { names: [{ givenName: '수아네' }] });
    await good(sync());
    assert.equal((await person('이수아')).name, '수아네');
    await split(joined);
    assert.deepEqual(await everybody(), { 수아네: '010-0000-1111', 이수아: '010-0000-2222' });
  });

  test('a number that AWB once put into the entry of somebody else does not come back there, whatever is taken back', async () => {
    // The write that brought it can be taken back; it is older than thirty days; or both of them went to Google as one.
    for (const how of ['change', 'old', 'new']) {
      await fresh();
      if (how === 'new') google.put('9', '가나다', { phones: ['010-0000-0001'] }); else google.put('1', '김민지', { phones: ['010-0000-1111'] });
      await start();
      if (how === 'new') await add({ name: '김민지', phones: [mobile('010-0000-1111')] });
      await add({ name: '이수아', phones: [mobile('010-0000-2222')] });
      const entry = () => google.all().find(text => text.startsWith('김민지'));
      const joined = await merge(['김민지', '이수아'], '김민지');
      await run();
      assert.equal(entry(), '김민지 | 010-0000-1111 010-0000-2222', how);
      if (how === 'old') await later();
      await save('김민지', { removed: [await keyOf('김민지', '010-0000-2222')] });
      assert.equal(entry(), '김민지 | 010-0000-1111', how);
      await split(joined);
      await run();
      await takeBack();
      assert.deepEqual([entry(), await numbers('김민지'), (await writes()).undoable], ['김민지 | 010-0000-1111', ['010-0000-1111'], 0], how);
    }

    // And a name: what stood there before it is what comes back.
    await fresh();
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await start();
    await add({ name: '박서준', phones: [mobile('010-0000-3333')] });
    const joined = await merge(['김민지', '박서준'], '박서준');
    await run();
    await later();
    await save('박서준', { name: '박서준 부장' });
    assert.deepEqual(google.all(), ['박서준 부장 | 010-0000-1111 010-0000-3333']);
    await split(joined);
    await run();
    assert.deepEqual([google.all(), (await log()).filter(([kind]) => kind === 'change')], [['김민지 | 010-0000-1111', '박서준 부장 | 010-0000-3333'], [['change', 'done', 'phone: 010-0000-3333 → -'], ['change', 'undone', 'name: 박서준 → 박서준 부장']]]);
    await takeBack();
    assert.deepEqual([google.all(), (await writes()).undoable], [['김민지 | 010-0000-1111', '박서준 부장 | 010-0000-3333'], 0]);

    // Also when what was written in its place is a new name of their own.
    await fresh();
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await start();
    await add({ name: '이수아', phones: [mobile('010-0000-2222')] });
    const both = await merge(['김민지', '이수아'], '이수아');
    await run();
    await later();
    await writes('', 'PUT', { mode: '' });
    await split(both);
    await edit('김민지', { name: '김민지 부장' });
    await turnOn();
    assert.deepEqual(google.all(), ['김민지 부장 | 010-0000-1111', '이수아 | 010-0000-2222']);
    await takeBack();
    assert.deepEqual([google.all(), (await writes()).undoable], [['김민지 | 010-0000-1111', '이수아 | 010-0000-2222'], 0]);
  });

  test('what was written later about the same value goes back before it, so that in the end all is as it was', async () => {
    const book = () => [...google.people.values()].map(({ person }) => [person.names[0].displayName, ...['phoneNumbers', 'organizations'].flatMap(at => (person[at] ?? []).map(({ value, name }) => value ?? name)).sort()].join(' ')).sort();
    for (const [change, now] of [
      // A number that was left out when they were joined is typed in again, by itself or in the place of another one.
      [async () => save('김민지', { phones: [mobile('010-0000-1112')] }), '김민지 010-0000-1111 010-0000-1112 나무전자'],
      [async () => correct('김민지', '010-0000-1111', { phones: [mobile('010-0000-1112')] }), '김민지 010-0000-1112 나무전자'],
      // A company that was put in the place of another one goes again.
      [async () => { await correct('김민지', '나무전자', { jobs: [{ company: '바다상사' }], nickname: '지' }); await correct('김민지', '바다상사', {}); }, '김민지 010-0000-1111 010-0000-1112'],
    ]) {
      await fresh();
      google.put('1', '김민지', { phones: ['010-0000-1111', '010-0000-1112'], org: '나무전자' });
      google.put('2', '이수아', { phones: ['010-0000-2222'] });
      await start();
      await edit('김민지', { memo: '메모' });
      const was = book();
      const joined = await merge(['김민지', '이수아'], '김민지', [await keyOf('김민지', '010-0000-1112')]);
      await run();
      assert.equal(book()[0], '김민지 010-0000-1111 나무전자');
      await change();
      await split(joined);
      await run();
      assert.deepEqual(book(), [now, '이수아 010-0000-2222']);
      await takeBack();
      assert.deepEqual([book(), (await writes()).undoable], [was, 0], now);
    }
  });

  test('told apart while AWB is at somebody else: what was written for both goes back before anything new is written', async () => {
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    google.put('2', '가나다', { phones: ['010-0000-0001'] });
    await start();
    await add({ name: '이수아', phones: [mobile('010-0000-2222')] });
    const joined = await merge(['김민지', '이수아'], '이수아');
    await run();
    assert.deepEqual(google.all(), ['가나다 | 010-0000-0001', '이수아 | 010-0000-1111 010-0000-2222']);
    await edit('가나다', { nickname: '가' });
    await edit('이수아', { phones: [mobile('010-0000-2223')] });
    await during(() => split(joined));
    assert.deepEqual([google.all(), await log()], [['가나다 | 010-0000-0001', '김민지 | 010-0000-1111', '이수아 | 010-0000-2222 010-0000-2223'], [
      ['new', 'done', 'name: - → 이수아', 'phone: - → 010-0000-2222', 'phone: - → 010-0000-2223'], ['change', 'done', 'nickname: - → 가'], ['change', 'undone', 'name: 김민지 → 이수아', 'phone: - → 010-0000-2222'],
    ]]);
    await takeBack();
    assert.deepEqual(google.all()[1], '김민지 | 010-0000-1111');
  });

  test('somebody new whom AWB adds at Google is one person and keeps their entry, whoever they are joined with on the way', async () => {
    // No answer came, and Google's list does not have them yet. They are joined without the number that they came with.
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await start();
    await add({ name: '이수아', phones: [mobile('010-0000-2222')] });
    google.lag = google.lost = true;
    await run();
    let joined = await merge(['김민지', '이수아'], '이수아', [await keyOf('이수아', '010-0000-2222')]);
    google.settle();
    await good(sync());
    assert.deepEqual([await everybody(), (await person('이수아')).sources], [{ 이수아: '010-0000-1111' }, ['manual', 'google']]);
    await make({ write_next_at: ago(1).toISOString(), write_error: '' });
    await run();
    assert.deepEqual([google.all(), (await log()).at(-1)], [['김민지 | 010-0000-1111', '이수아'], ['new', 'done', 'name: - → 이수아', 'phone: - → 010-0000-2222']]);
    await split(joined);
    await run();
    assert.deepEqual([google.all(), await everybody()], [['김민지 | 010-0000-1111', '이수아 | 010-0000-2222'], { 김민지: '010-0000-1111', 이수아: '010-0000-2222' }]);

    // Joined into somebody who was here before them, while the request is on its way. Their entry goes with them again, though nothing
    // but their name is in it.
    await fresh();
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await start();
    await edit('김민지', { memo: '메모' });
    await add({ name: '이수아' });
    await during(async () => { joined = await merge(['김민지', '이수아'], '김민지'); });
    assert.deepEqual(google.all(), ['김민지 | 010-0000-1111', '이수아']);
    await split(joined);
    await run();
    assert.deepEqual([google.all(), google.writes.length, (await person('이수아')).sources, (await person('김민지')).sources], [['김민지 | 010-0000-1111', '이수아'], 1, ['manual', 'google'], ['google']]);

    // It never arrived, and the one with whom they are joined has come from Google since. Their entry is not the answer.
    await fresh();
    google.put('9', '가나다', { phones: ['010-0000-0001'] });
    await start();
    await add({ name: '이수아', phones: [mobile('010-0000-2222')] });
    google.onWrite = () => { google.onWrite = null; throw new Error('the line broke'); };
    await run();
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await good(sync());
    await merge(['김민지', '이수아'], '김민지');
    await make({ write_next_at: ago(1).toISOString(), write_error: '' });
    await writer.tick();
    assert.deepEqual([(await writes()).total, google.all()], [0, ['가나다 | 010-0000-0001', '김민지 | 010-0000-1111']]);
  });

  test('told apart after more than thirty days, they are at Google as they were, though nothing of it can be taken back', async () => {
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await start();
    await add({ name: '이수아', phones: [mobile('010-0000-2222')], emails: [{ value: 'sua@example.com', type: 'work' }] });
    const joined = await merge(['김민지', '이수아'], '이수아');
    await run();
    assert.deepEqual(google.all(), ['이수아 | 010-0000-1111 010-0000-2222']);
    assert.deepEqual((await card('이수아')).records.map(({ source, name }) => `${source} ${name}`), ['manual 이수아', 'google 김민지'], 'whose entry it is can still be seen where they are told apart');
    await later();
    assert.equal((await writes()).total, 0);
    await split(joined);
    assert.deepEqual(await everybody(), { 김민지: '010-0000-1111', 이수아: '010-0000-2222' }, 'here each has their own at once');
    await run();
    assert.deepEqual([google.all(), at('1').emailAddresses], [['김민지 | 010-0000-1111', '이수아 | 010-0000-2222'], []]);
  });

  test('a new number in the place of somebody else\'s stays when they are told apart, and the way back leads to what stood there first', async () => {
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await start();
    await edit('김민지', { memo: '메모' });
    await add({ name: '이수아', phones: [mobile('010-0000-2222')] });
    const joined = await merge(['김민지', '이수아'], '김민지');
    await save('김민지', { removed: [await keyOf('김민지', '010-0000-1111')] });
    assert.deepEqual([google.all(), (await log())[0].slice(2)], [['김민지 | 010-0000-2222'], ['phone: 010-0000-1111 → 010-0000-2222']]);
    await edit('김민지', { removed: [await keyOf('김민지', '010-0000-2222')] });
    await save('김민지', { phones: [mobile('010-0000-3333')] });
    assert.deepEqual([google.all(), (await log())[0].slice(2)], [['김민지 | 010-0000-3333'], ['phone: 010-0000-2222 → 010-0000-3333']]);
    await split(joined);
    await run();
    assert.deepEqual([google.all(), await numbers('김민지')], [['김민지 | 010-0000-3333', '이수아'], ['010-0000-3333']]);
    await takeBack();
    assert.deepEqual([google.all(), (await writes()).undoable], [['김민지 | 010-0000-1111', '이수아'], 0]);
  });

  test('of three people on a card each can go, in any order, and nothing of them stays with the others', async () => {
    const own = { 김민지: '010-0000-1111', 박서준: '010-0000-3333', 이수아: '010-0000-2222' }, apart = Object.entries(own).map(([name, value]) => `${name} | ${value}`);
    for (const [first, second] of [['김민지', '이수아'], ['이수아', '박서준'], ['박서준', '김민지']]) for (const [called, old] of [['이수아', false], ['이수아', true], ['박서준', true], ['셋이서', false]]) {
      await fresh();
      google.put('3', '박서준', { phones: [own.박서준] });
      await start();
      // Their entry is the newer one, and not the first on the card of all three.
      google.put('1', '김민지', { phones: [own.김민지] });
      await good(sync());
      await add({ name: '이수아', phones: [mobile(own.이수아)] });
      const entries = Object.fromEntries((await ds.getRepository('ContactRecord').find()).map(({ id, data }) => [JSON.parse(data).name, id]));
      await merge(['김민지', '이수아'], '이수아');
      await run();
      await merge(['이수아', '박서준'], called);
      await run();
      assert.deepEqual([(await everybody())[called].split(' ').sort(), await numbers(called)], [Object.values(own).sort(), Object.values(own).sort()]);
      if (old) await later();
      for (const name of [first, second]) {
        const { id, contact_id } = await ds.getRepository('ContactRecord').findOneByOrFail({ id: entries[name] });
        await good(me('POST', `/${contact_id}/split`, { records: [id] }));
        await run();
        if (name === second) break;
        // The other two are still one, and nothing of who has left is in an entry of theirs.
        for (const [entry, whose] of [['1', '김민지'], ['3', '박서준']]) for (const other of Object.keys(own)) {
          if (other !== whose && [other, whose].includes(first)) assert.ok(![other, own[other]].some(text => JSON.stringify(at(entry)).includes(text)), `${other} is in the entry of ${whose}: ${first}, ${called}, ${old}`);
        }
      }
      assert.deepEqual([await everybody(), google.all()], [own, apart], `${first}, ${second}, ${called}, ${old}`);
    }
  });

  test('an entry from elsewhere goes with whom it is about, also when their name and number stand in the entry of somebody else', async () => {
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await start();
    await edit('김민지', { memo: '민지에 대한 메모' });
    await add({ name: '이수아', phones: [mobile('010-0000-2222')], memo: '수아에 대한 메모' });
    await merge(['김민지', '이수아'], '이수아');
    await run();
    assert.deepEqual(google.all(), ['이수아 | 010-0000-1111 010-0000-2222']);
    const { token } = await good(me('POST', '/connections', { device_id: 'phone-0001', label: 'Galaxy' }), 201);
    await good(lab.as(null)('POST', '/ingest', { version: 1, snapshot: 'snapshot-1', part: 0, last: true, people: [{ id: 'a', name: '이수아', phones: [mobile('010-0000-2222')] }] }, { Authorization: `Bearer ${token}` }));
    const { id, records } = await card('이수아');
    assert.deepEqual(records.map(({ source }) => source), ['google', 'manual', 'phone']);
    await good(me('POST', `/${id}/split`, { records: [records[0].id] }));
    await run();
    assert.deepEqual([await card('김민지'), await card('이수아')].map(({ memo, records }) => [memo, records.map(({ source }) => source)]), [['민지에 대한 메모', ['google']], ['수아에 대한 메모', ['manual', 'phone']]]);
  });

  test('what goes from an entry because it is somebody else\'s stays gone, whatever the owner changes meanwhile', async () => {
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await start();
    await add({ name: '이수아', phones: [mobile('010-0000-2222')] });
    const joined = await merge(['김민지', '이수아'], '김민지');
    await run();
    await writes('', 'PUT', { mode: '' });
    await split(joined);
    const { revision } = await review(), { go, here } = google.holdAt(1);
    await writes('', 'PUT', { mode: 'on', revision });
    await here;
    await edit('김민지', { urls: [{ value: 'https://example.com', type: 'work' }] });
    go();
    await quiet();
    await run();
    assert.deepEqual([google.all(), (await log()).filter(([kind]) => kind === 'change')], [
      ['김민지 | 010-0000-1111', '이수아 | 010-0000-2222'], [['change', 'done', 'url: - → https://example.com'], ['change', 'done', 'phone: 010-0000-2222 → -'], ['change', 'done', 'phone: - → 010-0000-2222']],
    ]);
  });
});
