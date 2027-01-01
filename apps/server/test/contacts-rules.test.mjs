import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// docs/contacts.md — whose number is whose, who is joined, asked about and told apart, and how an import is taken back.
// Everybody here is made up.

const { phoneKey, formatPhone, isPersonalPhone } = await import('../dist/modules/contacts/contact-phones.js');
const { companyKey, groupOf, nameKey, nameParts, sortKey } = await import('../dist/modules/contacts/contact-names.js');
const { findable, findPeople } = await import('../dist/modules/contacts/contact-find.js');
const { buildView, listColumns, valueKey } = await import('../dist/modules/contacts/contact-view.js');
const { cleanBirthday, cleanPerson } = await import('../dist/modules/contacts/contact-types.js');
const { ContactBook } = await import('../dist/modules/contacts/contact-book.js');
const { suggestPairs } = await import('../dist/modules/contacts/contact-suggest.js');

const MOBILE = '010-0000-1234';
const OTHER = '010-0000-5678';
const data = (name, phones = [], rest = {}) => cleanPerson({ name, phones: phones.map(value => typeof value === 'string' ? { value, type: 'mobile' } : value), ...rest });
const from = (source, people) => people.map(([id, ...person]) => ({ external_id: id, source, data: data(...person) }));
const book = () => new ContactBook('account', [], [], []);
/** The same account as the database would give it back. */
const again = old => new ContactBook('account', [...old.people.values()].map(person => ({ ...person })), [...old.records.values()].map(record => ({ ...record })), [...old.changes.apart].map(key => { const [record_a, record_b] = key.split('|'); return { record_a, record_b }; }));
const google = (people, more = {}) => [from('google', people), { connection_id: 'google-1', mode: 'full', ...more }];
const phone = (people, more = {}) => [from('phone', people), { connection_id: 'file:phone', mode: 'add', ...more }];
const named = (contacts, name) => contacts.active().filter(person => person.name === name);
const only = (contacts, name) => { const found = named(contacts, name); assert.equal(found.length, 1, `one ${name}`); return found[0]; };
const emptyUndo = () => ({ created: [], changed: [], people: [], joined: [] });

