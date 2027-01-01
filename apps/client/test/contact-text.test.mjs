// contactText.ts, contactForm.ts: what a contact card says and links to, and what its form sends (docs/contacts.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { changesOf, formOf, formOfCard, newJob, newValue, typedBirthday } from '../src/components/contacts/contactForm.ts';
import { countsText } from '../src/components/contacts/ContactImport.tsx';
import { birthdayText, callLink, callNumber, dialNumber, extraName, initialOf, jobLine, mailLink, mainNumbers, sourceList, textLink, timeAgo, toneOf, webLink } from '../src/components/contacts/contactText.ts';
import { contactProblem } from '../src/components/contacts/contactsApi.ts';

const both = ['manual', 'google'];
const view = fields => ({ name: '', names: [], nicknames: [], reading: '', phones: [], emails: [], jobs: [], addresses: [], urls: [], birthday: null, extras: [], notes: [], groups: [], ...fields });
const phone = (value, type = 'mobile') => ({ key: `phone:${value.replace(/\D/g, '')}`, value, type, sources: both });
const person = fields => ({ id: 'p1', revision: 3, view: view(fields) });

test('a number is dialled without its decoration, with an extension after a pause', () => {
  for (const [written, dialled] of [
    ['010-0000-1234', '01000001234'], ['+82 10-0000-1234', '+821000001234'], ['(02) 0000-5678', '0200005678'], ['０１０－００００－１２３４', '01000001234'],
    ['02-0000-5678 (내선 12)', '0200005678,12'], ['02-0000-5678 ext. 7', '0200005678,7'], ['02-0000-5678,3', '0200005678,3'], ['02-0000-5678~9', '0200005678'],
  ]) assert.equal(dialNumber(written), dialled, written);
  assert.equal(callLink('02-0000-5678 내선 12'), 'tel:0200005678,12');
  assert.equal(textLink('02-0000-5678 내선 12'), 'sms:0200005678', 'a message has no extension');
  // The form in which AWB's phone line takes a number and writes it down (voice-phone-providers.ts dialNumber).
  for (const [written, called] of [['010-0000-1234', '+821000001234'], ['02-000-5678 (내선 12)', '+8220005678'], ['+44 20 7946 0000', '+442079460000'], ['1588-0000', '15880000']]) assert.equal(callNumber(written), called, written);
});

test('mail and web addresses become links, and nothing that would run does', () => {
  assert.equal(mailLink('dohyun@example.com'), 'mailto:dohyun@example.com');
  assert.equal(mailLink('a?cc=b@example.com'), 'mailto:a%3Fcc%3Db@example.com', 'an address cannot add recipients');
  assert.equal(webLink('example.com/team'), 'https://example.com/team');
  assert.equal(webLink('http://example.com'), 'http://example.com/');
  for (const value of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'not a page']) assert.equal(webLink(value), null, value);
});

test('the buttons use the mobile number, and never a fax', () => {
  const all = { view: view({ phones: [phone('02-0000-9999', 'work_fax'), phone('02-0000-5678', 'work'), phone('010-0000-1234')], emails: [{ key: 'email:a', value: 'a@example.com', type: 'work', sources: both }] }) };
  assert.deepEqual(mainNumbers(all), { call: '010-0000-1234', text: '010-0000-1234', mail: 'a@example.com' });
  assert.deepEqual(mainNumbers({ view: view({ phones: [phone('02-0000-9999', 'work_fax'), phone('02-0000-5678', 'work')] }) }), { call: '02-0000-5678', text: '', mail: '' }, 'a desk phone gets no message');
  assert.deepEqual(mainNumbers({ view: view({ phones: [phone('02-0000-9999', 'home_fax')] }) }), { call: '', text: '', mail: '' });
});

test('days, times, jobs and sources read like words', () => {
  assert.equal(birthdayText('1990-01-02'), 'January 2, 1990');
  assert.equal(birthdayText('--02-29'), 'February 29');
  assert.equal(birthdayText('spring'), 'spring');
  const now = Date.parse('2027-01-10T12:00:00Z');
  for (const [iso, words] of [['2027-01-10T12:00:00Z', 'just now'], ['2027-01-10T11:50:00Z', '10 minutes ago'], ['2027-01-10T09:00:00Z', '3 hours ago'], ['2027-01-09T11:00:00Z', 'yesterday'], ['2026-12-20T12:00:00Z', 'Dec 20, 2026']]) assert.equal(timeAgo(iso, now), words);
  assert.equal(jobLine({ company: 'Garam', department: '', title: 'Manager' }), 'Garam · Manager');
  assert.equal(sourceList([{ source: 'google' }, { source: 'phone' }, { source: 'google' }]), 'Google and Phone');
  assert.deepEqual(['Spouse', 'Related', 'IM', '', '처남'].map(extraName), ['Spouse', 'Related person', 'Messenger', 'Other', '처남'], 'a label nobody knows is the word of its source');
  assert.equal(countsText({ added: 24, joined: 12, changed: 0, same: 3, trashed: 0, removed: 0, kept: 0 }), '24 new · 12 merged · 3 already here');
  assert.equal(countsText({ added: 0, joined: 0, changed: 0, same: 0, trashed: 0, removed: 0, kept: 0 }), 'Nobody new');
});

