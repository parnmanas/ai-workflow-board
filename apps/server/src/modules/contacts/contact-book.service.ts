import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, EntityTarget, In, ObjectLiteral } from 'typeorm';
import { flushSqljs } from '../../db';
import { Account } from '../../entities/Account';
import { Contact } from '../../entities/Contact';
import { ContactRecord } from '../../entities/ContactRecord';
import { ContactSeparation } from '../../entities/ContactSeparation';
import { ContactSettings, type ContactAgentAccess } from '../../entities/ContactSettings';
import { activityEvents } from '../../services/activity.service';
import { ContactBook } from './contact-book';

/** Rows per statement: well below what SQLite and PostgreSQL take, and few enough round trips for thousands of people. */
const ROWS = 200;
const chunks = <T>(items: T[], size = ROWS): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, at) => items.slice(at * size, (at + 1) * size));

/** What changed, for the owner's other screens; ids only. */
export type ContactChange = 'people' | 'person' | 'connections';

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

  async settings(accountId: string): Promise<ContactSettings> {
    return await this.ds.getRepository(ContactSettings).findOneBy({ account_id: accountId }) ?? Object.assign(new ContactSettings(), { account_id: accountId, agent_access: 'all', revision: 0 });
  }

  /** Which agents may look at the contacts. */
  async setAgentAccess(accountId: string, agent_access: ContactAgentAccess): Promise<void> {
    await this.change(accountId, [], (_book, manager) => manager.update(ContactSettings, { account_id: accountId }, { agent_access }), 'connections');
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
    return new ContactBook(accountId, people, records, separations);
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
        await manager.createQueryBuilder().insert().into(ContactSettings).values({ account_id: accountId, agent_access: 'all', revision: 0 }).orIgnore().updateEntity(false).execute();
        const settings = await manager.findOneOrFail(ContactSettings, {
          where: { account_id: accountId }, ...(this.ds.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {}),
        });
        const book = await this.load(accountId, only, manager);
        const value = await work(book, manager);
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

  private async store(manager: EntityManager, { accountId, changes }: ContactBook): Promise<boolean> {
    for (const part of chunks([...changes.removedPeople])) await manager.delete(Contact, { account_id: accountId, id: In(part) });
    const removed = [...changes.removedRecords, ...[...changes.records].filter(record => record.dropped).map(record => record.id)];
    for (const part of chunks(removed)) {
      await manager.delete(ContactSeparation, { account_id: accountId, record_a: In(part) });
      await manager.delete(ContactSeparation, { account_id: accountId, record_b: In(part) });
    }
    for (const part of chunks([...changes.removedRecords])) await manager.delete(ContactRecord, { account_id: accountId, id: In(part) });
    await this.write(manager, Contact, [...changes.people]);
    await this.write(manager, ContactRecord, [...changes.records]);
    for (const key of changes.together) {
      const [record_a, record_b] = key.split('|');
      await manager.delete(ContactSeparation, { account_id: accountId, record_a, record_b });
    }
    const apart = [...changes.apart].map(key => key.split('|')).filter(([a, b]) => !changes.removedRecords.has(a) && !changes.removedRecords.has(b));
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
