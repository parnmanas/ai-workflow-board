import { HttpException } from '@nestjs/common';
import { z } from 'zod';
import type { ContactRepeat } from '../../entities/Contact';
import type { ContactLogKind } from '../../entities/ContactLog';
import type { ContactSource } from '../../entities/ContactRecord';
import { isDay, REPEATS } from './contact-days';

export const PHONE_TYPES = ['mobile', 'work', 'home', 'main', 'work_fax', 'home_fax', 'pager', 'other'] as const;
export const PLACE_TYPES = ['home', 'work', 'other'] as const;
export type PhoneType = typeof PHONE_TYPES[number];
export type PlaceType = typeof PLACE_TYPES[number];

/** Whose word counts when sources disagree. The owner's own entry comes first; a business card knows a job best, and of two cards the newer one. */
export const SOURCES: ContactSource[] = ['manual', 'google', 'phone', 'card', 'remember', 'file'];
export const JOB_SOURCES: ContactSource[][] = [['manual'], ['card', 'remember'], ['google'], ['phone'], ['file']];

export interface PersonPhone { value: string; type: PhoneType; label?: string }
export interface PersonPlace { value: string; type: PlaceType; label?: string }
export interface PersonJob { company?: string; department?: string; title?: string }
/** A word of the source's own ("Anniversary", "Assistant", "WhatsApp") and what stands behind it. */
export interface PersonExtra { label: string; value: string }

/** One person in the words of one source. */
export interface PersonData {
  name?: string;
  nickname?: string;
  /** How the name is read: kana, or the phonetic fields of a phone. */
  reading?: string;
  phones?: PersonPhone[];
  emails?: PersonPlace[];
  jobs?: PersonJob[];
  addresses?: PersonPlace[];
  urls?: PersonPlace[];
  /** `1990-01-02`, or `--01-02` without a year; `lunar 1990-08-15` and `lunar-leap 1990-05-12` by the moon (contact-days.ts). */
  birthday?: string;
  /** Other days, messengers, relations and fields the source's owner made up. */
  extras?: PersonExtra[];
  /** The source's own note; the memo written in AWB is not here. */
  note?: string;
  /** Labels or groups of the source. */
  groups?: string[];
}

const LIMITS = { name: 200, value: 500, note: 20_000, items: 50 } as const;
/** Text in one line and without control characters, which PostgreSQL does not take. */
export const cleanLine = (text: unknown, max: number = LIMITS.value) => String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
export const cleanNote = (text: unknown) => String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, LIMITS.note);
const block = (text: unknown) => String(text ?? '').split(/\r\n?|\n/).map(part => cleanLine(part)).filter(Boolean).join('\n').slice(0, LIMITS.value);

/** Words for a birthday by the moon, as people write them beside the day: 음력 8월 15일, 1990-08-15(음), lunar 08-15. */
const MOON = /lunar(?:[\s-]*leap)?|음력|\(음\)|^음(?=[\s\d])|(?<=\d)\s*음$|旧暦|舊曆|陰暦|陰曆|阴历|农历|農曆/i;
const LEAP = /leap|윤달?|閏月?|闰月?/i;
const CALENDAR_WORDS = new RegExp(`${MOON.source}|${LEAP.source}|solar|양력|\\(양\\)|新暦|陽暦|阳历|公历|國曆`, 'gi');

