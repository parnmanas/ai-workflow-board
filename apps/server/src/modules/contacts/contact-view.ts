import type { Contact } from '../../entities/Contact';
import type { ContactSource } from '../../entities/ContactRecord';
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

/** What the owner decided about the sources' values. */
export interface ContactOwn {
  /** Keys of values that a source has and the owner took away. */
  hidden?: string[];
  /** The name chosen when two people were joined. */
  name?: string;
  /** What each person joined into this one added, and what was left out then, so that it can be taken apart again. `next`: whose day to get in touch was the sooner one, with the day it took the place of. */
  absorbed?: Record<string, { memo?: string; tags?: string[]; favorite?: boolean; hidden?: string[]; next?: NextColumns }>;
}

export interface SourceRecord { source: ContactSource; data: PersonData }

const bySource = <T extends { source: ContactSource }>(records: T[], order: ContactSource[][]): T[] => {
  const rank = ({ source }: T) => order.findIndex(equals => equals.includes(source));
  return [...records].sort((a, b) => rank(a) - rank(b));
};

/** The number somebody wants first. */
const PHONE_ORDER: PhoneType[] = ['mobile', 'work', 'main', 'home', 'other', 'work_fax', 'home_fax', 'pager'];

const textKey = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
export const valueKey = {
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
export function buildView(records: SourceRecord[], own: ContactOwn = {}): ContactView {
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

  const names = text(data => data.name, value => `name:${nameKey(value)}`);
  return {
    name: own.name || names[0]?.value || '',
    names,
    nicknames: text(data => data.nickname, value => `nickname:${nameKey(value)}`),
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
