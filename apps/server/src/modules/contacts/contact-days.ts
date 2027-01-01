import type { Contact, ContactRepeat } from '../../entities/Contact';
import type { ContactSettings } from '../../entities/ContactSettings';

/**
 * Days on which to think of somebody (docs/contacts.md): birthdays by the sun and by the moon, and days that come again.
 * A day is the text `2027-01-02`, without a time and a zone: such texts compare and sort like the days they name.
 */

const DAY_MS = 86_400_000;
const msOf = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const textOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export const isDay = (text: string): boolean => /^[12]\d{3}-\d\d-\d\d$/.test(text) && !Number.isNaN(msOf(text)) && textOf(msOf(text)) === text;
export const addDays = (day: string, days: number): string => textOf(msOf(day) + days * DAY_MS);
export const daysBetween = (from: string, to: string): number => Math.round((msOf(to) - msOf(from)) / DAY_MS);

const CLOCKS = new Map<string, Intl.DateTimeFormat>();
/** What a calendar and a clock show in a time zone: `2027-01-02` and `09:05`. */
export function nowIn(zone: string, at: Date | string = new Date()): { day: string; time: string } {
  let clock = CLOCKS.get(zone);
  if (!clock) CLOCKS.set(zone, clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }));
  const { year, month, day, hour, minute } = Object.fromEntries(clock.formatToParts(new Date(at)).map(({ type, value }) => [type, value]));
  return { day: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}
export function isZone(zone: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; }
}

// ── Days that come again ──

const MONTHS: Record<Exclude<ContactRepeat, ''>, number> = { month: 1, quarter: 3, half: 6, year: 12 };
export const REPEATS = ['', 'month', 'quarter', 'half', 'year'] as const satisfies readonly ContactRepeat[];

/** A day of a month that may not have it: then the month's last one. */
function dayIn(year: number, month: number, date: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return textOf(Date.UTC(year, month - 1, Math.min(date, last)));
}

/** The first turn after a day. Every one is counted from the beginning, so the 31st stays the 31st after a February. */
export function nextTurn(from: string, repeat: Exclude<ContactRepeat, ''>, after: string): string {
  const [year, month, date] = from.split('-').map(Number);
  for (let turn = 1; ; turn++) {
    const months = month - 1 + turn * MONTHS[repeat];
    const day = dayIn(year + Math.floor(months / 12), months % 12 + 1, date);
    if (day > after) return day;
  }
}

// ── Birthdays ──

/** `solar`, or a month of the moon; `lunar-leap` is the second of two months with one number. */
export type BirthdayCalendar = 'solar' | 'lunar' | 'lunar-leap';
export interface BirthdayParts { calendar: BirthdayCalendar; year: number | null; month: number; day: number }

/** How a birthday is written everywhere in AWB: `1990-01-02`, `--01-02` without the year, `lunar 1990-08-15`, `lunar-leap --05-12`. */
export function birthdayParts(value: string): BirthdayParts | null {
  const [, calendar = 'solar', year, month, day] = /^(?:(lunar(?:-leap)?) )?(\d{4}|-)-(\d\d)-(\d\d)$/.exec(value) ?? [];
  return month ? { calendar: calendar as BirthdayCalendar, year: year === '-' ? null : Number(year), month: Number(month), day: Number(day) } : null;
}

