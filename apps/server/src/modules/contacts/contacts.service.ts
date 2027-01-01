import { HttpException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Brackets, DataSource, type EntityManager, In } from 'typeorm';
import { z } from 'zod';
import { cleanTags, MAX_TAGS, MAX_TAG_LENGTH, normalizeTags, parseTags } from '../../common/tags';
import { Contact } from '../../entities/Contact';
import { ContactConnection } from '../../entities/ContactConnection';
import { ContactRecord } from '../../entities/ContactRecord';
import type { ContactSettings } from '../../entities/ContactSettings';
import type { ContactBook } from './contact-book';
import { ContactBookService } from './contact-book.service';
import { birthdayFrom, dueOf, nowIn } from './contact-days';
import { ContactHistoryService } from './contact-history.service';
import { nameKey } from './contact-names';
import { phoneKey } from './contact-phones';
import { ContactPhotosService, photoDigest } from './contact-photos.service';
import { ContactSearchService } from './contact-search.service';
import { cleanBirthday, cleanNote, cleanPerson, contactInput, isEmptyPerson, PHONE_TYPES, PLACE_TYPES, type PersonData } from './contact-types';
import { buildView, valueKey, type ContactView } from './contact-view';

const place = z.strictObject({ value: z.string().trim().min(1).max(500), type: z.enum(PLACE_TYPES).default('other'), label: z.string().max(60).optional() });
const places = z.array(place).max(50);
const fields = z.strictObject({
  name: z.string().max(200), nickname: z.string().max(200), birthday: z.string().max(40),
  phones: z.array(z.strictObject({ value: z.string().trim().min(1).max(60), type: z.enum(PHONE_TYPES).default('mobile'), label: z.string().max(60).optional() })).max(50),
  emails: places, addresses: places, urls: places,
  jobs: z.array(z.strictObject({ company: z.string().max(200).default(''), department: z.string().max(200).default(''), title: z.string().max(200).default('') })).max(20),
  memo: z.string().max(20_000).transform(cleanNote),
  tags: z.array(z.string().trim().min(1).max(MAX_TAG_LENGTH)).max(MAX_TAGS).transform(cleanTags),
  favorite: z.boolean(),
}).partial();
/** Listed numbers, addresses and jobs are added or replace the same one; what is gone is named in `removed`, so that an import in the meantime loses nothing. */
const changes = fields.extend({ removed: z.array(z.string().max(700)).max(500).optional(), revision: z.number().int().min(1).optional() });
export type ContactFields = z.input<typeof fields>;
export type ContactChanges = z.input<typeof changes>;
type Changes = z.output<typeof changes>;

/** What is written in the same change as the values: all of it or nothing. */
type Also = (person: Contact, book: ContactBook, manager: EntityManager) => void | Promise<void>;
/** The business card somebody new was read from, and whose it is: a person who is here, or `new` for somebody else who only looks the same. */
interface Card { sides: Buffer[]; to?: string }
/** Somebody with the same name and number is here: only the owner knows whether the card is theirs. */
export class SamePerson extends Error {
  constructor(readonly person: Pick<Contact, 'id' | 'name' | 'company' | 'title' | 'phone'> & { photo: string | null }) { super('contact_same'); }
}

