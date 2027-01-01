import { companyKey, nameKey } from '../contact-names';
import { extensionOf } from '../contact-phones';
import { cleanLine, cleanPerson, type PersonData, type PhoneType } from '../contact-types';
import { buildView, keysOf, valueKey, type ContactView, type ViewJob, type WrittenFor } from '../contact-view';
import { fullName, phoneTypeOf, placeTypeOf } from '../files/vcard';
import { addressText, inOrder, nameOf, readItem, written, type AddressParts, type GooglePerson } from './google-people';

/**
 * What AWB writes at Google (docs/contacts.md): how an entry there differs from what AWB says, and how it is changed and put back.
 * Which words go into which entry is in google-words.ts. Memo, tags, notes, groups and other fields are never sent.
 */
const AT_GOOGLE = { name: 'names', nickname: 'nicknames', phone: 'phoneNumbers', email: 'emailAddresses', job: 'organizations', address: 'addresses', url: 'urls', birthday: 'birthdays' } as const;
export type WriteField = keyof typeof AT_GOOGLE;
const FIELDS = Object.keys(AT_GOOGLE) as WriteField[];
export const LISTS = { phone: 'phones', email: 'emails', job: 'jobs', address: 'addresses', url: 'urls' } as const;
export type ListField = keyof typeof LISTS;
export const LIST_FIELDS = Object.keys(LISTS) as ListField[];

/** A value with its type, or a job whose `value` is the company. */
export interface WriteValue { value: string; type?: string; label?: string; department?: string; title?: string }
/** One thing that is different at Google afterwards: `from` goes, `to` comes; with both, one takes the place of the other. */
export interface WriteStep {
  field: WriteField; from: WriteValue | null; to: WriteValue | null;
  /** About whom it is, of people who are one: the id of a person, or nothing. And what was noted about `from` (google-words.ts). */
  for?: string; of?: WrittenFor;
}

/** What AWB itself says for one entry: typed here, read from a business card here, or taken away here. */
export interface Said {
  /** Numbers, addresses and jobs. */
  view: Pick<ContactView, typeof LISTS[ListField]>;
  /** How they are to be called there, and their birthday; empty where that is not AWB's to say. */
  name: string; nickname: string; birthday: string;
  hidden: ReadonlySet<string>;
  /** Whether a value that the entry does not have yet goes into it. */
  takes: (key: string) => boolean;
}

interface Raw extends AddressParts { metadata?: { primary?: boolean; sourcePrimary?: boolean; source?: { type?: string } }; [part: string]: any }
/** Lists of Google's as they came, of the fields that are written. */
export type RawFields = Partial<Record<typeof AT_GOOGLE[WriteField], Raw[]>>;

export const viewOf = (data: PersonData): ContactView => buildView([{ source: 'google', data }]);
export const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

// ── What one value is called ──

export const KEYS: Record<WriteField, (value: WriteValue) => string> = {
  name: ({ value }) => valueKey.name(value), nickname: ({ value }) => valueKey.nickname(value), birthday: ({ value }) => valueKey.birthday(value),
  phone: ({ value }) => valueKey.phone(value), email: ({ value }) => valueKey.email(value), address: ({ value }) => valueKey.address(value), url: ({ value }) => valueKey.url(value),
  job: ({ value, department, title }) => valueKey.job({ company: value, department, title }),
};

export const valueOf = (item: { value: string; type?: string; label?: string } | ViewJob): WriteValue => 'company' in item
  ? { value: item.company, department: item.department, title: item.title }
  : { value: item.value, ...(item.type ? { type: item.type } : {}), ...(item.label ? { label: item.label } : {}) };

