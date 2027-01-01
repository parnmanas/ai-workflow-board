import { HttpException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Brackets, DataSource, type EntityManager, In } from 'typeorm';
import { z } from 'zod';
import { normalizeTags, parseTags } from '../../common/tags';
import { Contact } from '../../entities/Contact';
import { ContactConnection } from '../../entities/ContactConnection';
import { ContactRecord } from '../../entities/ContactRecord';
import type { ContactSettings } from '../../entities/ContactSettings';
import type { ContactBook } from './contact-book';
import { ContactBookService } from './contact-book.service';
import { forgetCalls } from './contact-calls';
import { birthdayFrom, dueOf, nowIn } from './contact-days';
import { applyChanges, contactChanges, contactFields, placeTyped, typed } from './contact-edit';
import { ContactHistoryService } from './contact-history.service';
import { phoneKey } from './contact-phones';
import { ContactPhotosService, photoDigest } from './contact-photos.service';
import { ContactSearchService } from './contact-search.service';
import { contactInput, isEmptyPerson, type PersonData } from './contact-types';
import { buildView, joinedInto, keysOf, valueKey, writtenFor, type ContactView } from './contact-view';

export type ContactFields = z.input<typeof contactFields>;
export type ContactChanges = z.input<typeof contactChanges>;

/** What is written in the same change as the values: all of it or nothing. */
type Also = (person: Contact, book: ContactBook, manager: EntityManager) => void | Promise<void>;
/** The business card somebody new was read from, and whose it is: a person who is here, or `new` for somebody else who only looks the same. */
interface Card { sides: Buffer[]; to?: string }
/** Somebody with the same name and number is here: only the owner knows whether the card is theirs. */
export class SamePerson extends Error {
  constructor(readonly person: Pick<Contact, 'id' | 'name' | 'company' | 'title' | 'phone'> & { photo: string | null }) { super('contact_same'); }
}

const uuid = z.string().uuid();
const parting = z.strictObject({ records: z.array(uuid).min(1).max(200), people: z.array(uuid).min(1).max(200) }).partial().refine(({ records, people }) => !!records !== !!people);
const merging = z.strictObject({ ids: z.array(uuid).min(2).max(20), name: z.string().trim().max(200).default(''), drop: z.array(z.string().max(700)).max(500).default([]) });

