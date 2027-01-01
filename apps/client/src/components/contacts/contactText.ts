import { getLocaleTag, t } from '../../i18n/core';
import type { ColumnField, Contact, ContactSource, PhoneType, PlaceType, SourceEntry } from './contactsApi';

/** Where a value comes from, as short as its badge. */
export function sourceName(source: ContactSource): string {
  switch (source) {
    case 'google': return t('Google');
    case 'phone': return t('Phone');
    case 'remember': return t('Remember');
    case 'card': return t('Business card');
    case 'file': return t('File');
    default: return 'AWB';
  }
}

export function phoneTypeName(type: PhoneType): string {
  switch (type) {
    case 'mobile': return t('Mobile');
    case 'work': return t('Work phone');
    case 'home': return t('Home phone');
    case 'main': return t('Main number');
    case 'work_fax': return t('Work fax');
    case 'home_fax': return t('Home fax');
    case 'pager': return t('Pager');
    default: return t('Phone number');
  }
}

export type PlaceKind = 'email' | 'address' | 'url';
export function placeTypeName(kind: PlaceKind, type: PlaceType): string {
  if (kind === 'email') return type === 'work' ? t('Work mail') : type === 'home' ? t('Private mail') : t('Mail address');
  if (kind === 'address') return type === 'work' ? t('Work address') : type === 'home' ? t('Home address') : t('Address');
  return t('Website');
}

/** Words the file readers write for what has no field of its own; every other label is the source's own word. */
export function extraName(label: string): string {
  switch (label) {
    case 'Anniversary': return t('Anniversary');
    case 'Birthday': return t('Birthday');
    case 'Date': return t('Date');
    case 'Related': return t('Related person');
    // The relations Android and Apple know, in their words.
    case 'Assistant': return t('Assistant');
    case 'Spouse': return t('Spouse');
    case 'Partner': return t('Partner');
    case 'Domestic partner': return t('Domestic partner');
    case 'Mother': return t('Mother');
    case 'Father': return t('Father');
    case 'Parent': return t('Parent');
    case 'Brother': return t('Brother');
    case 'Sister': return t('Sister');
    case 'Child': return t('Child');
    case 'Friend': return t('Friend');
    case 'Relative': return t('Relative');
    case 'Manager': return t('Manager');
    case 'Referred by': return t('Referred by');
    case 'IM': return t('Messenger');
    case '': return t('Other');
    default: return label;
  }
}

export function columnFieldName(field: ColumnField): string {
  switch (field) {
    case 'name': return t('Full name');
    case 'family': return t('Family name');
    case 'given': return t('Given name');
    case 'nickname': return t('Nickname');
    case 'company': return t('Company');
    case 'department': return t('Department');
    case 'title': return t('Job title');
    case 'mobile': return t('Mobile');
    case 'work_phone': return t('Work phone');
    case 'home_phone': return t('Home phone');
    case 'main_phone': return t('Main number');
    case 'fax': return t('Fax');
    case 'phone': return t('Phone number');
    case 'email': return t('Mail address');
    case 'address': return t('Address');
    case 'birthday': return t('Birthday');
    case 'url': return t('Website');
    case 'note': return t('Memo');
    case 'group': return t('Group');
    case 'extra': return t('Other');
    default: return t('Do not import');
  }
}

/** "Garam · Sales · Manager" from what is known of a job. */
export const jobLine = (job: { company?: string; department?: string; title?: string } | undefined): string => [job?.company, job?.department, job?.title].filter(Boolean).join(' · ');

