import { isDeepStrictEqual } from 'node:util';
import { HttpException } from '@nestjs/common';
import { z } from 'zod';
import { cleanTags, MAX_TAGS, MAX_TAG_LENGTH } from '../../common/tags';
import type { Contact } from '../../entities/Contact';
import type { ContactRecord } from '../../entities/ContactRecord';
import type { ContactBook } from './contact-book';
import { extensionOf } from './contact-phones';
import { cleanBirthday, cleanNote, cleanPerson, PHONE_TYPES, PLACE_TYPES, type PersonData } from './contact-types';
import { buildView, isTyped, keysSaid, valueKey } from './contact-view';

/** What the owner types about somebody (docs/contacts.md), and where it is kept. */

/** `was`: the key of the value that this one takes the place of. */
const was = z.string().max(700).optional();
const place = z.strictObject({ value: z.string().trim().min(1).max(500), type: z.enum(PLACE_TYPES).default('other'), label: z.string().max(60).optional(), was });
const places = z.array(place).max(50);
export const contactFields = z.strictObject({
  name: z.string().max(200), nickname: z.string().max(200), birthday: z.string().max(40),
  phones: z.array(z.strictObject({ value: z.string().trim().min(1).max(60), type: z.enum(PHONE_TYPES).default('mobile'), label: z.string().max(60).optional(), was })).max(50),
  emails: places, addresses: places, urls: places,
  jobs: z.array(z.strictObject({ company: z.string().max(200).default(''), department: z.string().max(200).default(''), title: z.string().max(200).default(''), was })).max(20),
  memo: z.string().max(20_000).transform(cleanNote),
  tags: z.array(z.string().trim().min(1).max(MAX_TAG_LENGTH)).max(MAX_TAGS).transform(cleanTags),
  favorite: z.boolean(),
}).partial();
/** Listed numbers, addresses and jobs are added or replace the same one; what is gone is named in `removed`, so that an import in the meantime loses nothing. */
export const contactChanges = contactFields.extend({ removed: z.array(z.string().max(700)).max(500).optional(), revision: z.number().int().min(1).optional() });
type Changes = z.output<typeof contactChanges>;

/** What was typed, checked: a mistyped number or day must not vanish without a word. */
export function typed(values: Pick<Changes, 'name' | 'nickname' | 'birthday' | 'phones' | 'emails' | 'addresses' | 'urls' | 'jobs'>): PersonData {
  const birthday = values.birthday?.trim();
  if (birthday && !cleanBirthday(birthday)) throw new HttpException('contact_birthday', 400);
  if (values.phones?.some(phone => !/\d/.test(phone.value))) throw new HttpException('contact_phone', 400);
  if (values.emails?.some(mail => !/^[^\s@]+@[^\s@]+$/.test(mail.value))) throw new HttpException('contact_email', 400);
  return cleanPerson(values);
}

/** Whether everything that `data` says is in `all` in the same words. */
const saysAll = (all: PersonData, data: PersonData): boolean => Object.entries(data).every(([field, value]) => {
  const there = all[field as keyof PersonData];
  return Array.isArray(value) ? value.every(item => Array.isArray(there) && there.some(other => isDeepStrictEqual(other, item))) : isDeepStrictEqual(there, value);
});

/**
 * Puts what was typed with whom it is about. Somebody who is here already keeps their name, and how their numbers are written and
 * what they are for: the form of a new person only has the usual kinds in it.
 */
export function placeTyped(data: PersonData, book: ContactBook): { person: Contact; found: boolean } {
  const record = book.newRecord('manual', 'manual', data);
  const [known] = book.fits(record);
  if (known) {
    record.home_id = book.homeFor(known, record);
    const view = book.viewOf(known);
    const shown = new Map([...view.phones, ...view.emails, ...view.addresses, ...view.urls].map(item => [item.key, item]));
    const as = <T extends { value: string }>(items: T[] | undefined, keyOf: (value: string) => string, own: (value: string) => unknown = () => true) => items?.map(item => {
      const now = shown.get(keyOf(item.value));
      return now ? { ...item, type: now.type, label: now.label, ...(own(item.value) ? {} : { value: now.value }) } : item;
    });
    const named = view.names.some(name => name.key === valueKey.name(data.name ?? ''));
    book.write(record, cleanPerson({
      ...data, ...(named ? { name: undefined } : {}), phones: as(data.phones, valueKey.phone, extensionOf), emails: as(data.emails, valueKey.email), addresses: as(data.addresses, valueKey.address), urls: as(data.urls, valueKey.url),
    }));
    // Typed before, and nothing new in it: another entry would only be one more to tick when the card is taken apart.
    if (book.recordsOf(known).some(other => isTyped(other) && book.homeOf(other) === record.home_id && saysAll(JSON.parse(other.data), JSON.parse(record.data)))) {
      book.remove(record);
      book.touch(known);
      return { person: known, found: true };
    }
  }
  return book.place(record, known?.id);
}