const PHONE_AT_GOOGLE: Partial<Record<PhoneType, string>> = { work_fax: 'workFax', home_fax: 'homeFax' };
/** A word of the owner's own stands at Google as it is. */
const typeAtGoogle = ({ type = 'other', label }: WriteValue): string => type === 'other' && label ? label : PHONE_AT_GOOGLE[type as PhoneType] ?? type;
/** What AWB takes a word of Google's for: 회사 직통 is read as a number at work. */
const readAs = (field: WriteField, word: string): string => { const { type, label = '' } = (field === 'phone' ? phoneTypeOf : placeTypeOf)([word]); return `${type} ${label}`; };
export const sameType = (field: WriteField, a: WriteValue, b: WriteValue): boolean => `${a.type} ${a.label ?? ''}` === `${b.type} ${b.label ?? ''}` || readAs(field, typeAtGoogle(a)) === readAs(field, typeAtGoogle(b));

export const keysIn = (data: PersonData): Set<string> => keysOf(viewOf(data));
/** The keys of what these steps put there. */
export const keysOfSteps = (steps: WriteStep[]): Set<string> => new Set(steps.flatMap(({ field, to }) =>
  to ? [KEYS[field](to), ...(field === 'job' ? [to.department, to.title].filter((part): part is string => !!part).map(part => valueKey.jobPart(to.value, part)) : [])] : []));

/** And of what goes as well. */
export const keysTouched = (steps: WriteStep[]): string[] => steps.flatMap(({ field, from, to }) => [...keysOfSteps([from, to].map(to => ({ field, from: null, to })))]);

const viewed = (field: ListField, data: PersonData): WriteValue[] => (viewOf(data)[LISTS[field]] as WriteView[]).map(valueOf);
/** All that an entry has under one key. AWB shows a number or a company once; Google can have it in several writings, or with several posts. */
const allOf = (field: ListField, data: PersonData, key: string): WriteValue[] => {
  const values = ((data[LISTS[field]] ?? []) as object[]).flatMap(item => viewed(field, { [LISTS[field]]: [item] })).filter(value => KEYS[field](value) === key);
  return [...new Map(values.map(value => [JSON.stringify(value), value])).values()];
};
/** It is this very value, not only another one under the same key. */
const isThis = (field: WriteField, now: WriteValue | undefined, value: WriteValue): boolean => !!now && KEYS[field](now) === KEYS[field](value) && (
  field === 'job' ? now.value === value.value && (now.department ?? '') === (value.department ?? '') && (now.title ?? '') === (value.title ?? '')
    : field === 'nickname' ? now.value === value.value : sameType(field, now, value) && (field !== 'phone' || now.value === value.value));

/** A birthday by the moon stays in AWB: Google has no place for one. */
export const solar = (birthday: string) => birthday.startsWith('lunar') ? '' : birthday;

// ── What is to be written ──

/** What has to change in an entry of Google's so that it says what AWB says. */
export function stepsFor(data: PersonData, { view, hidden, takes, ...said }: Said): WriteStep[] {
  const entry = viewOf(data);
  const steps: WriteStep[] = [];
  const single = (field: 'name' | 'nickname' | 'birthday', now = '', gone = false) => {
    const wanted = said[field];
    if (wanted) { if (wanted !== now) steps.push({ field, from: now ? { value: now } : null, to: { value: wanted } }); }
    else if (now && gone) steps.push({ field, from: { value: now }, to: null });
  };
  // Nobody loses their name at Google.
  single('name', entry.name);
  single('nickname', entry.nicknames[0]?.value, hidden.has(entry.nicknames[0]?.key));
  for (const field of LIST_FIELDS) {
    const [has, wanted] = [entry[LISTS[field]], view[LISTS[field]]] as [WriteView[], WriteView[]];
    const known = new Set(has.map(item => item.key));
    const gone = has.filter(item => hidden.has(item.key)).flatMap(item => allOf(field, data, item.key));
    const added = wanted.filter(item => !known.has(item.key) && takes(item.key));
    steps.push(...pairs(field, gone, added.map(valueOf)));
    for (const item of has) {
      const mine = wanted.find(other => other.key === item.key);
      if (hidden.has(item.key) || !(mine || (field === 'job' && hidden.size))) continue;
      // Of several under one key, such as two posts at one company, it is the first that changes.
      const [now] = allOf(field, data, item.key);
      const to = changed(field, now, mine, hidden);
      if (to) steps.push({ field, from: now, to: to.value || to.department || to.title ? to : null });
    }
  }
  single('birthday', entry.birthday?.value, !!entry.birthday && hidden.has(entry.birthday.key));
  return steps;
}
export type WriteView = (ContactView['phones'][number] | ContactView['emails'][number] | ViewJob);

