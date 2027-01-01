import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { ago, emptyGoogle, line, mobile, openGoogleWrites } from './helpers/google-writes.mjs';

// docs/contacts.md, "구글에도 저장" — people who are kept, corrected, deleted or typed in again while AWB writes at Google, and what the
// owner changes there themselves. Nothing they wrote at Google is lost without their seeing it first. Everybody here is made up.

describe('Contacts: Google, and what the owner does next', { timeout: 180_000 }, () => {
  let google, lab, me, writer, good, begin, back, connect, sync, person, card, edit, add, numbers, row, make, writes, allow, settled, quiet, review, turnOn, save, start, run, takeBack, log, differences, keyOf, correct, merge, split, close;
  const fresh = async () => { google = emptyGoogle(); await lab.wipe(); };
  const at = id => google.people.get(id).person;
  /** Something happens in AWB at the very moment when the first write of this minute is on its way. The next minutes follow. */
  const during = async what => { const { go, here } = google.holdAt(1), running = writer.tick(); await here; await what(); go(); await running; google.onWrite = null; await quiet(); return run(); };

  before(async () => {
    ({ lab, me, writer, good, begin, back, connect, sync, person, card, edit, add, numbers, row, make, writes, allow, settled, quiet, review, turnOn, save, start, run, takeBack, log, differences, keyOf, correct, merge, split, close } = await openGoogleWrites(() => google));
  });
  beforeEach(fresh);
  after(() => close());

  test('whom a source gave up and the owner keeps does not go to Google by itself, and what it said is not written there', async () => {
    google.put('1', '가나다', { phones: ['010-0000-0001'] });
    await connect();
    const { id: galaxy, token } = await good(me('POST', '/connections', { device_id: 'phone-0001', label: 'Galaxy' }), 201);
    let snapshots = 0;
    const send = (...people) => good(lab.as(null)('POST', '/ingest', { version: 1, snapshot: `snapshot-${++snapshots}`, part: 0, last: true, people: people.map(([name, value]) => ({ id: value, name, phones: [mobile(value)] })) }, { Authorization: `Bearer ${token}` }));
    await send(['박지훈', '010-0000-7777'], ['최하늘', '010-0000-8888'], ['한바다', '010-0000-9999']);
    await edit('박지훈', { memo: '메모' });
    await allow();
    await turnOn();
    // Two are deleted on the phone: one is kept, one comes back from the trash. Then the phone goes, and with it whom only it has.
    await send(['한바다', '010-0000-9999']);
    await good(me('POST', `/${(await person('박지훈')).id}/keep`));
    const [lost] = (await good(me('POST', '/search', { state: 'trash' }))).people;
    await good(me('POST', `/trash/${lost.id}/restore`));
    await edit('한바다', { memo: '메모' });
    await good(me('DELETE', `/connections/${galaxy}?purge=1`));
    await run();
    const kept = ['박지훈', '최하늘', '한바다'];
    assert.deepEqual([google.all(), google.writes, await Promise.all(kept.map(async q => (await person(q)).sources))], [['가나다 | 010-0000-0001'], [], kept.map(() => ['manual'])]);
    const { added, others } = await review();
    assert.deepEqual([added, others.map(({ name }) => name)], [[], kept], 'the owner picks them');
    await turnOn({ take: [others[0].id] });
    assert.deepEqual(google.all(), ['가나다 | 010-0000-0001', '박지훈 | 010-0000-7777']);

    // Deleted at Google and kept here, and months later entered there anew as they are now: nothing old is added.
    google.put('2', '이수아', { phones: ['010-0000-1111', '02-0000-5555'], org: '가람상사' });
    await good(sync());
    await edit('이수아', { memo: '메모' });
    google.remove('2');
    await good(sync());
    await good(me('POST', `/${(await person('이수아')).id}/keep`));
    google.put('5', '이수아', { phones: ['010-0000-1111'], org: '나무전자' });
    const count = google.writes.length;
    await good(sync());
    await run();
    assert.deepEqual([google.all()[2], google.writes.length, await numbers('이수아'), (await person('이수아')).company], ['이수아 | 010-0000-1111 | 나무전자', count, ['010-0000-1111', '02-0000-5555'], '나무전자']);
    // What the owner types from now on goes there.
    await save('이수아', { phones: [mobile('010-0000-2222')] });
    assert.equal(google.all()[2], '이수아 | 010-0000-1111 010-0000-2222 | 나무전자');
  });

  test('what the owner changes while AWB writes is what counts, for those who wait and for the one on the way', async () => {
    google.put('1', '가나다', { phones: ['010-0000-0001'] });
    google.put('2', '이수아', { phones: ['010-0000-1111'] });
    await start();
    await edit('가나다', { emails: [{ value: 'a@example.com', type: 'work' }] });
    await edit('이수아', { phones: [mobile('010-0000-9999')] });
    await add({ name: '박시험', phones: [mobile('010-0000-5555')] });
    await add({ name: '수아 팀장', phones: [mobile('010-0000-6666')] });
    await during(async () => {
      await edit('이수아', { removed: [await keyOf('이수아', '010-0000-9999')], phones: [mobile('010-0000-2222')] });
      await good(me('DELETE', `/${(await person('박시험')).id}`));
      await merge(['이수아', '수아 팀장'], '이수아');
    });
    assert.deepEqual(google.all().map(text => text.split(' | ').map(part => part.split(' ').sort().join(' ')).join(' | ')), ['가나다 | 010-0000-0001', '이수아 | 010-0000-1111 010-0000-2222 010-0000-6666']);
    assert.ok(!/9999|박시험/.test(JSON.stringify(google.writes)), 'the wrong number was never sent');

    // Somebody is written just now: what AWB does not say any more goes back, and then comes what it says.
    await edit('가나다', { name: '가나다 부장', phones: [mobile('010-0000-3333')] });
    await during(async () => edit('가나다', { name: '가나다 이사', removed: [await keyOf('가나다', '010-0000-3333')] }));
    assert.deepEqual([google.all()[0], (await log()).slice(0, 2)], ['가나다 이사 | 010-0000-0001', [['change', 'done', 'name: 가나다 → 가나다 이사'], ['change', 'undone', 'name: 가나다 → 가나다 부장', 'phone: - → 010-0000-3333']]]);
    // Something else is no reason for that.
    await edit('가나다', { name: '가나다 대표' });
    const count = google.writes.length;
    await during(() => edit('가나다', { urls: [{ value: 'https://example.com', type: 'work' }] }));
    assert.deepEqual([google.all()[0], google.writes.length - count, (await log()).slice(0, 2)], ['가나다 대표 | 010-0000-0001', 2, [['change', 'done', 'url: - → https://example.com'], ['change', 'done', 'name: 가나다 이사 → 가나다 대표']]]);

    // Somebody new is corrected, or joined into somebody else, just as they are added.
    await add({ name: '새사람', phones: [mobile('010-0000-7777')] });
    await during(async () => edit('새사람', { removed: [await keyOf('새사람', '010-0000-7777')], phones: [mobile('010-0000-8888')] }));
    assert.deepEqual([google.all()[1], (await person('새사람')).sources], ['새사람 | 010-0000-8888', ['manual', 'google']]);
    await add({ name: '또한명', phones: [mobile('010-0000-4444')] });
    await during(() => merge(['새사람', '또한명'], '새사람'));
    assert.deepEqual([google.all().filter(text => /새사람|또한명/.test(text)), await numbers('새사람')], [['또한명 | 010-0000-4444', '새사람 | 010-0000-8888'], ['010-0000-4444', '010-0000-8888']], 'AWB deletes nobody at Google');
  });

  test('a name goes there in parts only if it reads the same then; the way back and a later name at Google work for all', async () => {
    // A surname. The whole name or a company in the field for the surname, as some phones write it.
    for (const [family, given, typed, sent] of [
      ['김', '도현', '김도현 이사', '김|도현 이사'], ['김', '도현', '김 도현 이사', '|김 도현 이사'], ['김도현', '', '김도현 이사', '|김도현 이사'], ['김도현', '부장', '김도현 이사', '|김도현 이사'], ['가람상사', '김도현', '가람상사 김도현 이사', '|가람상사 김도현 이사'],
    ]) {
      await fresh();
      google.put('1', '-', { phones: ['010-0000-1234'] });
      google.edit('1', { names: [{ familyName: family, ...(given ? { givenName: given } : {}) }] });
      await start();
      const parts = () => { const { familyName = '', givenName = '' } = at('1').names[0]; return `${familyName}|${givenName}`; };
      const q = '0000-1234', was = (await person(q)).name;
      // The answer of Google does not arrive, and AWB finds out by itself that it was a yes.
      google.lost = true;
      await save(q, { name: typed, phones: [mobile('010-0000-3333')] });
      await make({ write_next_at: ago(1).toISOString(), write_error: '' });
      await run();
      assert.deepEqual([parts(), google.writes.length, (await person(q)).name, await log()], [sent, 1, typed, [['change', 'done', `name: ${was} → ${typed}`, 'phone: - → 010-0000-3333']]], sent);
      await takeBack();
      assert.deepEqual([parts(), at('1').phoneNumbers.length, (await writes()).undoable], [`${family}|${given}`, 1, 0], sent);
      await writes('/back', 'POST', { ids: [(await person(q)).id] });
      await quiet();
      assert.deepEqual([parts(), at('1').phoneNumbers.length], [sent, 2], sent);
      // The owner renames them at Google, and that is how they are called from now on.
      google.edit('1', { names: [{ familyName: '김', givenName: '도현 상무' }] });
      await good(sync());
      await save(q, { emails: [{ value: 'd@example.com', type: 'work' }] });
      assert.deepEqual([parts(), (await person(q)).name], ['김|도현 상무', '김도현 상무'], sent);
    }
  });

  test('of several posts at a company or writings of a number AWB changes the one it shows, and takes away all', async () => {
    google.put('1', '이수아');
    google.edit('1', {
      phoneNumbers: [{ value: '02-0000-1000', type: 'main' }, { value: '010-0000-1111', type: 'mobile' }, { value: '02-0000-1000 내선 12', type: 'work' }],
      organizations: [{ name: '가람상사', title: '사원', startDate: { year: 2010 }, endDate: { year: 2015 } }, { metadata: { sourcePrimary: true }, name: '가람상사', department: '영업팀', title: '팀장' }],
    });
    await start();
    const was = structuredClone(at('1'));
    const posts = () => at('1').organizations.map(({ name, title, metadata }) => `${name}/${title}${metadata.sourcePrimary ? '*' : ''}`);
    const steps = async () => (await log())[0].slice(2);
    const { view } = await card('이수아');
    assert.deepEqual([view.jobs.map(job => job.title), view.phones.map(phone => phone.value)], [['팀장'], ['010-0000-1111', '02-0000-1000']]);
    await save('이수아', { removed: [view.jobs[0].key], jobs: [{ company: '가람상사', department: '영업팀', title: '이사' }] });
    assert.deepEqual([posts(), await steps()], [['가람상사/사원', '가람상사/이사*'], ['job: 가람상사/팀장 → 가람상사/이사']]);
    await save('이수아', { removed: [view.jobs[0].key], jobs: [{ company: '나무전자', title: '대표' }] });
    assert.deepEqual([posts(), await steps()], [['나무전자/대표*'], ['job: 가람상사/이사 → 나무전자/대표', 'job: 가람상사/사원 → -']]);
    await save('이수아', { removed: [view.phones[1].key] });
    assert.deepEqual([at('1').phoneNumbers.map(phone => phone.value), await steps()], [['010-0000-1111'], ['phone: 02-0000-1000 → -', 'phone: 02-0000-1000 내선 12 → -']]);
    await takeBack();
    assert.deepEqual([at('1').phoneNumbers, at('1').organizations], [was.phoneNumbers, was.organizations], 'in their order, with the same main one');
  });

  test('another writing of a nickname, labels of the owner\'s own, and somebody typed in who is at Google already', async () => {
    const own = { source: { type: 'CONTACT', id: '1' } };
    google.put('1', '이수아', { nicknames: [{ metadata: own, value: 'danny' }], phoneNumbers: [{ metadata: own, value: '02-0000-1000', type: '회사 직통' }, { metadata: own, value: '010-0000-1111', type: '업무폰' }], emails: ['sua@example.com'] });
    await start();
    const nickname = async value => save('이수아', { nickname: value, removed: [(await card('이수아')).view.nicknames[0].key] });
    for (const value of ['Danny', '수아쌤', 'danny']) { await nickname(value); assert.deepEqual([at('1').nicknames.map(item => item.value), (await card('이수아')).view.nicknames[0].value], [[value], value]); }

    // A wrong digit is corrected. What the owner calls this number at Google stays.
    const phones = () => at('1').phoneNumbers.map(({ value, type }) => `${value} ${type}`);
    const old = (await card('이수아')).view.phones.find(phone => phone.value === '02-0000-1000');
    await save('이수아', { removed: [old.key], phones: [{ value: '02-0000-1009', type: old.type }] });
    assert.deepEqual(phones(), ['02-0000-1009 회사 직통', '010-0000-1111 업무폰']);
    // The form of a new contact comes with the usual kinds. They are here already, and one number is new.
    const count = google.writes.length;
    await add({ name: '이수아', phones: [mobile('010-0000-1111')], emails: [{ value: 'sua@example.com', type: 'other' }] });
    await run();
    assert.deepEqual([phones(), at('1').emailAddresses[0].type, google.writes.length, google.all().length], [['02-0000-1009 회사 직통', '010-0000-1111 업무폰'], 'work', count, 1]);
    // A number that was taken away is there again when it is typed in again.
    await save('이수아', { removed: [await keyOf('이수아', '02-0000-1009')] });
    await add({ name: '이수아', phones: [mobile('010-0000-1111'), { value: '02-0000-1009', type: 'work' }] });
    await run();
    assert.deepEqual([phones(), await numbers('이수아')], [['010-0000-1111 업무폰', '02-0000-1009 work'], ['010-0000-1111', '02-0000-1009']]);
  });

  test('deleted here for good and typed in again, somebody is at Google once', async () => {
    for (const [n, name] of ['이수아', '박지훈', '정민'].entries()) google.put(String(n + 1), name, { phones: [`010-0000-111${n}`] });
    await start();
    google.edit('1', { emailAddresses: [{ value: 'sua@example.com', type: 'work' }] });
    for (const name of ['이수아', '박지훈', '정민']) { const { id } = await person(name); await good(me('DELETE', `/${id}`)); await good(me('DELETE', `/trash/${id}`)); }
    google.remove('3');
    await run();
    await add({ name: '이수아', phones: [mobile('010-0000-1110'), mobile('010-0000-2222')] });
    await add({ name: '정민', phones: [mobile('010-0000-1112')] });
    await run();
    assert.deepEqual(google.all(), ['박지훈 | 010-0000-1111', '이수아 | 010-0000-1110 010-0000-2222', '정민 | 010-0000-1112'], 'who is not there any more is added');
    assert.deepEqual([(await person('이수아')).sources, (await card('이수아')).email, (await person('박지훈'))], [['manual', 'google'], 'sua@example.com', undefined], 'nobody else comes back with them');
    await good(sync());
    assert.equal((await good(me('POST', '/search', {}))).total, 2);
    // Also as one of two on a card: the entry goes with whom it is about.
    await add({ name: '가나다', phones: [mobile('010-0000-0001')] });
    await add({ name: '박지훈', phones: [mobile('010-0000-1111')] });
    const joined = await merge(['가나다', '박지훈'], '가나다');
    await run();
    await split(joined);
    await run();
    assert.deepEqual([google.all(), (await person('박지훈')).sources], [['가나다 | 010-0000-0001', '박지훈 | 010-0000-1111', '이수아 | 010-0000-1110 010-0000-2222', '정민 | 010-0000-1112'], ['manual', 'google']]);
  });

  test('what the owner changes at Google while AWB does not write is in the list before AWB writes again', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1111', '02-0000-1000'] });
    await start();
    await save('이수아', { name: '이수아 부장', removed: [await keyOf('이수아', '02-0000-1000')] });
    await writes('', 'PUT', { mode: '' });
    google.edit('1', { names: [{ givenName: '이수아 이사' }], phoneNumbers: [mobile('010-0000-1111'), { value: '02-0000-1000', type: 'work' }] });
    await good(sync());
    assert.deepEqual(await differences(), [['이수아 부장', 'name: 이수아 이사 → 이수아 부장', 'phone: 02-0000-1000 → -']]);
    // Left out, they stay as the owner has them there, also when something else of them changes here.
    await turnOn({ leave: [(await person('이수아')).id] });
    await save('이수아', { emails: [{ value: 'sua@example.com', type: 'work' }] });
    const [out] = (await writes()).out;
    assert.deepEqual([google.all(), out.name, out.steps.map(line)], [['이수아 이사 | 010-0000-1111 02-0000-1000'], '이수아 부장', ['name: 이수아 이사 → 이수아 부장', 'phone: 02-0000-1000 → -', 'email: - → sua@example.com']]);

    // Disconnected, and connected again later.
    await fresh();
    google.put('1', '이수아', { phones: ['010-0000-1111'] });
    await start();
    await save('이수아', { name: '이수아 부장' });
    await good(me('DELETE', `/connections/${(await row()).id}`));
    google.edit('1', { names: [{ givenName: '이수아 이사' }] });
    const { url, cookie } = await begin();
    await back(google.consent(url), cookie);
    await settled();
    await allow();
    assert.deepEqual([await differences(), google.all()], [[['이수아 부장', 'name: 이수아 이사 → 이수아 부장']], ['이수아 이사 | 010-0000-1111']]);
  });

  test('what is changed at Google while the list of changes is open is not written over: nobody has seen that it goes', async () => {
    // Also when the yes to the list comes long after the last import.
    for (const minutes of [0, 20]) {
      await fresh();
      google.put('1', '이수아', { phones: ['010-0000-1111'], organizations: [{ metadata: { source: { type: 'CONTACT', id: '1' } }, name: '가람상사', title: '과장' }] });
      google.put('2', '박지훈', { phones: ['010-0000-3333'] });
      await connect();
      await edit('이수아', { name: '이수아 부장', jobs: [{ company: '가람상사', title: '부장' }] });
      await edit('박지훈', { name: '박지훈 차장' });
      await allow();
      const { revision } = await review();
      google.edit('1', { names: [{ givenName: '이수아 상무' }], organizations: [{ name: '가람상사', title: '상무' }] });
      if (minutes) await make({ synced_at: ago(minutes).toISOString() });
      await writes('', 'PUT', { mode: 'on', revision });
      await quiet();
      assert.deepEqual([google.all(), at('1').organizations[0].title], [['박지훈 차장 | 010-0000-3333', '이수아 상무 | 010-0000-1111 | 가람상사'], '상무']);
      // They wait for the owner, who sees now what would go.
      assert.deepEqual((await writes()).out.map(({ name, steps }) => [name, ...steps.map(line)]), [['이수아 부장', 'name: 이수아 상무 → 이수아 부장', 'job: 가람상사/상무 → 가람상사/부장']]);
    }
  });

  test('somebody in the trash is not in the list, so nothing of them is written when they are restored', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1111'] });
    await connect();
    await edit('이수아', { name: '이수아 부장' });
    const { id } = await person('이수아');
    await good(me('DELETE', `/${id}`));
    await allow();
    assert.deepEqual(await differences(), []);
    await turnOn();
    await good(me('POST', `/trash/${id}/restore`));
    await run();
    assert.deepEqual([google.all(), (await writes()).out.map(({ name }) => name)], [['이수아 | 010-0000-1111'], ['이수아 부장']]);
  });

  test('the same word again after the owner changed it at Google is a new one, and is written', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1111'] });
    await start();
    await save('이수아', { name: '이수아 부장', phones: [mobile('010-0000-2222')] });
    google.edit('1', { names: [{ givenName: '이수아 이사' }], phoneNumbers: [mobile('010-0000-1111')] });
    await good(sync());
    await run();
    assert.deepEqual([(await person('이수아')).name, await numbers('이수아')], ['이수아 이사', ['010-0000-1111']], 'AWB follows');
    await save('이수아', { name: '이수아 부장', phones: [mobile('010-0000-2222')] });
    assert.deepEqual([google.all(), await numbers('이수아'), await differences()], [['이수아 부장 | 010-0000-1111 010-0000-2222'], ['010-0000-1111', '010-0000-2222'], []]);
  });

  test('somebody entered at Google once more keeps what the owner has just typed there', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1111', '02-0000-1000'], org: '가람상사' });
    await start();
    await save('이수아', { removed: [await keyOf('이수아', '02-0000-1000'), await keyOf('이수아', '가람상사')] });
    assert.deepEqual(google.all(), ['이수아 | 010-0000-1111']);
    google.put('2', '이수아', { phones: ['010-0000-1111', '02-0000-1000'], org: '가람상사' });
    await good(sync());
    await run();
    assert.deepEqual([google.all()[1], await numbers('이수아')], ['이수아 | 010-0000-1111 02-0000-1000 | 가람상사', ['010-0000-1111', '02-0000-1000']]);
  });

  test('a correction changes what it is about and nothing else: an extension, the letter of a company, a birthday that two entries have', async () => {
    const own = id => ({ metadata: { source: { type: 'CONTACT', id } } });
    google.put('1', '이수아', { phoneNumbers: [{ ...own('1'), value: '02-0000-1000 내선 12', type: 'work' }], organizations: [{ ...own('1'), name: '가람상시', title: '과장', type: 'work', startDate: { year: 2015, month: 3 }, jobDescription: '국내 영업', location: '3층' }], emails: ['sua@example.com'] });
    google.put('2', '이수아', { emails: ['sua@example.com'], birthdays: [{ ...own('2'), date: { year: 1990, month: 1, day: 2 } }] });
    await start();
    assert.equal((await good(me('POST', '/search', {}))).total, 1);
    await correct('이수아', '02-0000-1000 내선 12', { phones: [{ value: '02-0000-1000 내선 15', type: 'work' }] });
    await correct('이수아', '가람상시', { jobs: [{ company: '가람상사', title: '과장' }] });
    await save('이수아', { birthday: '1990-01-03' });
    const [{ name, startDate, jobDescription, location }] = at('1').organizations;
    assert.deepEqual([at('1').phoneNumbers.map(({ value }) => value), { name, startDate, jobDescription, location }, at('2').birthdays[0].date.day, at('1').birthdays ?? []], [['02-0000-1000 내선 15'], { name: '가람상사', startDate: { year: 2015, month: 3 }, jobDescription: '국내 영업', location: '3층' }, 3, []]);
    assert.deepEqual([await numbers('이수아'), (await card('이수아')).view.birthday.value, await differences()], [['02-0000-1000 내선 15'], '1990-01-03', []]);
    // One number that Google has twice goes twice.
    google.edit('1', { phoneNumbers: [{ value: '010-0000-1111', type: 'mobile' }, { value: '010-0000-1111', type: 'work' }] });
    await good(sync());
    await save('이수아', { removed: [await keyOf('이수아', '010-0000-1111')] });
    assert.deepEqual([at('1').phoneNumbers, await numbers('이수아'), await differences()], [[], [], []]);
  });
});
