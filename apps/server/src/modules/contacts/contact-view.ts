import type { Contact } from '../../entities/Contact';
import type { ContactRecord, ContactSource } from '../../entities/ContactRecord';
import { companyKey, digest, groupOf, nameKey, searchForm, sortKey } from './contact-names';
import { formatPhone, phoneClass, phoneKey } from './contact-phones';
import { JOB_SOURCES, SOURCES, type PersonData, type PersonExtra, type PersonJob, type PersonPhone, type PersonPlace, type PhoneType, type PlaceType } from './contact-types';

/** Values by which a person is recognised or that the owner can hide; `key` names one whatever its writing is. */
interface Sourced { key: string; sources: ContactSource[] }
export interface ViewPhone extends Sourced { value: string; type: PhoneType; label?: string }
export interface ViewPlace extends Sourced { value: string; type: PlaceType; label?: string }
export interface ViewJob extends Sourced { company: string; department: string; title: string }
export interface ViewText extends Sourced { value: string }
export interface ViewExtra extends Sourced, PersonExtra {}

/** A person as the screen shows them: every value once, with the sources that know it. */
export interface ContactView {
  /** The name chosen here or the first source's; empty when nobody knows one. */
  name: string;
  names: ViewText[];
  nicknames: ViewText[];
  reading: string;
  phones: ViewPhone[];
  emails: ViewPlace[];
  jobs: ViewJob[];
  addresses: ViewPlace[];
  urls: ViewPlace[];
  birthday: ViewText | null;
  extras: ViewExtra[];
  notes: ViewText[];
  groups: ViewText[];
}

export type NextColumns = Pick<Contact, 'next_on' | 'next_reason' | 'next_repeat' | 'next_from'>;

/** What the owner decided about somebody. */
export interface ContactOwn {
  /** Keys of values that a source has and the owner took away. */
  hidden?: string[];
  /** The name the owner gave them. */
  name?: string;
  /** While others are joined into them. */
  joined?: Joined;
  /** How the first version kept what each of the others had added (`ContactBook.renew`). */
  absorbed?: Record<string, { memo?: string; tags?: string[]; favorite?: boolean; hidden?: string[]; next?: NextColumns }>;
}

/**
 * A card of several people. Each of them keeps what is theirs in a row of their own, and what is decided about the card is kept with
 * everybody it concerns: so any of them can be taken out again, in any order.
 */
export interface Joined {
  /** Who was joined into this person, in the order in which they came. */
  people: string[];
  /** What they are called together. */
  name?: string;
  /** Values left out when the people of `of` were joined. They are back as soon as one of these goes. */
  left?: { keys: string[]; of: string[] }[];
  /** What was written about this person alone. */
  base: Alone;
  /** Whose day to get in touch the card has, when it is not this person's. */
  day?: string;
}

/** Who was joined into somebody, in the order in which they came. */
export function joinedInto({ own }: Pick<Contact, 'own'>): string[] {
  const { joined, absorbed = {} } = JSON.parse(own || '{}') as ContactOwn;
  return joined?.people ?? Object.keys(absorbed);
}

/** What the owner wrote about one person alone. */
export interface Alone { memo: string; tags: string[]; favorite: boolean; photo: string | null; next: NextColumns; google: string }

/**
 * What a card is called and what is taken away on it. Of several people also what is decided about each, and whose name it is.
 * `strange`: values in its entries at Google that AWB wrote there about somebody who is not on the card any more; of a name, which
 * one stood there before. They are in `hidden` as well.
 */
export interface Card { name?: string; hidden?: string[]; of?: Map<string, ContactOwn>; namesakes?: string[]; strange?: Map<string, string> }

/** AWB wrote a value into an entry at Google, and about whom it is: `home`, one of those on the same card. `was`: the name that stood there before. */
export interface WrittenFor { home: string; was?: string }
export const writtenFor = ({ written_for }: Pick<ContactRecord, 'written_for'>): Record<string, WrittenFor> => JSON.parse(written_for || '{}');

