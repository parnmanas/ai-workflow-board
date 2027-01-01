import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import { z } from 'zod';
import { MAX_TAG_LENGTH, parseTags } from '../../common/tags';
import { Contact } from '../../entities/Contact';
import type { ContactSource } from '../../entities/ContactRecord';
import { ContactBookService } from './contact-book.service';
import type { PersonDays } from './contact-days';
import { findable, findPeople, type Findable } from './contact-find';
import { suggestPairs, type Suggestion } from './contact-suggest';
import { contactInput } from './contact-types';
import type { ContactView } from './contact-view';

/** What a row of the list shows. */
export interface ContactRow {
  id: string; name: string; company: string; title: string; phone: string; email: string; sources: ContactSource[]; photo: string | null;
  group: string; favorite: boolean; tags: string[]; notice: Contact['notice']; trashed_at: string | null;
}
interface Entry extends Findable { row: ContactRow; state: Contact['state']; order: string; company: string }
/** Somebody with a birthday or a date set. `called` is empty for who has no name: `name` is then their number. */
export interface PersonOfDays extends PersonDays { row: ContactRow; called: string }
interface Index { revision: number; entries: Entry[]; pairs: Suggestion[] | null; days: PersonOfDays[] | null }

const searchInput = z.strictObject({
  q: z.string().max(200).default(''),
  state: z.enum(['active', 'trash', 'gone']).default('active'),
  favorite: z.boolean().default(false),
  tag: z.string().max(MAX_TAG_LENGTH).default(''),
  company: z.string().max(200).default(''),
  limit: z.number().int().min(1).max(1000).default(100),
  offset: z.number().int().min(0).default(0),
});
export type ContactSearch = z.input<typeof searchInput>;

/** Lists of this many accounts stay in memory; the one used longest ago makes room. */
const MAX_ACCOUNTS = 20;
/** Shared by the screen, the agents' tools and the voice assistant, which each build their own service. */
const INDEXES = new WeakMap<DataSource, Map<string, Index>>();

/**
 * Finding people (docs/contacts.md). An account's list stays in memory until somebody changes a person (contact_settings.revision):
 * neither database can search Hangul by initials, and a whole address book is smaller than one photo of it.
 */
@Injectable()
export class ContactSearchService {
  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly books: ContactBookService) {}

  async search(accountId: string, input: unknown) {
    const { q, state, favorite, tag, company, limit, offset } = contactInput(searchInput, input);
    const { entries } = await this.index(accountId);
    const counts = { active: 0, trash: 0, gone: 0 };
    for (const entry of entries) {
      if (entry.state === 'trash') counts.trash++; else { counts.active++; if (entry.row.notice === 'gone') counts.gone++; }
    }
    const of = entries.filter(entry => (state === 'trash' ? entry.state === 'trash' : entry.state === 'active') && (state !== 'gone' || entry.row.notice === 'gone')
      && (!favorite || entry.row.favorite) && (!tag || entry.row.tags.includes(tag)) && (!company || entry.company === company));
    const found = q.trim() ? findPeople(of, q).sort((a, b) => a.score - b.score || Number(b.person.row.favorite) - Number(a.person.row.favorite)).map(item => item.person)
      : state === 'trash' ? [...of].sort((a, b) => (a.row.trashed_at ?? '') < (b.row.trashed_at ?? '') ? 1 : -1) : of;
    return { people: found.slice(offset, offset + limit).map(entry => entry.row), total: found.length, next_offset: offset + limit < found.length ? offset + limit : null, counts };
  }

  /** The companies and tags in use, most people first. */
  async filters(accountId: string) {
    const entries = (await this.index(accountId)).entries.filter(entry => entry.state === 'active');
    const companies = new Map<string, { names: Map<string, number>; count: number }>();
    const tags = new Map<string, number>();
    for (const { row, company } of entries) {
      for (const tag of row.tags) tags.set(tag, (tags.get(tag) ?? 0) + 1);
      if (!company) continue;
      const known = companies.get(company) ?? { names: new Map(), count: 0 };
      known.count++;
      known.names.set(row.company, (known.names.get(row.company) ?? 0) + 1);
      companies.set(company, known);
    }
    return {
      companies: [...companies].map(([key, { names, count }]) => ({ key, name: [...names].sort((a, b) => b[1] - a[1])[0][0], count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, 300),
      tags: [...tags].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      favorites: entries.filter(entry => entry.row.favorite).length,
    };
  }

  /** Pairs that may be one person. */
  async pairs(accountId: string): Promise<Suggestion[]> {
    const index = await this.index(accountId);
    return index.pairs ??= suggestPairs(await this.books.load(accountId));
  }

  /** Everybody of whom something may be due one day. */
  async days(accountId: string): Promise<PersonOfDays[]> {
    const index = await this.index(accountId);
    if (index.days) return index.days;
    const people = await this.ds.getRepository(Contact).createQueryBuilder('c').select(['c.id', 'c.view', 'c.next_on', 'c.next_reason', 'c.next_repeat', 'c.birthday_seen', 'c.created_at'])
      .where("c.account_id = :accountId AND c.state = 'active' AND (c.next_on <> '' OR c.view LIKE :born)", { accountId, born: '%"birthday":{%' }).getMany();
    const rows = new Map(index.entries.map(entry => [entry.row.id, entry.row]));
    return index.days = people.flatMap(({ id, view, next_on, next_reason, next_repeat, birthday_seen, created_at }) => {
      const { name, nicknames, jobs, birthday } = JSON.parse(view) as Partial<ContactView>;
      const row = rows.get(id);
      return row ? [{ row, called: name || nicknames?.[0]?.value || jobs?.[0]?.company || '', next_on, next_reason, next_repeat, birthday: birthday?.value ?? '', birthday_seen, favorite: row.favorite, created_at }] : [];
    });
  }

  private async index(accountId: string): Promise<Index> {
    let accounts = INDEXES.get(this.ds);
    if (!accounts) INDEXES.set(this.ds, accounts = new Map());
    const { revision } = await this.books.settings(accountId);
    let index = accounts.get(accountId);
    if (index?.revision !== revision) index = { revision, entries: await this.read(accountId), pairs: null, days: null };
    accounts.delete(accountId);
    accounts.set(accountId, index!);
    if (accounts.size > MAX_ACCOUNTS) accounts.delete(accounts.keys().next().value!);
    return index!;
  }

  private async read(accountId: string): Promise<Entry[]> {
    const people = await this.ds.getRepository(Contact).find({
      where: { account_id: accountId, state: In(['active', 'trash']) },
      select: ['id', 'state', 'name', 'company', 'title', 'phone', 'email', 'sources', 'photo_id', 'group_key', 'sort_key', 'company_key', 'search_text', 'memo', 'tags', 'favorite', 'notice', 'trashed_at'],
    });
    return people.map(person => {
      const tags = parseTags(person.tags);
      return {
        ...findable(person.search_text, person.memo, tags), state: person.state, order: `${person.sort_key} ${person.id}`, company: person.company_key,
        row: {
          id: person.id, name: person.name, company: person.company, title: person.title, phone: person.phone, email: person.email, sources: person.sources.split(',').filter(Boolean) as ContactSource[],
          photo: person.photo_id, group: person.group_key, favorite: !!person.favorite, tags, notice: person.notice, trashed_at: person.trashed_at,
        },
      };
    }).sort((a, b) => a.order < b.order ? -1 : 1);
  }
}