/** People of one account (docs/contacts.md): what the screen and the agents' tools read and change. */
@Injectable()
export class ContactsService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly books: ContactBookService,
    private readonly finder: ContactSearchService,
    private readonly photos: ContactPhotosService,
    private readonly history: ContactHistoryService,
  ) {}

  /** Somebody with all their values. */
  async find(accountId: string, id: string) {
    const person = await this.books.who(accountId, id);
    const records = await this.ds.getRepository(ContactRecord).find({ where: { account_id: accountId, contact_id: person.id }, order: { created_at: 'ASC', id: 'ASC' } });
    const connections = await this.ds.getRepository(ContactConnection).find({ where: { account_id: accountId }, select: ['id', 'label'] });
    const known = personView(person, records, new Map(connections.map(connection => [connection.id, connection.label])));
    return { ...known, ...daysOf(person, known.view, await this.books.settings(accountId)) };
  }

  /** Somebody new, unless the same name and number are here already: then it is added to that person. With a card `SamePerson` asks first. */
  async create(accountId: string, input: unknown, { also, card }: { also?: Also; card?: Card } = {}) {
    const { memo = '', tags = [], favorite = false, ...values } = contactInput(contactFields, input);
    const data = typed(values);
    if (isEmptyPerson(data)) throw new HttpException('contact_empty', 400);
    const { id, found } = await this.books.change(accountId, await this.alike(accountId, data), async (book, manager) => {
      const { person, found } = card ? await this.placeCard(data, card, book, manager) : placeTyped(data, book);
      // What is entered now is there, whatever was taken away before.
      const entered = keysOf(buildView([{ source: 'manual', data }]));
      for (const one of [person, ...book.joinedWith(person)]) book.unhide(one, entered);
      Object.assign(person, {
        memo: [person.memo, memo && !person.memo.includes(memo) ? memo : ''].filter(Boolean).join('\n\n'), favorite: person.favorite || favorite,
        tags: JSON.stringify(normalizeTags([...parseTags(person.tags), ...tags])), ...(found ? { revision: person.revision + 1 } : {}),
      });
      if (person.state === 'trash') book.revive(person);
      await also?.(person, book, manager);
      return { id: person.id, found };
    });
    return { ...await this.find(accountId, id), existed: found };
  }

  async update(accountId: string, id: string, input: unknown, also?: Also) {
    const change = contactInput(contactChanges, input);
    await this.edit(accountId, id, async (person, book, manager) => {
      if (change.revision !== undefined && change.revision !== person.revision) throw new HttpException('contact_changed', 409);
      applyChanges(book, person, change);
      await also?.(person, book, manager);
    });
    return this.find(accountId, id);
  }

  async setPhoto(accountId: string, id: string, bytes: Buffer | null) {
    await this.edit(accountId, id, async (person, book, manager) => {
      const photo = bytes ? (await this.photos.store(accountId, [bytes], manager)).get(photoDigest(bytes)) : null;
      if (photo === undefined) throw new HttpException('contact_photo', 400);
      person.own_photo_id = photo;
      book.touch(person);
    });
    return this.find(accountId, id);
  }

  /** The pictures of a business card go, what was read from it stays. */
  async removeCard(accountId: string, id: string, record: string) {
    await this.edit(accountId, id, (person, book) => {
      const card = book.recordsOf(person).find(entry => entry.id === record && entry.front_id);
      if (!card) throw new HttpException('contact_photo_not_found', 404);
      Object.assign(card, { front_id: null, back_id: null });
      book.changes.records.add(card);
    });
    return this.find(accountId, id);
  }

  // ── Trash ──

  trash(accountId: string, id: string): Promise<void> {
    return this.edit(accountId, id, (person, book) => { if (person.state === 'active') book.trash(person, 'owner'); });
  }

  async restore(accountId: string, id: string) {
    await this.edit(accountId, id, (person, book) => { if (person.state === 'trash') book.keep(person); });
    return this.find(accountId, id);
  }

  /** Deletes for good: one person in the trash, those who are there since `before`, or all. */
  async removeTrashed(accountId: string, which: { id?: string; before?: string }): Promise<number> {
    const query = this.ds.getRepository(Contact).createQueryBuilder('c').select(['c.id']).where("c.account_id = :accountId AND c.state = 'trash'", { accountId });
    if (which.id !== undefined) query.andWhere('c.id = :id', { id: contactInput(uuid, which.id) });
    if (which.before) query.andWhere('c.trashed_at < :before', { before: which.before });
    const ids = (await query.getMany()).map(person => person.id);
    if (which.id !== undefined && !ids.length) throw new HttpException('contact_not_in_trash', 409);
    if (!ids.length) return 0;
    const removed = await this.books.change(accountId, ids, book => {
      const gone = [...book.people.values()].filter(person => person.state === 'trash' && ids.includes(person.id));
      gone.forEach(person => book.purge(person));
      return gone.length;
    });
    await forgetCalls(this.ds, accountId);
    await this.books.flush();
    return removed;
  }

  // ── The voice assistant ──

  /** The assistant talks with the owner, who lets it look at the contacts. */
  async openToAssistant(accountId: string | undefined, userId: string): Promise<boolean> {
    const mine = await this.books.assertOwner(accountId, userId).catch(() => null);
    return !!mine && (await this.books.settings(mine)).agent_access !== 'none';
  }

  /** Who matches, in the few lines a live voice session takes as the answer of a tool. */
  async brief(accountId: string, input: unknown): Promise<{ text: string }> {
    const { q } = contactInput(z.strictObject({ q: z.string().trim().min(1).max(200) }), input);
    if ((await this.books.settings(accountId)).agent_access === 'none') throw new HttpException('contact_closed', 403);
    const { people: rows, total } = await this.finder.search(accountId, { q, limit: 5 });
    if (!total) return { text: 'Nobody in the contacts matches.' };
    const lines: string[] = [];
    for (const { id, company, title, name } of rows) {
      const { view: { phones, emails, birthday }, birthday_on, next, memo } = await this.find(accountId, id);
      const { last } = await this.history.list(accountId, id, { limit: 5 });
      lines.push([
        [name, company, title].filter(Boolean).join(', ').slice(0, 120), ...phones.slice(0, 4).map(phone => `${phone.label || phone.type.replace('_', ' ')} ${phone.value}`), ...emails.slice(0, 2).map(mail => mail.value),
        ...birthday ? [`birthday ${birthday.value}, next ${birthday_on}`] : [], ...last ? [`last contact ${last.day}`] : [], ...next ? [`get in touch on ${next.on}${next.reason ? ` (${next.reason.slice(0, 60)})` : ''}`] : [],
      ].join('; ').slice(0, 400));
      // Only of the one who is meant: a memo is long, and of somebody else it is nobody's business.
      if (total === 1) lines.push(`memo: ${memo.slice(0, 700) || 'none'}`);
    }
    return { text: [`${total} found.`, ...lines, ...total > rows.length ? ['More people match; ask for more of the name.'] : []].join('\n') };
  }

  // ── Who is who ──

  /** Pairs to ask about, with both people: the first is the one that stays when they are joined. `offset` passes over those put off. */
  async suggestions(accountId: string, offset = 0) {
    const pairs = await this.finder.pairs(accountId);
    const shown = pairs.slice(offset, offset + 20);
    const people = new Map((await this.withRecords(accountId, shown.flatMap(pair => [pair.a, pair.b]))).map(person => [person.id, person]));
    return {
      total: pairs.length,
      pairs: shown.flatMap(({ a, b, reason }) => {
        const [one, other] = [people.get(a), people.get(b)];
        return one && other ? [{ people: weightOf(one) >= weightOf(other) ? [one, other] : [other, one], reason }] : [];
      }),
    };
  }

  /** Joins people. `drop` names values to leave out. The answer tells how to take them apart again. */
  async merge(accountId: string, input: unknown) {
    const { ids, name, drop } = contactInput(merging, input);
    const { kept, joined } = await this.books.change(accountId, ids, book => {
      const people = [...new Set(ids)].map(id => active(book, id));
      if (people.length < 2) throw new HttpException('contact_input', 400);
      let [kept] = people;
      const joined: string[] = [];
      for (const other of people.slice(1)) {
        const [stays, goes] = book.first(kept, other);
        joined.push(...[goes, ...book.joinedWith(goes)].map(person => person.id));
        book.allowTogether(stays, goes);
        book.join(stays, goes, name);
        kept = stays;
      }
      if (drop.length) book.leaveOut(kept, drop, people.map(person => person.id));
      kept.revision++;
      return { kept: kept.id, joined };
    });
    return { person: await this.find(accountId, kept), joined };
  }

  /** These are different people: never asked again, never joined by an import. */
  async separate(accountId: string, input: unknown): Promise<void> {
    const { ids } = contactInput(z.strictObject({ ids: z.array(uuid).length(2) }), input);
    await this.books.change(accountId, ids, book => book.separatePeople(active(book, ids[0]), active(book, ids[1])));
  }

  /** Takes some of the sources' entries out of a person into another one, or those who were joined into them (`people`). */
  async split(accountId: string, id: string, input: unknown) {
    const { records = [], people = [] } = contactInput(parting, input);
    let other = '';
    await this.edit(accountId, id, (person, book) => { const taken = book.split(person, [...records, ...people]); taken.revision++; other = taken.id; });
    return { person: await this.find(accountId, id), other: await this.find(accountId, other) };
  }

  /** The sources no longer have this person; the owner keeps them. */
  async keep(accountId: string, id: string) {
    await this.edit(accountId, id, (person, book) => book.keep(person));
    return this.find(accountId, id);
  }

  // ── Inside ──

  private async placeCard(data: PersonData, { sides, to }: Card, book: ContactBook, manager: EntityManager): Promise<{ person: Contact; found: boolean }> {
    const ids = await this.photos.store(book.accountId, sides, manager);
    const [front, back = null] = sides.map(side => ids.get(photoDigest(side)));
    if (!front || (sides[1] && !back)) throw new HttpException('contact_photo', 400);
    const record = Object.assign(book.newRecord('card', 'card', data), { front_id: front, back_id: back });
    const same = book.fits(record);
    if (to === 'new') {
      const person = book.newPerson();
      book.attach(record, person);
      for (const other of same) book.separatePeople(person, other);
      return { person, found: false };
    }
    if (same.length && !same.some(person => person.id === to)) {
      const { id, name, company, title, phone, photo_id: photo } = same[0];
      throw new SamePerson({ id, name, company, title, phone, photo });
    }
    return book.place(record, to);
  }

  /** One change by the owner or the operator, of one person. */
  private edit(accountId: string, id: string, work: (person: Contact, book: ContactBook, manager: EntityManager) => void | Promise<void>): Promise<void> {
    return this.books.edit(accountId, id, async (person, book, manager) => {
      await work(person, book, manager);
      person.revision++;
      book.changes.people.add(person);
    });
  }

  /** People who share a number or mail address with what was typed; whether they are the same, the book decides. */
  private async alike(accountId: string, data: PersonData): Promise<string[]> {
    const keys = [...(data.phones ?? []).map(phone => phoneKey(phone.value)), ...(data.emails ?? []).map(mail => mail.value.toLowerCase())];
    if (!keys.length) return [];
    const people = await this.ds.getRepository(Contact).createQueryBuilder('c').select(['c.id']).where("c.account_id = :accountId AND c.state <> 'merged'", { accountId })
      .andWhere(new Brackets(any => keys.forEach((key, at) => any.orWhere(`c.search_text LIKE :k${at} ESCAPE '\\'`, { [`k${at}`]: `%${key.replace(/[\\%_]/g, '\\$&')}%` })))).take(50).getMany();
    return people.map(person => person.id);
  }

  private async withRecords(accountId: string, ids: string[]) {
    if (!ids.length) return [];
    const [people, records] = [await this.ds.getRepository(Contact).find({ where: { account_id: accountId, id: In(ids) } }), await this.ds.getRepository(ContactRecord).find({ where: { account_id: accountId, contact_id: In(ids) } })];
    return people.map(person => personView(person, records.filter(record => record.contact_id === person.id), new Map()));
  }
}