/** `kept`: the source does not have it any more, and the owner keeps it. */
export interface SourceRecord { source: ContactSource; data: PersonData; kept?: boolean }
type Origin = Pick<SourceRecord, 'source' | 'kept'>;
/** Typed here by the owner. What a source once said and the owner kept is no word of their own. */
export const isTyped = ({ source, kept }: Origin): boolean => source === 'manual' && !kept;
/** Typed here, or read from a business card here. */
export const isByAwb = (record: Origin): boolean => isTyped(record) || record.source === 'card';

const bySource = (records: SourceRecord[], order: ContactSource[][]): SourceRecord[] => {
  // What a source once said counts after everything that is said now.
  const rank = ({ source, kept }: SourceRecord) => kept ? order.length : order.findIndex(equals => equals.includes(source));
  return [...records].sort((a, b) => rank(a) - rank(b));
};

/** The number somebody wants first. */
const PHONE_ORDER: PhoneType[] = ['mobile', 'work', 'main', 'home', 'other', 'work_fax', 'home_fax', 'pager'];

const textKey = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
export const valueKey = {
  name: (value: string) => `name:${nameKey(value)}`,
  nickname: (value: string) => `nickname:${nameKey(value)}`,
  phone: (value: string) => `phone:${phoneKey(value)}`,
  email: (value: string) => `email:${value.trim().toLowerCase()}`,
  address: (value: string) => `address:${digest(textKey(value)).slice(0, 24)}`,
  url: (value: string) => `url:${value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '')}`,
  job: (job: { company?: string; department?: string; title?: string }) =>
    `job:${companyKey(job.company ?? '')}|${job.company ? '' : textKey(`${job.department ?? ''}${job.title ?? ''}`)}`,
  birthday: (value: string) => `birthday:${value}`,
  /** A department or title of one company: the owner can take it away and keep the company. */
  jobPart: (company: string, value: string) => `job-part:${companyKey(company)}|${textKey(value)}`,
};

/**
 * Joins what the sources say. Every source is asked in order, so the first one decides how a value is written. `records` come
 * with the oldest first; a job is the newest entry's, for people change theirs.
 */
export function buildView(records: SourceRecord[], own: Pick<ContactOwn, 'hidden' | 'name'> = {}): ContactView {
  const hidden = new Set(own.hidden ?? []);
  const ordered = bySource(records, SOURCES.map(source => [source]));
  const collect = <T extends object>(pick: (data: PersonData) => T[], keyOf: (item: T) => string, join?: (found: T & Sourced, item: T) => void, from = ordered): (T & Sourced)[] => {
    const found = new Map<string, T & Sourced>();
    for (const { source, data } of from) for (const item of pick(data)) {
      const key = keyOf(item);
      const known = found.get(key);
      if (!known) found.set(key, { ...item, key, sources: [source] });
      else {
        if (!known.sources.includes(source)) known.sources.push(source);
        join?.(known, item);
      }
    }
    return [...found.values()].filter(item => !hidden.has(item.key));
  };
  const text = (pick: (data: PersonData) => string | undefined, keyOf: (value: string) => string): ViewText[] =>
    collect(data => { const value = pick(data); return value ? [{ value }] : []; }, item => keyOf(item.value));
  // "Mobile" from one source says more than "other" from the one before it. What the owner chose stands.
  const typed = (found: { type: string; label?: string; sources: ContactSource[] }, item: { type: string; label?: string }) => {
    if (found.sources[0] !== 'manual' && found.type === 'other' && !found.label && (item.type !== 'other' || item.label)) Object.assign(found, { type: item.type, ...(item.label ? { label: item.label } : {}) });
  };
  const places = (pick: (data: PersonData) => PersonPlace[] | undefined, keyOf: (value: string) => string): ViewPlace[] =>
    collect<PersonPlace>(data => (pick(data) ?? []).map(item => ({ ...item })), item => keyOf(item.value), typed);

  const names = text(data => data.name, valueKey.name);
  return {
    name: own.name || names[0]?.value || '',
    names,
    nicknames: text(data => data.nickname, valueKey.nickname),
    reading: ordered.find(record => record.data.reading)?.data.reading ?? '',
    phones: collect<PersonPhone>(data => (data.phones ?? []).map(phone => ({
      ...phone, value: formatPhone(phone.value), type: phone.type === 'other' && !phone.label && phoneClass(phoneKey(phone.value)) === 'mobile' ? 'mobile' : phone.type,
    })), phone => valueKey.phone(phone.value), typed).sort((a, b) => PHONE_ORDER.indexOf(a.type) - PHONE_ORDER.indexOf(b.type)),
    emails: places(data => data.emails, valueKey.email),
    jobs: collect<Required<PersonJob>>(data => (data.jobs ?? []).map(({ company = '', department = '', title = '' }) => {
      const shown = (value: string) => value && !hidden.has(valueKey.jobPart(company, value)) ? value : '';
      return { company, department: shown(department), title: shown(title) };
    }).filter(job => job.company || job.department || job.title), valueKey.job, (found, job) => {
      found.department ||= job.department;
      found.title ||= job.title;
    }, bySource([...records].reverse(), JOB_SOURCES)),
    addresses: places(data => data.addresses, valueKey.address),
    urls: places(data => data.urls, valueKey.url),
    birthday: text(data => data.birthday, valueKey.birthday)[0] ?? null,
    extras: collect(data => data.extras ?? [], item => `extra:${digest(`${textKey(item.label)}|${textKey(item.value)}`).slice(0, 24)}`),
    notes: text(data => data.note, value => `note:${digest(textKey(value)).slice(0, 24)}`),
    groups: collect(data => (data.groups ?? []).map(value => ({ value })), item => `group:${item.value.toLowerCase()}`),
  };
}

