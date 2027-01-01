import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// docs/contacts.md — what of AWB's own words goes to Google and into which entry, how it is put there, how it is taken back, and
// whose word counts when the owner changes something on both sides. Everybody here is made up.

const { fieldsAfter, isWritten, justWritten, rawFields, stepsBack, stepsForNew } = await import('../dist/modules/contacts/google/google-write.js');
const { release, sidesOf, welcome, written } = await import('../dist/modules/contacts/google/google-words.js');
const { incomingOf } = await import('../dist/modules/contacts/google/google-people.js');
const { buildView, valueKey } = await import('../dist/modules/contacts/contact-view.js');
const { cleanPerson } = await import('../dist/modules/contacts/contact-types.js');
const { ContactBook } = await import('../dist/modules/contacts/contact-book.js');

const MINE = { source: { type: 'CONTACT', id: 'c1' } };
const field = more => ({ metadata: MINE, ...more });
/** Somebody as Google answers, with details that AWB does not know of. */
const person = (more = {}) => ({
  resourceName: 'people/c1', etag: '"1"', metadata: { sources: [{ type: 'CONTACT', id: 'c1', etag: '"a"', updateTime: '2027-01-01T00:00:00Z' }] },
  names: [field({ displayName: '김도현', familyName: '김', givenName: '도현', phoneticFamilyName: 'Kim' })],
  phoneNumbers: [field({ value: '01000001234', canonicalForm: '+821000001234', type: 'mobile', formattedType: '휴대전화' }), field({ value: '02-0000-1000', type: 'work', formattedType: '직장' })],
  emailAddresses: [field({ value: 'dohyun@example.com', type: 'work' })],
  organizations: [field({ metadata: { ...MINE, primary: true, sourcePrimary: true }, name: '가람상사', department: '영업팀', title: '과장', type: 'work', jobDescription: '국내 영업' })],
  addresses: [field({ formattedValue: '가람로 1\n가람시', streetAddress: '가람로 1', city: '가람시', type: 'work' })],
  ...more,
});
const dataOf = raw => incomingOf(raw, new Map())?.data ?? {};
/** Google's side of an update: whole fields are replaced, and it says how a name and a type are shown. */
const put = (raw, fields) => ({
  ...raw, ...fields,
  ...(fields.names ? { names: fields.names.map(name => field({ ...name, displayName: /^[\uac00-\ud7a3]/.test(name.familyName ?? '') ? `${name.familyName}${name.givenName}` : [name.givenName, name.familyName].filter(Boolean).join(' ') })) } : {}),
  ...(fields.addresses ? { addresses: fields.addresses.map(address => ({ formattedValue: address.streetAddress, ...address })) } : {}),
});
const record = (source, data, more = {}) => ({ id: `${source}-${Math.random()}`, source, data: JSON.stringify(cleanPerson(data)), connection_id: source, contact_id: 'p', home_id: 'p', created_at: new Date(), ...more });
/** What was typed here, chosen or taken away here, and read from a business card here. */
const said = (manual, own = {}, card) => ({ records: [...(manual ? [record('manual', manual)] : []), ...(card ? [record('card', card)] : [])], own });
/** What changes in an entry at Google. */
const stepsFor = (data, { records, own }) => sidesOf([record('google', data), ...records], own, 'google')[0].steps;
const text = ({ field: of, from, to }) => `${of}: ${[from, to].map(value => value ? [value.value, value.department, value.title, value.label ?? value.type].filter(Boolean).join('/') : '-').join(' → ')}`;
/** What changes at Google, and how it is there afterwards. */
const write = (raw, words) => { const steps = stepsFor(dataOf(raw), words); const fields = fieldsAfter(raw, steps); return { steps, lines: steps.map(text), fields, after: put(raw, fields) }; };

