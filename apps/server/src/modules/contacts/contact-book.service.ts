import { ForbiddenException, HttpException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, EntityTarget, In, IsNull, ObjectLiteral } from 'typeorm';
import { flushSqljs } from '../../db';
import { Account } from '../../entities/Account';
import { Contact } from '../../entities/Contact';
import { ContactConnection } from '../../entities/ContactConnection';
import { ContactLog } from '../../entities/ContactLog';
import { ContactRecord } from '../../entities/ContactRecord';
import { ContactSeparation } from '../../entities/ContactSeparation';
import { ContactSettings } from '../../entities/ContactSettings';
import { ContactWrite } from '../../entities/ContactWrite';
import { User } from '../../entities/User';
import { activityEvents } from '../../services/activity.service';
import { ContactBook } from './contact-book';
import { nowIn } from './contact-days';
import { atGoogle } from './google/google-choice';
import { sidesOf, stillSaid } from './google/google-words';
import { keysTouched, type WriteStep } from './google/google-write';

/** Rows per statement: well below what SQLite and PostgreSQL take, and few enough round trips for thousands of people. */
const ROWS = 200;
const chunks = <T>(items: T[], size = ROWS): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, at) => items.slice(at * size, (at + 1) * size));

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** What changed, for the owner's other screens; ids only. `history`: what is written about being in touch with one person. */
export type ContactChange = 'people' | 'history' | 'connections';

/** What holds until the owner sets something else; the columns' defaults say the same. */
const DEFAULTS: Omit<ContactSettings, 'account_id' | 'updated_at'> = {
  agent_access: 'all', revision: 0, notice_time: '09:00', notice_zone: 'Asia/Seoul', notice_birthdays: 'all', notice_ahead: 0, notice_since: '', noticed_on: '', cards_on: '', cards_read: 0,
};

/** The last change of each account under way. The screen and the agents' tools build services of their own and share it. */
const QUEUE = new Map<string, Promise<unknown>>();

/** Loads an account's people, lets somebody change them and stores the result (docs/contacts.md). One change at a time. */
@Injectable()
export class ContactBookService {
  constructor(@InjectDataSource() readonly ds: DataSource) {}

  /** Contacts are the owner's own: neither an administrator nor another member of the account sees them. */
  async assertOwner(accountId: string | null | undefined, userId: string | null | undefined): Promise<string> {
    const account = accountId && userId ? await this.ds.getRepository(Account).findOne({ where: { id: accountId }, select: ['id', 'owner_user_id'] }) : null;
    if (!account || account.owner_user_id !== userId) throw new ForbiddenException('contact_owner_only');
    return account.id;
  }

  async accountsOf(userId: string): Promise<string[]> {
    return (await this.ds.getRepository(Account).find({ where: { owner_user_id: userId }, select: ['id'] })).map(account => account.id);
  }

  async ownerOf(accountId: string): Promise<string> {
    return (await this.ds.getRepository(Account).findOne({ where: { id: accountId }, select: ['id', 'owner_user_id'] }))?.owner_user_id ?? '';
  }

  /** The owner as long as they may sign in. Somebody who was locked out gets nothing fetched, shown or sent. */
  async owner(accountId: string): Promise<User | null> {
    const id = await this.ownerOf(accountId);
    return id ? this.ds.getRepository(User).findOneBy({ id, status: 'active' }) : null;
  }

  async settings(accountId: string): Promise<ContactSettings> {
    return await this.ds.getRepository(ContactSettings).findOneBy({ account_id: accountId }) ?? Object.assign(new ContactSettings(), DEFAULTS, { account_id: accountId });
  }

  /** The day it is for the owner. */
  async today(accountId: string): Promise<string> { return nowIn((await this.settings(accountId)).notice_zone).day; }

  /** What the owner set for all contacts: which agents may look at them, and what the notice of the day tells. */
  async set(accountId: string, values: Partial<Omit<ContactSettings, 'account_id' | 'revision' | 'updated_at'>>, event: ContactChange): Promise<void> {
    await this.change(accountId, [], (_book, manager) => manager.update(ContactSettings, { account_id: accountId }, values), event);
  }

  /** Somebody by their id. One from before people were joined leads to who they are now. */
  async who(accountId: string, id: string): Promise<Contact> {
    const people = this.ds.getRepository(Contact);
    let person = UUID.test(id) ? await people.findOneBy({ id, account_id: accountId }) : null;
    if (person?.state === 'merged') person = await people.findOneBy({ id: person.merged_into, account_id: accountId });
    if (!person) throw new HttpException('contact_not_found', 404);
    return person;
  }