/** A value both have, as AWB has it; null when Google has it so already. */
function changed(field: ListField, now: WriteValue, wanted: WriteView | undefined, hidden: ReadonlySet<string>): WriteValue | null {
  const typed = wanted?.sources[0] === 'manual';
  if (field === 'job') {
    const job = wanted as ViewJob | undefined;
    const part = (name: 'department' | 'title') => job?.[name] || (hidden.has(valueKey.jobPart(now.value, now[name] ?? '')) ? '' : now[name] ?? '');
    const to = { value: typed ? job!.company : now.value, department: part('department'), title: part('title') };
    return isThis(field, now, to) ? null : to;
  }
  if (!typed) return null;
  const to = valueOf(wanted!);
  // Google's writing of a value stays, unless AWB says something else with it.
  const other = field === 'address' ? flat(now.value) !== flat(to.value) : field === 'phone' && extensionOf(now.value) !== extensionOf(to.value);
  return other || !sameType(field, now, to) ? { ...to, ...(other ? {} : { value: now.value }) } : null;
}

/** A new value takes the place of one of its kind that was taken away. */
function pairs(field: ListField, gone: WriteValue[], added: WriteValue[]): WriteStep[] {
  const left = [...added];
  const steps = gone.map(from => {
    const at = left.findIndex(to => field === 'job' || sameType(field, from, to));
    return { field, from, to: at < 0 ? null : left.splice(at, 1)[0] };
  });
  return [...steps, ...left.map(to => ({ field, from: null, to }))];
}

/** Somebody who is not at Google yet, with everything that AWB shows of them. */
export function stepsForNew(view: ContactView): WriteStep[] {
  const birthday = solar(view.birthday?.value ?? '');
  const values: [WriteField, WriteValue[]][] = [
    ['name', view.name ? [{ value: view.name }] : []], ['nickname', view.nicknames.slice(0, 1).map(({ value }) => ({ value }))], ...LIST_FIELDS.map(field => [field, (view[LISTS[field]] as WriteView[]).map(valueOf)] as [WriteField, WriteValue[]]),
    ['birthday', birthday ? [{ value: birthday }] : []],
  ];
  return values.flatMap(([field, items]) => items.map(to => ({ field, from: null, to })));
}

/**
 * The way back from `steps`, as far as Google still has what AWB wrote: what the owner has changed there since stays. What AWB
 * took away comes back.
 */
export function stepsBack(data: PersonData, steps: WriteStep[]): WriteStep[] {
  const { has, isThere } = compared(data);
  return [...steps].reverse().flatMap(({ field, from, to }): WriteStep[] => {
    const still = isThere({ field, from, to });
    if (!(field in LISTS) || (from && to && KEYS[field](from) === KEYS[field](to))) return still ? [{ field, from: to, to: from }] : [];
    const step = { field, from: still ? to : null, to: from && !has(field as ListField, from) ? from : null };
    return step.from || step.to ? [step] : [];
  });
}

/** Google has all of it, so an answer that was lost on the way was a yes. */
export function isWritten(data: PersonData, steps: WriteStep[]): boolean {
  const { has, isThere } = compared(data);
  return steps.every(step => step.to || !(step.field in LISTS) ? isThere(step) : !has(step.field as ListField, step.from!));
}

/**
 * How an entry was right after a write to which no answer came, when `now` shows that it arrived: something is there that AWB put
 * there, or all of it is as it was to be. So what the owner has changed since is told apart from it. Otherwise null.
 */
