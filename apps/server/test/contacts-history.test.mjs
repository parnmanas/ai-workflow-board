import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { openContacts } from './helpers/contacts.mjs';

const { addDays, nowIn } = await import('../dist/modules/contacts/contact-days.js');
const { ContactDaysService } = await import('../dist/modules/contacts/contact-days.service.js');
const { ContactSourcesService } = await import('../dist/modules/contacts/contact-sources.service.js');
const { BusinessMailService } = await import('../dist/modules/business/business-mail.service.js');
const { MAIL_CONNECTORS } = await import('../dist/modules/business/mail/mail-registry.js');
const { encrypt } = await import('../dist/services/encryption.service.js');
const { PushService } = await import('../dist/services/push/push.service.js');
const { NotificationProviderRegistry } = await import('../dist/services/notification-providers/registry.service.js');

// docs/contacts.md — when the owner was in touch with somebody, when they want to be again, and the one notice a day.

describe('Contacts: in touch', { timeout: 180_000 }, () => {
  let lab, me, ds, today;
  const events = [];
  before(async () => {
    lab = await openContacts({ ownerRole: 'admin' });
    ({ me, ds } = lab);
    today = nowIn('Asia/Seoul').day;
    for (const name of ['contact_update', 'voice_announcement']) lab.modules.activityEvents.on(name, event => events.push({ name, ...event }));
  });
  after(() => lab.close());

  const good = async (answer, status = 200) => { const { status: got, body } = await answer; assert.equal(got, status, JSON.stringify(body).slice(0, 500)); return body; };
  const refused = async (answer, status, error) => { const { status: got, body } = await answer; assert.deepEqual([got, body.error], [status, error]); };
  const add = async person => good(me('POST', '', person), 201);
  const history = async (id, query = '') => good(me('GET', `/${id}/history${query}`));
  const lines = ({ items }) => items.map(({ day, from, kind, text }) => `${day} ${from} ${kind} ${text}`);
  /** Writes past the services. The lists in memory go by the revision. */
  const plant = async (person, values) => { await ds.getRepository('Contact').update({ id: person.id }, values); await ds.getRepository('ContactSettings').createQueryBuilder().update().set({ revision: () => 'revision + 1' }).execute(); };
  const ago = days => addDays(today, -days);
  const ahead = days => addDays(today, days);

  test('meetings are written down, corrected and deleted; they go with who somebody is joined into, and come back', async () => {
    const sua = await add({ name: '이수아', phones: [{ value: '010-0000-1234' }] });
    assert.deepEqual(await history(sua.id), { items: [], total: 0, last: null });
    await good(me('POST', `/${sua.id}/history`, { note: '오늘 점심\n둘째 줄' }), 201);
    await good(me('POST', `/${sua.id}/history`, { day: ago(40), kind: 'call', note: '견적' }), 201);
    await good(me('POST', `/${sua.id}/history`, { day: ago(3), kind: 'text' }), 201);
    const written = await history(sua.id);
    assert.deepEqual([lines(written), written.total, written.last], [[`${today} written meet 오늘 점심\n둘째 줄`, `${ago(3)} written text `, `${ago(40)} written call 견적`], 3, { day: today, from: 'written', kind: 'meet' }]);
    const few = await history(sua.id, '?limit=1');
    assert.deepEqual([few.items.length, few.total, few.last.day], [1, 3, today]);

    const [first] = written.items;
    await good(me('PATCH', `/${sua.id}/history/${first.id}`, { day: ago(1), note: '어제였다' }));
    await good(me('DELETE', `/${sua.id}/history/${written.items[1].id}`));
    assert.deepEqual(lines(await history(sua.id)), [`${ago(1)} written meet 어제였다`, `${ago(40)} written call 견적`]);
    for (const [method, address, body, status, error] of [
      ['POST', `/${sua.id}/history`, { day: ahead(2) }, 400, 'contact_future_day'], ['POST', `/${sua.id}/history`, { day: '2027-02-30' }, 400, 'contact_day'], ['POST', `/${sua.id}/history`, { kind: 'dream' }, 400, 'contact_input'],
      ['PATCH', `/${sua.id}/history/${randomUUID()}`, { note: 'x' }, 404, 'contact_entry_not_found'], ['DELETE', `/${sua.id}/history/x`, undefined, 404, 'contact_entry_not_found'], ['POST', `/${randomUUID()}/history`, {}, 404, 'contact_not_found'],
    ]) await refused(me(method, address, body), status, error);

    const other = await add({ name: '수아 회계사', phones: [{ value: '02-000-0000', type: 'work' }] });
    await good(me('POST', `/${other.id}/history`, { day: ago(10), note: '세금' }), 201);
    await refused(me('PATCH', `/${other.id}/history/${first.id}`, { note: 'x' }), 404, 'contact_entry_not_found');
    const { joined } = await good(me('POST', '/merge', { ids: [sua.id, other.id] }));
    assert.deepEqual(lines(await history(sua.id)), [`${ago(1)} written meet 어제였다`, `${ago(10)} written meet 세금`, `${ago(40)} written call 견적`]);
    const tax = (await history(other.id)).items[1];
    await good(me('PATCH', `/${sua.id}/history/${tax.id}`, { note: '세금 신고' }));
    await good(me('POST', `/${sua.id}/split`, { people: joined }));
    assert.deepEqual([lines(await history(sua.id)).length, lines(await history(other.id))], [2, [`${ago(10)} written meet 세금 신고`]]);

    await good(me('DELETE', `/${other.id}`));
    await good(me('DELETE', '/trash'));
    assert.equal(await ds.getRepository('ContactLog').countBy({ contact_id: other.id }), 0);
    assert.ok(events.some(event => event.name === 'contact_update' && event.change === 'history' && event.contact_id === sua.id));
    assert.ok(events.every(event => !/어제|세금|이수아/.test(JSON.stringify(event))), 'the other screens are told that something changed, not what');
  });

  test('a phone tells when it was used with people who are here: no words of a message, and no number of a stranger', async () => {
    await lab.wipe();
    const { id: phone, token } = await good(me('POST', '/connections', { device_id: 'made-up-phone', label: 'Galaxy' }), 201);
    const send = (body, key = token) => lab.as(null)('POST', '/ingest', { version: 1, ...body }, { Authorization: `Bearer ${key}` });
    const person = await add({ name: '박지훈', phones: [{ value: '010-0000-5678' }, { value: '+1 415 555 0100', type: 'other' }] });
    const shared = await add({ name: '박민지', phones: [{ value: '010-0000-6789' }, { value: '+1 415 555 0100', type: 'other' }] });
    /** So many days ago, at that time in Seoul. */
    const moment = (days, time) => Date.parse(`${ago(days)}T${time}:00+09:00`);
    const calls = [
      { number: '+821000005678', at: moment(2, '00:10'), seconds: 60, direction: 'in' }, { number: '01000005678', at: moment(2, '23:50'), seconds: 540, direction: 'out' }, { number: '010-0000-5678', at: moment(2, '12:00'), seconds: 20, direction: 'missed' },
      { number: '01000005678', at: moment(1, '09:00'), seconds: 0, direction: 'out' }, { number: '+14155550100', at: moment(5, '09:00'), seconds: 30, direction: 'in' },
      { number: '01000009999', at: moment(1, '10:00'), seconds: 90, direction: 'in' }, { number: '', at: moment(1, '11:00'), seconds: 9, direction: 'in' }, { number: '01000005678', at: moment(-9, '09:00'), seconds: 9, direction: 'in' },
    ];
    const texts = [{ number: '01000005678', at: moment(3, '09:00') }, { number: '01000005678', at: moment(3, '09:01') }, { number: '01000009999', at: moment(3, '09:02') }];
    events.length = 0;
    assert.deepEqual(await good(send({ calls, texts })), { ok: true, stored: 7 });
    assert.deepEqual(events.map(({ name, change, contact_id }) => [name, change, contact_id]), [['contact_update', 'history', '']]);
    const told = ({ items }) => items.map(({ day, from, kind, phone }) => [day, from, kind, phone]);
    const expected = [
      [ago(1), 'phone', 'call', { count: 1, seconds: 0, missed: 1 }], [ago(2), 'phone', 'call', { count: 3, seconds: 600, missed: 1 }], [ago(3), 'phone', 'text', { count: 2, seconds: 0, missed: 0 }], [ago(5), 'phone', 'call', { count: 1, seconds: 30, missed: 0 }],
    ];
    const past = await history(person.id);
    assert.deepEqual([told(past), past.total, past.last], [expected, 4, { day: ago(2), from: 'phone', kind: 'call' }], 'a call that nobody took is no contact');
    assert.deepEqual(told(await history(shared.id)), [expected[3]], 'a number two people have is about both');
    const rows = await ds.getRepository('ContactCall').find();
    assert.ok(rows.length === 7 && rows.every(row => !row.number_key.includes('9999') && row.account_id === lab.account.id));

    // The same month once more, with one call that is new: that one is added.
    events.length = 0;
    assert.deepEqual(await good(send({ calls: [...calls, { number: '01000005678', at: moment(0, '00:00'), seconds: 5, direction: 'in' }], texts })), { ok: true, stored: 1 });
    assert.deepEqual([await good(send({ calls })), events.length], [{ ok: true, stored: 0 }, 1], 'the screens hear only of what is new');
    // What a message says is refused with everything that came with it, and so is whatever has another shape.
    for (const wrong of [
      { texts: [{ number: '01000005678', at: moment(4, '09:00'), text: '비밀' }] }, { calls: [{ number: '01000005678', at: moment(4, '09:00'), seconds: 5, direction: 'in', name: '비밀' }] },
      { calls: [{ number: '01000005678', at: '2027-01-01', seconds: 5, direction: 'in' }] }, { calls: [{ number: '01000005678', at: 5, seconds: -5, direction: 'in' }] }, {},
    ]) await refused(send(wrong), 400, 'contact_input');
    await refused(send({ calls }, `awbc_${'x'.repeat(43)}`), 401, 'contact_token');
    assert.equal(await ds.getRepository('ContactCall').count(), 8);

    // A number that the owner takes away is nobody's any more; deleted for good, a person takes their calls along.
    const sources = lab.app.get(ContactSourcesService);
    await good(me('PATCH', `/${shared.id}`, { removed: [shared.view.phones.find(phone => phone.value.startsWith('+1')).key] }));
    await sources.sweep();
    assert.equal(await ds.getRepository('ContactCall').count(), 8, 'somebody else still has it');
    await good(me('DELETE', `/${person.id}`));
    await sources.sweep();
    assert.deepEqual([await ds.getRepository('ContactCall').count(), (await history(person.id)).total], [8, 5], 'in the trash nothing is lost yet');
    await good(me('DELETE', `/trash/${person.id}`));
    assert.equal(await ds.getRepository('ContactCall').count(), 0);

    // With the phone goes what it told.
    await add({ name: '박지훈', phones: [{ value: '010-0000-5678' }] });
    await good(send({ texts }));
    await good(me('DELETE', `/connections/${phone}?purge=1`));
    assert.equal(await ds.getRepository('ContactCall').count(), 0);
  });

  test('calls by AWB and business mail are looked up where they are, with the right their own screens ask for', async t => {
    await lab.wipe();
    const person = await add({ name: '박지훈', phones: [{ value: '010-0000-5678' }, { value: '+1 415 555 0100', type: 'other' }], emails: [{ value: 'Jihun@Example.org' }, { value: 'second@example.org' }] });
    const calls = ds.getRepository('VoicePhoneCall');
    const call = (destination, more) => calls.save({ account_id: lab.account.id, user_id: lab.owner.id, request_id: randomUUID(), provider: 'openai', destination, objective: '예약 시간 확인', status: 'ended', outcome: 'confirmed', summary: '7시로 확정', ...more });
    await call('+821000005678');
    await call('+14155550100', { status: 'no_answer', outcome: 'unconfirmed', summary: '' });
    await call('+821000009999');
    await call('+821000005678', { user_id: lab.admin.id });

    const mail = lab.app.get(BusinessMailService); mail.onModuleDestroy();
    const companies = [];
    for (const name of ['가람상사', '나무전자']) companies.push(await ds.getRepository('BusinessCompany').save({ account_id: lab.account.id, name, campaign_ids: [] }));
    const config = { addresses: ['me@example.com'], smtp: { host: 'smtp.example.com', port: 587, tls: 'starttls', username: 'me' }, imap: { host: 'imap.example.com', port: 993, tls: 'implicit', username: 'me', folder: 'INBOX' } };
    const connector = MAIL_CONNECTORS.find(item => item.descriptor.id === 'smtp_imap');
    let feed = [];
    t.mock.method(connector, 'sync', async () => ({ messages: feed, cursor: { last_uid: feed.length } }));
    t.mock.method(connector, 'send', async () => {});
    const incoming = (n, more) => ({ source_id: `v:${n}`, message_id: `<m${n}@example.org>`, from: 'jihun@example.org', to: ['me@example.com'], subject: `견적 ${n}`, text: '본문은 비밀', date: new Date(Date.now() - n * 86_400_000).toISOString(), attachments: [], ...more });
    const connections = [];
    for (const [at, company] of companies.entries()) {
      const scope = { accounts: [lab.account.id], companyId: company.id };
      const secret = await ds.getRepository('Credential').save({ account_id: lab.account.id, name: company.name, provider: 'mail', agent_env: false, encrypted_data: encrypt(JSON.stringify({ smtp_password: 's', imap_password: 'i' })) });
      const connection = await mail.configure(scope, { name: company.name, provider: 'smtp_imap', credential_id: secret.id, purpose: 'general', config, company_id: company.id });
      connections.push(connection);
      feed = at ? [incoming(3)] : [incoming(5), incoming(6, { from: 'notice@example.org', reply_to: 'second@example.org' }), incoming(7, { from: 'stranger@example.org' }), incoming(8, { date: 'not a date' })];
      await mail.sync(scope, connection.id);
    }
    await mail.send({ accounts: [lab.account.id], companyId: companies[0].id }, connections[0].id, { request_id: randomUUID(), from: 'me@example.com', to: ['other@example.org', 'second@example.org'], subject: '답장', text: 'x', confirm: true }, lab.owner.id);

    const shown = await history(person.id);
    const of = from => shown.items.filter(item => item.from === from);
    assert.deepEqual(of('ai').map(({ kind, way, text, call: result }) => [kind, way, text, result.status]).sort(), [['call', 'out', '7시로 확정', 'ended'], ['call', 'out', '예약 시간 확인', 'no_answer']]);
    assert.deepEqual(of('mail').map(({ day, way, text, company_id }) => [day, way, text, company_id]), [
      [today, 'out', '답장', companies[0].id], [today, 'in', '견적 8', companies[0].id], [nowIn('Asia/Seoul', new Date(Date.now() - 3 * 86_400_000)).day, 'in', '견적 3', companies[1].id],
      [nowIn('Asia/Seoul', new Date(Date.now() - 5 * 86_400_000)).day, 'in', '견적 5', companies[0].id], [nowIn('Asia/Seoul', new Date(Date.now() - 6 * 86_400_000)).day, 'in', '견적 6', companies[0].id],
    ].sort((a, b) => a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0), 'a date nobody can read is the day it came');
    assert.ok(!JSON.stringify(shown).includes('본문'));
    assert.deepEqual([shown.total, shown.last.day], [7, today]);

    // What was collected before the other side was kept gets it once; what nobody can open has nobody on it.
    const rows = ds.getRepository('BusinessMailMessage');
    assert.ok((await rows.find()).every(row => /^\n([0-9a-f]{40}\n)*$/.test(row.party_keys) && !row.party_keys.includes('@') && row.mailed_at));
    const before = (await rows.find({ order: { id: 'ASC' } })).map(row => [row.id, row.party_keys, row.mailed_at]);
    const locked = await rows.save({ ...rows.create((await rows.findOneBy({}))), id: undefined, source_key: 'locked', encrypted_data: 'not ours', party_keys: '', mailed_at: '' });
    await rows.createQueryBuilder().update().set({ party_keys: '', mailed_at: '' }).execute();
    assert.equal(await mail.backfillParties(), before.length + 1);
    assert.deepEqual((await rows.find({ order: { id: 'ASC' } })).filter(row => row.id !== locked.id).map(row => [row.id, row.party_keys]), before.map(([id, keys]) => [id, keys]));
    assert.equal((await rows.findOneBy({ id: locked.id })).party_keys, '\n');
    assert.equal(await mail.backfillParties(), 0);
    await rows.update({ id: locked.id }, { party_keys: before.find(([, keys]) => keys.length > 50)[1] });
    assert.deepEqual([(await history(person.id)).total, (await history(person.id)).items.some(item => item.from === 'mail' && !item.text)], [8, true], 'what nobody can open any more was mail all the same');
    await rows.delete({ id: locked.id });
    assert.equal((await history(person.id)).total, 7);
    for (const message of (await mail.list({ accounts: [lab.account.id], companyId: companies[0].id }, {})).messages) assert.ok(!('party_keys' in message) && !('mailed_at' in message));

    // Somebody who may not open the mail or phone screen sees neither here.
    await ds.getRepository('User').update({ id: lab.owner.id }, { role: 'user' });
    assert.deepEqual(await history(person.id), { items: [], total: 0, last: null });
    await ds.getRepository('User').update({ id: lab.owner.id }, { role: 'admin' });
  });

  test('a day to get in touch again: put off, done, comes again, and birthdays beside it', async () => {
    await lab.wipe();
    const due = async () => { const { due: rows, people } = await good(me('GET', '/due')); return [people, ...rows.map(({ name, what, on, reason }) => [name, what, on, reason].join(' ').trim())]; };
    const sua = await add({ name: '이수아' });
    for (const [body, error] of [[{ on: ago(2) }, 'contact_next_day'], [{ on: '2027-13-01' }, 'contact_next_day'], [{ on: ahead(5000) }, 'contact_next_day'], [{ on: ahead(1), repeat: 'week' }, 'contact_input'], [{}, 'contact_input']]) await refused(me('PUT', `/${sua.id}/next`, body), 400, error);
    const set = await good(me('PUT', `/${sua.id}/next`, { on: ahead(7), reason: '분기 안부', repeat: 'quarter' }));
    assert.deepEqual([set.next, set.due, set.revision], [{ on: ahead(7), reason: '분기 안부', repeat: 'quarter' }, [], sua.revision], 'a form that is open elsewhere can still be saved');
    assert.deepEqual([await due(), (await good(me('GET', '/due'))).soon.map(row => row.on)], [[0], [ahead(7)]]);

    // The day has come, and is put off: why and how often stay, and the later ones do not move.
    await plant(sua, { next_on: ago(2), next_from: ago(2) });
    assert.deepEqual(await due(), [1, `이수아 date ${ago(2)} 분기 안부`]);
    assert.deepEqual((await good(me('PUT', `/${sua.id}/next`, { on: today }))).due, [{ what: 'date', on: today, reason: '분기 안부', repeat: 'quarter' }]);
    // Something from before that day changes nothing; being in touch today does.
    assert.equal((await good(me('POST', `/${sua.id}/history`, { day: ago(1) }), 201)).next.on, today);
    const done = await good(me('POST', `/${sua.id}/history`, { kind: 'contact', note: '분기 안부' }), 201);
    const { nextTurn } = await import('../dist/modules/contacts/contact-days.js');
    assert.deepEqual([done.next.on, done.due, await due()], [nextTurn(ago(2), 'quarter', today), [], [0]]);
    assert.deepEqual(lines(await history(sua.id))[0], `${today} written contact 분기 안부`);
    // A slip of the finger: the day waits again as it did, unless another one was set since.
    await good(me('DELETE', `/${sua.id}/history/${done.entry}?undo=1`));
    assert.deepEqual([await due(), (await history(sua.id)).total], [[1, `이수아 date ${today} 분기 안부`], 1]);
    const again = await good(me('POST', `/${sua.id}/history`, { kind: 'contact', note: '분기 안부' }), 201);
    assert.deepEqual(again.next, done.next);
    await good(me('PUT', `/${sua.id}/next`, { on: ahead(4) }));
    await good(me('DELETE', `/${sua.id}/history/${again.entry}?undo=1`));
    assert.equal((await good(me('GET', `/${sua.id}`))).next.on, ahead(4));
    assert.equal((await good(me('DELETE', `/${sua.id}/next`))).next, null);
    await good(me('PUT', `/${sua.id}/next`, { on: today, reason: '한 번만' }));
    assert.deepEqual((await good(me('POST', `/${sua.id}/history`, {}), 201)).next, null, 'a day without repeating is over');

    const fresh = await add({ name: '처음' });
    await good(me('PUT', `/${fresh.id}/next`, { on: today }));
    await good(me('POST', `/${fresh.id}/history`, {}), 201);
    assert.deepEqual([(await good(me('GET', `/${fresh.id}`))).next, await due()], [null, [0]]);

    // Birthdays of today and of days nobody looked; whoever came to AWB later was not missed.
    const born = day => `1992-${day.slice(5)}`;
    const people = [await add({ name: '오늘생일', birthday: born(today), favorite: true }), await add({ name: '지난생일', birthday: born(ago(5)) }), await add({ name: '다음생일', birthday: born(ahead(3)) })];
    assert.deepEqual(await due(), [1, `오늘생일 birthday ${today}`]);
    await plant(people[1], { created_at: new Date(Date.now() - 20 * 86_400_000) });
    const notice = body => good(me('PATCH', '/settings', { notice: body }));
    await notice({ ahead: 3 });
    assert.deepEqual(await due(), [3, `오늘생일 birthday ${today}`, `다음생일 birthday ${ahead(3)}`, `지난생일 birthday ${ago(5)}`]);
    assert.deepEqual((await good(me('GET', `/${people[2].id}`))).birthday_on, ahead(3));
    await notice({ birthdays: 'favorite' });
    assert.deepEqual(await due(), [1, `오늘생일 birthday ${today}`]);
    await notice({ birthdays: 'all', time: '08:30', zone: 'Asia/Tokyo' });
    const all = await good(me('GET', '/due'));
    assert.deepEqual([all.due.map(row => row.name), all.notice], [['오늘생일', '다음생일'], { time: '08:30', zone: 'Asia/Tokyo', birthdays: 'all', ahead: 3 }], 'what was missed while nobody asked stays missed');
    for (const body of [{ time: '24:00' }, { zone: 'Nowhere/Town' }, { ahead: 2 }, { birthdays: 'some' }, { colour: 1 }]) await refused(me('PATCH', '/settings', { notice: body }), 400, 'contact_input');

    const { entry, due: none } = await good(me('POST', `/${people[0].id}/history`, { kind: 'contact', note: '생일' }), 201);
    await good(me('DELETE', `/${people[0].id}/history/${entry}?undo=1`));
    assert.deepEqual([none, (await good(me('GET', `/${people[0].id}`))).due.map(item => item.what)], [[], ['birthday']]);
    // Passed over: gone until the day itself.
    assert.deepEqual((await good(me('POST', '/due/skip', { ids: [people[0].id, people[2].id] }))).due, []);
    await good(me('DELETE', `/${people[0].id}`));
    await refused(me('POST', '/due/skip', { ids: [] }), 400, 'contact_input');
    for (const [method, address, body] of [['GET', '/due'], ['POST', '/due/skip', { ids: [sua.id] }], ['GET', `/${sua.id}/history`], ['POST', `/${sua.id}/history`, {}], ['PATCH', `/${sua.id}/history/${sua.id}`, {}], ['DELETE', `/${sua.id}/history/${sua.id}`], ['PUT', `/${sua.id}/next`, { on: today }], ['DELETE', `/${sua.id}/next`]]) {
      assert.equal((await lab.as(lab.admin)(method, address, body)).status, 403, `${method} ${address}`);
      assert.match((await me(method, address, body)).headers.get('cache-control') ?? '', /no-store/, `${method} ${address}`);
    }
  });

  test('whoever is joined or told apart keeps the right day', async () => {
    await lab.wipe();
    const [one, other] = [await add({ name: '이수아', memo: '첫 카드' }), await add({ name: '수아', phones: [{ value: '010-0000-1234' }] })];
    await good(me('PUT', `/${one.id}/next`, { on: ahead(30), reason: '먼 날' }));
    await good(me('PUT', `/${other.id}/next`, { on: ahead(5), reason: '가까운 날', repeat: 'month' }));
    const { person, joined } = await good(me('POST', '/merge', { ids: [one.id, other.id] }));
    assert.deepEqual([person.id, person.next.reason], [one.id, '가까운 날']);
    await good(me('PUT', `/${one.id}/next`, { on: ahead(6) }));
    const apart = await good(me('POST', `/${one.id}/split`, { people: joined }));
    assert.deepEqual([apart.person.next, apart.other.next], [{ on: ahead(30), reason: '먼 날', repeat: '' }, { on: ahead(6), reason: '가까운 날', repeat: 'month' }]);
  });

  test('one notice a day, at the hour the owner set, with names and nothing else', async () => {
    await lab.wipe();
    const days = lab.app.get(ContactDaysService);
    const settings = ds.getRepository('ContactSettings');
    await settings.createQueryBuilder().delete().execute();
    const sent = [], pushed = [];
    const registry = lab.app.get(NotificationProviderRegistry);
    registry.get = () => ({ send: async (_target, _creds, payload) => { sent.push(payload); return { ok: true }; } });
    lab.app.get(PushService).notifyUser = async (_user, notice) => { pushed.push(notice); return { sent: 0, failed: 0, devices: 0 }; };
    await ds.getRepository('UserChannel').save({ user_id: lab.owner.id, provider: 'discord', target: 'x', encrypted_credentials: encrypt('{}'), is_active: 1, notify_mention: 1, notify_chat: 1, notify_ticket: 1, notify_mail: 1 });
    const said = () => events.splice(0).filter(event => event.name === 'voice_announcement').map(({ user_id, kind, text, target }) => ({ user_id, kind, text, target }));
    const at = (day, time) => new Date(`${day}T${time}:00+09:00`);
    const settle = () => new Promise(resolve => setTimeout(resolve, 30));
    const tick = async (day, time) => { await days.tick(at(day, time)); await settle(); return said().map(item => item.text); };
    const create = async (name, more) => { const person = await add({ name, ...more }); await plant(person, { created_at: new Date('2026-01-01') }); return person; };

    const minsu = await create('김민수', { birthday: '1990-03-05', phones: [{ value: '010-0000-1111' }], memo: '비밀 메모' });
    await create('오윤', { birthday: '--03-06' });
    const jiwon = await create('한지원', { emails: [{ value: 'jiwon@example.com' }] });
    await create('', { phones: [{ value: '010-0000-2222' }], birthday: '--03-06' });
    await plant(jiwon, { next_on: '2026-03-06', next_reason: '비밀 까닭', next_from: '2026-03-06' });

    said();
    assert.deepEqual(await tick('2026-03-04', '12:00'), [], 'the first minute only looks at the clock');
    assert.equal((await settings.findOneBy({ account_id: lab.account.id })).noticed_on, '2026-03-04');
    assert.deepEqual(await tick('2026-03-05', '08:59'), []);
    await days.tick(at('2026-03-05', '09:00')); await settle();
    assert.deepEqual(said(), [{ user_id: lab.owner.id, kind: 'contact_day', text: '오늘은 김민수의 생일이에요.', target: { type: 'contacts', contact_id: minsu.id } }]);
    assert.deepEqual([await tick('2026-03-05', '09:01'), await tick('2026-03-05', '23:59')], [[], []], 'once');
    assert.deepEqual(sent.splice(0).map(({ title, body, url }) => [title, body, new URL(url, 'http://x').pathname]), [['AWB', '오늘은 김민수의 생일이에요.', `/contacts/${minsu.id}`]]);
    assert.deepEqual(pushed.splice(0).map(({ kind, title, path, channel }) => [kind, title, path, channel]), [['contact_day', '연락처', `/contacts/${minsu.id}`, 'updates']], 'a phone hears it once');

    // Two processes, and a server that was off at nine.
    await Promise.all([days.tick(at('2026-03-06', '14:20')), days.tick(at('2026-03-06', '14:20'))]); await settle();
    assert.deepEqual(said().map(({ text, target }) => [text, target]), [['오늘은 오윤 외 1명의 생일이고, 한지원에게 연락하기로 한 날이에요.', { type: 'contacts' }]]);
    assert.ok(!/0000|example|비밀/.test(JSON.stringify([sent.splice(0), pushed.splice(0)])));
    assert.deepEqual(await tick('2026-03-07', '10:00'), [], 'a day like any other');

    // A week ahead, favourites only, and days during which the server was off.
    await settings.update({ account_id: lab.account.id }, { notice_ahead: 7, notice_birthdays: 'favorite' });
    await good(me('PATCH', `/${minsu.id}`, { favorite: true }));
    assert.deepEqual(await tick('2027-02-26', '09:30'), ['일주일 뒤는 김민수의 생일이에요.']);
    await plant(jiwon, { next_on: '2027-02-27' });
    assert.deepEqual(await tick('2027-03-01', '09:30'), ['오늘은 한지원에게 연락하기로 한 날이에요.']);
    // Somebody who can no longer sign in is told nothing, and one bad zone stops nobody else.
    await settings.save({ account_id: lab.foreign.id, notice_zone: 'Nowhere/Town' });
    await ds.getRepository('User').update({ id: lab.owner.id }, { status: 'suspended' });
    assert.deepEqual(await tick('2027-03-05', '09:30'), []);
    await ds.getRepository('User').update({ id: lab.owner.id }, { status: 'active' });
    await plant(jiwon, { next_on: '2028-03-05' });
    await admin({ 'voice.stt.languages': 'en,ko' });
    assert.deepEqual(await tick('2028-03-05', '09:30'), ['Today is the birthday of 김민수. You wanted to get in touch with 한지원 today.']);
  });

  const admin = async body => { const response = await fetch(`${lab.base}/api/admin/settings`, { method: 'PATCH', headers: { Authorization: `Bearer ${lab.login(lab.owner)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: body }) }); assert.equal(response.status, 200, await response.text()); };
});
