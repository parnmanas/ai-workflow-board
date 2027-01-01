import { HttpException, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, type EntityManager, LessThanOrEqual } from 'typeorm';
import { z } from 'zod';
import { Contact } from '../../entities/Contact';
import { ContactCall } from '../../entities/ContactCall';
import { ContactConnection } from '../../entities/ContactConnection';
import { ContactRecord } from '../../entities/ContactRecord';
import { ContactWrite } from '../../entities/ContactWrite';
import { decryptStrict, encrypt } from '../../services/encryption.service';
import type { ApplyCounts, ApplyOptions, ContactBook, Incoming } from './contact-book';
import { ContactBookService } from './contact-book.service';

/** A source that suddenly lacks most of its people is more likely in trouble than tidied up: then the owner is asked first. */
const MANY = 20;
const LEASE_MS = 10 * 60_000;
const nowIso = (ms = 0) => new Date(Date.now() + ms).toISOString();

/** What else an import does: `after` adds to the same change. */
export interface TakeMore extends Pick<ApplyOptions, 'added' | 'changed' | 'gone'> { after?: (book: ContactBook) => void | Promise<void> }

export class ContactLinkError extends Error { constructor(readonly code: 'many_gone') { super(code); } }

/** Google accounts and phones that people come from (docs/contacts.md): what both have in common. */
@Injectable()
export class ContactLinksService {
  readonly logger = new Logger('Contacts');

  constructor(@InjectDataSource() readonly ds: DataSource, readonly books: ContactBookService) {}

  rows() { return this.ds.getRepository(ContactConnection); }

  async owned(accountId: string, id: string): Promise<ContactConnection> {
    const row = z.string().uuid().safeParse(id).success ? await this.rows().findOneBy({ id, account_id: accountId }) : null;
    if (!row) throw new HttpException('contact_connection_not_found', 404);
    return row;
  }

  read<T>(row: ContactConnection): Partial<T> { return row.encrypted_data ? JSON.parse(decryptStrict(row.encrypted_data)) : {}; }
  seal(data: object): string { return encrypt(JSON.stringify(data)); }

  async ownerIsActive(accountId: string): Promise<boolean> { return !!await this.books.owner(accountId); }

  /** Connects a source, or the same one again. Only these values: an import can be at it now, and lets go of the connection by itself. */
  async connect(key: Pick<ContactConnection, 'account_id' | 'provider' | 'external_account'>, before: ContactConnection | null, values: Partial<ContactConnection>): Promise<string> {
    if (before && (await this.rows().update({ id: before.id }, values)).affected === 1) return before.id;
    return (await this.rows().save({ ...key, ...values })).id;
  }

  /** Talks with a source: one import, or one run of writing there, at a time. */
  async alone<T>(row: ContactConnection, work: () => Promise<T>, what: '' | 'write:' = ''): Promise<T> {
    const lease = what + randomUUID();
    const taken = await this.rows().update({ id: row.id, lease_until: LessThanOrEqual(nowIso()) }, { lease_token: lease, lease_until: nowIso(LEASE_MS) });
    if (taken.affected !== 1) throw new HttpException('contact_syncing', 409);
    try { return await work(); }
    finally { await this.rows().update({ id: row.id, lease_token: lease }, { lease_token: '', lease_until: '' }); await this.books.flush(); }
  }