type ContactEntry = ReturnType<typeof personView>;
export type ContactPerson = Awaited<ReturnType<ContactsService['find']>>;

function personView(person: Contact, records: ContactRecord[], labels: Map<string, string>) {
  const homes = [person.id, ...joinedInto(person)], homeOf = ({ home_id }: ContactRecord) => Math.max(0, homes.indexOf(home_id));
  /** At Google an entry can have the name of all on the card. Whose it is tells the one that stood there before. */
  const nameIn = (record: ContactRecord): string => {
    const { name = '' } = JSON.parse(record.data) as PersonData, written = writtenFor(record)[valueKey.name(name)];
    return (written && written.home !== record.home_id ? written.was : '') || name;
  };
  /** Of several people on a card, what belongs to one of them is together, under their name. */
  const nameOf = (record: ContactRecord): string => nameIn(record) || (homes.length > 1 && records.filter(other => homeOf(other) === homeOf(record)).map(nameIn).find(Boolean)) || '';
  return {
    id: person.id, state: person.state, revision: person.revision, name: person.name, company: person.company, title: person.title, phone: person.phone, email: person.email,
    view: JSON.parse(person.view) as ContactView, memo: person.memo, tags: parseTags(person.tags), favorite: !!person.favorite, photo: person.photo_id, own_photo: !!person.own_photo_id,
    notice: person.notice, trashed_at: person.trashed_at, trash_reason: person.trash_reason, created_at: person.created_at,
    /** What each source says, for taking people apart. */
    records: [...records].sort((a, b) => homeOf(a) - homeOf(b)).map(record => {
      const data = JSON.parse(record.data) as PersonData;
      return {
        id: record.id, source: record.source, from: labels.get(record.connection_id) ?? '', missing: !!record.missing_at, added_at: record.created_at,
        /** Pictures of the business card, front and back. */
        card: [record.front_id, record.back_id].filter((side): side is string => !!side),
        name: nameOf(record), company: data.jobs?.[0]?.company ?? '', phone: data.phones?.[0]?.value ?? '', email: data.emails?.[0]?.value ?? '',
      };
    }),
  };
}

/** When to think of them: the day set for it, their next birthday, and what of both is waiting today. */
function daysOf(person: Contact, view: ContactView, settings: ContactSettings) {
  const today = nowIn(settings.notice_zone).day;
  const birthday = view.birthday?.value ?? '';
  return {
    next: person.next_on ? { on: person.next_on, reason: person.next_reason, repeat: person.next_repeat } : null,
    birthday_on: birthdayFrom(birthday, today),
    due: person.state === 'active' ? dueOf({ ...person, birthday }, settings, today) : [],
  };
}

const weightOf = (person: ContactEntry) => Number(!!person.memo || person.tags.length > 0 || person.favorite || person.own_photo) * 1000 + person.records.length * 10 + person.view.phones.length + person.view.emails.length;

function active(book: ContactBook, id: string): Contact {
  const found = book.people.get(id);
  if (found?.state !== 'active') throw new HttpException('contact_not_found', 404);
  return found;
}