export function justWritten(before: PersonData, now: PersonData, steps: WriteStep[]): PersonData | null {
  const [then, is] = [compared(before), compared(now)];
  if (!isWritten(now, steps) && !steps.some(step => step.to && is.isThere(step) && !then.isThere(step))) return null;
  const data: Record<string, unknown> = { ...before };
  for (const { field, from, to } of steps) {
    if (!(field in LISTS)) { data[field] = is.isThere({ field, from, to }) ? now[field as 'name'] : to?.value; continue; }
    const list = LISTS[field as ListField], [known, there] = [data[list] ?? [], now[list] ?? []] as [object[], object[]];
    const at = (item: object) => viewed(field as ListField, { [list]: [item] })[0];
    const { value, ...more } = to ?? { value: '' };
    data[list] = [
      ...known.filter(item => { const shown = at(item); return !(from && isThis(field, shown, from)) && !(to && shown && KEYS[field](shown) === KEYS[field](to)); }),
      ...(to ? [there.find(item => isThis(field, at(item), to)) ?? (field === 'job' ? { company: value, ...more } : { value, ...more })] : []),
    ];
  }
  return cleanPerson(data);
}

/** AWB still says all of it for this entry: what came is there as it was written, and what went is still taken away. */
export function isSaid({ view, hidden, ...said }: Said, steps: WriteStep[]): boolean {
  return steps.every(({ field, from, to }) => {
    const gone = from && (!to || KEYS[field](from) !== KEYS[field](to)) ? hidden.has(KEYS[field](from)) : true;
    if (!(field in LISTS)) return to ? said[field as 'name' | 'nickname' | 'birthday'] === to.value : gone;
    if (!to || !gone) return gone;
    const wanted = (view[LISTS[field as ListField]] as WriteView[]).find(item => item.key === KEYS[field](to));
    return isThis(field, from && KEYS[field](from) === KEYS[field](to) ? changed(field as ListField, from, wanted, hidden) ?? from : wanted && valueOf(wanted), to);
  });
}

/** What an entry has of AWB's: anything under the key of a value, or the value of a step just as AWB wrote it. */
function compared(data: PersonData) {
  const view = viewOf(data);
  const all = (field: ListField, value: WriteValue) => allOf(field, data, KEYS[field](value));
  return {
    has: (field: ListField, value: WriteValue) => all(field, value).length > 0,
    isThere: ({ field, from, to }: WriteStep): boolean => {
      if (field in LISTS) return !!to && all(field as ListField, to).some(now => isThis(field, now, to));
      const now = (field === 'name' ? view.name : field === 'nickname' ? view.nicknames[0]?.value : view.birthday?.value) ?? '', name = to?.value ?? '';
      // Google can show a name in another writing than it was sent in. Where AWB changed only the writing, that is what counts.
      return now === name || (field === 'name' && !!name && nameKey(now) === nameKey(name) && nameKey(from?.value ?? '') !== nameKey(name));
    },
  };
}

// ── In the words of Google's People API ──

/** How Google puts a name together from its parts; that depends on the language of whoever reads it. */
const ORDERS = [(family: string, given: string) => family + given, (family: string, given: string) => `${family} ${given}`, (family: string, given: string) => `${given} ${family}`];
/**
 * The parts of a name that Google keeps apart. The surname stays one only if AWB reads the new name back to the letter: a Korean
 * one is read without a space between the two, any other as Google has put it together until now.
 */
function nameParts(name: string, { familyName: family = '', givenName = '', middleName = '', displayName: shown = '' }: Raw): Raw {
  const given = [givenName, middleName].filter(Boolean).join(' ');
  const order = ORDERS.find(order => given && order(family, given) === shown);
  const rests = family ? [name.startsWith(family) ? name.slice(family.length) : '', name.endsWith(family) ? name.slice(0, -family.length) : ''].map(flat) : [];
  const rest = rests.find(rest => rest && fullName({ family, given: rest }, order?.(family, rest) ?? '?') === name);
  return rest ? { familyName: family, givenName: rest } : { givenName: name };
}

