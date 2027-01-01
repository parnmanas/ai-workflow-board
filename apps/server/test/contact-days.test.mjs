import assert from 'node:assert/strict';
import { test } from 'node:test';

const { addDays, birthdayFrom, birthdayIn, birthdayParts, daysBetween, dueOf, isDay, nextTurn, nowIn, reached } = await import('../dist/modules/contacts/contact-days.js');
const { noticeText } = await import('../dist/modules/contacts/contact-notice.js');
const { cleanBirthday } = await import('../dist/modules/contacts/contact-types.js');

// docs/contacts.md — birthdays by the sun and the moon, days that come again, and who is waiting today.

test('the moon calendar is the Korean one, with its leap months', () => {
  // 설날 and 추석 as the public calendar of Korea has them. In 2028 China begins its year a day earlier.
  const newYear = { 2025: '01-29', 2026: '02-17', 2027: '02-07', 2028: '01-27', 2029: '02-13', 2030: '02-03' };
  const harvest = { 2025: '10-06', 2026: '09-25', 2027: '09-15', 2028: '10-03', 2029: '09-22', 2030: '09-12' };
  for (const [days, value] of [[newYear, 'lunar --01-01'], [harvest, 'lunar --08-15']]) {
    for (const [year, day] of Object.entries(days)) assert.equal(birthdayIn(birthdayParts(value), Number(year)), `${year}-${day}`, `${value} in ${year}`);
  }
  // 2025 had two sixth months, 2028 has two fifth ones and 2033 two eleventh ones.
  assert.deepEqual([birthdayIn(birthdayParts('lunar --06-01'), 2025), birthdayIn(birthdayParts('lunar-leap --06-01'), 2025)], ['2025-06-25', '2025-07-25']);
  assert.equal(birthdayIn(birthdayParts('lunar-leap --05-01'), 2028), '2028-06-23');
  assert.equal(birthdayIn(birthdayParts('lunar-leap --11-01'), 2033), '2033-12-22');
});

test('what a year does not have gives way to the closest day', () => {
  // A leap month that does not come this year: the month with its number.
  assert.equal(birthdayIn(birthdayParts('lunar-leap --06-10'), 2027), birthdayIn(birthdayParts('lunar --06-10'), 2027));
  // An ordinary sixth month stays the first of the two.
  assert.ok(birthdayIn(birthdayParts('lunar --06-10'), 2025) < '2025-07-25');
  // The 30th of a month of 29 days, and February 29.
  const last = [2025, 2026, 2027, 2028, 2029, 2030].map(year => [birthdayIn(birthdayParts('lunar --12-30'), year), birthdayIn(birthdayParts('lunar --01-01'), year + 1)]);
  for (const [eve, newYear] of last) assert.equal(addDays(eve, 1), newYear, 'the last day of the year, be it the 29th or the 30th');
  assert.deepEqual([2027, 2028].map(year => birthdayIn(birthdayParts('1992-02-29'), year)), ['2027-02-28', '2028-02-29']);
});

test('the next birthday is today or later, across the end of a year', () => {
  assert.equal(birthdayFrom('1990-01-02', '2027-01-02'), '2027-01-02');
  assert.equal(birthdayFrom('1990-01-02', '2027-01-03'), '2028-01-02');
  assert.equal(birthdayFrom('--12-31', '2027-01-01'), '2027-12-31');
  // The twelfth month of the moon year 2026 lies in the sun's January of 2027.
  assert.equal(birthdayFrom('lunar 1960-12-01', '2027-01-01'), '2027-01-08');
  assert.equal(birthdayFrom('lunar 1960-12-01', '2027-01-09'), birthdayIn(birthdayParts('lunar 1960-12-01'), 2027));
  assert.equal(birthdayFrom('soon', '2027-01-01'), '');
});

