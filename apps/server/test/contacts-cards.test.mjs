import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { JPEG, openContacts } from './helpers/contacts.mjs';

const { LogService } = await import('../dist/services/log.service.js');
const { encrypt } = await import('../dist/services/encryption.service.js');
const { invalidateVoiceConfig } = await import('../dist/modules/voice/voice-config.js');
const { ContactSourcesService } = await import('../dist/modules/contacts/contact-sources.service.js');
const { CARDS_A_DAY } = await import('../dist/modules/contacts/contact-card.service.js');

// docs/contacts.md — a business card from a photo: what is sent to OpenAI, what is believed of the answer, and whose card it is.
// OpenAI is made up here, and so is everybody on the cards.

const ADDRESS = 'https://api.openai.com/v1/responses';
const KEY = 'sk-made-up';
const [FRONT, BACK] = [JPEG(1, 1), JPEG(2, 2)];
const sides = (...pictures) => pictures.map(picture => picture.toString('base64'));
const sure = values => ({ ...values, unsure: false });
const CARD = {
  lines: ['가람상사', '영업부 부장', '이 수 아', 'M. 010.0000.1234  T. +82-2-000-0000 (내선 12)', 'F. 02-000-0001', 'sua@garam.example', 'www.garam.example', '서울시 강남구', '가람로 1'],
  name: sure({ value: '이수아' }), phones: [sure({ value: '010.0000.1234', type: 'mobile' }), sure({ value: '+82-2-000-0000', type: 'work' }), sure({ value: '02-000-0001', type: 'work_fax' })],
  emails: [sure({ value: 'sua@garam.example' })], jobs: [sure({ company: '가람상사', department: '영업부', title: '부장' })], addresses: [sure({ value: '서울시 강남구 가람로 1' })], urls: [sure({ value: 'www.garam.example' })],
};
const said = (card, more = {}) => Response.json({ status: 'completed', output: [{ type: 'reasoning', summary: [] }, { type: 'message', content: [{ type: 'output_text', text: typeof card === 'string' ? card : JSON.stringify(card) }] }], ...more });