  /** What a source says now: everybody it has, or with `deleted` only what changed. */
  take(row: ContactConnection, incoming: Incoming[], deleted: string[] | null, confirmed: boolean, more: (book: ContactBook, row: ContactConnection, manager: EntityManager) => TakeMore | Promise<TakeMore> = () => ({})): Promise<ApplyCounts> {
    return this.books.change(row.account_id, undefined, async (book, manager) => {
      const mine = recordsOf(book, row.id);
      const named = new Set(deleted ?? incoming.flatMap(item => [item.external_id, ...item.previous_ids ?? []]));
      const gone = mine.filter(record => named.has(record.external_id) === !!deleted).length;
      if (!confirmed && mine.length >= MANY && gone > mine.length / 2) throw new ContactLinkError('many_gone');
      // As the connection is now: the owner can have turned the writing on or off since the source was asked.
      const { after, ...told } = await more(book, await manager.findOneBy(ContactConnection, { id: row.id }) ?? row, manager);
      const counts = book.apply(incoming, { connection_id: row.id, mode: deleted ? 'changes' : 'full', ...(deleted ? { deleted } : {}), ...told });
      await after?.(book);
      return counts;
    });
  }

  /** The entries of a source by its own ids: whose they are, and which picture each has. */
  async entries(row: ContactConnection): Promise<Map<string, Pick<ContactRecord, 'id' | 'external_id' | 'contact_id' | 'home_id' | 'photo_src' | 'written_at'>>> {
    const records = await this.ds.getRepository(ContactRecord).find({ where: { account_id: row.account_id, connection_id: row.id }, select: ['id', 'external_id', 'contact_id', 'home_id', 'photo_src', 'written_at'] });
    return new Map(records.map(record => [record.external_id, record]));
  }

  /**
   * Forgets the keys. The people stay, or with `purge` go to the trash unless the owner wrote something about them: those become
   * entries of AWB.
   */
  async disconnect(accountId: string, id: string, purge: boolean): Promise<void> {
    const row = await this.owned(accountId, id);
    await this.alone(row, async () => {
      if (!purge) {
        await this.rows().update({ id: row.id }, { status: 'disconnected', auto_sync: false, next_sync_at: null, encrypted_data: '', ingest_token_hash: null, last_error: '', failures: 0, write_mode: '', write_next_at: null, write_error: '', write_left: 0 });
        return;
      }
      await this.books.change(accountId, undefined, async (book, manager) => {
        const people = new Set(recordsOf(book, row.id).map(record => book.people.get(record.contact_id)!));
        book.apply([], { connection_id: row.id, mode: 'full' });
        for (const person of people) if (person.notice === 'gone') book.keep(person);
        await manager.delete(ContactWrite, { connection_id: row.id });
        await manager.delete(ContactCall, { connection_id: row.id });
        await manager.delete(ContactConnection, { id: row.id });
      });
    });
    await this.books.emit(accountId, 'connections');
  }

  /**
   * Who each connection and source has, and with how many entries: one person can have several business cards. Counted here and
   * not by a join: ids are uuid in one table and text in the other, and right after a large import PostgreSQL would compare
   * everybody with everybody.
   */
  async people(accountId: string): Promise<{ connection: string; source: string; entries: Map<string, number> }[]> {
    const active = new Set((await this.ds.getRepository(Contact).createQueryBuilder('c').select('c.id', 'id').where("c.account_id = :accountId AND c.state = 'active'", { accountId }).getRawMany()).map(row => row.id));
    const records = await this.ds.getRepository(ContactRecord).createQueryBuilder('r').select('r.contact_id', 'person').addSelect('r.connection_id', 'connection').addSelect('r.source', 'source')
      .where('r.account_id = :accountId AND r.dropped = :no AND r.missing_at IS NULL', { accountId, no: false }).getRawMany();
    const people = new Map<string, { connection: string; source: string; entries: Map<string, number> }>();
    for (const { person, connection, source } of records) {
      if (!active.has(person)) continue;
      const key = `${connection} ${source}`;
      const known = people.get(key) ?? { connection, source, entries: new Map<string, number>() };
      people.set(key, known);
      known.entries.set(person, (known.entries.get(person) ?? 0) + 1);
    }
    return [...people.values()];
  }
}

export const recordsOf = (book: ContactBook, connectionId: string) => [...book.records.values()].filter(record => record.connection_id === connectionId && !record.dropped && !record.missing_at);