const LISTS = { phone: 'phones', email: 'emails', address: 'addresses', url: 'urls', job: 'jobs' } as const;
type ListField = keyof typeof LISTS;
type Item = { value?: string; type?: string; company?: string; department?: string; title?: string; was?: string };
const keyOf = (field: ListField, item: Item): string => field === 'job' ? valueKey.job(item) : valueKey[field](item.value ?? '');

/**
 * Writes the owner's changes: what was typed into entries of AWB's own, what was taken away from a source into the list of hidden
 * values. Of people who are one by now, each keeps an entry of their own: a corrected number belongs to whose number it was, and
 * goes with them when they are taken apart. What is new belongs to the one whose card it is.
 */
export function applyChanges(book: ContactBook, person: Contact, change: Changes): void {
  const { memo, tags, favorite, removed = [], revision: _revision, ...values } = change;
  if (memo !== undefined) person.memo = memo;
  if (tags !== undefined) person.tags = JSON.stringify(tags);
  if (favorite !== undefined) person.favorite = favorite;
  if (!removed.length && !Object.keys(values).length) return;

  const input = typed(values);
  const [view, card, records] = [book.viewOf(person), book.cardOf(person), book.recordsOf(person)];
  const hidden = new Set(card.hidden);
  const listed = new Map([...view.names, ...view.nicknames, ...view.phones, ...view.emails, ...view.jobs, ...view.addresses, ...view.urls, ...view.extras, ...view.notes, ...view.groups, ...(view.birthday ? [view.birthday] : [])].map(item => [item.key, item]));
  const manual = records.filter(record => record.source === 'manual');
  const data = new Map<ContactRecord, PersonData>(manual.map(record => [record, JSON.parse(record.data)]));

  /** Who says a value: of several the person themselves. */
  const sayers = book.sayersOf(person);
  const homesOf = (key: string | undefined): string[] => sayers.get(key ?? '') ?? [person.id];
  const homeOf = (key: string | undefined): string => { const all = homesOf(key); return all.includes(person.id) ? person.id : all[0]; };
  /** What is typed about somebody is there, whatever was taken away from them before. */
  const given = new Map<string, Set<string>>();
  const give = (homes: string[], ...keys: string[]) => { for (const key of keys) { hidden.delete(key); for (const home of homes) given.set(home, (given.get(home) ?? new Set()).add(key)); } };
  /** The entry of AWB's own about somebody. What a source once said is not mixed with what the owner types. */
  const added = new Map<string, PersonData>();
  const entryOf = (home: string): PersonData => {
    const known = manual.find(record => isTyped(record) && book.homeOf(record) === home);
    if (known) return data.get(known)!;
    if (!added.has(home)) added.set(home, {});
    return added.get(home)!;
  };
  /** Takes what is there only once (`field`) away from these people. */
  const clear = (field: 'name' | 'nickname' | 'birthday', homes: string[]) => { for (const record of manual) if (homes.includes(book.homeOf(record))) delete data.get(record)![field]; };

  for (const key of removed) {
    for (const entry of data.values()) without(entry, key);
    if (listed.get(key)?.sources.some(source => source !== 'manual')) hidden.add(key);
  }

  for (const job of values.jobs ?? []) {
    const before = view.jobs.find(item => item.key === valueKey.job(job));
    for (const part of ['department', 'title'] as const) if (before?.[part] && !job[part].trim()) hidden.add(valueKey.jobPart(job.company || before.company, before[part]));
  }
  for (const field of Object.keys(LISTS) as ListField[]) {
    const before = inPlaceOf(field, (values[LISTS[field]] ?? []) as Item[], removed.filter(key => listed.has(key)), key => sayers.has(key), key => (listed.get(key) as Item).type);
    for (const item of (input[LISTS[field]] ?? []) as Item[]) {
      const key = keyOf(field, item), homes = homesOf(before.get(key));
      give(homes, key, ...(field === 'job' ? [item.department, item.title].filter((part): part is string => !!part).map(part => valueKey.jobPart(item.company ?? '', part)) : []));
      for (const home of homes) {
        const entry = entryOf(home) as Record<string, Item[] | undefined>, list = entry[LISTS[field]] ?? [];
        const at = list.findIndex(other => keyOf(field, other) === key);
        entry[LISTS[field]] = at < 0 ? [...list, item] : list.map((other, place) => place === at ? item : other);
      }
    }
  }

  if (values.name !== undefined) {
    const now = homeOf(view.name ? valueKey.name(view.name) : undefined), called = sayers.get(valueKey.name(input.name ?? '')) ?? [now];
    // When another one of them is called that, it is only which of their names they have together.
    const home = called.includes(now) ? now : called[0];
    clear('name', [home]);
    if (input.name) { entryOf(home).name = input.name; give([home], valueKey.name(input.name)); }
    book.call(person, home, input.name);
  }
  if (values.nickname !== undefined) {
    const [now] = view.nicknames, homes = homesOf(now?.key);
    clear('nickname', homes);
    if (now?.sources.some(source => source !== 'manual')) hidden.add(now.key);
    if (input.nickname) { for (const home of homes) entryOf(home).nickname = input.nickname; give(homes, valueKey.nickname(input.nickname)); }
  }
  if (values.birthday !== undefined) {
    const homes = homesOf(view.birthday?.key);
    clear('birthday', homes);
    // Sources that disagree are all wrong now. One by the moon is in no source that knows only the sun, and takes nothing away there.
    if (!input.birthday?.startsWith('lunar')) for (const key of keysSaid(records.filter(record => record.source !== 'manual'))) if (key.startsWith('birthday:') && homesOf(key).some(home => homes.includes(home))) hidden.add(key);
    if (input.birthday) { for (const home of homes) entryOf(home).birthday = input.birthday; give(homes, valueKey.birthday(input.birthday)); }
  }

  for (const [record, entry] of data) book.write(record, cleanPerson(entry));
  for (const [home, entry] of added) {
    const clean = cleanPerson(entry);
    if (Object.keys(clean).length) book.attach(Object.assign(book.newRecord('manual', 'manual', clean), { home_id: home }), person);
  }
  book.takeAway(person, [...hidden].filter(key => !card.hidden?.includes(key)));
  for (const [home, keys] of given) book.unhide(book.people.get(home)!, keys);
  for (const record of manual) if (record.data === '{}' && book.recordsOf(person).length > 1) book.remove(record);
  const now = book.viewOf(person);
  if (![now.names, now.nicknames, now.phones, now.emails, now.jobs].some(list => list.length)) throw new HttpException('contact_empty', 400);
}