/** `1990-01-02`, `--01-02` when nobody knows the year, and `lunar 1990-08-15` by the moon, as the reader's language writes a day. */
export function birthdayText(value: string): string {
  const [, calendar, year, month, day] = /^(?:(lunar(?:-leap)?) )?(\d{4}|-)-(\d\d)-(\d\d)$/.exec(value) ?? [];
  if (!month) return value;
  const known = year !== '-';
  // A month of the moon may have a day that this month of the sun has not.
  const text = new Intl.DateTimeFormat(getLocaleTag(), { ...(known ? { year: 'numeric' } : {}), month: 'long', day: 'numeric', timeZone: 'UTC' })
    .formatToParts(Date.UTC(known ? Number(year) : 2000, Number(month) - 1, 1)).map(part => part.type === 'day' ? String(Number(day)) : part.value).join('');
  return calendar === 'lunar' ? t('{day} (lunar)', { day: text }) : calendar ? t('{day} (lunar, leap month)', { day: text }) : text;
}

/** "10 minutes ago", and a day when it is longer ago than a week. */
export function timeAgo(iso: string, now = Date.now()): string {
  const minutes = Math.round((Date.parse(iso) - now) / 60_000);
  const words = new Intl.RelativeTimeFormat(getLocaleTag(), { numeric: 'auto' });
  if (minutes > -1) return t('just now');
  if (minutes > -60) return words.format(minutes, 'minute');
  if (minutes > -24 * 60) return words.format(Math.round(minutes / 60), 'hour');
  if (minutes > -7 * 24 * 60) return words.format(Math.round(minutes / 1440), 'day');
  return new Date(iso).toLocaleDateString(getLocaleTag(), { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Extensions are dialled after a pause; the rest of the writing ("02-000-0000~3") is no part of the number. */
export function dialNumber(value: string): string {
  const [, main, extension = ''] = /^(.*?)(?:\s*(?:\(?\s*(?:내선|교환|ext\.?|x)\s*[:.]?\s*|[,;]\s*)(\d+)\)?.*|\s*[#~].*)?$/i.exec(value.normalize('NFKC')) ?? [];
  const digits = (main ?? value).replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '');
  return digits && extension ? `${digits},${extension}` : digits;
}
export const callLink = (phone: string): string => `tel:${dialNumber(phone)}`;
export const textLink = (phone: string): string => `sms:${dialNumber(phone).split(',')[0]}`;
export const mailLink = (address: string): string => `mailto:${encodeURIComponent(address).replace(/%40/g, '@')}`;
/** A website as a link; null for what is none or would run something. */
export function webLink(value: string): string | null {
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch { return null; }
}

/** The letter in place of a picture; empty when the name is only a number. */
export const initialOf = (name: string): string => (/^[^\p{L}\d+]*(\p{L})/u.exec(name)?.[1] ?? '').toUpperCase();
/** One of seven colours, always the same for a name. */
export const toneOf = (name: string): number => [...name].reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)!) % 9973, 7) % 7 + 1;

/** "From Google, phone and Remember", with each source once. */
export function sourceList(records: readonly Pick<SourceEntry, 'source'>[]): string {
  const names = [...new Set(records.map(record => sourceName(record.source)))];
  return new Intl.ListFormat(getLocaleTag(), { type: 'conjunction' }).format(names);
}

/** Numbers somebody answers. */
export const spokenPhones = ({ view }: Pick<Contact, 'view'>) => view.phones.filter(phone => !/fax|pager/.test(phone.type));
/** A number as AWB's own phone line dials it and keeps it: without an extension, and with the country in front. */
export const callNumber = (phone: string): string => dialNumber(phone).split(',')[0].replace(/^0(?=\d{8,11}$)/, '+82');

/** The number a tap on "Call" dials and the one a message goes to. */
export function mainNumbers({ view }: Pick<Contact, 'view'>): { call: string; text: string; mail: string } {
  const spoken = spokenPhones({ view });
  return {
    call: (spoken.find(phone => phone.type === 'mobile') ?? spoken[0])?.value ?? '',
    text: spoken.find(phone => phone.type === 'mobile' || /^(?:\+|01)/.test(phone.value))?.value ?? '',
    mail: view.emails[0]?.value ?? '',
  };
}
