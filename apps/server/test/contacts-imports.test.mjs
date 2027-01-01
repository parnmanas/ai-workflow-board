import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { csv, JPEG, openContacts } from './helpers/contacts.mjs';

const { AllExceptionsFilter } = await import('../dist/common/filters/http-exception.filter.js');
const { ContactSourcesService } = await import('../dist/modules/contacts/contact-sources.service.js');
const { LogService } = await import('../dist/services/log.service.js');

// docs/contacts.md — what files and phones do to the people who are here: which entry is which, nothing that was said gets lost,
// an import is taken back whole, and a file that is an attack ends with a word. Everybody is made up.

describe('Contacts: imports', { timeout: 180_000 }, () => {
  let lab, me, ds;
  before(async () => { lab = await openContacts(); ({ me, ds } = lab); });
  beforeEach(() => lab.wipe());
  after(() => lab.close());

  const good = async (answer, status = 200) => { const { status: got, body } = await answer; assert.equal(got, status, JSON.stringify(body).slice(0, 500)); return body; };
  const refused = async (answer, status, error) => { const { status: got, body } = await answer; assert.deepEqual([got, body.error], [status, error]); };
  const card = (...lines) => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD', ''].join('\r\n');
  const cell = number => `TEL;TYPE=CELL:${number}`;
  const load = (text, source = 'file') => good(me('POST', `/import?source=${source}`, Buffer.from(text)));
  const counts = async (text, source) => { const { added, joined, changed, same } = (await load(text, source)).counts; return { added, joined, changed, same }; };
  const everybody = async (call = me) => Promise.all((await good(call('POST', '/search', { limit: 200 }))).people.map(({ id }) => good(call('GET', `/${id}`))));
  const values = ({ name, view }) => [name, view.phones.map(phone => phone.value), view.birthday?.value ?? '', view.jobs.map(job => job.company)];
  const connect = async device_id => {
    const { id, token } = await good(me('POST', '/connections', { device_id }), 201);
    let snapshot = 0;
    return { id, send: people => good(lab.as(null)('POST', '/ingest', { version: 1, snapshot: `snapshot-${++snapshot}`, part: 0, last: true, people }, { Authorization: `Bearer ${token}` })) };
  };

  test('two people of one name are two, one card many times over is one, and an id that is none says nothing', async () => {
    const list = '이름,주소,생일\n김민수,서울시 가람로 1,1980-01-02\n김민수,부산시 나무로 2,1991-03-04\n';
    const preview = await good(me('POST', '/import/preview', Buffer.from(list)));
    assert.deepEqual([preview.total, preview.counts.added, preview.people.length], [2, 2, 2]);
    assert.deepEqual([await counts(list), await counts(list)], [{ added: 2, joined: 0, changed: 0, same: 0 }, { added: 0, joined: 0, changed: 0, same: 2 }]);
    assert.deepEqual((await everybody()).map(values).sort(), [['김민수', [], '1980-01-02', []], ['김민수', [], '1991-03-04', []]]);

    await lab.wipe();
    const copies = Array.from({ length: 120 }, (_, n) => card(`UID:11111111-2222-4333-8444-${String(n).padStart(12, '0')}`, 'FN:이수아', cell('010-0000-1234'))).join('');
    assert.deepEqual([await counts(copies, 'phone'), await counts(copies, 'phone')], [{ added: 1, joined: 0, changed: 0, same: 119 }, { added: 0, joined: 0, changed: 0, same: 120 }]);

    for (const id of ['1', 'the-same-id-for-everybody']) {
      await lab.wipe();
      await counts(card(`UID:${id}`, 'FN:Alice Example', cell('010-0000-0001'), 'TEL;TYPE=WORK:02-000-0000'));
      assert.equal((await counts(card(`UID:${id}`, 'FN:Bob Example', cell('010-0000-0002'), 'TEL;TYPE=WORK:02-000-0000'))).added, 1);
      assert.deepEqual((await everybody()).map(({ name, phone }) => [name, phone]), [['Alice Example', '010-0000-0001'], ['Bob Example', '010-0000-0002']], id);
    }

    // An id that lasts tells who it is, also with another name and then another number.
    await lab.wipe();
    const sua = (...lines) => card('UID:11111111-2222-4333-8444-555555555555', ...lines);
    for (const [name, number] of [['이수아', '010-0000-1234'], ['이수아 부장', '010-0000-1234'], ['이수아 부장', '010-0000-9999']]) await counts(sua(`FN:${name}`, cell(number)), 'phone');
    assert.deepEqual((await everybody()).map(values), [['이수아 부장', ['010-0000-9999'], '', []]]);
  });

  test('what a phone says twice about somebody stays whole when the phone goes, and "different people" stays said', async () => {
    const people = [
      { id: 'c1', name: '이수아', phones: [{ value: '010-0000-1234', type: 'mobile' }], birthday: '1990-01-02' }, { id: 'c2', name: '이수아', phones: [{ value: '010-0000-1234', type: 'mobile' }], jobs: [{ company: '가람상사' }] },
      { id: 'c3', name: '엄마', phones: [{ value: '010-0000-7777', type: 'mobile' }] }, { id: 'c4', name: '큰딸', phones: [{ value: '010-0000-7777', type: 'mobile' }] },
    ];
    // The phone's file came first, and the owner answered the question it raised.
    await load(people.map(({ name, phones }) => card(`FN:${name}`, cell(phones[0].value))).join(''), 'phone');
    const { pairs } = await good(me('GET', '/suggestions'));
    assert.deepEqual(pairs.map(pair => pair.people.map(person => person.name).sort()), [['엄마', '큰딸']]);
    await good(me('POST', '/separate', { ids: pairs[0].people.map(person => person.id) }));
    const phone = await connect('made-up-phone');
    await phone.send(people);
    const records = await ds.getRepository('ContactRecord').find();
    assert.deepEqual([records.length, records.every(record => record.connection_id === phone.id)], [4, true], 'the older file is tidied up');
    assert.equal((await good(me('GET', '/suggestions'))).total, 0, 'the answer was about people, not about entries');

    // The same when the entry that goes is the owner's own.
    const add = (name, number) => good(me('POST', '', { name, phones: [{ value: number }] }), 201);
    const [jihoon, other] = [await add('박지훈', '010-0000-5678'), await add('박지훈 대리', '010-0000-0002')];
    await good(me('POST', '/separate', { ids: [jihoon.id, other.id] }));
    await load(card('FN:박지훈', cell('010-0000-5678')));
    await good(me('PATCH', `/${jihoon.id}`, { name: '', removed: [jihoon.view.phones[0].key] }));
    assert.deepEqual((await good(me('GET', `/${jihoon.id}`))).records.map(record => record.source), ['file']);
    assert.equal((await good(me('GET', '/suggestions'))).total, 0);
    for (const { id } of [jihoon, other]) await good(me('DELETE', `/${id}`));

    const sua = (await everybody()).find(person => person.name === '이수아');
    await good(me('PATCH', `/${sua.id}`, { memo: '꼭 남길 사람' }));
    await good(me('DELETE', `/connections/${phone.id}?purge=1`));
    assert.deepEqual((await everybody()).map(person => [...values(person), person.memo, person.records.map(record => record.source)]), [['이수아', ['010-0000-1234'], '1990-01-02', ['가람상사'], '꼭 남길 사람', ['manual', 'manual']]]);
  });

  test('a backup taken in by mistake goes again as it came, and a picture that was replaced comes back', async () => {
    const theirs = lab.as(lab.admin, lab.foreign.id);
    for (const [name, number, more] of [['김하나', '010-0000-0001', { memo: '중학교 친구' }], ['김둘', '010-0000-0002', { tags: ['거래처'] }], ['김셋', '010-0000-0003', { favorite: true }], ['김넷', '010-0000-0004', {}]]) await good(theirs('POST', '', { name, phones: [{ value: number }], ...more }), 201);
    const backup = (await theirs('GET', '/export.vcf')).body;
    const mistake = await load(backup);
    assert.equal(mistake.counts.added, 4);
    assert.deepEqual([await good(me('POST', `/imports/${mistake.id}/undo`)), await everybody()], [{ removed: 4, kept: 0 }, []]);

    const file = tail => card('FN:이수아', cell('010-0000-1234'), `PHOTO;ENCODING=b;TYPE=JPEG:${JPEG(tail).toString('base64')}`);
    const shown = async () => { const [{ photo }] = await everybody(); const { status, body } = await lab.as(null)('GET', `/photos/${photo}`, undefined, { Cookie: `awb_login=${lab.login(lab.owner)}` }); return status === 200 && body.at(-1); };
    await load(file(1), 'phone');
    await ds.getRepository('ContactPhoto').createQueryBuilder().update().set({ created_at: new Date(Date.now() - 3 * 86_400_000) }).execute();
    const { id } = await load(file(2), 'phone');
    assert.equal(await shown(), 2);
    await lab.app.get(ContactSourcesService).sweep();
    await good(me('POST', `/imports/${id}/undo`));
    assert.equal(await shown(), 1);
    // Nothing can be taken back any more: now the other picture may go.
    await ds.getRepository('ContactPhoto').createQueryBuilder().update().set({ created_at: new Date(Date.now() - 3 * 86_400_000) }).execute();
    await lab.app.get(ContactSourcesService).sweep();
    assert.deepEqual([await ds.getRepository('ContactPhoto').count(), await shown()], [1, 1]);
  });

  test('a file that has one person without end is refused with a word, and changes nothing', async () => {
    for (const address of ['/import/preview', '/import']) await refused(me('POST', address, csv(['이름', '휴대폰', '이메일'], ...Array.from({ length: 200 }, (_, n) => ['고객', '010-0000-1234', `m${n}@example.com`]))), 400, 'contact_file_unreadable');
    assert.deepEqual([(await everybody()).length, await ds.getRepository('ContactImport').count()], [0, 0]);
    assert.equal((await counts(csv(['이름', '휴대폰'], ['이수아', '010-0000-1234']))).added, 1, 'the next file is read as ever');
  });

  test('signs and lengths a database does not take do not reach it', async () => {
    const strange = card('FN:이\u0000수아', cell('010-0000-1234'), `UID:a\u0000b${'x'.repeat(5000)}`, `X-AWB-MEMO:첫째\u0000${'가'.repeat(30_000)}`, 'NOTE:n\u0000n') + card('FN:박지훈', cell('010-0000-5678'), 'UID:an-id-with\u0000-a-strange-sign');
    assert.deepEqual([await counts(strange), await counts(strange)], [{ added: 2, joined: 0, changed: 0, same: 0 }, { added: 0, joined: 0, changed: 0, same: 2 }]);
    const ids = (await ds.getRepository('ContactRecord').find()).map(record => record.external_id).sort();
    assert.deepEqual([ids[0], ids[1].length], ['uid:an-id-with -a-strange-sign', 68]);
    const [, person] = await everybody();
    assert.deepEqual([person.name, person.view.notes[0].value, person.memo.slice(0, 3), person.memo.length], ['이 수아', 'nn', '첫째가', 20_000]);
    await good(me('PATCH', `/${person.id}`, { memo: person.memo, favorite: true }));
    const { token } = await good(me('POST', '/connections', { device_id: 'made-up-phone' }), 201);
    await refused(lab.as(null)('POST', '/ingest', { version: 1, snapshot: 'snapshot-1', part: 0, last: true, people: [{ id: 'a\u0000b', name: '박지훈' }] }, { Authorization: `Bearer ${token}` }), 400, 'contact_input');
  });

  test('a body that is no JSON is repeated neither in the answer nor in the log, and who is not signed in sends no file', async () => {
    const log = lab.app.get(LogService);
    const headers = { Authorization: `Bearer ${lab.login(lab.owner)}`, 'X-Account-Id': lab.account.id, 'Content-Type': 'application/json' };
    for (const [address, body] of [['', '{"name": "비밀이름", "memo": "첫\n줄"}'], ['/search', '{"q": 비밀이름}'], ['/search', '{"q": 010-0000-8899}']]) {
      const answer = await fetch(`${lab.base}/api/contacts${address}`, { method: 'POST', headers, body });
      assert.deepEqual([answer.ok, /비밀|8899/.test(await answer.text())], [false, false], body);
    }
    assert.doesNotMatch(JSON.stringify(log.query({})), /비밀|8899/);
    // Without the screen's files beside it, AWB gets such a body as an exception of Nest that quotes it.
    const [filter, lines, said] = [new AllExceptionsFilter(), [], []];
    filter.setLogService({ log: (...line) => lines.push(line) });
    const response = { status: code => ({ json: answer => said.push([code, answer]) }) };
    filter.catch(new BadRequestException('Unexpected token \'비\', "{"name": 비밀이름}" is not valid JSON'), { switchToHttp: () => ({ getRequest: () => ({ method: 'POST', originalUrl: '/api/contacts' }), getResponse: () => response }) });
    assert.deepEqual(said, [[400, { error: 'Private request failed' }]]);
    assert.doesNotMatch(JSON.stringify(lines), /비밀/);

    // The answer comes before the file: nobody else can have the server keep 90 MB for them.
    const sending = request(`${lab.base}/api/contacts/import`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': 90 * 1024 * 1024 } });
    sending.on('error', () => { /* It is cut off below. */ });
    sending.write(Buffer.alloc(1024));
    const [answer] = await once(sending, 'response', { signal: AbortSignal.timeout(10_000) });
    assert.equal(answer.statusCode, 401);
    sending.destroy();
  });
});
