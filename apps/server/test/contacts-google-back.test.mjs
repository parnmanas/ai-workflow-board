import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { ago, emptyGoogle, MINUTE, mobile, openGoogleWrites } from './helpers/google-writes.mjs';
import { until } from './helpers/until.mjs';

// docs/contacts.md, "되돌리기" — what AWB wrote at Google goes back to what was there before, to the letter, and nothing the owner has
// written there since goes with it. Also where Google's answer never came. Everybody here is made up.

describe('Contacts: Google, and the way back', { timeout: 180_000 }, () => {
  let google, me, ds, service, writer, good, sources, begin, back, connect, sync, person, card, edit, add, numbers, row, make, writes, status, allow, settled, quiet, turnOn, save, start, run, takeBack, log, keyOf, merge, split, everybody, connection, lab, close;
  const fresh = async () => { google = emptyGoogle(); await lab.wipe(); };
  const at = id => google.people.get(id).person;
  /** The minute has come when AWB tries again after something went wrong. */
  const minute = async () => { await make({ write_next_at: ago(1).toISOString(), write_error: '' }); await writer.tick(); };
  const again = async () => { await minute(); return quiet(); };

  before(async () => {
    ({ lab, me, ds, service, writer, good, sources, connection, begin, back, connect, sync, person, card, edit, add, numbers, row, make, writes, status, allow, settled, quiet, turnOn, save, start, run, takeBack, log, keyOf, merge, split, everybody, close } = await openGoogleWrites(() => google));
  });
  beforeEach(fresh);
  after(() => close());

  test('taken back is what is still as AWB wrote it, when Google shows it, and also what was on its way', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1111'] });
    await start();
    await save('이수아', { jobs: [{ company: '나무전자' }], phones: [mobile('010-0000-2222')], emails: [{ value: 'sua@example.com', type: 'work' }] });
    // The owner makes something of their own of it at Google.
    const { organizations: [job], phoneNumbers } = at('1');
    google.edit('1', { organizations: [{ ...job, title: '이사' }], phoneNumbers: phoneNumbers.map(phone => phone.value.endsWith('2222') ? { ...phone, type: '남편' } : phone) });
    await good(sync());
    await takeBack();
    assert.deepEqual([google.all(), at('1').organizations[0].title, at('1').phoneNumbers[1].type, at('1').emailAddresses], [['이수아 | 010-0000-1111 010-0000-2222 | 나무전자'], '이사', '남편', []]);

    // Google answers with how they were before the last change for some minutes. What is to go back waits for that.
    await fresh();
    google.put('1', '이수아', { phones: ['010-0000-1111'] });
    await start();
    await save('이수아', { name: '이수아 부장' });
    google.slow = true;
    await save('이수아', { name: '이수아 이사' });
    await writes('/undo', 'POST', {});
    const states = async () => (await log()).map(([, state]) => state);
    for (let n = 0; n < 5; n++) { await until(async () => !(await row()).lease_until); await writer.tick(); }
    assert.deepEqual([google.all(), await states()], [['이수아 이사 | 010-0000-1111'], ['undo', 'undo']]);
    google.slow = false;
    google.settle();
    await quiet();
    assert.deepEqual([google.all(), await states()], [['이수아 | 010-0000-1111'], ['undone', 'undone']]);

    // Google does not take it: it stays what AWB wrote, and the owner can try again.
    await writes('/back', 'POST', { ids: [(await person('이수아')).id] });
    await quiet();
    google.onWrite = ({ json }) => json({ error: { code: 400, status: 'INVALID_ARGUMENT' } }, 400);
    await takeBack();
    assert.deepEqual([google.all(), (await writes()).undoable], [['이수아 이사 | 010-0000-1111'], 1]);
    google.onWrite = null;
    await takeBack();
    assert.deepEqual([google.all(), (await writes()).undoable], [['이수아 | 010-0000-1111'], 0]);

    // Switched off and all taken back, while the second of three is on its way.
    await fresh();
    for (const [n, name] of ['가나다', '나다라', '다라마'].entries()) google.put(String(n + 1), name);
    await start();
    for (const name of ['가나다', '나다라', '다라마']) await edit(name, { name: `${name} 부장` });
    const { go, here } = google.holdAt(2), running = writer.tick();
    await here;
    await writes('', 'PUT', { mode: '' });
    await writes('/undo', 'POST', {});
    await writes('/undo', 'POST', {});
    go();
    await running;
    await quiet();
    assert.deepEqual([google.all(), await states(), (await status()).busy], [['가나다', '나다라', '다라마'], ['undone', 'undone'], false]);
  });

  test('Google gives an entry another id: it is the same person, and what was written there can still be taken back', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1111'] });
    await start();
    await save('이수아', { name: '이수아 부장' });
    google.move('1', 'c1');
    await good(sync());
    assert.deepEqual([(await person('이수아')).sources, (await person('이수아')).notice, (await good(me('POST', '/search', {}))).total], [['manual', 'google'], '', 1]);
    await takeBack();
    assert.deepEqual([google.all(), await log()], [['이수아 | 010-0000-1111'], [['change', 'undone', 'name: 이수아 → 이수아 부장']]]);
    // Without an import in between, the answer itself tells it.
    await writes('/back', 'POST', { ids: [(await person('이수아')).id] });
    await quiet();
    google.move('c1', 'c2');
    await save('이수아', { phones: [mobile('010-0000-2222')] });
    assert.deepEqual([google.all(), (await good(me('POST', '/search', {}))).total, (await writes()).writes[0].google_id], [['이수아 부장 | 010-0000-1111 010-0000-2222'], 1, 'c2']);
    await good(sync());
    assert.deepEqual([(await connection()).last_result.added, (await person('이수아')).notice], [0, '']);
  });

  test('an answer that never came is found by the next import; only what is different after that is the owner\'s word', async () => {
    // The owner had named the one of them here before. On one card they are called what the other one is called.
    google.put('1', '민지', { phones: ['010-0000-1111'] });
    await start();
    await save('민지', { name: '김민지' });
    await add({ name: '이수아', phones: [mobile('010-0000-2222')] });
    const joined = await merge(['김민지', '이수아'], '이수아');
    google.lost = true;
    await run();
    assert.deepEqual([google.all(), (await status()).error], [['이수아 | 010-0000-1111 010-0000-2222'], 'unavailable']);
    await good(sync());
    assert.deepEqual((await log())[0], ['change', 'done', 'name: 김민지 → 이수아', 'phone: - → 010-0000-2222']);
    await split(joined);
    assert.deepEqual(await everybody(), { 김민지: '010-0000-1111', 이수아: '010-0000-2222' });
    await again();
    assert.deepEqual(google.all(), ['김민지 | 010-0000-1111', '이수아 | 010-0000-2222']);

    // What AWB took away there is put back by the owner, before AWB knows that it was gone.
    await fresh();
    google.put('1', '이수아', { phones: ['010-0000-1111', '02-0000-1000'] });
    await start();
    google.lost = true;
    await save('이수아', { name: '이수아 부장', removed: [await keyOf('이수아', '02-0000-1000')] });
    assert.deepEqual(google.all(), ['이수아 부장 | 010-0000-1111']);
    google.edit('1', { phoneNumbers: ['010-0000-1111', '02-0000-1000'].map(mobile) });
    await good(sync());
    assert.deepEqual(await numbers('이수아'), ['010-0000-1111', '02-0000-1000']);
    await again();
    assert.deepEqual([google.all(), google.writes.length], [['이수아 부장 | 010-0000-1111 02-0000-1000'], 1]);
  });

  test('where nothing at Google tells whether an unanswered write arrived, it counts after ten minutes, and can be taken back', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1111'], emails: ['sua@example.com'] });
    await start();
    google.lost = true;
    await save('이수아', { removed: [await keyOf('이수아', 'sua@example.com')], phones: [mobile('010-0000-2222')] });
    // The owner takes away the number that it brought: now a mail address is gone, and that is all.
    google.edit('1', { phoneNumbers: [mobile('010-0000-1111')] });
    for (const minutes of [5, 5, 15]) {
      assert.deepEqual([await log(), google.writes.length], [[], 1]);
      await ds.getRepository('ContactWrite').update({ state: 'sending' }, { created_at: ago(minutes) });
      await minute();
    }
    await quiet();
    // AWB has the number, and nobody has told it otherwise.
    assert.deepEqual([google.all(), await log()], [['이수아 | 010-0000-1111 010-0000-2222'], [['change', 'done', 'phone: - → 010-0000-2222'], ['change', 'done', 'phone: - → 010-0000-2222', 'email: sua@example.com → -']]]);
    await takeBack();
    assert.deepEqual([google.all(), at('1').emailAddresses.map(({ value }) => value), (await writes()).undoable], [['이수아 | 010-0000-1111'], ['sua@example.com'], 0]);
  });

  test('without an answer, a write can be taken back as well, as soon as Google tells how they are', async () => {
    for (const soon of [false, true]) {
      await fresh();
      google.put('1', '이수아', { phones: ['010-0000-1111'] });
      await start();
      google.slow = google.lost = true;
      await save('이수아', { name: '이수아 부장', removed: [await keyOf('이수아', '010-0000-1111')], phones: [mobile('010-0000-2222')] });
      assert.deepEqual(google.all(), ['이수아 부장 | 010-0000-2222'], 'Google took it');
      if (soon) await writes('/undo', 'POST', {});
      // Until then Google answers with how they were before, and that is no proof of anything.
      for (let n = 0; n < 4; n++) { await until(async () => !(await row()).lease_until); await minute(); }
      assert.deepEqual([google.all(), (await writes()).writes.filter(({ state }) => state !== 'undo')], [['이수아 부장 | 010-0000-2222'], []]);
      google.slow = false;
      google.settle();
      await again();
      if (!soon) await takeBack();
      assert.deepEqual([google.all(), (await log()).map(([, state]) => state)], [['이수아 | 010-0000-1111'], ['undone']], String(soon));
    }
  });

  test('before something is taken back, what the owner has changed at Google comes in, and AWB does not write over it', async () => {
    google.put('1', '김민지', { phones: ['010-0000-1111'] });
    await start();
    await save('김민지', { emails: [{ value: 'minji@example.com', type: 'work' }] });
    await add({ name: '이수아', phones: [mobile('010-0000-2222')] });
    const joined = await merge(['김민지', '이수아'], '김민지');
    await run();
    google.edit('1', { emailAddresses: [{ value: 'kim@example.com', type: 'work' }] });
    await split(joined);
    await run();
    assert.deepEqual([google.all(), at('1').emailAddresses.map(({ value }) => value), (await card('김민지')).view.emails.map(({ value }) => value)], [['김민지 | 010-0000-1111', '이수아 | 010-0000-2222'], ['kim@example.com'], ['kim@example.com']]);
  });

  test('what comes back is what was there to the letter, also where AWB shows less of it', async () => {
    const own = { source: { type: 'CONTACT', id: '1' } }, item = (value, type) => ({ metadata: own, value, type });
    const long = `https://maps.example.com/place/${'a1b2c3d4e5'.repeat(60)}/END`, many = '010-0000-1111 / 02-0000-1000 / 02-0000-1001 / 02-0000-1002 / 031-0000-1003';
    for (const [was, values] of [
      [{ urls: [item(long, 'homePage')] }, {}],
      [{ phoneNumbers: [item(many, 'mobile')] }, { phones: [mobile('010-0000-3333')] }],
      [{ phoneNumbers: [item('010-0000-1111', 'mobile'), item('010-0000-1111', 'work')] }, { phones: [mobile('010-0000-2222')] }],
    ]) {
      await fresh();
      google.put('1', '이수아', was);
      await start();
      const { view } = await card('이수아'), [shown] = [...view.phones, ...view.urls];
      await save('이수아', { removed: [shown.key], ...values });
      const [field] = Object.keys(was);
      assert.deepEqual(at('1')[field].map(({ value }) => value), (values.phones ?? []).map(({ value }) => value));
      await takeBack();
      assert.deepEqual(at('1')[field].map(({ value, type }) => `${value} ${type}`).sort(), was[field].map(({ value, type }) => `${value} ${type}`).sort());
    }
  });

  test('somebody who was deleted here is put back at Google too, and is not written about again when they are restored', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1111'] });
    google.put('2', '박지훈', { phones: ['010-0000-3333'] });
    await start();
    const was = google.all();
    await save('이수아', { name: '이수아 부장', removed: [await keyOf('이수아', '010-0000-1111')], phones: [mobile('010-0000-2222')] });
    await save('박지훈', { name: '박지훈 차장' });
    const [gone, trashed] = [(await person('이수아')).id, (await person('박지훈')).id];
    for (const id of [gone, trashed]) await good(me('DELETE', `/${id}`));
    await good(me('DELETE', `/trash/${gone}`));
    await takeBack();
    assert.deepEqual([google.all(), (await writes()).writes.map(({ person, state }) => [person?.name ?? null, state])], [was, [['박지훈 차장', 'undone'], [null, 'undone']]]);
    await good(me('POST', `/trash/${trashed}/restore`));
    await run();
    assert.deepEqual(google.all(), was);
  });

  test('while something is still to be put back, the connection stays: nobody could do it without', async () => {
    for (const name of ['가나다', '나다라']) google.put(name === '가나다' ? '1' : '2', name);
    await start();
    for (const name of ['가나다', '나다라']) await edit(name, { name: `${name} 부장` });
    await run();
    const { id } = await row(), leave = async (query = '') => { const { status, body } = await me('DELETE', `/connections/${id}${query}`); return [status, body.error]; };
    const { go, here } = google.holdAt(1);
    await writes('/undo', 'POST', {});
    await here;
    assert.deepEqual([await leave(), await leave('?purge=1')], [[409, 'contact_taking_back'], [409, 'contact_taking_back']]);
    go();
    await quiet();
    assert.deepEqual(google.all(), ['가나다', '나다라']);
    // Without Google's consent nothing can be put back, and nobody has to stay for that.
    await writes('/back', 'POST', { ids: [(await person('가나다')).id] });
    await quiet();
    google.end();
    await takeBack();
    assert.deepEqual([(await status()).error, google.all(), await leave('?purge=1'), await ds.getRepository('ContactWrite').count()], ['reconnect', ['가나다 부장', '나다라'], [200, undefined], 0]);
  });

  test('left out or taken back at one Google account, somebody stays so there, whatever is decided at another', async () => {
    const other = Object.assign(emptyGoogle(), { account: { sub: 'google-2', email: 'work@example.com' } });
    service.fetchImpl = (input, init) => (other.knows(input, init) ? other : google).fetch(input, init);
    try {
      google.put('1', '이수아', { phones: ['010-0000-1111'] });
      other.put('x', '이수아', { phones: ['010-0000-1111'] });
      await connect();
      const first = await begin();
      await back(other.consent(first.url), first.cookie);
      await settled();
      const { id } = (await sources()).google[1];
      await ds.getRepository('ContactConnection').update({ id }, { created_at: new Date(Date.now() + MINUTE) });
      await edit('이수아', { name: '이수아 부장' });
      await allow();
      const way = await begin({ write: id });
      await back(other.consent(way.url), way.cookie);
      await settled();
      const there = (path, method, body) => good(me(method, `/connections/${id}/writes${path}`, body)), people = [(await person('이수아')).id];
      const turnOnThere = async take => { const { revision } = await there('/review', 'GET'); await there('', 'PUT', { mode: 'on', revision, leave: [], take }); await quiet(); };

      // Left out at the first, ticked at the second.
      await turnOn({ leave: people });
      await turnOnThere(people);
      assert.deepEqual([google.all(), other.all()], [['이수아 | 010-0000-1111'], ['이수아 부장 | 010-0000-1111']]);
      await writes('/back', 'POST', { ids: people });
      await quiet();
      assert.deepEqual(google.all(), ['이수아 부장 | 010-0000-1111']);
      // Taken back at the first, and "save again" at the second.
      await takeBack();
      await there('/back', 'POST', { ids: people });
      await quiet();
      await run();
      assert.deepEqual([google.all(), other.all()], [['이수아 | 010-0000-1111'], ['이수아 부장 | 010-0000-1111']]);
    } finally { service.fetchImpl = (...args) => google.fetch(...args); }
  });
});