/** The keys of all that somebody says, before anything of it is hidden. */
export const keysSaid = (records: { source: ContactSource; data: string }[]): Set<string> => new Set(records.flatMap(({ source, data }) => [...keysOf(buildView([{ source, data: JSON.parse(data) }]))]));

/** The keys of everything a view shows; of a job also those of its department and title. */
export const keysOf = (view: ContactView): Set<string> => new Set([
  ...[view.names, view.nicknames, view.phones, view.emails, view.jobs, view.addresses, view.urls, view.extras, view.notes, view.groups, view.birthday ? [view.birthday] : []].flatMap((list: Sourced[]) => list.map(item => item.key)),
  ...view.jobs.flatMap(job => [job.department, job.title].filter(Boolean).map(part => valueKey.jobPart(job.company, part))),
]);

/** The columns a list reads and searches, computed from the view. */
export function listColumns(view: ContactView) {
  const job = view.jobs[0];
  const phone = view.phones.find(item => item.type === 'mobile') ?? view.phones.find(item => !/fax|pager/.test(item.type)) ?? view.phones[0];
  const name = view.name || view.nicknames[0]?.value || job?.company || phone?.value || view.emails[0]?.value || '';
  const names = [...view.names.map(item => item.value), view.name, ...view.nicknames.map(item => item.value), view.reading].map(searchForm);
  const words = [
    ...view.jobs.flatMap(item => [item.company, item.department, item.title]).map(searchForm), ...view.emails.map(item => item.value.toLowerCase()),
    ...view.addresses.map(item => searchForm(item.value)), ...view.groups.map(item => searchForm(item.value)),
  ];
  const numbers = view.phones.flatMap(item => [phoneKey(item.value), item.value.replace(/\D/g, '')]);
  return {
    name, company: job?.company ?? '', title: job?.title ?? '', phone: phone?.value ?? '', email: view.emails[0]?.value ?? '',
    company_key: job?.company ? companyKey(job.company) : '', group_key: groupOf(name), sort_key: sortKey(name),
    search_text: [names, words, numbers].map(part => [...new Set(part.filter(Boolean))].join('\n')).join('\n\n'),
  };
}
