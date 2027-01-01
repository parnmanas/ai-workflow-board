/** Phone numbers of contacts (docs/contacts.md): which two writings are one number, and whose number it can be. */

/** An extension, or the end of a range ("02-000-0000~3"), is no part of the number. */
const TAIL = /\s*(?:\(?\s*(?:내선|교환|ext\.?|x)\s*[:.]?\s*\d+\s*\)?|[,;#~]+\s*\d+).*$/i;

/**
 * The same text for every writing of a number: a Korean one as it is dialled in Korea (01000001234), another one with its
 * country (+14155550100). `+82 10-0000-1234`, `010.0000.1234` and a spreadsheet's `1000001234` are one number.
 */
export function phoneKey(value: string): string {
  const text = value.normalize('NFKC').replace(/\s+/g, ' ').replace(/^ ?tel:/i, '');
  const cut = text.replace(TAIL, '');
  let digits = (/\d/.test(cut) ? cut : text).replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '');
  if (/^00[1-9]/.test(digits)) digits = `+${digits.slice(2)}`;
  if (/^82(?:1[016789]\d{7,8}|2\d{7,8}|[3-6]\d{8,9}|70\d{8})$/.test(digits)) digits = `+${digits}`;
  if (digits.startsWith('+82')) return `0${digits.slice(3).replace(/^0+/, '')}`;
  // A spreadsheet cell that held a number has lost the 0 in front.
  return /^1[016789]\d{7,8}$/.test(digits) ? `0${digits}` : digits;
}

/** The digits of an extension; empty without one. Two extensions of one number are one number, but not the same value. */
export const extensionOf = (value: string): string => (TAIL.exec(value.normalize('NFKC'))?.[0] ?? '').replace(/\D/g, '');

export type PhoneClass = 'mobile' | 'landline' | 'main' | 'foreign' | 'other';

export function phoneClass(key: string): PhoneClass {
  if (/^01[016789]\d{7,8}$/.test(key)) return 'mobile';
  // 1588-0000 and its like, and toll-free numbers: whole companies answer there.
  if (/^(?:1[568]\d{6}|080\d{6,8})$/.test(key)) return 'main';
  if (/^0\d{7,11}$/.test(key)) return 'landline';
  // Without its country, 7000000000 can as well be a 070 number of a company that a spreadsheet took the 0 from.
  return /^\+\d{8,15}$/.test(key) ? 'foreign' : 'other';
}

/** Nothing is missing: a Korean number with all its digits, or one with its country. */
export const isWholePhone = (key: string): boolean => /^(?:\+\d{8,15}|010\d{8}|01[16789]\d{7,8}|02\d{7,8}|0[3-6][1-5]\d{7,8}|070\d{8}|080\d{6,8}|050\d{8,9}|1[568]\d{6})$/.test(key);

/** One person carries this number. Landlines, main numbers and fax machines belong to a family or a company. */
export function isPersonalPhone(key: string, type: string): boolean {
  const kind = phoneClass(key);
  if (/fax|main|pager/.test(type)) return false;
  return kind === 'mobile' || (kind === 'foreign' && type !== 'work' && type !== 'home');
}

/** Korean numbers with their usual hyphens; every other number as its source writes it. */
export function formatPhone(value: string): string {
  const shown = value.normalize('NFKC').replace(/^\s*tel:/i, '').replace(/\s+/g, ' ').trim();
  if (TAIL.test(shown)) return shown;
  const key = phoneKey(value);
  const parts = (first: number) => `${key.slice(0, first)}-${key.slice(first, -4)}-${key.slice(-4)}`;
  if (/^1[568]\d{6}$/.test(key)) return `${key.slice(0, 4)}-${key.slice(4)}`;
  if (/^02\d{7,8}$/.test(key)) return parts(2);
  if (/^050\d{8,9}$/.test(key)) return parts(4);
  if (/^0\d{9,10}$/.test(key)) return parts(3);
  return shown;
}