test('a name without a picture has its first letter and always the same colour', () => {
  for (const [name, letter] of [['김도현', '김'], ['(주)가람', '주'], ['john', 'J'], ['010-0000-1234', ''], ['+82 10', '']]) assert.equal(initialOf(name), letter, name);
  assert.equal(toneOf('김도현'), toneOf('김도현'));
  for (const name of ['', '김도현', '田中', 'John']) assert.ok(toneOf(name) >= 1 && toneOf(name) <= 7);
});

test('the form sends only what was changed', () => {
  const known = person({
    name: '김도현', phones: [phone('010-0000-1234'), phone('02-0000-5678', 'work')], emails: [{ key: 'email:d', value: 'd@example.com', type: 'work', label: 'Desk', sources: both }],
    jobs: [{ key: 'job:garam', company: 'Garam', department: 'Sales', title: 'Manager', sources: both }], nicknames: [{ key: 'nickname:dh', value: 'DH', sources: both }], birthday: { key: 'birthday:x', value: '--03-14', sources: both },
  });
  const edit = change => { const form = formOf(known); change(form); return changesOf(known, form); };
  assert.deepEqual(edit(() => {}), {}, 'nothing changed');
  assert.deepEqual(edit(form => { form.name = ' 김도현 '; }), {}, 'a space is no change');
  assert.deepEqual(edit(form => { form.phones[0].type = 'home'; }), { phones: [{ value: '010-0000-1234', type: 'home', was: 'phone:01000001234' }], removed: ['phone:01000001234'] });
  assert.deepEqual(edit(form => { form.phones[1].value = '02-0000-0001'; }), { phones: [{ value: '02-0000-0001', type: 'work', was: 'phone:0200005678' }], removed: ['phone:0200005678'] }, 'on a card of two it is corrected for whose number it was');
  assert.deepEqual(edit(form => { form.phones.pop(); form.emails[0].value = ''; }), { removed: ['phone:0200005678', 'email:d'] });
  assert.deepEqual(edit(form => { form.phones.push({ ...newValue('phones'), value: '010-0000-7777' }); }), { phones: [{ value: '010-0000-7777', type: 'mobile' }] });
  assert.deepEqual(edit(form => { form.jobs[0].title = 'Director'; form.jobs.push(newJob()); }), { jobs: [{ company: 'Garam', department: 'Sales', title: 'Director', was: 'job:garam' }], removed: ['job:garam'] });
  assert.deepEqual(edit(form => { form.nickname = ''; form.birthday = '1990-03-14'; }), { nickname: '', birthday: '1990-03-14', removed: ['nickname:dh'] });
  assert.deepEqual(edit(form => { form.emails[0].type = 'home'; }), { emails: [{ value: 'd@example.com', type: 'home', label: 'Desk', was: 'email:d' }], removed: ['email:d'] });
});

test('somebody new has a line ready for the usual things; empty ones are not sent', () => {
  const form = formOf(null);
  assert.deepEqual([form.phones.length, form.emails.length, form.jobs.length, form.addresses.length], [1, 1, 1, 0]);
  assert.deepEqual(changesOf(null, form), {});
  Object.assign(form, { name: '윤새봄', memo: ' met in May ', tags: ['서울'], birthday: '3월 14일' });
  form.phones[0].value = '010-0000-4401';
  assert.deepEqual(changesOf(null, form), { name: '윤새봄', birthday: '--03-14', phones: [{ value: '010-0000-4401', type: 'mobile' }], memo: 'met in May', tags: ['서울'] });
  for (const [written, day] of [['3-14', '--03-14'], ['12/1', '--12-01'], ['1990-01-02', '1990-01-02'], ['', '']]) assert.equal(typedBirthday(written), day);
});

test('a business card fills in what is on it, leaves the usual lines and keeps what was written besides', () => {
  const read = { name: { value: '서하람', unsure: true }, phones: [{ value: '010-0000-4821', type: 'mobile', unsure: false }], emails: [], jobs: [], addresses: [], urls: [{ value: 'example.com', type: 'work', unsure: true }] };
  const form = formOfCard(read, { ...formOf(null), memo: '전시회에서 만남', tags: ['전시회'] });
  assert.deepEqual([form.name, form.checkName, form.memo, form.emails.length, form.jobs.length, form.urls[0].check, form.phones[0].check], ['서하람', true, '전시회에서 만남', 1, 1, true, false]);
  assert.deepEqual(changesOf(null, form), { name: '서하람', phones: [{ value: '010-0000-4821', type: 'mobile' }], urls: [{ value: 'example.com', type: 'work' }], memo: '전시회에서 만남', tags: ['전시회'] });
});

test('a failure is said in words, and words of the server never replace them', () => {
  const problem = (code, status = 400) => contactProblem(Object.assign(new Error(code), { code, status }));
  assert.equal(problem('contact_phone'), 'Check the phone number.');
  assert.equal(problem('contact_google_reconnect', 409), 'Google asks you to connect again.');
  assert.equal(problem('contact_google_many_gone', 409), 'More than half of the people are gone there, so nothing was changed here.');
  assert.equal(problem('contact_taking_back', 409), 'What AWB saved to Google is still being taken back. Try again when that is done.');
  assert.equal(problem('contact_something_new'), 'That did not work. Try again.');
  assert.equal(problem('', 413), 'This file is too large.');
  assert.equal(contactProblem(new TypeError('Failed to fetch')), 'No connection to AWB.');
});