test('a birthday is understood as people write it', () => {
  const known = {
    '1990-01-02': ['1990-01-02', '1990.1.2', '1990/01/02', '19900102', '1990년 1월 2일', '1990-01-02T00:00:00Z', '양력 1990-01-02', '１９９０-01-02'],
    '--01-02': ['--01-02', '1604-01-02', '1월 2일', '--0102'],
    'lunar 1990-08-15': ['lunar 1990-08-15', '음력 1990-08-15', '1990.8.15(음)', '1990-08-15 음력', '(음) 1990년 8월 15일', '1990년 음력 8월 15일', '음 1990.8.15', '农历 1990-08-15', '旧暦 1990-08-15', 'Lunar 1990-08-15'],
    'lunar --08-15': ['lunar --08-15', '음력 8월 15일', '음력 8.15', '8.15 음'],
    'lunar --02-30': ['음력 2월 30일'],
    'lunar-leap 1990-05-12': ['lunar-leap 1990-05-12', 'lunar leap 1990-05-12', '음력 1990년 윤5월 12일', '1990-05-12 음력 윤달', '农历 闰 1990-05-12'],
    '': ['', 'soon', '1990-02-30', '2월 30일', '음력 2월 31일', '음력 13월 1일', '음력', '1990', '5/12'],
  };
  for (const [value, texts] of Object.entries(known)) for (const text of texts) assert.equal(cleanBirthday(text), value, text);
  // Cleaned once more it stays what it is: every source writes its entries again.
  for (const value of Object.keys(known)) assert.equal(cleanBirthday(value), value);
});