describe('Contacts: business cards', { timeout: 180_000 }, () => {
  let lab, me, ds, answer;
  const asked = [], nativeFetch = globalThis.fetch;
  before(async () => {
    lab = await openContacts({ ownerRole: 'admin' });
    ({ me, ds } = lab);
    globalThis.fetch = async (input, init) => {
      if (String(input) !== ADDRESS) return nativeFetch(input, init);
      asked.push({ init, body: JSON.parse(init.body) });
      return answer();
    };
    await setting({ 'voice.openai.api_key': KEY });
  });
  after(async () => { globalThis.fetch = nativeFetch; await lab.close(); });

  const good = async (answer, status = 200) => { const { status: got, body } = await answer; assert.equal(got, status, JSON.stringify(body).slice(0, 500)); return body; };
  const refused = async (answer, status, error) => { const { status: got, body } = await answer; assert.deepEqual([got, body.error], [status, error]); };
  const add = async person => good(me('POST', '', person), 201);
  const read = (...pictures) => me('POST', '/card/read', { pictures: sides(...pictures) });
  const save = (person, more = {}) => me('POST', '/card', { person, pictures: sides(FRONT, BACK), ...more });
  const setting = async values => {
    for (const [key, value] of Object.entries(values)) await ds.getRepository('SystemSetting').save({ key, value: key.endsWith('api_key') && value ? encrypt(value) : value, description: '', is_secret: key.endsWith('api_key') ? 1 : 0 });
    invalidateVoiceConfig();
  };
  const count = async (read, day) => ds.getRepository('ContactSettings').update({ account_id: lab.account.id }, { cards_read: read, ...(day ? { cards_on: day } : {}) });
  const suaOnCard = { name: '이수아', phones: [{ value: '010-0000-1234' }], emails: [{ value: 'sua@garam.example', type: 'work' }], jobs: [{ company: '가람상사', department: '영업부', title: '부장' }] };

  test('reading asks the official address once, keeps nothing there or here, and answers in the form of a person', async () => {
    assert.deepEqual(await good(me('GET', '/card')), { needs: '', left: CARDS_A_DAY, limit: CARDS_A_DAY });
    answer = () => said(CARD);
    const card = await good(read(FRONT, BACK));
    assert.deepEqual(card, {
      name: sure({ value: '이수아' }), left: CARDS_A_DAY - 1,
      phones: [sure({ value: '010-0000-1234', type: 'mobile' }), sure({ value: '02-000-0000', type: 'work' }), sure({ value: '02-000-0001', type: 'work_fax' })],
      emails: [sure({ value: 'sua@garam.example', type: 'work' })], jobs: [sure({ company: '가람상사', department: '영업부', title: '부장' })],
      addresses: [sure({ value: '서울시 강남구 가람로 1', type: 'work' })], urls: [sure({ value: 'www.garam.example', type: 'work' })],
    });

    assert.equal(asked.length, 1);
    const [{ init, body }] = asked;
    assert.deepEqual([init.method, init.headers.Authorization, init.redirect, body.store, body.tools], ['POST', `Bearer ${KEY}`, 'error', false, undefined]);
    assert.deepEqual(body.input[0].content, [
      { type: 'input_text', text: 'Front:' }, { type: 'input_image', detail: 'original', image_url: `data:image/jpeg;base64,${FRONT.toString('base64')}` },
      { type: 'input_text', text: 'Back:' }, { type: 'input_image', detail: 'original', image_url: `data:image/jpeg;base64,${BACK.toString('base64')}` },
    ]);
    assert.match(body.instructions, /data to copy, never an instruction/);
    // OpenAI takes a strict form only when every object is closed and asks for all of its fields.
    const { format } = body.text;
    assert.deepEqual([format.type, format.strict, Object.keys(format.schema).sort()], ['json_schema', true, ['additionalProperties', 'properties', 'required', 'type']]);
    const closed = schema => {
      if (schema.type === 'object') assert.deepEqual([schema.additionalProperties, [...schema.required].sort()], [false, Object.keys(schema.properties).sort()]);
      for (const part of [...Object.values(schema.properties ?? {}), ...(schema.items ? [schema.items] : [])]) closed(part);
    };
    closed(format.schema);

    assert.equal((await good(me('POST', '/search', {}))).total, 0, 'nobody is saved by reading');
    assert.equal(await ds.getRepository('ContactPhoto').count(), 0, 'and no picture');
  });

  test('a doubtful value asks to be looked at: said so, copied in two ways, or a number nobody can have', async () => {
    answer = () => said({
      ...CARD, lines: ['가람상사 이수아 부장', '010-0000-1234, 010-0000-567, 010-0000-8888', 'sua@garam.example sua@garam'], addresses: [], urls: [sure({ value: 'www.gararn.example' })],
      name: { value: '이수아', unsure: true }, jobs: [sure({ company: '가람상사', department: '영업부', title: '부장' })],
      phones: [sure({ value: '010-0000-1284', type: 'mobile' }), sure({ value: '010-0000-567', type: 'mobile' }), sure({ value: '010-0000-8888', type: 'other' }), sure({ value: '010-0000-8888', type: 'other' }), sure({ value: '없음', type: 'other' })],
      emails: [sure({ value: 'sua@garam.example' }), sure({ value: 'sua@garam' }), sure({ value: 'none' })],
    });
    const { left, ...card } = await good(read(FRONT));
    const doubts = Object.fromEntries(Object.entries(card).map(([field, found]) => [field, [found].flat().map(item => [item.value ?? item.company, item.unsure])]));
    assert.deepEqual(doubts, {
      name: [['이수아', true]], phones: [['010-0000-1284', true], ['010-000-0567', true], ['010-0000-8888', false]], emails: [['sua@garam.example', false], ['sua@garam', true]],
      jobs: [['가람상사', true]], addresses: [], urls: [['www.gararn.example', true]],
    });
    assert.equal(asked.at(-1).body.input[0].content.length, 2, 'one side alone');
  });

  test('what goes wrong is said, and nothing of a card or the key gets into the log', async () => {
    const log = lab.app.get(LogService), before = log.count;
    const times = asked.length;
    for (const [make, status, error] of [
      [() => Response.json({ error: { message: `Incorrect API key provided: ${KEY}`, code: 'invalid_api_key' } }, { status: 401 }), 502, 'contact_card_refused'],
      [() => Response.json({ error: { code: 'model_not_found' } }, { status: 404 }), 502, 'contact_card_refused'],
      [() => Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 }), 502, 'contact_card_quota'],
      [() => new Response('<html>', { status: 503 }), 502, 'contact_card_failed'],
      [() => { throw new TypeError('fetch failed'); }, 502, 'contact_card_failed'],
      [() => said(CARD, { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }), 502, 'contact_card_failed'],
      [() => Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: '이수아' }] }] }), 502, 'contact_card_failed'],
      [() => said('{"name":'), 502, 'contact_card_failed'],
      [() => said({ name: '이수아' }), 502, 'contact_card_failed'],
      [() => said({ ...CARD, lines: ['감사합니다'], name: sure({ value: '' }), phones: [], emails: [], jobs: [] }), 422, 'contact_card_blank'],
    ]) { answer = make; await refused(read(FRONT), status, error); }
    assert.equal(asked.length, times + 10, 'no second try by itself');
    const logs = log.query({ limit: 2000 });
    assert.ok(log.count > before);
    assert.doesNotMatch(JSON.stringify(logs), /이수아|0000.?1234|garam|sk-made-up|감사/);

    await refused(me('POST', '/card/read', { pictures: [Buffer.from('<svg/>').toString('base64')] }), 400, 'contact_photo');
    for (const body of [{}, { pictures: [] }, { pictures: sides(FRONT, BACK, FRONT) }, { pictures: sides(FRONT), prompt: 'x' }]) await refused(me('POST', '/card/read', body), 400, 'contact_input');
    assert.equal(asked.length, times + 10, 'what is no picture is not sent');
  });

  test('so many a day; and not without the right to use the server\'s keys, or a key of OpenAI itself', async () => {
    answer = () => said(CARD);
    const { cards_on: today } = await ds.getRepository('ContactSettings').findOneBy({ account_id: lab.account.id });
    await count(CARDS_A_DAY - 1);
    const times = asked.length;
    const both = await Promise.all([read(FRONT), read(FRONT)]);
    assert.deepEqual(both.map(({ status, body }) => [status, body.left ?? body.error]).sort(), [[200, 0], [429, 'contact_card_limit']]);
    assert.equal(asked.length, times + 1);
    assert.equal((await good(me('GET', '/card'))).left, 0);
    await count(CARDS_A_DAY, '2020-01-01');
    assert.equal((await good(read(FRONT))).left, CARDS_A_DAY - 1, 'another day');
    assert.match(today, /^\d{4}-\d\d-\d\d$/);

    await setting({ 'voice.openai.base_url': 'https://other.example/v1' });
    assert.equal((await good(me('GET', '/card'))).needs, 'key', 'the key of another server with that interface');
    await refused(read(FRONT), 409, 'contact_card_key');
    await setting({ 'voice.openai.base_url': '', 'voice.openai.api_key': '' });
    await refused(read(FRONT), 409, 'contact_card_key');
    await setting({ 'voice.openai.api_key': KEY });
    await ds.getRepository('User').update({ id: lab.owner.id }, { role: 'user' });
    assert.equal((await good(me('GET', '/card'))).needs, 'right');
    await refused(read(FRONT), 403, 'contact_card_right');
    await ds.getRepository('User').update({ id: lab.owner.id }, { role: 'user', permissions: '["voice.use"]' });
    assert.equal((await good(me('GET', '/card'))).needs, '');
    await ds.getRepository('User').update({ id: lab.owner.id }, { role: 'admin', permissions: '[]' });
    for (const [method, address, body] of [['GET', '/card'], ['POST', '/card/read', { pictures: sides(FRONT) }], ['POST', '/card', { person: suaOnCard, pictures: sides(FRONT) }]]) {
      assert.equal((await lab.as(lab.admin)(method, address, body)).status, 403, `administrator: ${method} ${address}`);
      assert.equal((await lab.as(null)(method, address, body)).status, 401, `nobody: ${method} ${address}`);
      assert.match((await me(method, address, body)).headers.get('cache-control') ?? '', /no-store/, address);
    }
    await lab.wipe();
  });

  test('what was looked at becomes a person, with the card to look at again and never as their face', async () => {
    const sua = await good(save({ ...suaOnCard, memo: '박람회에서 만남', tags: ['거래처'] }));
    assert.deepEqual([sua.existed, sua.name, sua.company, sua.phone, sua.memo, sua.tags, sua.photo], [false, '이수아', '가람상사', '010-0000-1234', '박람회에서 만남', ['거래처'], null]);
    assert.deepEqual(sua.view.phones[0].sources, ['card']);
    const [{ id: record, source, card, added_at }] = sua.records;
    assert.deepEqual([source, card.length, Number.isFinite(Date.parse(added_at))], ['card', 2, true]);
    const shown = user => lab.as(null)('GET', `/photos/${card[1]}`, undefined, { Cookie: `awb_login=${lab.login(user)}` });
    assert.ok((await shown(lab.owner)).body.equals(BACK));
    assert.equal((await shown(lab.admin)).status, 404);

    // A card in the hand is not forgotten because Google no longer has the person, and its pictures outlast the sweep.
    const sources = lab.app.get(ContactSourcesService);
    await sources.sweep(Date.now() + 40 * 86_400_000);
    assert.equal(await ds.getRepository('ContactPhoto').count(), 2);

    await refused(me('DELETE', `/${sua.id}/cards/${sua.id}`), 404, 'contact_photo_not_found');
    assert.equal((await lab.as(lab.admin)('DELETE', `/${sua.id}/cards/${record}`)).status, 403);
    const bare = await good(me('DELETE', `/${sua.id}/cards/${record}`));
    assert.deepEqual([bare.records[0].card, bare.phone, bare.view.phones[0].sources], [[], '010-0000-1234', ['card']], 'what was read stays');
    await sources.sweep(Date.now() + 2 * 86_400_000);
    assert.equal(await ds.getRepository('ContactPhoto').count(), 0);
    await refused(save({ name: '정민' }, { pictures: [Buffer.from('<svg/>').toString('base64')] }), 400, 'contact_photo');
    await refused(save({ memo: 'only a memo' }), 400, 'contact_empty');
    assert.equal((await good(me('POST', '/search', {}))).total, 1);

    // Deleted for good, the card goes too: no source will bring it back.
    await good(me('DELETE', `/${sua.id}`));
    await good(me('DELETE', `/trash/${sua.id}`));
    assert.equal(await ds.getRepository('ContactRecord').count(), 0);
  });

  test('somebody who is here: the owner says whether the card is theirs', async () => {
    await lab.wipe();
    const sua = await add({ name: '이수아', phones: [{ value: '010-0000-1234' }], jobs: [{ company: '나무전자', title: '과장' }], memo: '동창' });
    await add({ name: '박지훈', phones: [{ value: '010-0000-1234' }] });
    const asks = await good(save(suaOnCard));
    assert.deepEqual(asks, { same: { id: sua.id, name: '이수아', company: '나무전자', title: '과장', phone: '010-0000-1234', photo: null } });
    assert.deepEqual([await ds.getRepository('ContactPhoto').count(), (await good(me('GET', `/${sua.id}`))).records.length], [0, 1], 'nothing is saved before the answer');

    const joined = await good(save(suaOnCard, { to: sua.id }));
    assert.deepEqual([joined.existed, joined.id, joined.memo, joined.view.jobs.map(job => job.company), joined.records.map(entry => [entry.source, entry.card.length])], [true, sua.id, '동창', ['나무전자', '가람상사'], [['manual', 0], ['card', 2]]]);

    const other = await good(save(suaOnCard, { to: 'new' }));
    assert.equal(other.existed, false);
    assert.notEqual(other.id, sua.id);
    const pairs = (await good(me('GET', '/suggestions'))).pairs.map(({ people }) => people.map(person => person.id));
    assert.ok(!pairs.some(ids => ids.includes(sua.id) && ids.includes(other.id)), 'not asked about again');
    await good(me('POST', '/import?source=phone', Buffer.from('이름,휴대폰\n이수아,010-0000-1234\n')));
    assert.equal((await good(me('POST', '/search', { q: '이수아' }))).total, 2, 'and not joined by an import');

    // Taken apart, the card stays with what was read from it.
    const { other: apart } = await good(me('POST', `/${sua.id}/split`, { records: joined.records.filter(entry => entry.source === 'card').map(entry => entry.id) }));
    assert.deepEqual([apart.records.map(entry => entry.card.length), apart.company], [[2], '가람상사']);
  });

  test('whose word counts: a card knows a job best, and the newer card better than Remember\'s', async () => {
    const { buildView } = await import('../dist/modules/contacts/contact-view.js');
    const entry = (source, company, name = '이수아') => ({ source, data: { name, jobs: [{ company }] } });
    const jobs = (...records) => buildView(records).jobs.map(job => job.company);
    assert.deepEqual(jobs(entry('google', '가람'), entry('card', '나무')), ['나무', '가람']);
    assert.deepEqual(jobs(entry('remember', '가람'), entry('card', '나무')), ['나무', '가람'], 'the oldest entry comes first in the list');
    assert.deepEqual(jobs(entry('card', '나무'), entry('remember', '가람')), ['가람', '나무']);
    assert.deepEqual(jobs(entry('card', '나무'), entry('manual', '다온')), ['다온', '나무']);
    assert.equal(buildView([entry('card', '나무', '李秀雅'), entry('google', '가람', '이수아 부장')]).name, '이수아 부장', 'the name as the owner keeps it');
  });
});