const MOON = new Intl.DateTimeFormat('en-u-ca-dangi', { timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric' });
const moonOf = (ms: number): { month: string; day: number } => {
  const parts = MOON.formatToParts(ms);
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  return { month: part('month'), day: Number(part('day')) };
};
interface MoonMonth { /** `6`, and `6bis` for the leap month after it. */ name: string; start: number; days: number }
const YEARS = new Map<number, MoonMonth[]>();

/** The months of a year of the Korean moon calendar, which is a day apart from the Chinese one now and then (New Year of 2028). */
function moonYear(year: number): MoonMonth[] {
  const known = YEARS.get(year);
  if (known) return known;
  // The year begins with the month that February 22 is in, or with the one before it.
  let start = Date.UTC(year, 1, 22);
  const toFirst = () => { start -= (moonOf(start).day - 1) * DAY_MS; };
  toFirst();
  while (moonOf(start).month !== '1') { start -= DAY_MS; toFirst(); }
  const months: MoonMonth[] = [];
  for (let name = '1'; name !== '1' || !months.length; name = moonOf(start).month) {
    const days = moonOf(start + 29 * DAY_MS).day === 30 ? 30 : 29;
    months.push({ name, start, days });
    start += days * DAY_MS;
  }
  YEARS.set(year, months);
  return months;
}

/**
 * The day a birthday falls on in a year; by the moon, in a year of the moon. What a year does not have gives way to what is
 * closest: the 30th of a short month and February 29 to the last day of the month, a leap month to the month with its number.
 */
export function birthdayIn({ calendar, month, day }: BirthdayParts, year: number): string {
  if (calendar === 'solar') return dayIn(year, month, day);
  const months = moonYear(year);
  const found = (calendar === 'lunar-leap' && months.find(({ name }) => name === `${month}bis`)) || months.find(({ name }) => name === String(month))!;
  return textOf(found.start + (Math.min(day, found.days) - 1) * DAY_MS);
}

/** The first birthday on or after a day; empty for what is no birthday. */
export function birthdayFrom(value: string, from: string): string {
  const parts = birthdayParts(value);
  if (!parts) return '';
  // A year of the moon ends in the next one of the sun.
  for (let year = Number(from.slice(0, 4)) - 1; ; year++) { const day = birthdayIn(parts, year); if (day >= from) return day; }
}

// ── Who is waiting ──

/** A birthday longer ago is not asked about any more. */
export const MISSED_DAYS = 30;

export interface PersonDays {
  next_on: string; next_reason: string; next_repeat: ContactRepeat;
  birthday: string; birthday_seen: string; favorite: boolean;
  /** When the person came to AWB: nobody was told of a birthday before that. */
  created_at: Date | string;
}
/** `date`: the owner wanted to get in touch on that day. `birthday`: it is, it was, or it is about to be. */
export interface DueItem { what: 'date' | 'birthday'; on: string; reason: string; repeat: ContactRepeat }
type Rules = Pick<ContactSettings, 'notice_zone' | 'notice_birthdays' | 'notice_ahead' | 'notice_since'>;

/** What is waiting for the owner about a person today: days that came and were not dealt with. */
export function dueOf(person: PersonDays, rules: Rules, today: string): DueItem[] {
  const due: DueItem[] = [];
  if (person.next_on && person.next_on <= today) due.push({ what: 'date', on: person.next_on, reason: person.next_reason, repeat: person.next_repeat });
  if (person.birthday && (rules.notice_birthdays === 'all' || (rules.notice_birthdays === 'favorite' && person.favorite))) {
    const on = birthdayFrom(person.birthday, addDays(today, -MISSED_DAYS));
    // The day it was last told about: the birthday itself, or so many days before.
    const told = on <= today ? on : addDays(on, -rules.notice_ahead);
    if (on && told <= today && told > person.birthday_seen && on >= rules.notice_since && on >= nowIn(rules.notice_zone, person.created_at).day) due.push({ what: 'birthday', on, reason: '', repeat: 'year' });
  }
  return due;
}

/**
 * The owner was in touch with somebody on `day`: a date that was waiting since then is done or comes again, and the birthdays
 * until then are. Tells whether anything about the person changed.
 */
export function reached(person: Contact, day: string, today: string): boolean {
  const [date, birthday] = [!!person.next_on && person.next_on <= today && person.next_on <= day, person.birthday_seen < day];
  if (date && person.next_repeat) person.next_on = nextTurn(person.next_from || person.next_on, person.next_repeat, today);
  else if (date) Object.assign(person, NO_DATE);
  if (birthday) person.birthday_seen = day;
  return date || birthday;
}

export const NO_DATE: Pick<Contact, 'next_on' | 'next_reason' | 'next_repeat' | 'next_from'> = { next_on: '', next_reason: '', next_repeat: '', next_from: '' };