test('a day that comes again is counted from the first one', () => {
  const turns = (from, repeat, times) => { const days = []; for (let day = from; days.length < times;) days.push(day = nextTurn(from, repeat, day)); return days; };
  assert.deepEqual(turns('2027-01-31', 'month', 4), ['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']);
  assert.deepEqual(turns('2027-11-30', 'quarter', 3), ['2028-02-29', '2028-05-30', '2028-08-30']);
  assert.deepEqual(turns('2027-08-31', 'half', 2), ['2028-02-29', '2028-08-31']);
  assert.deepEqual(turns('2028-02-29', 'year', 4), ['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
  // Whoever is a year late goes to the next turn and not through all that were missed.
  assert.equal(nextTurn('2025-03-10', 'month', '2027-01-02'), '2027-01-10');
});

test('a day and a time are those of the zone', () => {
  assert.deepEqual(nowIn('Asia/Seoul', new Date('2027-01-01T15:00:00Z')), { day: '2027-01-02', time: '00:00' });
  assert.deepEqual(nowIn('America/Los_Angeles', new Date('2027-01-01T15:00:00Z')), { day: '2027-01-01', time: '07:00' });
  assert.deepEqual([isDay('2027-01-02'), isDay('2027-02-30'), isDay('2027-1-2'), isDay('0027-01-02'), daysBetween('2027-12-31', '2028-01-02')], [true, false, false, false, 2]);
});

test('who is waiting: days that came, and birthdays that were told about and not dealt with', () => {
  const rules = { notice_zone: 'Asia/Seoul', notice_birthdays: 'all', notice_ahead: 0, notice_since: '' };
  const person = { next_on: '', next_reason: '', next_repeat: '', birthday: '', birthday_seen: '', favorite: false, created_at: '2026-01-01T00:00:00Z' };
  const what = (values, today, more = {}) => dueOf({ ...person, ...values }, { ...rules, ...more }, today).map(item => `${item.what} ${item.on}`);

  const date = { next_on: '2027-01-09' };
  assert.deepEqual([what(date, '2027-01-08'), what(date, '2027-01-09'), what(date, '2027-06-01')], [[], ['date 2027-01-09'], ['date 2027-01-09']]);

  const birthday = { birthday: '1990-01-09' };
  assert.deepEqual(['2027-01-08', '2027-01-09', '2027-02-08', '2027-02-09'].map(today => what(birthday, today).length), [0, 1, 1, 0], 'from the day itself, for thirty days');
  assert.deepEqual([what({ ...birthday, birthday_seen: '2027-01-09' }, '2027-01-10'), what({ ...birthday, birthday_seen: '2026-01-09' }, '2027-01-10').length], [[], 1]);
  assert.deepEqual(what({ ...birthday, created_at: '2027-01-09T15:00:00Z' }, '2027-01-11'), [], 'whoever came on the 10th in Seoul has no birthday that was missed');
  assert.deepEqual(what(birthday, '2027-01-11', { notice_since: '2027-01-10' }), []);

  assert.deepEqual(what({ ...birthday, created_at: '2027-01-08' }, '2027-01-08', { notice_ahead: 7, notice_since: '2027-01-08' }), ['birthday 2027-01-09'], 'whoever came today has a birthday tomorrow');

  // A week ahead, and again on the day, each of them dealt with for itself.
  const week = { notice_ahead: 7 };
  assert.deepEqual(['2027-01-01', '2027-01-02', '2027-01-08', '2027-01-09'].map(today => what(birthday, today, week).length), [0, 1, 1, 1]);
  const seen = { ...birthday, birthday_seen: '2027-01-02' };
  assert.deepEqual(['2027-01-02', '2027-01-08', '2027-01-09'].map(today => what(seen, today, week).length), [0, 0, 1]);

  assert.deepEqual([what(birthday, '2027-01-09', { notice_birthdays: 'none' }), what(birthday, '2027-01-09', { notice_birthdays: 'favorite' }), what({ ...birthday, favorite: true }, '2027-01-09', { notice_birthdays: 'favorite' }).length], [[], [], 1]);
  assert.deepEqual(what({ ...date, ...birthday }, '2027-01-09'), ['date 2027-01-09', 'birthday 2027-01-09']);
  assert.deepEqual(what({ birthday: 'lunar --12-01' }, '2027-01-08'), ['birthday 2027-01-08']);
});

test('being in touch: what was waiting until then is done or comes again', () => {
  const person = (next_on, more = {}) => ({ next_on, next_reason: '안부', next_repeat: '', next_from: next_on, birthday_seen: '', ...more });
  const after = (one, day, today) => { const changed = reached(one, day, today); return [changed, one.next_on, one.next_reason, one.birthday_seen]; };
  assert.deepEqual(after(person('2027-01-09'), '2027-01-09', '2027-01-09'), [true, '', '', '2027-01-09']);
  assert.deepEqual(after(person('2027-01-09'), '2027-01-08', '2027-01-09'), [true, '2027-01-09', '안부', '2027-01-08'], 'that was before the day');
  assert.deepEqual(after(person('2027-01-12'), '2027-01-09', '2027-01-09'), [true, '2027-01-12', '안부', '2027-01-09'], 'the day has not come');
  // Counted from the day it began with, however late somebody is.
  assert.deepEqual(after(person('2027-02-03', { next_repeat: 'month', next_from: '2026-12-31' }), '2027-02-05', '2027-02-05').slice(0, 3), [true, '2027-02-28', '안부']);
  assert.deepEqual(after(person('', { birthday_seen: '2027-01-09' }), '2027-01-02', '2027-01-09'), [false, '', '안부', '2027-01-09']);
});

test('the notice of the day has a few names in it, and never a number', () => {
  const text = (birthdays, dates, days, names, lang = 'ko') => noticeText({ birthdays, dates, ahead: { days, names } }, lang);
  assert.equal(text([], [], 0, []), '');
  assert.equal(text(['이수아'], [], 0, []), '오늘은 이수아의 생일이에요.');
  assert.equal(text(['이수아', '박지훈', '정민', '한지원', '오윤'], ['김민수'], 1, ['최서연']), '오늘은 이수아, 박지훈, 정민 외 2명의 생일이고, 김민수에게 연락하기로 한 날이에요. 내일은 최서연의 생일이에요.');
  assert.deepEqual([text([], [], 3, ['이수아']), text([], [], 7, ['이수아'])], ['3일 뒤는 이수아의 생일이에요.', '일주일 뒤는 이수아의 생일이에요.']);
  for (const number of ['010-0000-1234', '+82 10 0000 1234', '(02) 000-0000', '０１０００００１２３４', '']) assert.equal(text([number], [], 0, []), '오늘은 이름 없는 1명의 생일이에요.', number);
  assert.equal(text(['이수아', '010-0000-1234'], [], 0, []), '오늘은 이수아 외 1명의 생일이에요.');
  assert.equal(text(['가'.repeat(100)], [], 0, []), `오늘은 ${'가'.repeat(40)}…의 생일이에요.`);
  assert.equal(text(['Ann', 'Bob'], ['Cem'], 1, ['Dot', '010-0000-1234'], 'en'), 'Today is the birthday of Ann and Bob. You wanted to get in touch with Cem today. Tomorrow it is the birthday of Dot and 1 more.');
  assert.equal(text(['010-0000-1234'], [], 0, [], 'en'), 'Today is the birthday of somebody without a name.');
});