describe('Contacts: what AWB writes at Google', () => {
  test('only the words of AWB go there, and nothing when Google says the same', () => {
    assert.deepEqual(stepsFor(dataOf(person()), said(null)), []);
    assert.deepEqual(stepsFor(dataOf(person()), said({ name: '김도현', phones: [{ value: '+82 10-0000-1234', type: 'mobile' }], emails: [{ value: 'DoHyun@example.com', type: 'work' }], jobs: [{ company: '가람상사', title: '과장' }] })), [], 'another way to write the same is no change');
    // What the phone, Remember or a file says about them is not AWB's.
    const others = ['phone', 'remember', 'file'].map(source => record(source, { name: '도현이', phones: [{ value: '010-0000-9999', type: 'mobile' }] }));
    assert.deepEqual(stepsFor(dataOf(person()), { records: others, own: {} }), []);
    // Notes, groups and other fields stay here, and so does a birthday by the moon: Google has no place for it.
    assert.deepEqual(stepsFor(dataOf(person()), said({ note: '조심할 것', groups: ['거래처'], extras: [{ label: '기념일', value: '--05-05' }], birthday: 'lunar 1990-08-15' })), []);
  });

  test('a change takes the place of what it changes, and everything else is sent as it came', () => {
    const raw = person();
    const { lines, fields, after } = write(raw, said(
      { name: '김도현 부장', phones: [{ value: '010-0000-5678', type: 'mobile' }], jobs: [{ company: '가람상사', department: '영업팀', title: '부장' }], emails: [{ value: 'kim@example.com', type: 'home' }], birthday: '1990-03-02' },
      { name: '김도현 부장', hidden: [valueKey.phone('010-0000-1234')] },
    ));
    assert.deepEqual(lines, ['name: 김도현 → 김도현 부장', 'phone: 010-0000-1234/mobile → 010-0000-5678/mobile', 'email: - → kim@example.com/home', 'job: 가람상사/영업팀/과장 → 가람상사/영업팀/부장', 'birthday: - → 1990-03-02']);
    assert.deepEqual(Object.keys(fields).sort(), ['birthdays', 'emailAddresses', 'names', 'organizations', 'phoneNumbers'], 'an address nobody touched is not sent');
    // The surname stays one, and how the name sounds is kept.
    assert.deepEqual(fields.names, [{ phoneticFamilyName: 'Kim', familyName: '김', givenName: '도현 부장' }]);
    assert.deepEqual(fields.phoneNumbers, [{ metadata: MINE, value: '010-0000-5678', type: 'mobile' }, raw.phoneNumbers[1]]);
    assert.deepEqual(fields.emailAddresses, [raw.emailAddresses[0], { value: 'kim@example.com', type: 'home' }]);
    assert.equal(fields.organizations[0].jobDescription, '국내 영업');
    assert.deepEqual(fields.birthdays, [{ date: { year: 1990, month: 3, day: 2 } }]);
    assert.ok(isWritten(dataOf(after), stepsFor(dataOf(raw), said({ name: '김도현 부장' }, { name: '김도현 부장' }))));
    assert.ok(!isWritten(dataOf(raw), stepsFor(dataOf(raw), said({ name: '김도현 부장' }, { name: '김도현 부장' }))));
  });

  test('what the owner took away goes, but nobody loses their name', () => {
    const view = buildView([{ source: 'google', data: dataOf(person({ nicknames: [field({ value: '도도' })], birthdays: [field({ date: { month: 3, day: 2 } })] })) }]);
    const hidden = [view.names[0], view.nicknames[0], view.phones[0], view.emails[0], view.addresses[0], view.birthday].map(item => item.key).concat(valueKey.jobPart('가람상사', '과장'));
    const { lines, fields } = write(person({ nicknames: [field({ value: '도도' })], birthdays: [field({ date: { month: 3, day: 2 } })] }), said(null, { hidden }));
    assert.deepEqual(lines, ['nickname: 도도 → -', 'phone: 010-0000-1234/mobile → -', 'email: dohyun@example.com/work → -', 'job: 가람상사/영업팀/과장 → 가람상사/영업팀', 'address: 가람로 1 가람시/work → -'.replace('1 가', '1\n가'), 'birthday: --03-02 → -']);
    assert.deepEqual([fields.nicknames, fields.emailAddresses, fields.addresses, fields.birthdays, fields.names], [[], [], [], [], undefined]);
  });

  test('a new job stands in front, and a card that was photographed counts for jobs but not for names', () => {
    const raw = person();
    const { lines, fields } = write(raw, said(null, {}, { name: 'DOHYUN KIM', phones: [{ value: '010-0000-1234', type: 'work' }, { value: '02-0000-2000', type: 'work' }], jobs: [{ company: '나무전자', title: '팀장' }] }));
    assert.deepEqual(lines, ['phone: - → 02-0000-2000/work', 'job: - → 나무전자/팀장'], 'a card knows a number, but not better what it is for');
    assert.deepEqual(fields.organizations.map(({ name, metadata }) => [name, metadata.sourcePrimary]), [['나무전자', true], ['가람상사', false]]);
    const promoted = write(raw, said(null, {}, { jobs: [{ company: '㈜가람상사', title: '부장' }] }));
    assert.deepEqual(promoted.lines, ['job: 가람상사/영업팀/과장 → 가람상사/영업팀/부장'], 'the company is called as the owner has it at Google');
  });

  test('a type and a word of the owner\'s own', () => {
    const typed = phone => write(person(), said({ phones: [{ value: '010-0000-1234', ...phone }] }));
    assert.deepEqual([typed({ type: 'home' }).fields.phoneNumbers[0].type, typed({ type: 'home_fax' }).fields.phoneNumbers[0].type], ['home', 'homeFax']);
    const own = typed({ type: 'other', label: '회사 직통' });
    assert.deepEqual([own.fields.phoneNumbers[0].type, own.fields.phoneNumbers[0].value, own.fields.phoneNumbers[0].formattedType], ['회사 직통', '01000001234', undefined], 'its writing stays');
    // Google gives it back as a number at work. That is no reason to write it again.
    assert.deepEqual(stepsFor(dataOf(own.after), said({ phones: [{ value: '010-0000-1234', type: 'other', label: '회사 직통' }] })), []);
  });

  test('names are put together from their parts by the language of the reader, so they are only split as they were', () => {
    const named = (was, name) => write(person({ names: was ? [field(was)] : [] }), said({ name }, { name })).fields.names[0];
    assert.deepEqual(named({ displayName: '김도현', familyName: '김', givenName: '도현' }, '박지훈'), { givenName: '박지훈' });
    assert.deepEqual(named({ displayName: 'John Smith', familyName: 'Smith', givenName: 'John' }, 'Johnny Smith'), { familyName: 'Smith', givenName: 'Johnny' });
    assert.deepEqual(named({ displayName: 'John Smith', familyName: 'Smith', givenName: 'John' }, 'Smith & Co'), { givenName: 'Smith & Co' });
    assert.deepEqual(named(null, 'Jane Doe'), { givenName: 'Jane Doe' });
  });

  describe('several entries of one person', () => {
    const number = (...values) => values.map(value => ({ value, type: 'mobile' }));
    /** What changes in each entry, in the order in which they are written. */
    const lines = (entries, words, own = {}) => sidesOf([...entries.map((data, at) => record('google', data, { created_at: new Date(at) })), ...words], own, 'google').map(({ steps }) => steps.map(text));
    const typed = (home_id, data) => record('manual', data, { home_id });

    test('the first takes what is new, or the one in which it takes the place of something; what goes, goes from both', () => {
      const [one, other] = [{ name: '김도현', phones: number('010-0000-1234') }, { name: '김도현', phones: number('010-0000-1234', '010-0000-7777'), birthday: '1990-01-02' }];
      const words = [typed('p', { name: '김도현 부장', phones: number('010-0000-7777', '010-0000-8888'), nickname: '도도', birthday: '1990-01-03' })];
      const hidden = [valueKey.phone('010-0000-1234'), valueKey.birthday('1990-01-02')];
      assert.deepEqual(lines([one, other], words, { name: '김도현 부장', hidden }), [['name: 김도현 → 김도현 부장', 'nickname: - → 도도', 'phone: 010-0000-1234/mobile → 010-0000-8888/mobile'], ['phone: 010-0000-1234/mobile → -', 'birthday: 1990-01-02 → 1990-01-03']]);
      // Once the other one is written, the first has nothing more to take.
      assert.deepEqual(lines([one, { ...other, phones: number('010-0000-7777'), birthday: '1990-01-03' }], words, { name: '김도현 부장', hidden })[0], ['name: 김도현 → 김도현 부장', 'nickname: - → 도도', 'phone: 010-0000-1234/mobile → 010-0000-8888/mobile']);
    });

    test('of people who were joined each keeps an entry of their own, and the words about whom has none go into the first', () => {
      const entries = (one, other) => [record('google', { name: '김민지', ...one }), record('google', { name: '이수아', ...other }, { home_id: 'q' })];
      const words = [typed('p', { phones: number('010-0000-1111') }), typed('q', { name: '이수아 부장', phones: number('010-0000-2222'), nickname: '수아' }), typed('r', { name: '박서준', phones: number('010-0000-3333', '010-0000-2222'), nickname: '서준', birthday: '--03-02' })];
      const both = (one, other, own) => sidesOf([...entries(one, other), ...words], { ...own, of: new Map(['p', 'q', 'r'].map(id => [id, {}])) }, 'google').map(({ steps }) => steps.map(text));
      assert.deepEqual(both({}, {}, { name: '김민지' }), [['nickname: - → 서준', 'phone: - → 010-0000-1111/mobile', 'phone: - → 010-0000-3333/mobile', 'birthday: - → --03-02'], ['name: 이수아 → 이수아 부장', 'nickname: - → 수아', 'phone: - → 010-0000-2222/mobile']]);
      // The name that was chosen for all of them is not written where one is called that already, or will be.
      assert.deepEqual(both({}, {}, { name: '이수아 부장' })[0][0], 'nickname: - → 서준');
      assert.deepEqual(both({}, {}, { name: '민지와 수아' }).map(([first]) => first), ['name: 김민지 → 민지와 수아', 'name: 이수아 → 이수아 부장']);
      // A nickname of their own stays, and a number that one of the others has is not written twice.
      assert.deepEqual(both({ nickname: '민지' }, { phones: number('010-0000-3333') }, { name: '김민지' })[0], ['phone: - → 010-0000-1111/mobile', 'birthday: - → --03-02']);
    });

    test('an entry that Remember keeps comes last, also when it is the older one', () => {
      const card = record('remember', { name: '이수아', phones: number('010-0000-1111') }, { connection_id: 'google', created_at: new Date(0) });
      const words = typed('p', { phones: number('010-0000-2222') });
      assert.deepEqual(sidesOf([card, record('google', { name: '이수아' }), words], {}, 'google').map(({ record: { source }, steps }) => [source, ...steps.map(text)]), [['google', 'phone: - → 010-0000-2222/mobile'], ['remember']]);
      assert.deepEqual(sidesOf([card, words], {}, 'google').map(({ steps }) => steps.map(text)), [['phone: - → 010-0000-2222/mobile']]);
    });
  });

  test('somebody new takes along what AWB shows of them', () => {
    const view = buildView([{ source: 'card', data: cleanPerson({ name: '이수아', phones: [{ value: '01000002222', type: 'mobile' }], jobs: [{ company: '나무전자', title: '대표' }] }) }, { source: 'phone', data: cleanPerson({ name: '이수아', note: '단골', emails: [{ value: 'sua@example.com', type: 'other' }], birthday: '--12-24', groups: ['거래처'] }) }]);
    const steps = stepsForNew(view);
    assert.deepEqual(steps.map(text), ['name: - → 이수아', 'phone: - → 010-0000-2222/mobile', 'email: - → sua@example.com/other', 'job: - → 나무전자/대표', 'birthday: - → --12-24']);
    assert.deepEqual(JSON.parse(JSON.stringify(fieldsAfter({ resourceName: '' }, steps))), {
      names: [{ givenName: '이수아' }], phoneNumbers: [{ value: '010-0000-2222', type: 'mobile' }], emailAddresses: [{ value: 'sua@example.com', type: 'other' }],
      organizations: [{ type: 'work', current: true, name: '나무전자', title: '대표', metadata: { sourcePrimary: true } }], birthdays: [{ date: { month: 12, day: 24 } }],
    });
  });

  test('taken back, an entry is as it was to the letter; what the owner has changed there since stays', () => {
    const raw = person({ phoneNumbers: [field({ value: '01000001234', type: 'mobile', canonicalForm: '+821000001234' }), field({ value: '010.0000.1234', type: '비상용' }), field({ value: '02-0000-1000', type: 'work' })], nicknames: [field({ value: '도도' })] });
    const words = said({ name: '김도현 부장', nickname: '도현이', phones: [{ value: '010-0000-5678', type: 'home' }, { value: '02-0000-1000', type: 'main' }], jobs: [{ company: '나무전자', title: '팀장' }], addresses: [{ value: '나무로 2', type: 'work' }] },
      { name: '김도현 부장', hidden: [valueKey.phone('010-0000-1234'), valueKey.address('가람로 1 가람시')] });
    const { steps, fields, after } = write(raw, words);
    const before = rawFields(raw, fields);
    assert.deepEqual(Object.keys(before).sort(), Object.keys(fields).sort());
    const undo = now => fieldsAfter(now, stepsBack(dataOf(now), steps), before);
    assert.deepEqual(undo(after), before);

    // Meanwhile the owner called them something else and added a number, both at Google.
    const since = put(after, { names: [{ givenName: '도현 선배' }], phoneNumbers: [...after.phoneNumbers, field({ value: '010-0000-4444', type: 'mobile' })] });
    const partly = undo(since);
    assert.equal(partly.names, undefined);
    assert.deepEqual(partly.phoneNumbers.map(phone => phone.value), ['01000001234', '010.0000.1234', '02-0000-1000', '010-0000-4444']);
    assert.deepEqual(undo(put(raw, {})), {}, 'nothing to take back where AWB\'s words are gone already');
  });
});

