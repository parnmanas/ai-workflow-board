import type { AnnouncementLanguage } from '../voice/announcement-text';

/** The notice of the day (docs/contacts.md). It can end up on a locked screen: it has names in it and nothing else. */
export interface NoticeOfDay {
  birthdays: string[];
  /** Whom the owner wanted to get in touch with. */
  dates: string[];
  /** Birthdays that come in so many days. */
  ahead: { days: number; names: string[] };
}

const MAX_NAMES = 3, MAX_NAME = 40;
/** A phone keeps somebody it has no name for under their number. */
const isNumber = (name: string) => /^[+(]?\d[\d\s().-]*$/.test(name.normalize('NFKC'));

function named(names: string[], lang: AnnouncementLanguage): string {
  const known = names.filter(name => name && !isNumber(name)).map(name => name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}…` : name);
  const shown = known.slice(0, MAX_NAMES);
  const more = names.length - shown.length;
  if (lang === 'ko') return [shown.join(', '), more ? shown.length ? `외 ${more}명` : `이름 없는 ${more}명` : ''].filter(Boolean).join(' ');
  const rest = more ? [shown.length ? `${more} more` : more === 1 ? 'somebody without a name' : `${more} people without a name`] : [];
  const all = [...shown, ...rest];
  return all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}` : all[0];
}

/** One or two sentences, or nothing when it is a day like any other. */
export function noticeText({ birthdays, dates, ahead }: NoticeOfDay, lang: AnnouncementLanguage): string {
  const of = (names: string[]) => named(names, lang);
  const sentences: string[] = [];
  if (lang === 'ko') {
    const today = [birthdays.length ? `${of(birthdays)}의 생일이` : '', dates.length ? `${of(dates)}에게 연락하기로 한 날이` : ''].filter(Boolean);
    if (today.length) sentences.push(`오늘은 ${today.join('고, ')}에요.`);
    if (ahead.names.length) sentences.push(`${ahead.days === 1 ? '내일은' : ahead.days === 7 ? '일주일 뒤는' : `${ahead.days}일 뒤는`} ${of(ahead.names)}의 생일이에요.`);
  } else {
    if (birthdays.length) sentences.push(`Today is the birthday of ${of(birthdays)}.`);
    if (dates.length) sentences.push(`You wanted to get in touch with ${of(dates)} today.`);
    if (ahead.names.length) sentences.push(`${ahead.days === 1 ? 'Tomorrow' : `In ${ahead.days} days`} it is the birthday of ${of(ahead.names)}.`);
  }
  return sentences.join(' ');
}
