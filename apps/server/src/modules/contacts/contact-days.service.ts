import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import type { Contact } from '../../entities/Contact';
import { ContactSettings } from '../../entities/ContactSettings';
import { publicBaseUrl } from '../../common/public-url';
import { activityEvents } from '../../services/activity.service';
import { UserChannelDispatcherService } from '../../services/notification-providers/dispatcher.service';
import { announcementLanguage } from '../voice/announcement-text';
import { loadVoiceConfig } from '../voice/voice-config';
import type { ContactBook } from './contact-book';
import { ContactBookService } from './contact-book.service';
import { addDays, birthdayFrom, daysBetween, dueOf, isDay, isZone, NO_DATE, nowIn, REPEATS, type DueItem } from './contact-days';
import { noticeText } from './contact-notice';
import { ContactSearchService, type ContactRow, type PersonOfDays } from './contact-search.service';
import { cleanLine, contactInput, MAX_REASON } from './contact-types';

const nextInput = z.strictObject({ on: z.string().max(10), reason: z.string().max(4 * MAX_REASON).transform(text => cleanLine(text, MAX_REASON)).optional(), repeat: z.enum(REPEATS).optional() });
const noticeInput = z.strictObject({
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/), zone: z.string().max(64).refine(isZone), birthdays: z.enum(['all', 'favorite', 'none']),
  ahead: z.union([z.literal(0), z.literal(1), z.literal(3), z.literal(7)]),
}).partial();

/** A date further away is a slip of the hand. */
const MAX_AHEAD_DAYS = 3660;
/** What the window shows of the days to come. */
const SOON_DAYS = 30;
const MAX_ROWS = 500;

export type DayRow = Pick<ContactRow, 'id' | 'name' | 'company' | 'title' | 'photo'> & DueItem;

/** Whom to think of, and when (docs/contacts.md): dates the owner set, birthdays, and one notice a day about both. */
@Injectable()
export class ContactDaysService {
  private readonly logger = new Logger('Contacts');

  constructor(
    @InjectDataSource() private readonly ds: DataSource, private readonly books: ContactBookService, private readonly finder: ContactSearchService,
    @Optional() private readonly channels?: UserChannelDispatcherService,
  ) {}

  // ── Who is waiting ──

  /** What came and was not dealt with, what comes next, and how the notice is set. */
  async list(accountId: string) {
    const settings = await this.books.settings(accountId);
    const { day: today } = nowIn(settings.notice_zone);
    const due: DayRow[] = [], soon: DayRow[] = [];
    for (const person of await this.finder.days(accountId)) {
      const waiting = dueOf(person, settings, today);
      due.push(...waiting.map(item => rowOf(person, item)));
      const comes = (on: string, item: DueItem) => { if (on > today && on <= addDays(today, SOON_DAYS) && !waiting.some(other => other.what === item.what)) soon.push(rowOf(person, item)); };
      comes(person.next_on, { what: 'date', on: person.next_on, reason: person.next_reason, repeat: person.next_repeat });
      const birthday = birthdayFrom(person.birthday, addDays(today, 1));
      comes(birthday, { what: 'birthday', on: birthday, reason: '', repeat: 'year' });
    }
    const near = ({ on }: DayRow) => Math.abs(daysBetween(today, on));
    return {
      today, people: new Set(due.map(row => row.id)).size,
      due: due.sort((a, b) => near(a) - near(b)).slice(0, MAX_ROWS), soon: soon.sort((a, b) => near(a) - near(b)).slice(0, MAX_ROWS),
      notice: { time: settings.notice_time, zone: settings.notice_zone, birthdays: settings.notice_birthdays, ahead: settings.notice_ahead },
    };
  }

  /** Whoever has a date or a birthday within so many days, the nearest first; also dates that have passed, and birthdays the notice is not about. */
  async within(accountId: string, days: { dates?: number; birthdays?: number }, fits: (person: ContactRow) => boolean): Promise<DayRow[]> {
    const today = await this.books.today(accountId);
    return (await this.finder.days(accountId)).filter(person => fits(person.row)).flatMap(person => {
      const birthday = birthdayFrom(person.birthday, today);
      return [
        ...days.dates !== undefined && person.next_on && person.next_on <= addDays(today, days.dates) ? [rowOf(person, { what: 'date', on: person.next_on, reason: person.next_reason, repeat: person.next_repeat })] : [],
        ...days.birthdays !== undefined && birthday && birthday <= addDays(today, days.birthdays) ? [rowOf(person, { what: 'birthday', on: birthday, reason: '', repeat: 'year' })] : [],
      ];
    }).sort((a, b) => a.on < b.on ? -1 : 1);
  }

  // ── The next time ──

  async setNext(accountId: string, id: string, input: unknown): Promise<void> {
    const today = await this.books.today(accountId);
    await this.books.edit(accountId, id, (person, book) => planNext(person, book, input, today), 'history');
  }

