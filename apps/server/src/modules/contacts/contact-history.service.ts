import { HttpException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, type EntityManager } from 'typeorm';
import { z } from 'zod';
import { hasPermission, PERMISSIONS } from '../../common/types/permissions';
import { Contact } from '../../entities/Contact';
import { ContactLog, type ContactLogKind } from '../../entities/ContactLog';
import { VoicePhoneCall, type PhoneOutcome, type PhoneStatus } from '../../entities/VoicePhoneCall';
import { mailWith } from '../business/mail/mail-people';
import type { ContactBook } from './contact-book';
import { ContactBookService } from './contact-book.service';
import { callDays, type CallDay } from './contact-calls';
import { addDays, isDay, nowIn, reached } from './contact-days';
import { phoneKey } from './contact-phones';
import { cleanNote, contactInput, LOG_KINDS, MAX_LOG_NOTE } from './contact-types';
import type { ContactView } from './contact-view';

/** One time of being in touch with somebody. */
export interface HistoryItem {
  id: string;
  /** Written down by the owner, a call of AWB's voice assistant, mail on the business screen, or the owner's own phone: all calls or messages of a day. */
  from: 'written' | 'ai' | 'mail' | 'phone';
  kind: ContactLogKind;
  /** The day in the owner's time zone, and the moment when it is known. */
  day: string;
  at: string | null;
  text: string;
  way?: 'in' | 'out';
  call?: { status: PhoneStatus; outcome: PhoneOutcome };
  phone?: Pick<CallDay, 'count' | 'seconds' | 'missed'>;
  company_id?: string | null;
}
export interface ContactHistory {
  items: HistoryItem[];
  total: number;
  /** The last time the two were in touch; a call nobody answered is none. */
  last: Pick<HistoryItem, 'day' | 'from' | 'kind' | 'way'> | null;
}

const day = z.string().max(10), note = z.string().max(4 * MAX_LOG_NOTE).transform(text => cleanNote(text).slice(0, MAX_LOG_NOTE));
const added = z.strictObject({ day: day.optional(), kind: z.enum(LOG_KINDS).default('meet'), note: note.default('') });
const changed = z.strictObject({ day, kind: z.enum(LOG_KINDS), note }).partial();

/** Calls that may have got through. The others are shown, but nobody was reached by them. */
const TALKED: PhoneStatus[] = ['connected', 'analyzing', 'ended'];

/**
 * When the owner was in touch with somebody (docs/contacts.md). What they write down is kept here; calls and mail are looked up
 * where they are kept, each only with the right its own screen asks for.
 */