  /** Everybody, or the named people with those joined into them, as they are now. */
  async load(accountId: string, only?: string[], manager: EntityManager = this.ds.manager): Promise<ContactBook> {
    const people = only
      ? await this.byIds(manager, accountId, only)
      : await manager.find(Contact, { where: { account_id: accountId } });
    const records: ContactRecord[] = only ? [] : await manager.find(ContactRecord, { where: { account_id: accountId } });
    if (only) for (const part of chunks(people.map(person => person.id))) records.push(...await manager.find(ContactRecord, { where: { account_id: accountId, contact_id: In(part) } }));
    const known = new Set(records.map(record => record.id));
    const separations = (await manager.find(ContactSeparation, { where: { account_id: accountId }, select: ['record_a', 'record_b'] })).filter(item => known.has(item.record_a) || known.has(item.record_b));
    const logs = manager.createQueryBuilder(ContactLog, 'l').select('l.contact_id', 'person').addSelect('COUNT(*)', 'count').where('l.account_id = :accountId', { accountId }).groupBy('l.contact_id');
    if (only) logs.andWhere('l.contact_id IN (:...ids)', { ids: ['', ...people.map(person => person.id)] });
    return new ContactBook(accountId, people, records, separations, undefined, new Map((await logs.getRawMany<{ person: string; count: string }>()).map(row => [row.person, Number(row.count)])));
  }

  private async byIds(manager: EntityManager, accountId: string, ids: string[]): Promise<Contact[]> {
    const people = await manager.find(Contact, { where: { account_id: accountId, id: In(ids) } });
    const joined = people.length ? await manager.find(Contact, { where: { account_id: accountId, merged_into: In(people.map(person => person.id)) } }) : [];
    return [...new Map([...people, ...joined].map(person => [person.id, person])).values()];
  }

  /**
   * Changes people: loads them, runs `work` on them and stores what it touched, all or nothing. Changes of one account wait for
   * each other, here and (holding its settings row) in another server process, so that no two imports join people side by side.
   */
  async change<T>(accountId: string, only: string[] | undefined, work: (book: ContactBook, manager: EntityManager) => T | Promise<T>, event: ContactChange | null = 'people'): Promise<T> {
    const before = QUEUE.get(accountId) ?? Promise.resolve();
    const run = before.catch(() => {}).then(async () => {
      const result = await this.ds.transaction(async manager => {
        await manager.createQueryBuilder().insert().into(ContactSettings).values({ account_id: accountId }).orIgnore().updateEntity(false).execute();
        const settings = await manager.findOneOrFail(ContactSettings, {
          where: { account_id: accountId }, ...(this.ds.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {}),
        });
        const book = await this.load(accountId, only, manager);
        const value = await work(book, manager);
        await this.part(manager, book);
        book.settle(false);
        if (await this.store(manager, book)) await manager.update(ContactSettings, { account_id: accountId }, { revision: settings.revision + 1 });
        return value;
      });
      await this.flush();
      return result;
    });
    const tail = run.catch(() => {});
    QUEUE.set(accountId, tail);
    void tail.then(() => { if (QUEUE.get(accountId) === tail) QUEUE.delete(accountId); });
    const value = await run;
    if (event) await this.emit(accountId, event, only?.length === 1 ? only[0] : '');
    return value;
  }

  /** One change of one person. */
  async edit<T>(accountId: string, id: string, work: (person: Contact, book: ContactBook, manager: EntityManager) => T | Promise<T>, event: ContactChange = 'people'): Promise<T> {
    const { id: now } = await this.who(accountId, id);
    return this.change(accountId, [now], (book, manager) => {
      const person = book.people.get(now);
      if (!person || person.state === 'merged') throw new HttpException('contact_not_found', 404);
      return work(person, book, manager);
    }, event);
  }