  /** The owner has seen these birthdays and does nothing about them. */
  async skip(accountId: string, input: unknown): Promise<void> {
    const { ids } = contactInput(z.strictObject({ ids: z.array(z.string().uuid()).min(1).max(MAX_ROWS) }), input);
    const today = await this.books.today(accountId);
    await this.books.change(accountId, ids, book => {
      for (const person of book.people.values()) if (ids.includes(person.id) && person.birthday_seen < today) { person.birthday_seen = today; book.changes.people.add(person); }
    }, 'history');
  }

  // ── The notice ──

  async setNotice(accountId: string, input: unknown): Promise<void> {
    const { time, zone, birthdays, ahead } = contactInput(noticeInput, input);
    const before = await this.books.settings(accountId);
    const width = ['none', 'favorite', 'all'];
    await this.books.set(accountId, {
      ...(time !== undefined ? { notice_time: time } : {}), ...(zone !== undefined ? { notice_zone: zone } : {}), ...(ahead !== undefined ? { notice_ahead: ahead } : {}),
      // Birthdays nobody asked about when they were are not asked about now.
      ...(birthdays !== undefined ? { notice_birthdays: birthdays, ...(width.indexOf(birthdays) > width.indexOf(before.notice_birthdays) ? { notice_since: nowIn(zone ?? before.notice_zone).day } : {}) } : {}),
    }, 'history');
  }

  /** Every minute: who has had their hour today and has not been told yet. A server that was off at that hour tells them when it is back. */
  async tick(now = new Date()): Promise<void> {
    for (const settings of await this.ds.getRepository(ContactSettings).find()) {
      const { account_id, notice_time, notice_zone, noticed_on } = settings;
      try {
        const { day, time } = nowIn(notice_zone, now);
        const passed = time >= notice_time;
        // The first time there is nothing to make up for.
        if (!noticed_on) await this.claim(account_id, '', passed ? day : addDays(day, -1));
        else if (passed && noticed_on < day && await this.claim(account_id, noticed_on, day)) await this.tell(settings, day);
      } catch (error) { this.logger.warn(`The notice of the day of an account failed: ${(error as Error)?.name}`); }
    }
  }

  /** Whoever moves the day sends the notice: two processes or a restart never send it twice. */
  private async claim(accountId: string, before: string, day: string): Promise<boolean> {
    const moved = await this.ds.getRepository(ContactSettings).update({ account_id: accountId, noticed_on: before }, { noticed_on: day });
    await this.books.flush();
    return moved.affected === 1;
  }

  private async tell(settings: ContactSettings, day: string): Promise<void> {
    const owner = await this.books.owner(settings.account_id);
    if (!owner) return;
    const [birthdays, dates, ahead]: PersonOfDays[][] = [[], [], []];
    const later = addDays(day, settings.notice_ahead);
    for (const person of await this.finder.days(settings.account_id)) {
      if (person.next_on && person.next_on > settings.noticed_on && person.next_on <= day) dates.push(person);
      if (!person.birthday || settings.notice_birthdays === 'none' || (settings.notice_birthdays === 'favorite' && !person.favorite)) continue;
      if (birthdayFrom(person.birthday, day) === day) birthdays.push(person);
      else if (settings.notice_ahead && birthdayFrom(person.birthday, later) === later) ahead.push(person);
    }
    const names = (people: PersonOfDays[]) => people.map(person => person.called);
    const text = noticeText({ birthdays: names(birthdays), dates: names(dates), ahead: { days: settings.notice_ahead, names: names(ahead) } }, announcementLanguage((await loadVoiceConfig(this.ds)).stt.languages));
    if (!text) return;
    const people = [...new Set([...birthdays, ...dates, ...ahead].map(person => person.row.id))];
    // The announcer tells the open screens and the phone; the channels of the owner get the same line once, without the phone.
    activityEvents.emit('contact_day', { user_id: owner.id, text, contact_id: people.length === 1 ? people[0] : '' });
    await this.channels?.dispatchForUser(owner.id, 'notify_mention', { title: 'AWB', body: text, url: `${publicBaseUrl()}/contacts${people.length === 1 ? `/${people[0]}` : '?due=1'}` }, { push: false });
  }
}

/** Sets the day to get in touch again, or with null forgets it. What is left out stays: a day alone puts off what was planned. */
export function planNext(person: Contact, book: ContactBook, input: unknown, today: string): void {
  book.changes.people.add(person);
  if (input === null) { Object.assign(person, NO_DATE); return; }
  const { on, reason, repeat } = contactInput(nextInput, input);
  // Yesterday is today west of the zone the notices follow.
  if (!isDay(on) || on < addDays(today, -1) || on > addDays(today, MAX_AHEAD_DAYS)) throw new HttpException('contact_next_day', 400);
  Object.assign(person, {
    next_from: person.next_on && repeat === undefined ? person.next_from : on,
    next_on: on, next_reason: reason ?? person.next_reason, next_repeat: repeat ?? person.next_repeat,
  });
}

const rowOf = ({ row: { id, name, company, title, photo } }: PersonOfDays, item: DueItem): DayRow => ({ id, name, company, title, photo, ...item });
