// contactDays.ts, and birthdays of contactText.ts and contactForm.ts: how days near and far are said, in both calendars (docs/contacts.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays, awayText, dayText, dueText, historyText, nextMonth, nextText } from '../src/components/contacts/contactDays.ts';
import { changesOf, formOf } from '../src/components/contacts/contactForm.ts';
import { birthdayText } from '../src/components/contacts/contactText.ts';
import { setLocale } from '../src/i18n/core.ts';

const TODAY = '2027-01-02';
const inKorean = async work => { await setLocale('ko', false); try { work(); } finally { await setLocale('en', false); } };

test('days are counted over the ends of months and years', () => {
  for (const [day, days, then] of [['2026-12-31', 1, '2027-01-01'], ['2027-02-22', 7, '2027-03-01'], ['2028-02-28', 1, '2028-02-29'], ['2027-03-14', 0, '2027-03-14'], ['2027-01-01', -1, '2026-12-31']]) assert.equal(addDays(day, days), then);
  for (const [day, then] of [['2027-01-02', '2027-02-02'], ['2027-01-31', '2027-02-28'], ['2028-01-31', '2028-02-29'], ['2026-12-31', '2027-01-31'], ['2027-02-28', '2027-03-28']]) assert.equal(nextMonth(day), then);
});

test('a day near has no year, a day far has one, and a day to come has its weekday', async () => {
  assert.equal(dayText('2026-12-28', { today: TODAY }), 'Dec 28');
  assert.equal(dayText('2027-01-09', { weekday: true, today: TODAY }), 'Sat, Jan 9');
  assert.equal(dayText('2025-06-10', { today: TODAY }), 'Jun 10, 2025');
  assert.equal(dayText('2029-06-10', { weekday: true, today: TODAY }), 'Jun 10, 2029');
  for (const [day, words] of [
    ['2027-01-02', 'today'], ['2027-01-01', 'yesterday'], ['2027-01-03', 'tomorrow'], ['2026-12-28', '5 days ago'], ['2026-12-20', '13 days ago'], ['2026-12-19', '2 weeks ago'], ['2027-02-01', 'in 4 weeks'],
    ['2026-11-01', '2 months ago'], ['2026-01-10', '11 months ago'], ['2025-12-30', '1 year ago'], ['2024-01-02', '3 years ago'],
  ]) assert.equal(awayText(day, TODAY), words, day);
  await inKorean(() => {
    assert.equal(dayText('2027-01-09', { weekday: true, today: TODAY }), '1월 9일 (토)');
    assert.deepEqual(['2027-01-02', '2026-12-28', '2026-12-10'].map(day => awayText(day, TODAY)), ['오늘', '5일 전', '3주 전']);
  });
});

test('a line of the history says what it was before what it was about', async () => {
  const item = fields => ({ id: 'x', from: 'written', kind: 'meet', day: TODAY, at: null, text: '', ...fields });
  const words = fields => { const { what, about } = historyText(item(fields)); return [what, about]; };
  assert.deepEqual(words({ text: 'lunch' }), ['Met in person', 'lunch']);
  assert.deepEqual(words({ kind: 'contact', text: 'Estimate' }), ['In touch', 'Estimate']);
  assert.deepEqual(words({ from: 'mail', kind: 'mail', way: 'in', text: 'Estimate' }), ['Mail received', 'Estimate']);
  assert.deepEqual(words({ from: 'mail', kind: 'mail', way: 'out' }), ['Mail sent', '(no subject)']);
  const call = (status, outcome, text = '') => words({ from: 'ai', kind: 'call', call: { status, outcome }, text });
  assert.deepEqual(call('ended', 'confirmed', 'Table for four at seven.'), ['Call by the AI', 'Confirmed · Table for four at seven.']);
  assert.deepEqual(call('no_answer', 'unconfirmed'), ['Call by the AI', 'No answer'], 'a call nobody took has no result');
  await inKorean(() => assert.deepEqual(words({ from: 'mail', kind: 'mail', way: 'in', text: '견적' }), ['받은 메일', '견적']));
  // Everything of a day on the phone is one line.
  const phone = (kind, count, seconds = 0, missed = 0) => words({ from: 'phone', kind, phone: { count, seconds, missed } });
  assert.deepEqual([phone('call', 1, 42), phone('call', 3, 754, 1), phone('call', 1, 0, 1), phone('call', 2, 0, 2), phone('text', 1), phone('text', 4)],
    [['Phone call', '42 sec'], ['2 phone calls', '13 min · 1 not answered'], ['Call without an answer', ''], ['2 calls without an answer', ''], ['Text message', ''], ['4 text messages', '']]);
  await inKorean(() => assert.deepEqual([phone('call', 3, 754, 1), phone('text', 4)], [['전화 2번', '13분 · 연결 안 됨 1번'], ['문자 4건', '']]));
});

