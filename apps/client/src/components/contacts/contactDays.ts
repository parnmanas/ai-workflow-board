import { getLocaleTag, t } from '../../i18n/core';
import { localDay } from '../../inventory/logic';
import { callResultText } from '../../voice/phoneText';
import type { DueItem, HistoryItem, LogKind, NextContact, Repeat } from './contactsApi';

/** Days as the server writes them: `2027-01-02`, without a time and a zone. */
const DAY_MS = 86_400_000;
const msOf = (day: string): number => Date.parse(`${day}T00:00:00Z`);
export const addDays = (day: string, days: number): string => new Date(msOf(day) + days * DAY_MS).toISOString().slice(0, 10);
/** The same day a month later, or the last one of that month. */
export function nextMonth(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(date, last))).toISOString().slice(0, 10);
}

/** "Dec 28", and with the year when that is not clear. `weekday` is for days to come. */
export function dayText(day: string, { weekday = false, today = localDay() } = {}): string {
  const near = Math.abs(msOf(day) - msOf(today)) < 300 * DAY_MS;
  return new Intl.DateTimeFormat(getLocaleTag(), { ...(near ? { month: 'short', day: 'numeric', ...(weekday ? { weekday: 'short' } : {}) } : { dateStyle: 'medium' }), timeZone: 'UTC' }).format(msOf(day));
}

/** "today", "3 weeks ago", "in 5 days". */
export function awayText(day: string, today = localDay()): string {
  const days = Math.round((msOf(day) - msOf(today)) / DAY_MS), far = Math.abs(days);
  const words = (number: number, unit: Intl.RelativeTimeFormatUnit, numeric: 'auto' | 'always' = 'always') => new Intl.RelativeTimeFormat(getLocaleTag(), { numeric }).format(Math.trunc(number), unit);
  return far < 14 ? words(days, 'day', 'auto') : far < 61 ? words(days / 7, 'week') : far < 366 ? words(days / 30.5, 'month') : words(days / 365.25, 'year');
}

export function logKindName(kind: LogKind): string {
  switch (kind) {
    case 'meet': return t('Met in person');
    case 'call': return t('Phone call');
    case 'text': return t('Text message');
    case 'mail': return t('Mail');
    case 'contact': return t('In touch');
    default: return t('Other');
  }
}
export function repeatName(repeat: Repeat): string {
  switch (repeat) {
    case 'month': return t('Every month');
    case 'quarter': return t('Every three months');
    case 'half': return t('Every half year');
    case 'year': return t('Every year');
    default: return t('Only once');
  }
}

/** What a line of the history says behind its day: what it was, and what about. */
export function historyText({ from, kind, way, text, call, phone }: HistoryItem): { what: string; about: string } {
  if (phone) return phoneText(kind, phone);
  if (from === 'mail') return { what: way === 'in' ? t('Mail received') : t('Mail sent'), about: text || t('(no subject)') };
  if (from === 'ai') return { what: t('Call by the AI'), about: [call && callResultText(call), text].filter(Boolean).join(' · ') };
  return { what: logKindName(kind), about: text };
}

/** A day on the owner's phone: "3 phone calls · 12 min, 1 not answered", "2 text messages". */
function phoneText(kind: LogKind, { count, seconds, missed }: NonNullable<HistoryItem['phone']>): { what: string; about: string } {
  if (kind === 'text') return { what: count === 1 ? t('Text message') : t('{n} text messages', { n: count }), about: '' };
  const talked = count - missed, length = seconds < 60 ? t('{n} sec', { n: seconds }) : t('{n} min', { n: Math.round(seconds / 60) });
  if (!talked) return { what: missed === 1 ? t('Call without an answer') : t('{n} calls without an answer', { n: missed }), about: '' };
  return { what: talked === 1 ? t('Phone call') : t('{n} phone calls', { n: talked }), about: [length, missed > 0 && t('{n} not answered', { n: missed })].filter(Boolean).join(' · ') };
}

/** "Sat, Jan 9 · Estimate · Every month" */
export const nextText = ({ on, reason, repeat }: NextContact, today?: string): string => [dayText(on, { weekday: true, today }), reason, repeat && repeatName(repeat)].filter(Boolean).join(' · ');
/** "Birthday · tomorrow", "Day to get in touch · 3 days ago · Estimate" */
export const dueText = ({ what, on, reason }: DueItem, today?: string): string => [what === 'birthday' ? t('Birthday') : t('Day to get in touch'), awayText(on, today), reason].filter(Boolean).join(' · ');