/** A birthday in the form AWB keeps it in (contact-days.ts); empty for anything that is no day of a year. */
export function cleanBirthday(value: unknown): string {
  const written = cleanLine(value, 60).normalize('NFKC');
  const moon = MOON.test(written);
  const text = written.replace(CALENDAR_WORDS, ' ').replace(/[()・\s]+/g, ' ').trim();
  const match = /^(?:(\d{4})|--?)[-./]?(\d{1,2})[-./]?(\d{1,2})(?:$|[T ])/.exec(text) ?? /^(?:(\d{4})\s*[.년年]\s*)?(\d{1,2})\s*[.월月]\s*(\d{1,2})\s*[.일日]?$/.exec(text);
  if (!match) return '';
  const [year, month, day] = [match[1] ? Number(match[1]) : 0, Number(match[2]), Number(match[3])];
  // Apple writes 1604 for a birthday whose year nobody knows.
  const known = year > 1604 ? year : 0;
  const date = new Date(Date.UTC(known || 2000, month - 1, day));
  if (moon ? month < 1 || month > 12 || day < 1 || day > 30 : date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
  const two = (number: number) => String(number).padStart(2, '0');
  return `${moon ? LEAP.test(written) ? 'lunar-leap ' : 'lunar ' : ''}${known ? String(known).padStart(4, '0') : '-'}-${two(month)}-${two(day)}`;
}

/** What a source sent, in bounds and without empty or doubled values. The order of a source is kept: its first number is its main one. */
export function cleanPerson(input: PersonData): PersonData {
  const list = <T>(items: T[] | undefined, one: (item: T) => T | null, same: (item: T) => string): T[] => {
    const seen = new Set<string>();
    return (Array.isArray(items) ? items : []).map(item => item && typeof item === 'object' ? one(item) : null).filter((item): item is T => {
      if (!item || seen.has(same(item))) return false;
      seen.add(same(item));
      return true;
    }).slice(0, LIMITS.items);
  };
  const type = <T extends string>(value: unknown, known: readonly T[]): T => known.includes(value as T) ? value as T : 'other' as T;
  const withKind = (value: string, { type, label = '' }: { type: string; label?: string }) => `${value}\n${type}\n${label}`;
  const place = (multiline: boolean) => (item: PersonPlace): PersonPlace | null => {
    const value = multiline ? block(item.value) : cleanLine(item.value);
    const label = cleanLine(item.label, 60);
    return value ? { value, type: type(item.type, PLACE_TYPES), ...(label ? { label } : {}) } : null;
  };
  const job = (item: PersonJob): PersonJob | null => {
    const kept = Object.fromEntries((['company', 'department', 'title'] as const).map(field => [field, cleanLine(item[field], LIMITS.name)]).filter(([, value]) => value));
    return Object.keys(kept).length ? kept : null;
  };
  const groups = [...new Set((Array.isArray(input.groups) ? input.groups : []).map(group => cleanLine(group, 60)).filter(Boolean))].slice(0, LIMITS.items);
  const person: PersonData = {
    name: cleanLine(input.name, LIMITS.name),
    nickname: cleanLine(input.nickname, LIMITS.name),
    reading: cleanLine(input.reading, LIMITS.name),
    phones: list(input.phones, item => {
      const value = cleanLine(item.value, 60);
      const label = cleanLine(item.label, 60);
      return /\d/.test(value) ? { value, type: type(item.type, PHONE_TYPES), ...(label ? { label } : {}) } : null;
    }, item => withKind(item.value, item)),
    emails: list(input.emails, item => { const found = place(false)(item); return found && /^[^\s@]+@[^\s@]+$/.test(found.value) ? found : null; }, item => withKind(item.value.toLowerCase(), item)),
    jobs: list(input.jobs, job, item => JSON.stringify(item)),
    addresses: list(input.addresses, place(true), item => withKind(item.value, item)),
    urls: list(input.urls, place(false), item => withKind(item.value, item)),
    birthday: cleanBirthday(input.birthday),
    extras: list(input.extras, item => ({ label: cleanLine(item.label, 60), value: block(item.value) }), item => `${item.label}\n${item.value}`).filter(item => item.value),
    note: cleanNote(input.note),
    groups,
  };
  return Object.fromEntries(Object.entries(person).filter(([, value]) => Array.isArray(value) ? value.length : value)) as PersonData;
}

/** Nothing to show and nothing to find it by. */
export const isEmptyPerson = (person: PersonData): boolean => !person.name && !person.phones && !person.emails && !person.jobs && !person.nickname;

// ── What the owner writes about being in touch ──

export const LOG_KINDS = ['meet', 'call', 'text', 'mail', 'other', 'contact'] as const satisfies readonly ContactLogKind[];
export const MAX_LOG_NOTE = 500, MAX_REASON = 200;
/** A meeting or call as it is written down. */
export interface PersonLog { kind: ContactLogKind; day: string; note: string }
/** When to get in touch again. `from` is the day the repeating counts from. */
export interface PersonNext { on: string; reason: string; repeat: ContactRepeat; from: string }

/** Both as they come back from a backup: whatever does not fit is left out. */
export const cleanLog = ({ kind, day, note }: { kind: string; day: string; note: string }): PersonLog | null =>
  isDay(day) ? { kind: LOG_KINDS.find(known => known === kind) ?? 'other', day, note: cleanNote(note).slice(0, MAX_LOG_NOTE) } : null;
export const cleanNext = ({ on, reason, repeat, from }: { on: string; reason: string; repeat: string; from: string }): PersonNext | null =>
  isDay(on) ? { on, reason: cleanLine(reason, MAX_REASON), repeat: REPEATS.find(known => known === repeat) ?? '', from: isDay(from) ? from : on } : null;

/** Parses what the browser or an agent sent; the answer to a wrong shape never repeats it. */
export function contactInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HttpException('contact_input', 400);
  return parsed.data;
}