function dateOf(birthday: string) {
  const [, year, month, day] = /^(?:(\d{4})|-)-(\d{2})-(\d{2})$/.exec(birthday) ?? [];
  return { ...(year ? { year: Number(year) } : {}), month: Number(month), day: Number(day) };
}

const only = (raw: Raw, which: (part: string) => boolean): Raw => Object.fromEntries(Object.entries(raw).filter(([part]) => which(part)));
/** How a name sounds: AWB does not write it. */
const isSound = (part: string) => part.startsWith('phonetic');
const isJobPart = (part: string) => ['name', 'department', 'title'].includes(part);
/** AWB keeps so much of a company, department or title (contact-types.ts). */
const MAX_JOB_PART = 200;

/** One item of Google's as AWB shows it. A long one it shows shortened: that one is meant all the same. */
const shownAs = (field: WriteField, raw: Raw): WriteValue | undefined => field in LISTS ? viewed(field as ListField, cleanPerson({ [LISTS[field as ListField]]: [readItem[field as ListField](raw)] }))[0] : { value: cleanPerson({ nickname: raw.value }).nickname ?? '' };
const keyAt = (field: WriteField, raw: Raw): string => { const shown = shownAs(field, raw); return shown ? KEYS[field](shown) : ''; };
/** Where a value of AWB's stands in Google's list: the very one, or else the first that AWB reads under its key. */
function placeOf(field: WriteField, list: Raw[], value: WriteValue): number {
  const found = (field === 'address' || field === 'url' ? list : inOrder(list)).filter(item => keyAt(field, item) === KEYS[field](value));
  const item = found.find(item => isThis(field, shownAs(field, item), value)) ?? found[0];
  return item ? list.indexOf(item) : -1;
}

/** The name of a company was put right, and it is no other one: one letter is different, or a part of it came or went. */
function isCorrected(was: string, now: string): boolean {
  const [a, b] = [was, now].map(companyKey).sort((a, b) => a.length - b.length);
  if (a.length < 2) return false;
  let [from, to] = [0, 0];
  while (from < a.length && a[from] === b[from]) from++;
  while (to < a.length - from && a[a.length - 1 - to] === b[b.length - 1 - to]) to++;
  return b.includes(a) || b.length - from - to <= 1;
}

/** One value as Google takes it. `before` is the one it takes the place of. */
function rawOf(field: WriteField, to: WriteValue, before?: Raw): Raw {
  const was = before ?? {};
  const { formattedType: _shown, ...old } = was;
  const kept = !!before && field in LISTS && keyAt(field, was) === KEYS[field](to);
  const place = was.metadata ? { metadata: was.metadata } : {};
  /** A part that does not change is sent as it came. */
  const part = (name: string, value = '') => (kept && cleanLine(was[name], MAX_JOB_PART) === value ? was[name] : value) || undefined;
  // Google's own word for it (회사 직통, workMobile) stays as long as it means what AWB has.
  const type = !to.label && was.type && readAs(field, was.type) === readAs(field, typeAtGoogle(to)) ? was.type : typeAtGoogle(to);
  switch (field) {
    case 'name': return { ...only(old, isSound), ...nameParts(to.value, was) };
    case 'nickname': return { ...place, value: to.value };
    case 'birthday': return { date: dateOf(to.value) };
    // Since when, where and as what somebody works there goes with the company.
    case 'job': return { ...(kept || isCorrected(was.name ?? '', to.value) ? old : { ...place, type: 'work', current: true }), name: part('name', to.value), department: part('department', to.department), title: part('title', to.title) };
    case 'address': return kept && flat(shownAs(field, was)?.value ?? '') === flat(to.value) ? { ...old, type } : { ...place, type, streetAddress: to.value };
    default: return { ...(kept && !(field === 'phone' && extensionOf(was.value) !== extensionOf(to.value)) ? old : { ...place, value: to.value }), type };
  }
}