test('a day to come and a day that waits say when, why and how often', async () => {
  const next = fields => nextText({ on: '2027-01-09', reason: '', repeat: '', ...fields }, TODAY);
  assert.deepEqual([next(), next({ reason: 'Estimate' }), next({ reason: 'Estimate', repeat: 'quarter' })], ['Sat, Jan 9', 'Sat, Jan 9 · Estimate', 'Sat, Jan 9 · Estimate · Every three months']);
  const due = fields => dueText({ what: 'date', on: '2026-12-30', reason: '', repeat: '', ...fields }, TODAY);
  assert.deepEqual([due(), due({ reason: 'Tax papers' }), due({ what: 'birthday', on: '2027-01-03' })], ['Day to get in touch · 3 days ago', 'Day to get in touch · 3 days ago · Tax papers', 'Birthday · tomorrow']);
  await inKorean(() => assert.deepEqual([next({ reason: '견적', repeat: 'month' }), due({ what: 'birthday', on: TODAY })], ['1월 9일 (토) · 견적 · 매달', '생일 · 오늘']));
});

test('a birthday by the moon says so, also on a day its month of the sun has not', async () => {
  for (const [value, words] of [['lunar 1979-08-15', 'August 15, 1979 (lunar)'], ['lunar --02-30', 'February 30 (lunar)'], ['lunar-leap 1990-05-12', 'May 12, 1990 (lunar, leap month)'], ['1990-01-02', 'January 2, 1990'], ['lunar spring', 'lunar spring']]) assert.equal(birthdayText(value), words);
  await inKorean(() => assert.deepEqual([birthdayText('lunar 1979-08-15'), birthdayText('lunar-leap --05-12')], ['음력 1979년 8월 15일', '음력 5월 12일 (윤달)']));
});

test('the form keeps the calendar of a birthday apart from its day, and sends both when one changes', () => {
  const known = value => ({ id: 'p1', revision: 3, view: { name: '김도현', names: [], nicknames: [], reading: '', phones: [], emails: [], jobs: [], addresses: [], urls: [], birthday: value ? { key: `birthday:${value}`, value, sources: ['manual'] } : null, extras: [], notes: [], groups: [] } });
  const sent = (value, edit) => { const person = known(value), form = formOf(person); edit(form); return changesOf(person, form); };
  const shown = value => { const { birthday, calendar } = formOf(known(value)); return [calendar, birthday]; };
  assert.deepEqual(['1990-01-02', '--03-14', 'lunar 1979-08-15', 'lunar --08-15', 'lunar-leap 1990-05-12', ''].map(shown),
    [['solar', '1990-01-02'], ['solar', '03-14'], ['lunar', '1979-08-15'], ['lunar', '08-15'], ['lunar-leap', '1990-05-12'], ['solar', '']]);
  for (const value of ['1990-01-02', '--03-14', 'lunar 1979-08-15', 'lunar --08-15', 'lunar-leap --05-12', '']) assert.deepEqual(sent(value, () => {}), {}, `nothing is changed about ${value}`);
  assert.deepEqual(sent('1979-08-15', form => { form.calendar = 'lunar'; }), { birthday: 'lunar 1979-08-15' });
  assert.deepEqual(sent('lunar 1979-08-15', form => { form.calendar = 'solar'; form.birthday = '10/6'; }), { birthday: '--10-06' });
  assert.deepEqual(sent('', form => { form.calendar = 'lunar-leap'; form.birthday = '5월 12일'; }), { birthday: 'lunar-leap --05-12' });
  assert.deepEqual(sent('', form => { form.calendar = 'lunar'; }), {}, 'a calendar without a day is nothing');
  assert.deepEqual(sent('lunar 1979-08-15', form => { form.birthday = ''; }), { birthday: '' });
});