const uuid = z.string().uuid();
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
    const { memo = '', tags = [], favorite = false, ...values } = contactInput(fields, input);
    const data = typed(values);
    if (isEmptyPerson(data)) throw new HttpException('contact_empty', 400);
    const { id, found } = await this.books.change(accountId, await this.alike(accountId, data), async (book, manager) => {
      const { person, found } = card ? await this.placeCard(data, card, book, manager) : book.place(book.newRecord('manual', 'manual', data));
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
    const change = contactInput(changes, input);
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
    return this.books.change(accountId, ids, book => {
      const gone = [...book.people.values()].filter(person => person.state === 'trash' && ids.includes(person.id));
      gone.forEach(person => book.purge(person));
      return gone.length;
    });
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
    const { kept, records } = await this.books.change(accountId, ids, book => {
      const people = [...new Set(ids)].map(id => active(book, id));
      if (people.length < 2) throw new HttpException('contact_input', 400);
      let [kept, ...rest] = people;
      const records: string[] = [];
      for (const other of rest) {
        const [stays, goes] = book.first(kept, other);
        records.push(...book.recordsOf(goes).map(record => record.id));
        book.allowTogether(stays, goes);
        book.join(stays, goes);
        kept = stays;
        const own = book.ownOf(kept);
        const hidden = drop.filter(key => !own.hidden?.includes(key));
        own.hidden = [...own.hidden ?? [], ...hidden];
        own.absorbed![goes.id].hidden = hidden;
        if (name) own.name = name;
        kept.own = JSON.stringify(own);
      }
      kept.revision++;
      return { kept: kept.id, records };
    });
    return { person: await this.find(accountId, kept), joined_records: records };
  }

  /** These are different people: never asked again, never joined by an import. */
  async separate(accountId: string, input: unknown): Promise<void> {
    const { ids } = contactInput(z.strictObject({ ids: z.array(uuid).length(2) }), input);
    await this.books.change(accountId, ids, book => book.separatePeople(active(book, ids[0]), active(book, ids[1])));
  }

  /** Takes some of the sources' entries out of a person into another one. */
  async split(accountId: string, id: string, input: unknown) {
    const { records } = contactInput(z.strictObject({ records: z.array(uuid).min(1).max(200) }), input);
    let other = '';
    await this.edit(accountId, id, (person, book) => { const taken = book.split(person, records); taken.revision++; other = taken.id; });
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
  return {
    id: person.id, state: person.state, revision: person.revision, name: person.name, company: person.company, title: person.title, phone: person.phone, email: person.email,
    view: JSON.parse(person.view) as ContactView, memo: person.memo, tags: parseTags(person.tags), favorite: !!person.favorite, photo: person.photo_id, own_photo: !!person.own_photo_id,
    notice: person.notice, trashed_at: person.trashed_at, trash_reason: person.trash_reason, created_at: person.created_at,
    /** What each source says, for taking people apart. */
    records: records.map(record => {
      const data = JSON.parse(record.data) as PersonData;
      return {
        id: record.id, source: record.source, from: labels.get(record.connection_id) ?? '', missing: !!record.missing_at, added_at: record.created_at,
        /** Pictures of the business card, front and back. */
        card: [record.front_id, record.back_id].filter((side): side is string => !!side),
        name: data.name ?? '', company: data.jobs?.[0]?.company ?? '', phone: data.phones?.[0]?.value ?? '', email: data.emails?.[0]?.value ?? '',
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

/** What was typed, checked: a mistyped number or day must not vanish without a word. */
function typed(values: Pick<Changes, 'name' | 'nickname' | 'birthday' | 'phones' | 'emails' | 'addresses' | 'urls' | 'jobs'>): PersonData {
  const birthday = values.birthday?.trim();
  if (birthday && !cleanBirthday(birthday)) throw new HttpException('contact_birthday', 400);
  if (values.phones?.some(phone => !/\d/.test(phone.value))) throw new HttpException('contact_phone', 400);
  if (values.emails?.some(mail => !/^[^\s@]+@[^\s@]+$/.test(mail.value))) throw new HttpException('contact_email', 400);
  return cleanPerson(values);
}

/** Writes the owner's changes: what was typed into an entry of AWB's own, what was taken away from a source into the list of hidden values. */
function applyChanges(book: ContactBook, person: Contact, change: Changes): void {
  const { memo, tags, favorite, removed = [], revision: _revision, ...values } = change;
  if (memo !== undefined) person.memo = memo;
  if (tags !== undefined) person.tags = JSON.stringify(tags);
  if (favorite !== undefined) person.favorite = favorite;
  if (!removed.length && !Object.keys(values).length) return;

  const input = typed(values);
  const view = book.viewOf(person);
  const own = book.ownOf(person);
  const hidden = new Set(own.hidden ?? []);
  const manual = book.recordsOf(person).filter(record => record.source === 'manual');
  const entries = manual.map(record => JSON.parse(record.data) as PersonData);
  const entry: PersonData = entries[0] ?? {};
  const listed = [...view.names, ...view.nicknames, ...view.phones, ...view.emails, ...view.jobs, ...view.addresses, ...view.urls, ...view.extras, ...view.notes, ...view.groups, ...(view.birthday ? [view.birthday] : [])];

  for (const key of removed) {
    for (const data of entries) without(data, key);
    if (listed.find(item => item.key === key)?.sources.some(source => source !== 'manual')) hidden.add(key);
  }
  const put = <T>(list: T[] | undefined, items: T[] | undefined, keyOf: (item: T) => string): T[] | undefined => {
    const all = new Map((list ?? []).map(item => [keyOf(item), item]));
    for (const item of items ?? []) { hidden.delete(keyOf(item)); all.set(keyOf(item), item); }
    return [...all.values()];
  };
  entry.phones = put(entry.phones, input.phones, item => valueKey.phone(item.value));
  entry.emails = put(entry.emails, input.emails, item => valueKey.email(item.value));
  entry.addresses = put(entry.addresses, input.addresses, item => valueKey.address(item.value));
  entry.urls = put(entry.urls, input.urls, item => valueKey.url(item.value));
  for (const job of values.jobs ?? []) {
    const before = view.jobs.find(item => item.key === valueKey.job(job));
    for (const part of ['department', 'title'] as const) {
      const company = job.company || before?.company || '';
      if (before?.[part] && !job[part].trim()) hidden.add(valueKey.jobPart(company, before[part]));
      if (job[part].trim()) hidden.delete(valueKey.jobPart(company, job[part]));
    }
  }
  entry.jobs = put(entry.jobs, input.jobs, valueKey.job);
  if (values.name !== undefined) {
    for (const data of entries) delete data.name;
    if (input.name) Object.assign(entry, { name: input.name });
    own.name = input.name;
  }
  if (values.nickname !== undefined) entry.nickname = input.nickname;
  if (values.birthday !== undefined) {
    if (!input.birthday && view.birthday) hidden.add(view.birthday.key);
    if (input.birthday) hidden.delete(valueKey.birthday(input.birthday));
    for (const data of entries) delete data.birthday;
    entry.birthday = input.birthday;
  }

  const data = cleanPerson(entry);
  if (manual.length) manual.forEach((record, at) => book.write(record, at ? cleanPerson(entries[at]) : data));
  else if (Object.keys(data).length) book.attach(book.newRecord('manual', 'manual', data), person);
  own.hidden = [...hidden];
  person.own = JSON.stringify(own);
  book.touch(person);
  for (const record of manual) if (record.data === '{}' && book.recordsOf(person).length > 1) book.remove(record);
  const now = book.viewOf(person);
  if (![now.names, now.nicknames, now.phones, now.emails, now.jobs].some(list => list.length)) throw new HttpException('contact_empty', 400);
}

function without(data: PersonData, key: string): void {
  const [kind] = key.split(':', 1);
  const drop = <T>(list: T[] | undefined, keyOf: (item: T) => string) => list?.filter(item => keyOf(item) !== key);
  if (kind === 'phone') data.phones = drop(data.phones, item => valueKey.phone(item.value));
  else if (kind === 'email') data.emails = drop(data.emails, item => valueKey.email(item.value));
  else if (kind === 'address') data.addresses = drop(data.addresses, item => valueKey.address(item.value));
  else if (kind === 'url') data.urls = drop(data.urls, item => valueKey.url(item.value));
  else if (kind === 'job') data.jobs = drop(data.jobs, valueKey.job);
  else if (kind === 'name' && `name:${nameKey(data.name ?? '')}` === key) delete data.name;
  else if (kind === 'nickname' && `nickname:${nameKey(data.nickname ?? '')}` === key) delete data.nickname;
  else if (kind === 'birthday') delete data.birthday;
  else {
    // Extra fields, notes and groups come from sources only, but a person kept in AWB after a source dropped them has them too.
    const view = buildView([{ source: 'manual', data }]);
    data.extras = data.extras?.filter((_, at) => view.extras[at]?.key !== key);
    if (view.notes.some(item => item.key === key)) delete data.note;
    data.groups = data.groups?.filter(group => `group:${group.toLowerCase()}` !== key);
  }
}