describe('Contacts: a list at Google keeps its order', () => {
  const names = list => list.map(({ name, value, metadata }) => `${name ?? value}${metadata?.sourcePrimary ? '*' : ''}`);
  const job = (name, more = {}) => field({ name, type: 'work', ...more }), number = value => field({ value, type: 'mobile' });

  test('a write without an answer is known by what it brought, and what was changed there since is told apart from it', () => {
    const numbers = (...values) => values.map(value => ({ value, type: 'mobile' })), at = (title, ...values) => cleanPerson({ name: title === '과장' ? '김도현' : `김도현 ${title}`, phones: numbers(...values), jobs: [{ company: '가람상사', title }] });
    const before = at('과장', '010-0000-1234', '02-0000-1000'), then = at('부장', '010-0000-1234', '010-0000-5678');
    const steps = stepsFor(before, said({ name: '김도현 부장', phones: numbers('010-0000-5678'), jobs: [{ company: '가람상사', title: '부장' }] }, { hidden: [valueKey.phone('02-0000-1000')] }));
    assert.deepEqual(steps.map(text), ['name: 김도현 → 김도현 부장', 'phone: 02-0000-1000/mobile → 010-0000-5678/mobile', 'job: 가람상사/과장 → 가람상사/부장']);
    assert.deepEqual(justWritten(before, then, steps), then);
    // The owner has changed one thing or the other there since, or put back what AWB took away.
    for (const now of [{ ...then, name: '김도현 이사' }, { ...then, jobs: [] }, { ...then, phones: numbers('010-0000-1234', '010-0000-5678', '02-0000-1000') }, { ...then, emails: [{ value: 'kim@example.com', type: 'home' }] }, { ...before, name: '김도현 부장' }]) assert.deepEqual(justWritten(before, now, steps), then, JSON.stringify(now));
    // It is as before, or something is gone: that the owner can have done themselves.
    for (const now of [before, at('과장', '010-0000-1234'), { ...before, jobs: [] }, {}]) assert.equal(justWritten(before, now, steps), null, JSON.stringify(now));
    // Where something only went, all of it must be gone.
    const away = stepsFor(before, said(null, { hidden: [valueKey.phone('02-0000-1000'), valueKey.phone('010-0000-1234')] }));
    assert.deepEqual([at('과장'), at('과장', '010-0000-1234')].map(now => !!justWritten(before, now, away)), [true, false]);
  });

  test('about whom a value is that AWB put into an entry is noted there, as long as the entry has it', () => {
    const phone = value => ({ value, type: 'mobile' }), PHONE = valueKey.phone('010-0000-2222'), NAMES = ['이수아', '이수아 부장'].map(valueKey.name);
    const entry = (name, phones, written_for = '{}') => ({ ...record('google', { name, phones: phones.map(phone) }), written_for });
    const joined = [{ field: 'name', from: { value: '김민지' }, to: { value: '이수아' }, for: 'sua' }, { field: 'phone', from: null, to: phone('010-0000-2222'), for: 'sua' }];
    const first = written(entry('이수아', ['010-0000-1111', '010-0000-2222']), joined);
    assert.deepEqual(JSON.parse(first), { [NAMES[0]]: { home: 'sua', was: '김민지' }, [PHONE]: { home: 'sua' } });
    // Changed once more, what stood there first is still known. What goes is not noted any more, and what comes back is.
    const change = [{ field: 'name', from: { value: '이수아' }, to: { value: '이수아 부장' }, for: 'sua', of: JSON.parse(first)[NAMES[0]] }, { field: 'phone', from: phone('010-0000-2222'), to: null, for: '', of: { home: 'sua' } }];
    const second = written(entry('이수아 부장', ['010-0000-1111'], first), change);
    assert.deepEqual(JSON.parse(second), { [NAMES[1]]: { home: 'sua', was: '김민지' } });
    assert.deepEqual(JSON.parse(written(entry('이수아', ['010-0000-1111', '010-0000-2222'], second), change, true)), JSON.parse(first));
    assert.equal(written(entry('김민지', ['010-0000-1111'], first), joined, true), '{}');
  });

  test('what comes back stands where it stood, with one main value, and what the owner added since stays', () => {
    const raw = person({ organizations: [job('가람상사', { metadata: { ...MINE, primary: true, sourcePrimary: true } }), job('나무전자'), job('다온물산')], phoneNumbers: ['010-0000-1111', '010-0000-2222', '010-0000-3333'].map(number) });
    const words = said({ jobs: [{ company: '라온건설', title: '이사' }] }, { hidden: [valueKey.job({ company: '나무전자' }), valueKey.phone('010-0000-2222')] });
    const first = write(raw, words), before = rawFields(raw, first.fields);
    assert.deepEqual([names(first.after.organizations), names(first.after.phoneNumbers)], [['가람상사*', '라온건설', '다온물산'], ['010-0000-1111', '010-0000-3333']], 'a new company takes the place of the one that goes');
    const front = write(first.after, said({ jobs: [{ company: '라온건설', title: '이사' }, { company: '마루식품' }] }, {}));
    assert.deepEqual(names(front.after.organizations), ['마루식품*', '가람상사', '라온건설', '다온물산'], 'or stands in front of all, as the one that a phone shows');

    const since = put(first.after, { organizations: [job('바다수산'), ...first.after.organizations], phoneNumbers: [...first.after.phoneNumbers, number('010-0000-4444')] });
    const back = fieldsAfter(since, stepsBack(dataOf(since), first.steps), before);
    assert.deepEqual([names(back.organizations), names(back.phoneNumbers)], [['바다수산', '가람상사*', '나무전자', '다온물산'], ['010-0000-1111', '010-0000-2222', '010-0000-3333', '010-0000-4444']]);
    // The main one went and comes back, while the owner has made another one the main one.
    const gone = write(raw, said(null, { hidden: [valueKey.job({ company: '가람상사' })] }));
    const other = put(gone.after, { organizations: gone.after.organizations.map((item, at) => at ? item : { ...item, metadata: { ...item.metadata, sourcePrimary: true } }) });
    const again = fieldsAfter(other, stepsBack(dataOf(other), gone.steps), rawFields(raw, gone.fields));
    assert.deepEqual(names(again.organizations), ['가람상사*', '나무전자', '다온물산'], 'Google takes one main value of a list');
  });
});