/**
 * The fields that the steps are about, as they are after them. Google replaces a whole field, so what no step names is sent as it
 * came. `before` has the fields as they once were: what comes back from there comes back to the letter. A name can be another one
 * than stood there then.
 */
export function fieldsAfter(person: GooglePerson, steps: WriteStep[], before: RawFields = {}): RawFields {
  const fields: RawFields = {};
  for (const field of FIELDS) {
    const mine = steps.filter(step => step.field === field);
    if (!mine.length) continue;
    const at = AT_GOOGLE[field], keyOf = KEYS[field];
    const [now, were] = [written(person[at]) as Raw[], before[at] ?? []];
    if (field === 'name' || field === 'birthday') {
      const { to } = mine[mine.length - 1];
      const back = were.length > 0 && !!to && (field !== 'name' || cleanPerson({ name: nameOf(were[0]) }).name === to.value);
      fields[at] = !to ? [] : !back ? [rawOf(field, to, now[0])] : field === 'name' ? [{ ...only(were[0], part => !isSound(part)), ...only(now[0] ?? {}, isSound) }] : were;
      continue;
    }
    let list = [...now];
    let first = 0;
    /** Where something stood before AWB changed the list. */
    const then = (item: Raw): number => were.includes(item) ? were.indexOf(item) : were.findIndex(other => keyAt(field, other) === keyAt(field, item));
    for (const { from, to } of mine) {
      const place = from ? placeOf(field, list, from) : -1;
      const was = list[place];
      if (from && to && keyOf(from) === keyOf(to)) {
        const old = were[placeOf(field, were, to)];
        // Since when and where somebody works is not AWB's: that is as Google has it now.
        if (was) list[place] = !old ? rawOf(field, to, was) : field === 'job' ? { ...only(was, part => !isJobPart(part)), ...only(old, isJobPart) } : old;
        continue;
      }
      if (from) list = list.filter(item => !isThis(field, shownAs(field, item), from));
      if (!to || list.some(item => keyAt(field, item) === keyOf(to))) continue;
      const old = were.filter(item => keyAt(field, item) === keyOf(to));
      // What comes back stands behind what stood in front of it.
      for (const item of old) list.splice(1 + list.reduce((last, other, at) => then(other) >= 0 && then(other) < were.indexOf(item) ? at : last, -1), 0, item);
      if (old.length) continue;
      // In the place of the one that goes, a new job in front of the earlier ones, or at the end.
      const where = place >= 0 ? place : field === 'job' ? first++ : list.length;
      list.splice(where, 0, rawOf(field, to, was));
      // The job that stands in front is the one a phone shows.
      if (field === 'job' && place < 0 && where === 0) list = list.map((item, at) => at ? { ...item, ...(item.metadata ? { metadata: { ...item.metadata, sourcePrimary: false } } : {}) } : { ...item, metadata: { sourcePrimary: true } });
    }
    if (field === 'job' && were.length) list = list.map(item => { const said = shownAs(field, item), old = said && were.find(other => isThis(field, shownAs(field, other), said)); return old ? { ...item, metadata: old.metadata } : item; });
    // Google takes one main value of a list: the one that comes back was it before.
    const mains = list.filter(item => item.metadata?.sourcePrimary);
    const main = mains.find(item => were.some(old => old.metadata?.sourcePrimary && keyAt(field, old) === keyAt(field, item))) ?? mains[0];
    fields[at] = mains.length < 2 ? list : list.map(item => item === main || !item.metadata?.sourcePrimary ? item : { ...item, metadata: { ...item.metadata, sourcePrimary: false } });
  }
  return fields;
}

/** Google's lists of these fields as they are now, to put them back one day. */
export const rawFields = (person: GooglePerson, of: RawFields): RawFields => Object.fromEntries(Object.keys(of).map(at => [at, written((person as Record<string, any>)[at])]));