/**
 * Which value each typed one takes the place of: the one it says it was, the same one in another writing, or of those that go
 * (`removed`) the first of its kind. Of jobs the kind does not count, and where one goes and one comes it does not either.
 */
function inPlaceOf(field: ListField, items: Item[], removed: string[], isHere: (key: string) => boolean, typeOf: (key: string) => string | undefined): Map<string, string> {
  const before = new Map<string, string>();
  for (const item of items) { const key = keyOf(field, item); if (item.was && isHere(item.was)) before.set(key, item.was); else if (isHere(key)) before.set(key, key); }
  const taken = new Set(before.values());
  const going = removed.filter(key => key.startsWith(`${field}:`) && !taken.has(key)), coming = items.filter(item => !before.has(keyOf(field, item)));
  const alone = going.length === 1 && coming.length === 1;
  for (const item of coming) {
    const at = going.findIndex(key => alone || field === 'job' || typeOf(key) === item.type);
    if (at >= 0) before.set(keyOf(field, item), going.splice(at, 1)[0]);
  }
  return before;
}

function without(data: PersonData, key: string): void {
  const [kind] = key.split(':', 1);
  const drop = <T>(list: T[] | undefined, keyOf: (item: T) => string) => list?.filter(item => keyOf(item) !== key);
  if (kind === 'phone') data.phones = drop(data.phones, item => valueKey.phone(item.value));
  else if (kind === 'email') data.emails = drop(data.emails, item => valueKey.email(item.value));
  else if (kind === 'address') data.addresses = drop(data.addresses, item => valueKey.address(item.value));
  else if (kind === 'url') data.urls = drop(data.urls, item => valueKey.url(item.value));
  else if (kind === 'job') data.jobs = drop(data.jobs, valueKey.job);
  else if (kind === 'name' && valueKey.name(data.name ?? '') === key) delete data.name;
  else if (kind === 'nickname' && valueKey.nickname(data.nickname ?? '') === key) delete data.nickname;
  else if (kind === 'birthday') delete data.birthday;
  else {
    // Extra fields, notes and groups come from sources only, but a person kept in AWB after a source dropped them has them too.
    const view = buildView([{ source: 'manual', data }]);
    data.extras = data.extras?.filter((_, at) => view.extras[at]?.key !== key);
    if (view.notes.some(item => item.key === key)) delete data.note;
    data.groups = data.groups?.filter(group => `group:${group.toLowerCase()}` !== key);
  }
}