describe('Contacts: rules', () => {
  test('one number however it is written, and whose it can be', () => {
    for (const written of ['010-0000-1234', '01000001234', '+82 10-0000-1234', '+82 (0)10 0000 1234', '82-10-0000-1234', '0082 10 0000 1234', '010.0000.1234', '1000001234', '０１０－００００－１２３４', 'tel:+821000001234', '010-0000-1234 내선 3']) {
      assert.equal(phoneKey(written), '01000001234', written);
    }
    assert.equal(phoneKey('+1 (415) 555-0100'), '+14155550100');
    assert.equal(phoneKey('00 1 415 555 0100'), '+14155550100');
    assert.deepEqual(['01000001234', '021234567', '15880000', '+14155550100'].map(key => isPersonalPhone(key, 'other')), [true, false, false, true]);
    assert.equal(isPersonalPhone('01000001234', 'work_fax'), false, 'a fax machine is nobody');
    // An internet phone or an office whose first 0 a spreadsheet took away is no number from abroad.
    for (const written of ['070-0000-0000', '7000000000', '3100000000', '3000000000']) assert.equal(isPersonalPhone(phoneKey(written), 'other'), false, written);
    assert.deepEqual(['+821000001234', '0200000000', '15880000', '0310000000', '+1 415 555 0100'].map(formatPhone), ['010-0000-1234', '02-0000-0000', '1588-0000', '031-000-0000', '+1 415 555 0100']);
  });

  test('names, companies and birthdays', () => {
    assert.equal(nameKey('김 동현'), nameKey('김동현'));
    assert.equal(nameKey('Kim, John'), nameKey('john  kim'));
    for (const [written, base] of [['이수아 회계사', '이수아'], ['박지훈부장님', '박지훈'], ['이수아(가람상사)', '이수아'], ['민준 엄마', '민준엄마'], ['John Kim CPA', 'john kim']]) assert.equal(nameParts(written).base, base, written);
    assert.equal(new Set(['㈜가람상사', '주식회사 가람상사', '가람상사(주)', '가람 상사'].map(companyKey)).size, 1);
    assert.deepEqual(['1990.1.2', '19900102', '1990년 1월 2일', '--0102', '--01-02', '1604-03-04', '1990-02-30', 'soon'].map(cleanBirthday), ['1990-01-02', '1990-01-02', '1990-01-02', '--01-02', '--01-02', '--03-04', '', '']);
    const order = ['나무', '까치', '가람', 'ㄱㄱ', 'Zoe', 'Élan', 'adam', 'すず', '鈴木', '1588', '(주)나래'];
    assert.deepEqual([...order].sort((a, b) => sortKey(a) < sortKey(b) ? -1 : 1), ['ㄱㄱ', '가람', '까치', '(주)나래', '나무', 'adam', 'Élan', 'Zoe', 'すず', '鈴木', '1588']);
    assert.deepEqual(['까치', 'ㅇㅇ식당', 'élan', '(주)나래', '', '★별'].map(groupOf), ['ㄱ', 'ㅇ', 'E', 'ㄴ', '#', 'ㅂ']);
  });

  test('searching: initials, half-typed syllables, companies, last digits, memo and tags', () => {
    const people = [['김동현', MOBILE, '가람상사', '', []], ['이수아 회계사', OTHER, '', '분당 사옥 건', []], ['John Kim', '+1 415 555 0100', 'Example Inc.', '', ['거래처']], ['김수', '', '', '', []], ['한별', '', '', '', [], 'byul-han@example.com']].map(([name, number, company, memo, tags, mail]) =>
      ({ name, ...findable(listColumns(buildView([{ source: 'google', data: data(name, number ? [number] : [], { ...(company ? { jobs: [{ company }] } : {}), ...(mail ? { emails: [{ value: mail }] } : {}) }) }])).search_text, memo, tags) }));
    const find = query => findPeople(people, query).sort((a, b) => a.score - b.score).map(found => found.person.name);
    for (const [query, ...expected] of [
      ['ㄱㄷㅎ', '김동현'], ['김ㄷ', '김동현'], ['김동혀', '김동현'], ['이숭', '이수아 회계사'], ['ㄳ', '김수', '이수아 회계사'], ['1234', '김동현'], ['010-0000-56', '이수아 회계사'], ['+82 10 0000 1234', '김동현'],
      ['ㄱㄹㅅㅅ', '김동현'], ['가람 1234', '김동현'], ['kim john', 'John Kim'], ['EXAMPLE INC', 'John Kim'], ['사옥', '이수아 회계사'], ['거래처', 'John Kim'], ['#거래', 'John Kim'], ['#사옥'], ['byul-han', '한별'], ['없는이름'], ['%'], ['(('], ['a-b/c.*+?^${}|[]\\'],
    ]) assert.deepEqual(find(query), expected, query);
  });

  test('joined by themselves: the same name with the same mobile number or mail; nothing else', () => {
    const contacts = book();
    contacts.apply(...google([['g1', '이수아', [MOBILE]], ['g2', '박지훈', [{ value: '02-000-0000', type: 'work' }]], ['g3', '최유리', [], { emails: [{ value: 'Yuri@Example.com', type: 'home' }] }], ['g4', '큰딸', ['010-0000-7777']]]));
    const counts = contacts.apply(...phone([
      ['p1', '이 수아', ['+82 10 0000 1234']], ['p2', '박지훈', [{ value: '02-000-0000', type: 'work' }]], ['p3', '최유리', [], { emails: [{ value: 'yuri@example.com', type: 'other' }] }],
      ['p4', '엄마', ['010-0000-7777']], ['p5', '이수아', [OTHER]],
    ]));
    assert.deepEqual([counts.joined, counts.added], [2, 3]);
    assert.deepEqual(contacts.recordsOf(only(contacts, '최유리')).map(record => record.source), ['google', 'phone']);
    assert.equal(named(contacts, '박지훈').length, 2, 'a company\'s number is no proof');
    assert.equal(named(contacts, '이수아').length, 2, 'one name, two numbers');
    assert.equal(only(contacts, '엄마').phone, '010-0000-7777', 'a family shares a number');
    const view = contacts.viewOf(named(contacts, '이수아').find(person => person.phone === MOBILE));
    assert.deepEqual(view.phones.map(item => [item.value, item.sources]), [[MOBILE, ['google', 'phone']]]);
  });

  test('somebody without a name goes by nickname or company: one number does not join 엄마 and a shop', () => {
    const contacts = book();
    const nameless = (id, rest) => [id, '', ['010-0000-7777'], rest];
    contacts.apply(...google([nameless('1', { nickname: '엄마' }), nameless('2', { jobs: [{ company: '나무전자' }] }), nameless('3', {})]));
    const counts = contacts.apply(...phone([nameless('a', { nickname: '엄마' }), nameless('b', { jobs: [{ company: '나무전자' }] }), nameless('c', {})]));
    assert.deepEqual([counts.joined, counts.added, contacts.active().map(person => person.name).sort()], [3, 0, ['010-0000-7777', '나무전자', '엄마']]);
  });

  test('of two people who are told apart and both fit, a source\'s two entries go to one each', () => {
    let contacts = book();
    contacts.apply(...google([['g1', '이수아', [MOBILE], { birthday: '1990-01-02' }], ['g2', '이수아', [MOBILE], { birthday: '1960-03-04' }]]));
    const both = only(contacts, '이수아');
    contacts.split(both, [contacts.recordsOf(both)[0].id]);
    contacts.settle(false);
    contacts = again(contacts);
    const counts = contacts.apply(...phone([['p1', '이수아', [MOBILE]], ['p2', '이수아', [MOBILE], { note: '둘째' }]]));
    assert.deepEqual([counts.joined, named(contacts, '이수아').map(person => person.sources)], [2, ['google,phone', 'google,phone']]);
  });

  test('asked about: shared numbers, a name with a title, the same name; never crowds or main numbers', () => {
    const contacts = book();
    contacts.apply(...google([
      ['1', '이수아', [MOBILE]], ['2', '엄마', ['010-0000-7777']], ['3', '김민수', ['010-0000-0001']], ['4', '가람상사 대표', ['1588-0000']], ['5', '나무전자', ['1588-0000']],
      ...Array.from({ length: 6 }, (_, n) => [`c${n}`, `직원${n}번`, ['010-0000-9999']]),
    ]));
    contacts.apply(...phone([['a', '이수아 회계사', [MOBILE]], ['b', '큰딸', ['010-0000-7777']], ['c', '김민수', ['010-0000-0002']]]));
    const names = pairs => pairs.map(({ a, b, reason }) => [[contacts.people.get(a).name, contacts.people.get(b).name].sort().join(' / '), reason]);
    assert.deepEqual(names(suggestPairs(contacts)), [['이수아 / 이수아 회계사', 'phone'], ['엄마 / 큰딸', 'phone'], ['김민수 / 김민수', 'name']]);

    contacts.separatePeople(only(contacts, '엄마'), only(contacts, '큰딸'));
    const [one, other] = named(contacts, '김민수');
    contacts.join(one, other);
    contacts.settle(false);
    assert.deepEqual(names(suggestPairs(again(contacts))), [['이수아 / 이수아 회계사', 'phone']], 'answered questions are not asked again');
  });

  test('taken apart: both are as before, and the next import leaves them apart', () => {
    let contacts = book();
    contacts.apply(...google([['g', '이수아', [MOBILE], { jobs: [{ company: '가람상사' }] }]]));
    contacts.apply(...phone([['p', '이수아', [OTHER]]]));
    const [a, b] = named(contacts, '이수아').sort((x, y) => x.phone < y.phone ? -1 : 1);
    Object.assign(a, { memo: '회의에서 만남', tags: '["거래처"]' });
    Object.assign(b, { memo: '헬스장', tags: '["운동"]', favorite: true });
    const [kept, dropped] = contacts.first(a, b);
    contacts.join(kept, dropped);
    contacts.settle(false);
    contacts = again(contacts);
    const joined = only(contacts, '이수아');
    assert.deepEqual([joined.memo.split('\n\n').sort(), JSON.parse(joined.tags).sort(), joined.favorite], [['헬스장', '회의에서 만남'], ['거래처', '운동'], true]);
    assert.equal(contacts.people.get(dropped.id).merged_into, joined.id, 'the old id leads to the new one');

    const other = contacts.split(joined, contacts.recordsOf(joined).filter(record => record.home_id === dropped.id).map(record => record.id));
    contacts.settle(false);
    assert.equal(other.id, dropped.id, 'the same person returns');
    const now = Object.fromEntries(named(contacts, '이수아').map(person => [person.phone, [person.memo, person.tags, !!person.favorite]]));
    assert.deepEqual(now, { [MOBILE]: ['회의에서 만남', '["거래처"]', false], [OTHER]: ['헬스장', '["운동"]', true] });

    // Google learns the phone's number: same name, same mobile number, and still two people.
    contacts = again(contacts);
    contacts.apply(...google([['g', '이수아', [MOBILE, OTHER], { jobs: [{ company: '가람상사' }] }]]));
    assert.equal(named(contacts, '이수아').length, 2);
    assert.deepEqual(suggestPairs(contacts), []);
  });

  test('taken apart, each has what was theirs: a number taken away from one only, their name, and whether they go to Google', () => {
    const OFFICE = '02-0000-1000', key = valueKey.phone(OFFICE);
    for (const sua_stays of [true, false]) {
      let contacts = book();
      const has = person => contacts.viewOf(person).phones.some(phone => phone.value === OFFICE);
      const parted = (person, other) => contacts.split(person, contacts.recordsOf(person).filter(record => record.home_id === other.id).map(record => record.id));
      contacts.apply(...google([['1', '이수아', [MOBILE, OFFICE]], ['2', '박지훈', [OTHER, OFFICE]], ['3', '정민', ['010-0000-9999', OFFICE]]]));
      const [sua, jihun, min] = ['이수아', '박지훈', '정민'].map(name => only(contacts, name));
      for (const person of [jihun, min]) contacts.hide(person, [key]);
      contacts.call(jihun, jihun.id, '지훈 선배');
      contacts.choose(jihun, 'g', 'no');
      contacts.join(jihun, min);
      assert.equal(has(jihun), false, 'taken away from both');
      const [kept, dropped] = sua_stays ? [sua, jihun] : [jihun, sua];
      contacts.join(kept, dropped);
      assert.deepEqual([has(kept), kept.google], [true, '{"g":"no"}']);
      parted(kept, min);
      assert.deepEqual([has(kept), has(min)], [true, false]);
      parted(kept, dropped);
      contacts.settle(false);
      assert.deepEqual([sua, jihun, min].map(has), [true, false, false]);
      assert.deepEqual([sua, jihun, min].map(person => person.name), ['이수아', '지훈 선배', '정민']);
      assert.deepEqual([sua.google, jihun.google], ['{}', '{"g":"no"}']);

      // What is decided while they are one goes for both of them.
      contacts = again(contacts);
      const [one, other] = [sua, jihun].map(({ id }) => contacts.people.get(id));
      contacts.allowTogether(one, other);
      contacts.join(one, other);
      contacts.takeAway(one, [key]);
      contacts.choose(one, 'g', '');
      parted(one, other);
      contacts.settle(false);
      assert.deepEqual([has(one), has(other), one.google, other.google], [false, false, '{}', '{}']);
    }
  });

  const OWN = [
    { name: '가람', memo: '첫 메모\n\n둘째 줄', tags: ['거래처', '서울'], favorite: false, photo: null, day: '' },
    { name: '나래', memo: '', tags: ['거래처'], favorite: true, photo: 'photo-b', day: '2027-03-01' },
    { name: '다솜', memo: '첫 메모', tags: [], favorite: false, photo: 'photo-c', day: '2027-02-01' },
    { name: '라온', memo: '넷째', tags: ['부산'], favorite: true, photo: null, day: '' },
  ];
  /** Four people with an entry each, and what the owner wrote about them. */
  const four = () => {
    const contacts = book();
    contacts.apply(...google(OWN.map(({ name }, n) => [String(n), name, [`010-0000-100${n}`]])));
    const ids = OWN.map(({ name, memo, tags, favorite, photo, day }) => { const person = only(contacts, name); Object.assign(person, { memo, tags: JSON.stringify(tags), favorite, own_photo_id: photo, next_on: day, next_reason: day && name }); contacts.touch(person); return person.id; });
    contacts.settle(false);
    return { contacts: again(contacts), ids };
  };
  const written = person => ({ name: person.name, memo: person.memo, tags: JSON.parse(person.tags), favorite: !!person.favorite, photo: person.own_photo_id, day: person.next_on, phone: person.phone });
  const ALONE = OWN.map((own, n) => ({ ...own, phone: `010-0000-100${n}` }));
  /** Takes the entry of somebody out of the card on which it is, as the owner does it, and loads everybody anew. */
  const takeOut = (contacts, ...ids) => {
    const entries = [...contacts.records.values()].filter(record => ids.includes(record.home_id)), card = contacts.people.get(entries[0].contact_id);
    contacts.split(card, entries.map(record => record.id));
    contacts.settle(false);
    return again(contacts);
  };

  test('whoever is taken out of a card of several people is as they were, in whatever order they came and go', () => {
    const orders = items => items.length < 2 ? [items] : items.flatMap((item, at) => orders(items.toSpliced(at, 1)).map(rest => [item, ...rest]));
    for (const joins of [[[0, 1], [0, 2], [0, 3]], [[0, 1], [2, 3], [0, 2]], [[2, 3], [1, 2], [0, 1]], [[3, 2], [3, 1], [3, 0]]]) for (const order of orders([0, 1, 2, 3])) {
      let { contacts, ids } = four();
      for (const [kept, dropped] of joins) { contacts.join(contacts.people.get(ids[kept]), contacts.people.get(ids[dropped])); contacts.settle(false); contacts = again(contacts); }
      const [card] = contacts.active();
      assert.deepEqual([contacts.active().length, [...new Set(card.memo.split('\n\n'))].sort(), JSON.parse(card.tags).sort(), card.favorite, card.next_on], [1, ['넷째', '둘째 줄', '첫 메모'], ['거래처', '부산', '서울'], true, '2027-02-01']);
      for (const gone of order.slice(0, 3)) {
        contacts = takeOut(contacts, ids[gone]);
        assert.deepEqual(written(contacts.people.get(ids[gone])), ALONE[gone], `${joins} ${order}`);
      }
      assert.deepEqual(ids.map(id => written(contacts.people.get(id))), ALONE, `${joins} ${order}`);
    }
  });

  test('those who leave a card together stay one, with the name of whose it is and what was left out between them', () => {
    let { contacts, ids } = four();
    const [a, b, c, d] = ids, at = id => contacts.people.get(id), left = valueKey.phone('010-0000-1002');
    contacts.join(at(b), at(c), '다솜');
    contacts.leaveOut(at(b), [left], [b, c]);
    contacts.join(at(a), at(d), '가람');
    contacts.join(at(a), at(b), '다솜');
    contacts.settle(false);
    contacts = takeOut(contacts, b, c);
    const [pair] = contacts.active().filter(person => person.id !== a);
    assert.deepEqual([contacts.active().length, pair.name, contacts.viewOf(pair).phones.map(phone => phone.value), pair.memo, pair.next_on], [2, '다솜', ['010-0000-1001'], '첫 메모', '2027-02-01']);
    assert.deepEqual([at(a).memo.split('\n\n'), JSON.parse(at(a).tags), at(a).next_on, contacts.viewOf(at(a)).phones.length], [['첫 메모', '둘째 줄', '넷째'], ['거래처', '서울', '부산'], '', 2]);
    contacts = takeOut(takeOut(contacts, c), d);
    assert.deepEqual(ids.map(id => written(contacts.people.get(id))), ALONE, 'the number that was left out is there again');
  });

  test('a card of the first version comes apart as well: there the card had everything', () => {
    const day = (on, reason) => ({ next_on: on, next_reason: reason, next_repeat: '', next_from: '' });
    const office = valueKey.phone('02-0000-1000');
    // 다솜 was joined into 나래, whose card then into 가람's, without a number that two of them have. Then the owner took another one away.
    const make = () => {
      const contacts = book();
      contacts.apply(...google(OWN.slice(0, 3).map(({ name }, n) => [String(n), name, [`010-0000-100${n}`, ...(n ? [{ value: '02-0000-1000', type: 'work' }] : []), '010-0000-9999']])));
      const [a, b, c] = OWN.slice(0, 3).map(({ name }) => only(contacts, name));
      Object.assign(c, { memo: '첫 메모', own_photo_id: 'photo-c', ...day('2027-02-01', '다솜'), state: 'merged', merged_into: a.id });
      Object.assign(b, { memo: '첫 메모', tags: '["거래처"]', favorite: true, own_photo_id: 'photo-c', ...day('2027-02-01', '다솜'), state: 'merged', merged_into: a.id, own: JSON.stringify({ name: '다솜', hidden: [office], absorbed: { [c.id]: { memo: '첫 메모', next: day('2027-03-01', '나래'), hidden: [office] } } }) });
      Object.assign(a, {
        memo: '둘째 줄\n\n첫 메모', tags: '["서울","거래처"]', favorite: true, own_photo_id: 'photo-c', ...day('2027-02-01', '다솜'),
        own: JSON.stringify({ name: '다솜', hidden: [office, valueKey.phone('010-0000-9999')], absorbed: { [c.id]: { memo: '첫 메모', next: day('2027-03-01', '나래'), hidden: [office] }, [b.id]: { memo: '첫 메모', tags: ['거래처'], favorite: true, next: day('', '') } } }),
      });
      for (const record of contacts.records.values()) record.contact_id = a.id;
      return { contacts: again(contacts), ids: [a, b, c].map(({ id }) => id) };
    };
    const was = [
      { name: '가람', memo: '둘째 줄', tags: ['서울'], favorite: false, photo: null, day: '' }, { name: '나래', memo: '', tags: ['거래처'], favorite: true, photo: null, day: '2027-03-01' }, { name: '다솜', memo: '첫 메모', tags: [], favorite: false, photo: 'photo-c', day: '2027-02-01' },
    ].map((own, n) => ({ ...own, phone: `010-0000-100${n}` }));
    for (const order of [[0, 1], [0, 2], [1, 0], [1, 2], [2, 0], [2, 1]]) {
      let { contacts, ids } = make();
      for (const gone of order) contacts = takeOut(contacts, ids[gone]);
      assert.deepEqual(ids.map(id => written(contacts.people.get(id))), was, String(order));
      assert.deepEqual(ids.map(id => contacts.viewOf(contacts.people.get(id)).phones.length), [1, 2, 2], 'the number that was left out is there again, and the one that was taken away is not');
    }
  });

  test('two people who were joined by an import are told apart with the entries of each', () => {
    let contacts = book();
    contacts.apply(...google([['g', '이수아', [MOBILE]]]));
    contacts.apply(...phone([['p', '이수아', [MOBILE, OTHER]]]));
    const person = only(contacts, '이수아');
    const [entry] = contacts.recordsOf(person).filter(record => record.source === 'phone');
    const other = contacts.split(person, [entry.id]);
    contacts.settle(false);
    assert.deepEqual([contacts.viewOf(person).phones.length, contacts.viewOf(other).phones.length], [1, 2]);
    contacts = again(contacts);
    contacts.apply(...phone([['p', '이수아', [MOBILE, OTHER, '010-0000-9998']]]));
    assert.equal(named(contacts, '이수아').length, 2);
    assert.throws(() => contacts.split(contacts.people.get(other.id), [entry.id]), /contact_split/, 'one entry cannot be parted');
  });

  test('importing again: unchanged, changed, renamed and gone people', () => {
    let contacts = book();
    const people = [['1', '이수아', [MOBILE]], ['2', '박지훈', [OTHER]], ['3', '최유리', ['010-0000-3333']], ['4', '정민', ['010-0000-4444']]];
    contacts.apply(...google(people));
    only(contacts, '최유리').memo = '꼭 남길 사람';
    contacts = again(contacts);
    const before = contacts.apply(...google(people));
    assert.deepEqual([before.same, contacts.changes.people.size, contacts.changes.records.size], [4, 0, 0], 'the same again writes nothing');

    // 1 changed, 2 has a new id, 3 and 4 are gone.
    const counts = contacts.apply(...google([['1', '이수아', [OTHER]], ['2-new', '박지훈', [OTHER]]]));
    assert.deepEqual([counts.changed, counts.same, counts.removed, counts.kept, counts.added], [1, 1, 1, 1, 0]);
    assert.deepEqual([only(contacts, '최유리').notice, contacts.active().some(person => person.name === '정민')], ['gone', false]);

    // They are back.
    contacts = again(contacts);
    contacts.apply(...google([...people.slice(1), ['1', '이수아', [OTHER]]]));
    assert.deepEqual([only(contacts, '최유리').notice, only(contacts, '정민').state], ['', 'active']);

    // Only what changed: nobody else is gone.
    const some = contacts.apply(...google([['5', '새사람', ['010-0000-5555']]], { mode: 'changes', deleted: ['4'] }));
    assert.deepEqual([some.added, some.removed, contacts.active().length], [1, 1, 4]);
  });

  test('without lasting ids: a namesake in the next file is somebody else, whatever number the office shares', () => {
    const office = { value: '02-000-0000', type: 'work' };
    for (const union of [false, true]) {
      const file = people => [from(union ? 'file' : 'remember', people), { connection_id: 'file:x', mode: 'add', union }];
      let contacts = book();
      contacts.apply(...file([['a', '김민수', ['010-0000-1111', office], { jobs: [{ company: '가람상사', title: '과장' }] }], ['b', '박지훈', [office]], ['c', '최유리', [], { jobs: [{ company: '가람상사' }] }]]));
      contacts.active().find(person => person.name === '김민수').memo = '3월에 계약';
      contacts = again(contacts);
      // The namesake stands above him; he has a new mail address, and the other two have a note more.
      const counts = contacts.apply(...file([
        ['d', '김민수', ['010-0000-2222', office], { jobs: [{ company: '가람상사', title: '대리' }] }], ['e', '김민수', ['010-0000-1111', office], { jobs: [{ company: '가람상사', title: '과장' }], emails: [{ value: 'minsu@example.com', type: 'work' }] }],
        ['f', '박지훈', [office], { note: '총무' }], ['g', '최유리', [], { jobs: [{ company: '가람상사' }], note: '인사' }],
      ]));
      const minsu = named(contacts, '김민수').map(person => [person.title, person.phone, person.email, person.memo]).sort();
      assert.deepEqual(minsu, [['과장', '010-0000-1111', 'minsu@example.com', '3월에 계약'], ['대리', '010-0000-2222', '', '']]);
      assert.equal(named(contacts, '박지훈').length, 1, 'nobody else of that name is there, and neither has a number of his own');
      // A name alone: one address book means the same person by it, two files of strangers do not.
      assert.deepEqual([named(contacts, '최유리').length, counts.changed, counts.added], union ? [2, 2, 2] : [1, 3, 1]);
    }
    // Two of that name, and nothing tells which one was here before.
    const contacts = book();
    contacts.apply(...phone([['a', '김민수', [], { birthday: '1980-01-02' }]]));
    const counts = contacts.apply(...phone([['b', '김민수', [], { birthday: '1991-03-04' }], ['c', '김민수', [], { birthday: '1970-05-06' }]]));
    assert.deepEqual([counts.added, counts.changed], [2, 0]);
  });

  test('entries of one person that go together do not stand in for each other: nothing they said is lost', () => {
    const cards = [['own', '이수아', [MOBILE, OTHER], { birthday: '1990-01-02' }], ['card', '이수아', [MOBILE], { jobs: [{ company: '가람상사' }] }]];
    const says = (contacts, person) => { const view = contacts.viewOf(person); return [view.phones.length, view.jobs[0]?.company, view.birthday?.value]; };
    for (const [memo, ...outcome] of [['', 1, 0], ['꼭 남길 사람', 0, 1]]) for (const more of [{}, { mode: 'changes', deleted: ['own', 'card'] }]) {
      let contacts = book();
      contacts.apply(...google(cards));
      only(contacts, '이수아').memo = memo;
      contacts = again(contacts);
      const counts = contacts.apply(...google([], more));
      assert.deepEqual([counts.removed, counts.kept], outcome);
      contacts = again(contacts);
      const [person] = contacts.people.values();
      if (memo) contacts.keep(person); else contacts.revive(person);
      contacts.settle(false);
      assert.deepEqual(says(contacts, person), [2, '가람상사', '1990-01-02']);
      // They are back in Google as well.
      if (!memo) assert.equal(contacts.apply(...google(cards)).same, 2);
    }
    // Somebody another source still has goes on with what that one says.
    const contacts = book();
    contacts.apply(...google(cards));
    contacts.apply(...phone([['p', '이수아', [MOBILE]]]));
    contacts.apply(...google([]));
    assert.deepEqual([only(contacts, '이수아').sources, says(contacts, only(contacts, '이수아'))], ['phone', [1, undefined, undefined]]);
  });

  test('of several cards of one person the newest tells the job, and the first of a list counts as the newest', () => {
    let contacts = book();
    contacts.apply(...google([['g', '이수아', [MOBILE], { jobs: [{ company: '가람상사', title: '과장' }] }], ['old', '이수아', [MOBILE], { jobs: [{ company: '예전회사' }] }]]));
    assert.deepEqual(contacts.viewOf(only(contacts, '이수아')).jobs.map(job => job.company), ['가람상사', '예전회사']);
    contacts = new ContactBook('account', [...contacts.people.values()], [...contacts.records.values()], [], new Date(Date.now() + 86_400_000));
    contacts.apply(...google([['new', '이수아', [MOBILE], { jobs: [{ company: '나무전자', title: '부장' }] }]], { mode: 'changes' }));
    const person = only(contacts, '이수아');
    assert.deepEqual([person.company, person.title, contacts.viewOf(person).jobs.length], ['나무전자', '부장', 3]);
  });

  test('a file in which one person stands hundreds of times is none, and a thousand namesakes take no time', () => {
    const number = n => `010-0000-${String(n).padStart(4, '0')}`;
    const crowd = (file, count, one) => [from('file', Array.from({ length: count }, (_, n) => [`${file}-${n}`, ...one(n)])), { connection_id: 'file:file', mode: 'add', union: true }];
    assert.throws(() => book().apply(...crowd('a', 200, n => ['고객', [MOBILE], { emails: [{ value: `m${n}@example.com`, type: 'work' }] }])), /contact_file_unreadable/);
    const contacts = book();
    // What it costs here, whatever else the computer is doing.
    const begun = process.cpuUsage();
    contacts.apply(...crowd('a', 2000, n => ['고객', [number(n)]]));
    const counts = contacts.apply(...crowd('b', 2000, n => ['고객', [number(n + 2000)]]));
    assert.deepEqual([counts.added, contacts.active().length], [2000, 4000]);
    const { user, system } = process.cpuUsage(begun);
    assert.ok(user + system < 2_000_000, `${Math.round((user + system) / 1000)} ms`);
  });

  test('deleting is the owner\'s word: another source does not undo it, and for good means for good', () => {
    let contacts = book();
    contacts.apply(...google([['1', '이수아', [MOBILE]], ['2', '박지훈', [OTHER]]]));
    contacts.trash(only(contacts, '이수아'), 'owner');
    const counts = contacts.apply(...phone([['p', '이수아', [MOBILE]]]));
    assert.deepEqual([counts.trashed, named(contacts, '이수아').length], [1, 0]);
    contacts = again(contacts);
    contacts.purge([...contacts.people.values()].find(person => person.name === '이수아'));
    contacts = again(contacts);
    contacts.apply(...google([['1', '이수아', [MOBILE]], ['2', '박지훈', [OTHER]]]));
    assert.deepEqual(contacts.active().map(person => person.name), ['박지훈']);
  });

  test('an import is taken back: new people go, changed ones are as before, and what was written since stays', () => {
    let contacts = book();
    contacts.apply(...google([['1', '이수아', [MOBILE]], ['2', '박지훈', [OTHER]]]));
    contacts.apply(...phone([['x', '이수아', [MOBILE], { jobs: [{ company: '예전회사' }] }]]));
    const state = old => old.active().map(person => `${person.name}|${person.company}|${old.viewOf(person).phones.map(item => item.value)}|${person.sources}`).sort();
    const before = state(contacts);
    contacts = again(contacts);
    const undo = emptyUndo();
    const [people, options] = phone([['x', '이수아', [MOBILE, '010-0000-2222'], { jobs: [{ company: '새회사' }] }], ['y', '박지훈', [OTHER]], ['z', '정민', ['010-0000-4444']], ['w', '한별', ['010-0000-8888']]]);
    const counts = contacts.apply(people, options, undo);
    assert.deepEqual([counts.changed, counts.joined, counts.added], [1, 1, 2]);
    only(contacts, '한별').memo = '가져온 뒤에 적음';
    contacts = again(contacts);
    assert.deepEqual(contacts.undo(undo), { removed: 1, kept: 1 });
    assert.deepEqual(state(again(contacts)).filter(line => !line.startsWith('한별')), before);
    assert.equal(only(contacts, '한별').sources, 'phone');
  });

  test('a backup that is taken back goes with the memo, tags and star it brought, but not with what was written since', () => {
    const own = [{ memo: '중학교 친구' }, { tags: ['거래처'] }, { favorite: true }, { memo: '헬스장' }, {}];
    const people = own.map((notes, n) => ({ external_id: `uid:${n}`, source: 'file', data: data(`친구${n}`, [`010-0000-000${n}`]), own: notes }));
    let contacts = book();
    const undo = emptyUndo();
    contacts.apply(people, { connection_id: 'file:file', mode: 'add', union: true }, undo);
    assert.deepEqual(own.map((_, n) => only(contacts, `친구${n}`)).map(person => [person.memo, JSON.parse(person.tags), person.favorite]), [['중학교 친구', [], false], ['', ['거래처'], false], ['', [], true], ['헬스장', [], false], ['', [], false]]);
    only(contacts, '친구3').memo += ', 수요일';
    contacts = again(contacts);
    assert.deepEqual([contacts.undo(undo), contacts.active().map(person => person.memo)], [{ removed: 4, kept: 1 }, ['헬스장, 수요일']]);

    // So do the day to get in touch again and the meetings, as long as there are no more of them since.
    const [next, logs] = [{ on: '2027-01-09', reason: '안부', repeat: 'month', from: '2026-12-09' }, [{ day: '2026-12-09', kind: 'meet', note: '점심' }]];
    const planned = [{ next }, { logs }, { logs }].map((notes, n) => ({ external_id: `uid:${n}`, source: 'file', data: data(`동료${n}`, [`010-0000-100${n}`]), own: notes }));
    contacts = book();
    const back = emptyUndo();
    contacts.apply(planned, { connection_id: 'file:file', mode: 'add', union: true }, back);
    const mates = planned.map((_, n) => only(contacts, `동료${n}`));
    assert.deepEqual([mates[0].next_on, mates[0].next_from, [...contacts.changes.logs].map(log => log.contact_id)], ['2027-01-09', '2026-12-09', [mates[1].id, mates[2].id]]);
    const counted = new Map([[mates[1].id, 1], [mates[2].id, 2]]);
    contacts = new ContactBook('account', [...contacts.people.values()], [...contacts.records.values()], [], undefined, counted);
    assert.deepEqual([contacts.undo(back), contacts.active().map(person => person.name)], [{ removed: 2, kept: 1 }, ['동료2']]);
  });

  test('somebody with a meeting or a day set is who stays, and the sooner day holds until they are told apart', () => {
    const contacts = book();
    contacts.apply(...google([['1', '이수아', [MOBILE]], ['2', '수아', [OTHER]], ['3', '수아언니', ['010-0000-9999']]]));
    const [one, two, three] = ['이수아', '수아', '수아언니'].map(name => only(contacts, name));
    const day = person => [person.next_on, person.next_reason];
    Object.assign(two, { next_on: '2027-02-01', next_reason: '둘', next_from: '2027-02-01' });
    Object.assign(three, { next_on: '2027-01-05', next_reason: '셋', next_repeat: 'month', next_from: '2027-01-05' });
    assert.deepEqual(contacts.first(one, two), [two, one]);
    contacts.join(one, two);
    contacts.join(one, three);
    assert.deepEqual([day(one), one.next_repeat], [['2027-01-05', '셋'], 'month']);
    // Put off since then: it is still the third one's day.
    one.next_on = '2027-01-08';
    const records = person => contacts.recordsOf(one).filter(record => record.home_id === person.id).map(record => record.id);
    contacts.split(one, records(three));
    assert.deepEqual([day(one), day(three), three.next_repeat], [['2027-02-01', '둘'], ['2027-01-08', '셋'], 'month']);
    contacts.split(one, records(two));
    assert.deepEqual([day(one), day(two)], [['', ''], ['2027-02-01', '둘']]);
  });

  test('an import that made two people one is taken back with both of them', () => {
    let contacts = book();
    contacts.apply(...google([['1', '이수아', [MOBILE]]]));
    contacts.apply(...phone([['p', '이수아', [OTHER]]]));
    assert.equal(named(contacts, '이수아').length, 2);
    contacts = again(contacts);
    const undo = emptyUndo();
    contacts.apply(from('file', [['f', '이수아', [MOBILE, OTHER]]]), { connection_id: 'file:file', mode: 'add', union: true }, undo);
    assert.equal(named(contacts, '이수아').length, 1, 'the card with both numbers joins them');
    contacts = again(contacts);
    contacts.undo(undo);
    assert.deepEqual(named(contacts, '이수아').map(person => person.phone).sort(), [MOBILE, OTHER]);
    assert.equal(contacts.changes.apart.size, 0, 'nobody called them different people');
  });

  test('sources that disagree: every value once with who says it, hidden ones stay hidden', () => {
    const sources = [
      { source: 'phone', data: data('이수아', [{ value: '01000001234', type: 'other' }, '02-000-0000']) },
      { source: 'google', data: data('이수아', [{ value: '+82 10 0000 1234', type: 'mobile' }], { jobs: [{ company: '가람상사' }] }) },
      { source: 'remember', data: data('이수아', [], { jobs: [{ company: '(주)가람상사', department: '영업부', title: '부장' }, { company: '나무전자' }] }) },
    ];
    const view = buildView(sources);
    assert.deepEqual(view.phones.map(({ value, type, sources: who }) => [value, type, who]), [[MOBILE, 'mobile', ['google', 'phone']], ['02-000-0000', 'mobile', ['phone']]]);
    assert.deepEqual(view.jobs.map(({ company, department, title, sources: who }) => [company, department, title, who]), [['(주)가람상사', '영업부', '부장', ['remember', 'google']], ['나무전자', '', '', ['remember']]]);
    const less = buildView(sources, { hidden: [valueKey.phone(MOBILE), valueKey.job({ company: '나무전자' }), valueKey.jobPart('가람상사', '부장')] });
    assert.deepEqual([less.phones.length, less.jobs.length, less.jobs[0].title, less.jobs[0].department], [1, 1, '', '영업부']);
  });
});