describe('Contacts: the owner changes something at Google', () => {
  /** Somebody of AWB and Google, both with the same words, and then Google's side changes. */
  const people = (google, manual, own = {}, card) => {
    const owner = { id: 'p', account_id: 'a', state: 'active', merged_into: '', own: JSON.stringify(own), view: '{}', memo: '', tags: '[]', google: '{}', created_at: new Date() };
    const book = new ContactBook('a', [owner], [record('google', google, { id: 'g' }), ...(manual ? [record('manual', manual, { id: 'm' })] : []), ...(card ? [record('card', card, { id: 'c', front_id: 'f' })] : [])], []);
    return {
      book, owner,
      /** As the import does it: the entry says something else, and AWB's own words follow. */
      change: now => { const entry = book.records.get('g'), before = JSON.parse(entry.data), after = cleanPerson(now); book.write(entry, after); release(book, entry, before, after); return book.viewOf(owner); },
      /** The owner enters them at Google once more. */
      enter: data => { const entry = book.newRecord('google', 'google', cleanPerson(data), 'new'); book.attach(entry, owner); welcome(book, entry); return book.viewOf(owner); },
      manual: () => book.records.has('m') ? JSON.parse(book.records.get('m').data) : null, own: () => JSON.parse(owner.own),
      waiting: () => sidesOf(book.recordsOf(owner), book.ownOf(owner), 'google').flatMap(({ steps }) => steps.map(text)),
    };
  };
  const mobile = (...values) => values.map(value => ({ value, type: 'mobile' }));

  test('what was written and then changed there is not brought back', () => {
    const { change, manual, own, waiting, book } = people({ name: '김도현 부장', phones: mobile('010-0000-1234', '010-0000-5678'), jobs: [{ company: '가람상사', title: '부장' }], birthday: '1990-03-02' },
      { name: '김도현 부장', phones: mobile('010-0000-5678'), jobs: [{ company: '가람상사', title: '부장' }], birthday: '1990-03-02' }, { name: '김도현 부장', hidden: [valueKey.phone('010-0000-9999')] });
    assert.deepEqual(waiting(), []);
    const view = change({ name: '김도현 이사', phones: mobile('010-0000-1234', '010-0000-9999'), jobs: [{ company: '가람상사', title: '이사' }] });
    assert.deepEqual([view.name, view.phones.map(phone => phone.value), view.jobs[0].title, view.birthday], ['김도현 이사', ['010-0000-1234', '010-0000-9999'], '이사', null]);
    assert.deepEqual([manual(), own()], [{ jobs: [{ company: '가람상사', title: '이사' }] }, { hidden: [] }]);
    assert.deepEqual(waiting(), [], 'the two do not undo each other');
    change({ name: '김도현 이사', phones: mobile('010-0000-1234') });
    assert.equal(book.records.has('m'), false, 'an entry of AWB that says nothing any more goes');
  });

  test('what is still to be written stays, also against a change at Google', () => {
    const { change, waiting } = people({ name: '김도현', phones: mobile('010-0000-1234'), jobs: [{ company: '가람상사', title: '과장' }] },
      { name: '김도현 부장', phones: mobile('010-0000-5678'), jobs: [{ company: '가람상사', title: '부장' }] }, { name: '김도현 부장', hidden: [valueKey.phone('010-0000-1234')] });
    const view = change({ name: '도현', phones: mobile('010-0000-1234', '010-0000-7777'), jobs: [{ company: '가람상사', title: '차장' }] });
    assert.deepEqual([view.name, view.phones.map(phone => phone.value), view.jobs[0].title], ['김도현 부장', ['010-0000-5678', '010-0000-7777'], '부장']);
    assert.deepEqual(waiting(), ['name: 도현 → 김도현 부장', 'phone: 010-0000-1234/mobile → 010-0000-5678/mobile', 'job: 가람상사/차장 → 가람상사/부장']);
  });

  test('types, words of the owner\'s own, and what was read from a card follow as well', () => {
    const { change, manual, book } = people({ name: '김도현', phones: [{ value: '010-0000-1234', type: 'work' }], emails: [{ value: 'a@example.com', type: 'home' }], jobs: [{ company: '나무전자', title: '팀장' }] },
      { phones: [{ value: '010-0000-1234', type: 'other', label: '회사 직통' }], emails: [{ value: 'a@example.com', type: 'home' }] }, {}, { name: 'DOHYUN KIM', phones: mobile('010-0000-1234'), jobs: [{ company: '나무전자', title: '팀장' }] });
    change({ name: '김도현', phones: [{ value: '010-0000-1234', type: 'home' }], emails: [{ value: 'a@example.com', type: 'home' }] });
    assert.deepEqual(manual(), { phones: [{ value: '010-0000-1234', type: 'home' }], emails: [{ value: 'a@example.com', type: 'home' }] });
    assert.deepEqual(JSON.parse(book.records.get('c').data), { name: 'DOHYUN KIM', phones: mobile('010-0000-1234') }, 'the job went at Google; the picture of the card stays');
  });

  test('a new entry is the newer word: what was taken away here is there again, and a job is as it says', () => {
    const { enter, manual, own, waiting } = people({ name: '이수아', phones: mobile('010-0000-1111') },
      { phones: mobile('010-0000-1111'), jobs: [{ company: '가람상사', title: '과장' }, { company: '나무전자', title: '고문' }] }, { hidden: [valueKey.phone('02-0000-1000'), valueKey.phone('02-0000-2000')] });
    const view = enter({ name: '이수아', phones: [...mobile('010-0000-1111'), { value: '02-0000-1000', type: 'work' }], jobs: [{ company: '㈜가람상사', department: '영업팀', title: '부장' }] });
    assert.deepEqual([view.phones.map(phone => phone.value), view.jobs.map(({ company, department, title }) => [company, department, title].filter(Boolean).join('/'))], [['010-0000-1111', '02-0000-1000'], ['가람상사/영업팀/부장', '나무전자/고문']]);
    assert.deepEqual([manual().jobs, own().hidden], [[{ company: '가람상사', department: '영업팀', title: '부장' }, { company: '나무전자', title: '고문' }], [valueKey.phone('02-0000-2000')]]);
    assert.deepEqual(waiting(), ['job: - → 나무전자/고문', 'job: ㈜가람상사/영업팀/부장 → 가람상사/영업팀/부장'], 'nothing of the new entry goes');
  });

  test('a name that the owner changes in one of several entries is how they are called', () => {
    // Somebody they were joined with has a typed name, which would come first. The one of the owner's choice stays, and follows.
    const { change, own, waiting } = people({ name: '이수아', phones: mobile('010-0000-1111') }, { name: '수아 언니' }, { name: '이수아' });
    for (const name of ['이수아 이사', '이수아 상무']) assert.deepEqual([change({ name, phones: mobile('010-0000-1111') }).name, own().name, waiting()], [name, name, []]);
    // Where no other name is in the way, AWB has nothing to say about it any more.
    const alone = people({ name: '이수아' }, { name: '이수아', phones: mobile('010-0000-1111') }, { name: '이수아' });
    assert.deepEqual([alone.change({ name: '이수아 이사' }).name, alone.own().name], ['이수아 이사', undefined]);
  });
});
