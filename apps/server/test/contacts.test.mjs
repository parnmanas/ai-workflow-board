import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import { csv, JPEG, openContacts } from './helpers/contacts.mjs';

const { ContactSourcesService } = await import('../dist/modules/contacts/contact-sources.service.js');
const { LogService } = await import('../dist/services/log.service.js');

// docs/contacts.md — the contacts screen's own routes: people, who is who, files, a phone that sends its address book, and privacy.

describe('Contacts', { timeout: 180_000 }, () => {
  let lab, me, ds;
  const events = [];
  before(async () => {
    lab = await openContacts();
    ({ me, ds } = lab);
    lab.modules.activityEvents.on('contact_update', event => events.push(event));
  });
  after(() => lab.close());

  const good = async (answer, status = 200) => { const { status: got, body } = await answer; assert.equal(got, status, JSON.stringify(body).slice(0, 500)); return body; };
  const refused = async (answer, status, error) => { const { status: got, body } = await answer; assert.deepEqual([got, body.error], [status, error]); };
  const add = async person => good(me('POST', '', person), 201);
  const find = async (q, more = {}) => good(me('POST', '/search', { q, ...more }));
  const nextWeek = () => new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  const names = async (q = '', more = {}) => (await find(q, more)).people.map(person => person.name);

  test('somebody is written down, found, corrected, thrown away and brought back, by the owner only', async () => {
    const sua = await add({
      name: '이수아', phones: [{ value: '+82 10-0000-1234' }, { value: '02-000-0000', type: 'work' }], emails: [{ value: 'sua@example.com', type: 'work' }], jobs: [{ company: '가람상사', department: '영업부', title: '부장' }],
      birthday: '1990-01-02', memo: '분당 사옥 건', tags: ['#거래처'], favorite: true,
    });
    assert.deepEqual([sua.existed, sua.phone, sua.company, sua.title, sua.tags, sua.view.birthday.value, sua.records.map(record => record.source)], [false, '010-0000-1234', '가람상사', '부장', ['거래처'], '1990-01-02', ['manual']]);
    // Written down twice: added to who is there.
    const again = await add({ name: '이 수아', phones: [{ value: '01000001234' }], memo: '두 번째' });
    assert.deepEqual([again.existed, again.id, again.memo], [true, sua.id, '분당 사옥 건\n\n두 번째']);
    await add({ name: '박지훈', phones: [{ value: '010-0000-5678' }], jobs: [{ company: '(주)가람상사' }] });
    await add({ jobs: [{ company: '나무전자' }], phones: [{ value: '1588-0000', type: 'main' }] });

    for (const [q, ...expected] of [['ㅇㅅㅇ', '이수아'], ['1234', '이수아'], ['사옥', '이수아'], ['거래처', '이수아'], ['가람', '이수아', '박지훈'], ['나무', '나무전자'], ['nobody']]) assert.deepEqual(await names(q), expected, q);
    assert.deepEqual([await names('', { favorite: true }), await names('', { tag: '거래처' })], [['이수아'], ['이수아']]);
    const { companies, tags, favorites } = await good(me('GET', '/filters'));
    assert.deepEqual([companies.map(({ name, count }) => [name, count]), tags, favorites], [[['(주)가람상사', 2], ['나무전자', 1]], [{ name: '거래처', count: 1 }], 1]);
    assert.deepEqual(await names('', { company: companies[0].key }), ['박지훈', '이수아']);
    const page = await find('', { limit: 1, offset: 1 });
    assert.deepEqual([page.total, page.people.length, page.next_offset, page.counts], [3, 1, 2, { active: 3, trash: 0, gone: 0 }]);

    // A second screen that saw an older state must not wipe out what the first one wrote.
    const key = sua.view.phones.find(phone => phone.type === 'work').key;
    const changed = await good(me('PATCH', `/${sua.id}`, { revision: again.revision, phones: [{ value: '010-0000-9999', label: '제주' }], removed: [key], jobs: [{ company: '가람상사', department: '영업부', title: '이사' }] }));
    assert.deepEqual([changed.view.phones.map(phone => [phone.value, phone.label ?? '']), changed.title, changed.revision], [[['010-0000-1234', ''], ['010-0000-9999', '제주']], '이사', again.revision + 1]);
    await refused(me('PATCH', `/${sua.id}`, { revision: again.revision, name: '다른 이름' }), 409, 'contact_changed');
    for (const [body, error] of [[{ phones: [{ value: 'none' }] }, 'contact_phone'], [{ emails: [{ value: 'none' }] }, 'contact_email'], [{ birthday: 'soon' }, 'contact_birthday'], [{ colour: 1 }, 'contact_input']]) await refused(me('PATCH', `/${sua.id}`, body), 400, error);
    await refused(me('POST', '', { memo: 'only a memo' }), 400, 'contact_empty');

    // A picture, and who may see it.
    const shown = await good(me('PUT', `/${sua.id}/photo`, JPEG(1, 2, 3)));
    const cookie = user => ({ Cookie: `awb_login=${lab.login(user)}` });
    const picture = await lab.as(null)('GET', `/photos/${shown.photo}`, undefined, cookie(lab.owner));
    assert.deepEqual([picture.status, picture.headers.get('content-type'), picture.headers.get('cache-control'), picture.body.equals(JPEG(1, 2, 3))], [200, 'image/jpeg', 'private, no-store', true]);
    assert.equal((await lab.as(null)('GET', `/photos/${shown.photo}`, undefined, cookie(lab.admin))).status, 404);
    assert.equal((await lab.as(null)('GET', `/photos/${shown.photo}`)).status, 401);
    await refused(me('PUT', `/${sua.id}/photo`, Buffer.from('<svg/>')), 400, 'contact_photo');
    assert.equal((await good(me('DELETE', `/${sua.id}/photo`))).photo, null);

    await good(me('DELETE', `/${sua.id}`));
    assert.deepEqual([await names(), await names('', { state: 'trash' })], [['나무전자', '박지훈'], ['이수아']]);
    assert.equal((await good(me('POST', `/trash/${sua.id}/restore`))).state, 'active');
    await refused(me('DELETE', `/trash/${sua.id}`), 409, 'contact_not_in_trash');
    await good(me('DELETE', `/${sua.id}`));
    assert.deepEqual(await good(me('DELETE', '/trash')), { deleted: 1 });
    await refused(me('GET', `/${sua.id}`), 404, 'contact_not_found');
  });

  test('somebody typed once more is no second entry, and on a card of two each entry is under the name of whom it is about', async () => {
    await lab.wipe();
    const entries = ({ records }) => records.map(({ source, name, phone, email }) => [source, name || '-', phone || '-', email || '-'].join(' '));
    const typed = { name: '이수아', phones: [{ value: '010-0000-1234' }], emails: [{ value: 'sua@example.com', type: 'work' }] };
    const one = await add(typed), again = await add({ ...typed, memo: '다시 적음', tags: ['동창'] });
    assert.deepEqual([again.existed, again.id, again.memo, again.tags, entries(again)], [true, one.id, '다시 적음', ['동창'], ['manual 이수아 010-0000-1234 sua@example.com']]);
    const more = await add({ name: '이수아', phones: [{ value: '010-0000-1234' }, { value: '02-0000-1000', type: 'work' }] });
    assert.deepEqual([more.existed, more.view.phones.length, entries(more)], [true, 2, ['manual 이수아 010-0000-1234 sua@example.com', 'manual - 010-0000-1234 -']], 'with something new in it it is one');

    await good(me('POST', '/import', csv(['이름', '휴대폰'], ['김민지', '010-0000-2222'])));
    const [{ id }] = (await good(me('POST', '/search', { q: '김민지' }))).people;
    assert.deepEqual(entries(await good(me('PATCH', `/${id}`, { emails: [{ value: 'minji@example.com' }] }))), ['file 김민지 010-0000-2222 -', 'manual - - minji@example.com']);
    const { person, joined } = await good(me('POST', '/merge', { ids: [id, one.id] }));
    assert.deepEqual([person.id, joined], [one.id, [id]]);
    assert.deepEqual(entries(person), ['manual 이수아 010-0000-1234 sua@example.com', 'manual 이수아 010-0000-1234 -', 'file 김민지 010-0000-2222 -', 'manual 김민지 - minji@example.com']);
    const { other } = await good(me('POST', `/${one.id}/split`, { records: [person.records[2].id] }));
    assert.deepEqual([other.id, entries(other)], [id, ['file 김민지 010-0000-2222 -', 'manual - - minji@example.com']], 'what was typed about them goes with them');
  });

  test('nobody else, not even an administrator, and nothing stays in a browser or proxy', async () => {
    const person = await add({ name: '정민', phones: [{ value: '010-0000-4444' }] });
    const id = person.id;
    const routes = [
      ['POST', '/search', {}], ['GET', '/filters'], ['GET', '/suggestions'], ['GET', '/sources'], ['PATCH', '/settings', { agent_access: 'none' }], ['POST', '/assistant', { q: '정민' }], ['GET', '/export.vcf'], ['GET', '/export.xlsx'],
      ['POST', '/import/preview', csv(['이름'], ['x'])], ['POST', '/import', csv(['이름'], ['x'])], ['GET', `/${id}`], ['PATCH', `/${id}`, { name: 'x' }], ['DELETE', `/${id}`], ['POST', `/${id}/keep`], ['DELETE', `/${id}/photo`], ['POST', '/google/start', {}], ['POST', '/connections', { device_id: 'phone-0001' }], ['DELETE', '/trash'],
    ];
    for (const [method, address, body] of routes) {
      assert.equal((await lab.as(lab.admin)(method, address, body)).status, 403, `administrator: ${method} ${address}`);
      assert.equal((await lab.as(null)(method, address, body)).status, 401, `nobody: ${method} ${address}`);
    }
    // In their own account the administrator finds no such person either.
    const theirs = lab.as(lab.admin, lab.foreign.id);
    await refused(theirs('GET', `/${id}`), 404, 'contact_not_found');
    assert.equal((await theirs('POST', '/search', {})).body.total, 0);
    for (const [method, address, body] of [['POST', '/search', {}], ['GET', '/filters'], ['GET', '/sources'], ['GET', `/${id}`], ['GET', '/export.vcf'], ['GET', '/export.xlsx']]) {
      assert.match((await me(method, address, body)).headers.get('cache-control') ?? '', /no-store/, address);
    }
    assert.equal((await good(me('GET', `/${id}`))).name, '정민');
  });

  test('two cards of one person: asked about, joined, taken apart, and called different people', async () => {
    await lab.wipe();
    const one = await add({ name: '이수아', phones: [{ value: '010-0000-1234' }], memo: '첫 카드' });
    const other = await add({ name: '이수아 회계사', phones: [{ value: '010-0000-1234' }], jobs: [{ company: '가람상사' }] });
    assert.notEqual(one.id, other.id);
    const asked = await good(me('GET', '/suggestions'));
    assert.deepEqual([asked.total, asked.pairs[0].reason, asked.pairs[0].people.map(person => person.name)], [1, 'phone', ['이수아', '이수아 회계사']]);

    const { person, joined } = await good(me('POST', '/merge', { ids: [other.id, one.id], name: '이수아', drop: [other.view.jobs[0].key] }));
    assert.deepEqual([person.id, person.name, person.company, person.memo, person.records.length], [one.id, '이수아', '', '첫 카드', 2]);
    assert.equal((await good(me('GET', `/${other.id}`))).id, one.id, 'the old address leads to the joined person');
    assert.equal((await good(me('GET', '/suggestions'))).total, 0);

    const apart = await good(me('POST', `/${one.id}/split`, { people: joined }));
    assert.deepEqual([apart.person.name, apart.other.id, apart.other.name, apart.other.company], ['이수아', other.id, '이수아 회계사', '가람상사']);
    assert.equal((await good(me('GET', '/suggestions'))).total, 0, 'taken apart means different people');
    await refused(me('POST', `/${one.id}/split`, { people: joined }), 400, 'contact_split');
    for (const wrong of [{}, { people: [] }, { people: joined, records: joined }]) await refused(me('POST', `/${one.id}/split`, wrong), 400, 'contact_input');
    await refused(me('POST', '/merge', { ids: [one.id, '11111111-2222-4333-8444-555555555555'] }), 404, 'contact_not_found');

    const third = await add({ name: '이 수아', phones: [{ value: '010-0000-9999' }] });
    const both = await good(me('GET', '/suggestions'));
    assert.equal(both.total, 2, 'with each of the two');
    const second = await good(me('GET', '/suggestions?offset=1'));
    assert.deepEqual([second.total, second.pairs.length], [2, 1], 'the first one is put off');
    assert.deepEqual(second.pairs[0].people.map(person => person.id), both.pairs[1].people.map(person => person.id));
    assert.deepEqual((await good(me('GET', '/suggestions?offset=2'))).pairs, []);
    for (const { id } of [one, other]) await good(me('POST', '/separate', { ids: [third.id, id] }));
    assert.equal((await good(me('GET', '/suggestions'))).total, 0);
  });

  test('a file is looked at first, taken in once however often it is sent, and taken back in one go', async () => {
    await lab.wipe();
    await add({ name: '이수아', phones: [{ value: '010-0000-1234' }] });
    const file = csv(['이름', '회사', '휴대폰', '가칭열'], ['이수아', '가람상사', '010-0000-1234', 'a'], ['박지훈', '나무전자', '010-0000-5678', 'b'], ['', '', '', 'c']);
    const preview = await good(me('POST', '/import/preview?source=remember', file));
    assert.deepEqual([preview.format, preview.total, preview.empty, preview.counts.added, preview.counts.joined], ['csv', 2, 1, 1, 1]);
    assert.deepEqual(preview.people.map(person => [person.outcome, person.name, person.company, person.with?.name]), [['added', '박지훈', '나무전자', undefined], ['joined', '이수아', '가람상사', '이수아']]);
    assert.deepEqual(preview.columns.map(({ header, field, known }) => [header, field, known]), [['이름', 'name', true], ['회사', 'company', true], ['휴대폰', 'mobile', true], ['가칭열', 'skip', false]]);
    assert.equal((await find('')).total, 1, 'looking changes nothing');

    const first = await good(me('POST', '/import?source=remember&map=3:note', file));
    assert.deepEqual([first.counts.added, first.counts.joined], [1, 1]);
    const [sua] = (await find('수아')).people;
    assert.deepEqual([sua.company, sua.sources], ['가람상사', ['manual', 'remember']]);
    assert.equal((await good(me('GET', `/${sua.id}`))).view.notes[0].value, 'a');
    const second = await good(me('POST', '/import?source=remember&map=3:note', file));
    assert.deepEqual([second.id, second.counts.same, (await find('')).total], [null, 2, 2]);

    const sources = await good(me('GET', '/sources'));
    assert.deepEqual([sources.files.remember.people, sources.files.remember.latest.can_undo, sources.files.phone.latest, sources.google_ready, sources.agent_access], [2, true, null, false, 'all']);
    assert.deepEqual(await good(me('POST', `/imports/${first.id}/undo`)), { removed: 1, kept: 0 });
    assert.deepEqual((await find('')).people.map(person => [person.name, person.company, person.sources]), [['이수아', '', ['manual']]]);
    await refused(me('POST', `/imports/${first.id}/undo`), 409, 'contact_import_undone');
    assert.equal((await good(me('GET', '/sources'))).files.remember.latest.state, 'undone');

    for (const [body, query, status, error] of [[Buffer.from('hello'), '', 400, 'contact_file_nobody'], [file, '?map=1:nothing', 400, 'contact_input'], [file, '?source=google', 400, 'contact_input'], [Buffer.alloc(0), '', 400, 'contact_file_unreadable']]) await refused(me('POST', `/import/preview${query}`, body), status, error);
  });

  test('the backup brings everybody back, here and in an empty account', async () => {
    await lab.wipe();
    const sua = await add({ name: '이수아 회계사', nickname: '수아', phones: [{ value: '010-0000-1234' }, { value: '02-000-0000', type: 'other', label: '작업실' }], emails: [{ value: 'sua@example.com' }], jobs: [{ company: '가람상사', title: '부장' }, { company: '나무전자' }], birthday: 'lunar 1990-08-15', memo: '긴 메모\n둘째 줄', tags: ['거래처'], favorite: true });
    await good(me('POST', `/${sua.id}/history`, { day: '2026-12-28', note: '연말 인사' }), 201);
    await good(me('PUT', `/${sua.id}/next`, { on: nextWeek(), reason: '분기 안부', repeat: 'quarter' }));
    await good(me('PUT', `/${sua.id}/photo`, JPEG(7, 7)));
    await good(me('POST', '/import?source=phone', csv(['이름', '휴대폰', '메모', '그룹'], ['=1+1', '+82 10-0000-5678', '@SUM(A1)', '친구'])));
    await add({ phones: [{ value: '010-0000-7777' }] });
    const backup = (await me('GET', '/export.vcf')).body;
    const same = await good(me('POST', '/import', backup));
    assert.deepEqual([same.id, same.counts.same, (await find('')).total], [null, 3, 3], 'everybody is here already');

    const shape = async call => {
      const { people } = await good(call('POST', '/search', {}));
      const all = await Promise.all(people.map(async person => ({ ...await good(call('GET', `/${person.id}`)), history: await good(call('GET', `/${person.id}/history`)) })));
      return all.map(({ view, memo, tags, favorite, photo, next, history }) => ({
        next, history: history.items.map(({ day, kind, text }) => [day, kind, text]), memo, tags, favorite, photo: !!photo, name: view.name, birthday: view.birthday?.value, notes: view.notes.map(note => note.value), groups: view.groups.map(group => group.value), nicknames: view.nicknames.map(item => item.value),
        phones: view.phones.map(phone => [phone.value, phone.type, phone.label]), emails: view.emails.map(mail => mail.value), jobs: view.jobs.map(job => [job.company, job.title]),
      }));
    };
    const theirs = lab.as(lab.admin, lab.foreign.id);
    assert.deepEqual((await good(theirs('POST', '/import', backup))).counts.added, 3);
    assert.deepEqual(await shape(theirs), await shape(me));
    const table = await me('GET', '/export.xlsx?locale=ko');
    assert.equal(table.body.subarray(0, 2).toString(), 'PK');
    assert.ok((await good(me('POST', '/import/preview', table.body))).columns.every(column => column.known));
  });

  test('a phone sends everybody in parts, then the pictures AWB lacks; what it says replaces its older file', async () => {
    await lab.wipe();
    await good(me('POST', '/import?source=phone', csv(['이름', '휴대폰', '회사'], ['이수아', '010-0000-1234', '예전회사'], ['옛사람', '010-0000-3333', ''])));
    const { id, token } = await good(me('POST', '/connections', { device_id: 'phone-0001', label: 'Galaxy' }), 201);
    assert.match(token, /^awbc_[A-Za-z0-9_-]{43}$/);
    const stored = await ds.getRepository('ContactConnection').findOneBy({ id });
    assert.ok(!JSON.stringify(stored).includes(token));
    const send = (body, bearer = token) => lab.as(null)('POST', '/ingest', { version: 1, ...body }, { Authorization: `Bearer ${bearer}` });
    const person = (n, name, number, more = {}) => ({ id: `c${n}`, name, phones: [{ value: number, type: 'mobile' }], ...more });
    const parts = [[person(1, '이수아', '+821000001234', { photo: 'v1', starred: true }), person(2, '박지훈', '010-0000-5678')], [person(3, '정민', '010-0000-4444', { jobs: [{ company: '새회사' }] }), { id: 'c4', phones: [] }]];

    assert.deepEqual(await good(send({ snapshot: 'snapshot-1', part: 0, last: false, people: parts[0] })), { ok: true, part: 0 });
    assert.equal((await find('')).total, 2, 'nothing changes before the last part');
    await refused(send({ snapshot: 'snapshot-1', part: 2, last: true, people: [] }), 409, 'contact_snapshot_restart');
    await good(send({ snapshot: 'snapshot-2', part: 0, last: false, people: parts[0] }));
    const answer = await good(send({ snapshot: 'snapshot-2', part: 1, last: true, people: parts[1] }));
    assert.deepEqual([answer.added, answer.joined, answer.photos], [2, 1, ['c1']]);
    const [sua] = (await find('수아')).people;
    assert.deepEqual([sua.sources, sua.company, await names()], [['phone'], '', ['박지훈', '옛사람', '이수아', '정민']], 'the old file said something else about the same person');
    assert.deepEqual(await good(send({ photos: [{ id: 'c1', photo: 'v1', data: JPEG(9).toString('base64') }, { id: 'nobody', photo: 'x', data: JPEG(8).toString('base64') }] })), { ok: true, photos: 1 });
    assert.ok((await find('수아')).people[0].photo);

    // The next day: one changed, one is gone.
    const next = await good(send({ snapshot: 'snapshot-3', part: 0, last: true, people: [person(1, '이수아', '010-0000-1234', { photo: 'v1' }), person(2, '박지훈', '010-0000-9999')] }));
    assert.deepEqual([next.changed, next.same + next.changed, next.removed, next.photos], [next.changed, 2, 1, []]);
    assert.deepEqual(await names('', { state: 'trash' }), ['정민']);

    for (const [bearer, body] of [['nonsense', {}], [`awbc_${'x'.repeat(43)}`, { snapshot: 'snapshot-4', part: 0, last: true, people: [] }]]) assert.equal((await send(body, bearer)).status, 401);
    await refused(send({ snapshot: 'x', part: 0 }), 400, 'contact_input');
    const again = await good(me('POST', '/connections', { device_id: 'phone-0001' }), 201);
    assert.equal(again.id, id, 'the same phone keeps its connection');
    assert.equal((await send({ snapshot: 'snapshot-5', part: 0, last: true, people: [] })).status, 401, 'its old token ends');

    // A phone that lost most of its people is asked about first.
    const many = Array.from({ length: 24 }, (_, n) => person(n + 10, `직원${n}`, `010-0000-${6000 + n}`));
    await good(send({ snapshot: 'snapshot-6', part: 0, last: true, people: many }, again.token));
    await refused(send({ snapshot: 'snapshot-7', part: 0, last: true, people: many.slice(0, 3) }, again.token), 409, 'contact_many_gone');
    assert.deepEqual((await good(me('GET', '/sources'))).phones.map(({ id: one, status, last_error, people, device_id }) => [one, status, last_error, people, device_id]), [[id, 'error', 'many_gone', 24, 'phone-0001']]);
    await good(me('POST', `/connections/${id}/sync`, { confirm: true }));
    assert.equal((await good(send({ snapshot: 'snapshot-8', part: 0, last: true, people: many.slice(0, 3) }, again.token))).removed, 21);

    // Away with it: who has a memo becomes an entry of AWB.
    const [kept] = (await find('직원1')).people;
    await good(me('PATCH', `/${kept.id}`, { memo: '남길 사람' }));
    const after = await good(me('DELETE', `/connections/${id}?purge=1`));
    assert.deepEqual([after.phones, (await find('직원')).people.map(({ id: one, sources, notice }) => [one, sources, notice])], [[], [[kept.id, ['manual'], '']]]);
    assert.equal((await send({ snapshot: 'snapshot-9', part: 0, last: true, people: [] }, again.token)).status, 401);
  });

  test('an app that sends what docs/contacts.md shows is understood', async () => {
    await lab.wipe();
    const document = await readFile(new URL('../../../docs/contacts.md', import.meta.url), 'utf8');
    const [everybody, pictures] = [...document.matchAll(/```json\n([\s\S]*?)```/g)].map(([, example]) => JSON.parse(example));
    const { token } = await good(me('POST', '/connections', { device_id: 'phone-by-the-book' }), 201);
    const send = body => lab.as(null)('POST', '/ingest', body, { Authorization: `Bearer ${token}` });
    const [shown] = everybody.people;
    const answer = await good(send(everybody));
    assert.deepEqual([answer.added, answer.photos], [1, [shown.id]]);
    const [{ id }] = (await find('')).people;
    const { view, favorite } = await good(me('GET', `/${id}`));
    const plain = items => items.map(({ value, type }) => ({ value, type }));
    assert.deepEqual(
      { name: view.name, phones: plain(view.phones), emails: plain(view.emails), jobs: view.jobs.map(({ company, department, title }) => ({ company, department, title })), birthday: view.birthday.value, groups: view.groups.map(group => group.value), starred: favorite },
      { name: shown.name, phones: shown.phones, emails: shown.emails, jobs: shown.jobs, birthday: shown.birthday, groups: shown.groups, starred: shown.starred });
    const [picture] = pictures.photos;
    assert.deepEqual([picture.id, picture.photo], [shown.id, shown.photo]);
    assert.deepEqual(await good(send({ ...pictures, photos: [{ ...picture, data: JPEG(5).toString('base64') }] })), { ok: true, photos: 1 });
    assert.deepEqual((await good(send({ ...everybody, snapshot: 'the-next-day' }))).photos, []);
  });

  test('old trash, unused pictures and old imports go by themselves', async () => {
    await lab.wipe();
    const gone = await add({ name: '버린사람', phones: [{ value: '010-0000-1111' }] });
    const stays = await add({ name: '남은사람', phones: [{ value: '010-0000-2222' }] });
    for (const person of [gone, stays]) await good(me('PUT', `/${person.id}/photo`, JPEG(person === gone ? 1 : 2)));
    await good(me('POST', '/import', csv(['이름', '휴대폰'], ['파일사람', '010-0000-8888'])));
    await good(me('DELETE', `/${gone.id}`));
    const service = lab.app.get(ContactSourcesService);
    const later = days => Date.now() + days * 86_400_000;
    await service.sweep(later(29));
    assert.deepEqual([await names('', { state: 'trash' }), await ds.getRepository('ContactPhoto').count(), (await good(me('GET', '/sources'))).files.file.latest.can_undo], [['버린사람'], 2, false]);
    await service.sweep(later(31));
    assert.deepEqual([await names('', { state: 'trash' }), await ds.getRepository('ContactPhoto').count(), await names()], [[], 1, ['남은사람', '파일사람']]);
  });

  test('no name, number or searched word in logs and live events', async () => {
    await lab.wipe();
    const log = lab.app.get(LogService);
    events.length = 0;
    const secret = /비밀이름|00008899|secret@example|secret-word/;
    const person = await add({ name: '비밀이름', phones: [{ value: '010-0000-8899' }], emails: [{ value: 'secret@example.com' }] });
    await find('secret-word');
    await me('GET', `/${person.id}?q=secret-word`);
    await me('PATCH', `/${person.id}`, { phones: [{ value: 'secret-word' }] });
    await me('POST', '/import', csv(['이름', '휴대폰'], ['비밀이름둘', '010-0000-8899']));
    await lab.as(null)('GET', '/google/callback?code=secret-word&state=secret-word');
    await me('DELETE', `/${person.id}`);
    const lines = JSON.stringify(log.query({}));
    assert.ok(lines.includes('/api/contacts'), 'requests are logged');
    assert.doesNotMatch(lines, secret);
    assert.doesNotMatch(lines, /010-0000-8899/);
    assert.ok(events.length >= 3);
    for (const event of events) assert.deepEqual([Object.keys(event).sort(), event.user_id], [['change', 'contact_id', 'timestamp', 'user_id'], lab.owner.id]);
  });
});