  /**
   * People who were one until now. What AWB has written into an entry at Google about somebody who is not on this card any more goes
   * from there with the next change (`Card.strange`). Here those writes are taken back: where they took the place of something, that
   * is there again. What was written there later about the same values goes back first, and AWB writes it again.
   */
  private async part(manager: EntityManager, book: ContactBook): Promise<void> {
    const stepsOf = (write: ContactWrite) => JSON.parse(write.steps) as WriteStep[];
    for (const person of book.changes.parted) {
      const entries = book.recordsOf(person).filter(record => UUID.test(record.connection_id));
      if (!entries.length) continue;
      const writes = await manager.find(ContactWrite, { where: entries.map(({ connection_id, external_id }) => ({ connection_id, external_id, kind: 'change' as const, state: In(['done', 'sending']) })), order: { created_at: 'ASC', id: 'ASC' } });
      const others = writes.filter(write => stepsOf(write).some(step => !book.isOn(person, step.for ?? '')));
      const on = others.length ? await manager.findBy(ContactConnection, { id: In(others.map(write => write.connection_id)), write_mode: 'on' }) : [];
      const sides = on.filter(({ id }) => atGoogle(person, id) !== 'no').flatMap(({ id }) => sidesOf(book.recordsOf(person), book.cardOf(person), id));
      const back = sides.flatMap(({ record, said }) => {
        const about = new Set<string>();
        return writes.filter(write => {
          if (write.connection_id !== record.connection_id || write.external_id !== record.external_id) return false;
          const steps = stepsOf(write), keys = keysTouched(steps);
          if (!(others.includes(write) && !stillSaid(book, person, said, steps)) && !keys.some(key => about.has(key))) return false;
          for (const key of keys) about.add(key);
          return true;
        });
      });
      if (!back.length) continue;
      await manager.update(ContactWrite, { id: In(back.map(write => write.id)) }, { state: 'undo' });
      await manager.update(ContactConnection, { id: In(back.map(write => write.connection_id)), write_next_at: IsNull() }, { write_next_at: new Date().toISOString() });
    }
  }

  private async store(manager: EntityManager, { accountId, changes }: ContactBook): Promise<boolean> {
    for (const part of chunks([...changes.removedPeople])) {
      await manager.delete(Contact, { account_id: accountId, id: In(part) });
      await manager.delete(ContactLog, { account_id: accountId, contact_id: In(part) });
    }
    const removed = [...changes.removedRecords, ...[...changes.records].filter(record => record.dropped).map(record => record.id)];
    for (const part of chunks(removed)) {
      await manager.delete(ContactSeparation, { account_id: accountId, record_a: In(part) });
      await manager.delete(ContactSeparation, { account_id: accountId, record_b: In(part) });
    }
    for (const part of chunks([...changes.removedRecords])) await manager.delete(ContactRecord, { account_id: accountId, id: In(part) });
    await this.write(manager, Contact, [...changes.people]);
    await this.write(manager, ContactRecord, [...changes.records]);
    const written = new Set(changes.renamed.size ? (await manager.createQueryBuilder(ContactWrite, 'w').select('DISTINCT w.connection_id', 'id').where('w.account_id = :accountId', { accountId }).getRawMany<{ id: string }>()).map(row => row.id) : []);
    for (const { connection_id, from, to } of changes.renamed) if (written.has(connection_id)) await manager.update(ContactWrite, { connection_id, external_id: from }, { external_id: to });
    for (const key of changes.together) {
      const [record_a, record_b] = key.split('|');
      await manager.delete(ContactSeparation, { account_id: accountId, record_a, record_b });
    }
    const apart = [...changes.apart].map(key => key.split('|')).filter(([a, b]) => !changes.removedRecords.has(a) && !changes.removedRecords.has(b));
    for (const part of chunks([...changes.logs].filter(log => !changes.removedPeople.has(log.contact_id)))) await manager.insert(ContactLog, part.map(log => ({ account_id: accountId, ...log })));
    for (const part of chunks(apart)) await manager.createQueryBuilder().insert().into(ContactSeparation).values(part.map(([record_a, record_b]) => ({ account_id: accountId, record_a, record_b }))).orIgnore().updateEntity(false).execute();
    return Object.values(changes).some(change => change.size > 0);
  }

  /** New and changed rows alike. */
  private async write<T extends ObjectLiteral>(manager: EntityManager, target: EntityTarget<T>, rows: T[]): Promise<void> {
    const columns = this.ds.getMetadata(target).columns.map(column => column.databaseName).filter(column => column !== 'id' && column !== 'created_at');
    for (const row of rows) Object.assign(row, { updated_at: new Date() });
    for (const part of chunks(rows)) await manager.createQueryBuilder().insert().into(target).values(part).orUpdate(columns, ['id']).updateEntity(false).execute();
  }

  async emit(accountId: string, change: ContactChange, contactId = ''): Promise<void> {
    const owner = await this.ownerOf(accountId);
    if (owner) activityEvents.emit('contact_update', { user_id: owner, change, contact_id: contactId, timestamp: new Date().toISOString() });
  }

  async flush(): Promise<void> {
    if (this.ds.options.type === 'sqljs' && this.ds.options.location) await flushSqljs(this.ds, true);
  }
}