@Injectable()
export class ContactHistoryService {
  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly books: ContactBookService) {}

  /** The newest first. `calls: false` leaves out what AWB phoned for the owner. */
  async list(accountId: string, id: string, { limit = 20, calls = true }: { limit?: number; calls?: boolean } = {}): Promise<ContactHistory> {
    const person = await this.books.who(accountId, id);
    const owner = await this.books.owner(accountId);
    const may = (permission: string) => !!owner && hasPermission(owner.role, JSON.parse(owner.permissions || '[]'), permission);
    const { phones, emails } = JSON.parse(person.view) as Partial<ContactView>;
    const { notice_zone: zone } = await this.books.settings(accountId);
    const found = [
      await this.written(accountId, person.id, limit),
      calls && may(PERMISSIONS.PLACE_VOICE_CALLS) ? await this.calls(accountId, owner!.id, zone, (phones ?? []).map(phone => phone.value), limit) : NOTHING,
      may(PERMISSIONS.MANAGE_BUSINESS) ? await this.mail(accountId, owner!.id, zone, (emails ?? []).map(mail => mail.value), limit) : NOTHING,
      await this.phone(accountId, (phones ?? []).map(phone => phone.value)),
    ];
    const all = found.flatMap(part => part.items).sort((a, b) => a.day < b.day || (a.day === b.day && a.time < b.time) ? 1 : -1);
    const last = all.find(({ call, phone }) => (!call || TALKED.includes(call.status)) && (!phone || phone.count > phone.missed));
    return {
      items: all.slice(0, limit).map(({ time: _time, ...item }) => item), total: found.reduce((sum, part) => sum + part.total, 0),
      last: last ? { day: last.day, from: last.from, kind: last.kind, ...(last.way ? { way: last.way } : {}) } : null,
    };
  }

  // ── What the owner writes down ──

  /** Answers with the id of the new entry. */
  async add(accountId: string, id: string, input: unknown): Promise<string> {
    const today = await this.books.today(accountId);
    return this.books.edit(accountId, id, (person, book, manager) => writeLog(person, book, manager, input, today), 'history');
  }

  async change(accountId: string, id: string, entry: string, input: unknown): Promise<void> {
    const values = contactInput(changed, input);
    const today = await this.books.today(accountId);
    if (values.day !== undefined) pastDay(values.day, today);
    await this.books.edit(accountId, id, async (person, book, manager) => {
      const log = await this.entry(manager, [...book.people.keys()], accountId, entry);
      await manager.update(ContactLog, { id: log.id }, values);
      if (values.day && reached(person, values.day, today)) book.changes.people.add(person);
    }, 'history');
  }

  /** With `undo` a day that was done by it waits again, unless the owner has set another one since. */
  async remove(accountId: string, id: string, entry: string, undo = false): Promise<void> {
    await this.books.edit(accountId, id, async (person, book, manager) => {
      const log = await this.entry(manager, [...book.people.keys()], accountId, entry);
      await manager.delete(ContactLog, { id: log.id });
      const [before, after] = undo && log.undo ? JSON.parse(log.undo) as Partial<Contact>[] : [];
      if (!before || JSON.stringify(after) !== JSON.stringify(daysOf(person))) return;
      Object.assign(person, before);
      book.changes.people.add(person);
    }, 'history');
  }

  private async entry(manager: EntityManager, people: string[], accountId: string, id: string): Promise<ContactLog> {
    const log = z.string().uuid().safeParse(id).success ? await manager.findOneBy(ContactLog, { id, account_id: accountId, contact_id: In(people) }) : null;
    if (!log) throw new HttpException('contact_entry_not_found', 404);
    return log;
  }

  // ── Where it is from ──

  /** With what was written for those who are joined into this person. */
  private async written(accountId: string, id: string, limit: number): Promise<Part> {
    const joined = await this.ds.getRepository(Contact).find({ where: { account_id: accountId, merged_into: id }, select: ['id'] });
    const [logs, total] = await this.ds.getRepository(ContactLog).findAndCount({
      where: { account_id: accountId, contact_id: In([id, ...joined.map(person => person.id)]) }, order: { day: 'DESC', created_at: 'DESC', id: 'DESC' }, take: limit,
    });
    return { total, items: logs.map(log => ({ id: log.id, from: 'written', kind: log.kind, day: log.day, at: null, time: new Date(log.created_at).toISOString(), text: log.note })) };
  }

  private async calls(accountId: string, userId: string, zone: string, phones: string[], limit: number): Promise<Part> {
    // AWB dials with the country in front.
    const numbers = phones.map(phoneKey).map(key => key.startsWith('+') ? key : `+82${key.replace(/^0/, '')}`);
    if (!numbers.length) return NOTHING;
    const [calls, total] = await this.ds.getRepository(VoicePhoneCall).findAndCount({
      where: { account_id: accountId, user_id: userId, destination: In(numbers) }, order: { created_at: 'DESC' }, take: limit,
      select: ['id', 'status', 'outcome', 'summary', 'objective', 'created_at'],
    });
    return { total, items: calls.map(call => ({ id: call.id, from: 'ai', kind: 'call', ...moment(call.created_at, zone), text: cleanNote(call.summary || call.objective).slice(0, MAX_LOG_NOTE), way: 'out', call: { status: call.status, outcome: call.outcome } })) };
  }

  private async phone(accountId: string, phones: string[]): Promise<Part> {
    const days = await callDays(this.ds, accountId, phones);
    return { total: days.length, items: days.map(({ day, kind, at, ...phone }) => ({ id: `${day} ${kind}`, from: 'phone', kind, day, at, time: at, text: '', phone })) };
  }

  /** Date and subject, never the text. */
  private async mail(accountId: string, userId: string, zone: string, addresses: string[], limit: number): Promise<Part> {
    const { mail, total } = await mailWith(this.ds, accountId, userId, addresses, limit);
    return { total, items: mail.map(({ id, company_id, direction, at, subject }) => ({ id, from: 'mail', kind: 'mail', ...moment(at, zone), text: subject.slice(0, MAX_LOG_NOTE), way: direction === 'inbound' ? 'in' : 'out', company_id })) };
  }
}

/** Writes down that the owner was in touch. A day that was waiting for it is done, or comes again. */
export async function writeLog(person: Contact, book: ContactBook, manager: EntityManager, input: unknown, today: string): Promise<string> {
  const { day: on, kind, note } = contactInput(added, input);
  const day = pastDay(on ?? today, today);
  const before = daysOf(person), did = reached(person, day, today);
  if (did) book.changes.people.add(person);
  const { identifiers: [{ id }] } = await manager.insert(ContactLog, { account_id: person.account_id, contact_id: person.id, kind, day, note, undo: did ? JSON.stringify([before, daysOf(person)]) : '' });
  return id;
}

const daysOf = ({ next_on, next_reason, next_repeat, next_from, birthday_seen }: Contact) => ({ next_on, next_reason, next_repeat, next_from, birthday_seen });

interface Part { items: (HistoryItem & { time: string })[]; total: number }
const NOTHING: Part = { items: [], total: 0 };

const moment = (at: Date | string, zone: string) => { const time = new Date(at).toISOString(); return { day: nowIn(zone, time).day, at: time, time }; };

/** A day that has come. Tomorrow's is one somewhere: the owner may be east of the zone their notices follow. */
function pastDay(text: string, today: string): string {
  if (!isDay(text)) throw new HttpException('contact_day', 400);
  if (text > addDays(today, 1)) throw new HttpException('contact_future_day', 400);
  return text;
}
