import { HttpException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, LessThan, Not } from 'typeorm';
import { z } from 'zod';
import { cleanTags, parseTags } from '../../common/tags';
import { Contact } from '../../entities/Contact';
import { ContactImport } from '../../entities/ContactImport';
import { ContactLog } from '../../entities/ContactLog';
import type { ContactSource } from '../../entities/ContactRecord';
import { akin, unite, type ApplyCounts, type ApplyOptions, type ApplyOutcome, type ContactBook, type ImportUndo, type Incoming } from './contact-book';
import { ContactBookService } from './contact-book.service';
import { digest } from './contact-names';
import { ContactPhotosService, photoDigest } from './contact-photos.service';
import { contactInput, type PersonData, type PersonLog } from './contact-types';
import { buildView, type ContactView } from './contact-view';
import { MAX_BACKUP_LOGS, type PeopleFile } from './files/people-file';
import { exportLocale, peopleXlsx } from './files/people-export';
import { readApart } from './files/read-apart';
import { COLUMN_FIELDS, type ColumnField } from './files/people-table';
import { writeVcard, type VcardPerson } from './files/vcard';

/** As large as an address book with its photos gets. */
export const MAX_IMPORT_BYTES = 100 * 1024 * 1024;
/** Taking an import back after so many days would also undo what nobody remembers. */
const UNDO_DAYS = 7;
const PREVIEW_PEOPLE = 200;
/** Ids that mean the same entry in every file are longer than this. Some programs number their cards from 1. */
const SHORT_ID = 16;

const importInput = z.object({
  source: z.enum(['phone', 'remember', 'file']).default('file'),
  /** Columns of a table as the owner assigned them: `0:name,3:mobile`. */
  map: z.string().max(2000).default('').transform((text, context) => new Map(text.split(',').filter(Boolean).map((part): [number, ColumnField] => {
    const [column, field] = part.split(':');
    if (!/^\d{1,3}$/.test(column) || !COLUMN_FIELDS.includes(field as ColumnField)) context.addIssue({ code: 'custom' });
    return [Number(column), field as ColumnField];
  }))),
});

export interface PreviewPerson { outcome: ApplyOutcome; name: string; company: string; phone: string; email: string; with?: { name: string; company: string; sources: ContactSource[] } }

/** Address books as files (docs/contacts.md): looked at before they are taken in, taken back with one click, and written as a backup. */
@Injectable()
export class ContactImportService {
  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly books: ContactBookService, private readonly photos: ContactPhotosService) {}

  /** What an import would do. Nothing is stored, the file neither. */
  async preview(accountId: string, bytes: Buffer, query: unknown) {
    const { file, source } = await this.read(bytes, query);
    const book = await this.books.load(accountId);
    const people: PreviewPerson[] = [];
    const rank: ApplyOutcome[] = ['added', 'joined', 'changed', 'trashed'];
    const counts = this.apply(book, file, source, new Map(), (item, outcome, person) => {
      if (outcome === 'same') return;
      const { name, jobs, phones, emails } = buildView([{ source, data: item.data }]);
      people.push({
        outcome, name, company: jobs[0]?.company ?? '', phone: phones[0]?.value ?? '', email: emails[0]?.value ?? '',
        // The columns of somebody who was here before still say who they were.
        ...(outcome === 'joined' && person.name ? { with: { name: person.name, company: person.company, sources: person.sources.split(',').filter(Boolean) as ContactSource[] } } : {}),
      });
    });
    return {
      format: file.format, columns: file.columns, empty: file.empty, total: file.people.length, counts,
      people: people.sort((a, b) => rank.indexOf(a.outcome) - rank.indexOf(b.outcome)).slice(0, PREVIEW_PEOPLE),
    };
  }

  async run(accountId: string, bytes: Buffer, query: unknown) {
    const { file, source } = await this.read(bytes, query);
    return this.books.change(accountId, undefined, async (book, manager) => {
      const photos = await this.photos.store(accountId, file.people.flatMap(person => person.photo ? [person.photo.bytes] : []), manager);
      const undo: ImportUndo = { created: [], changed: [], people: [], joined: [] };
      const counts = this.apply(book, file, source, photos, undefined, undo);
      // The same file again changes nothing, and the import before it can still be taken back.
      if (!undo.created.length && !undo.changed.length) return { id: null, counts };
      await manager.update(ContactImport, { account_id: accountId, undo: Not('') }, { undo: '' });
      const row = await manager.save(ContactImport, manager.create(ContactImport, { account_id: accountId, source, counts: { ...counts }, undo: JSON.stringify(undo) }));
      return { id: row.id, counts };
    });
  }

  /** Takes the newest import back. People who got a memo or tag since then stay. */
  async undo(accountId: string, id: string) {
    return this.books.change(accountId, undefined, async (book, manager) => {
      const row = await manager.findOneBy(ContactImport, { id: contactInput(z.string().uuid(), id), account_id: accountId });
      if (!row?.undo) throw new HttpException('contact_import_undone', 409);
      const result = book.undo(JSON.parse(row.undo));
      await manager.update(ContactImport, { id: row.id }, { state: 'undone', undo: '' });
      return result;
    });
  }

  /** The newest import of each kind, and whether it can be taken back. */
  async latest(accountId: string) {
    const rows = await this.ds.getRepository(ContactImport).createQueryBuilder('i').select(['i.id', 'i.source', 'i.state', 'i.counts', 'i.created_at'])
      .addSelect("CASE WHEN i.undo <> '' THEN 1 ELSE 0 END", 'can_undo').where('i.account_id = :accountId', { accountId }).orderBy('i.created_at', 'DESC').limit(50).getRawAndEntities();
    return rows.entities.map((row, at) => ({ id: row.id, source: row.source, state: row.state, counts: row.counts, created_at: row.created_at, can_undo: Number(rows.raw[at].can_undo) === 1 }))
      .filter((row, at, all) => all.findIndex(other => other.source === row.source) === at);
  }

  async forgetUndo(now = Date.now()): Promise<void> {
    await this.ds.getRepository(ContactImport).update({ undo: Not(''), created_at: LessThan(new Date(now - UNDO_DAYS * 86_400_000)) }, { undo: '' });
  }

  // ── Backup ──

  /** Everybody as one vCard file, in parts: photos make it large. */
  async *vcf(accountId: string): AsyncGenerator<string> {
    const [people, logs] = [await this.everybody(accountId), await this.logs(accountId)];
    for (let at = 0; at < people.length; at += 50) {
      const part = people.slice(at, at + 50);
      const photos = await this.photos.many(accountId, part.flatMap(person => person.photo_id ?? []));
      yield part.map(person => writeVcard({ ...person, photo: photos.get(person.photo_id ?? ''), logs: logs.get(person.id) })).join('');
    }
  }

  async xlsx(accountId: string, locale: unknown): Promise<Buffer> {
    return peopleXlsx(await this.everybody(accountId), exportLocale(locale));
  }

  private async everybody(accountId: string): Promise<(VcardPerson & { sources: string[]; photo_id: string | null })[]> {
    const people = await this.ds.getRepository(Contact).find({
      where: { account_id: accountId, state: 'active' }, order: { sort_key: 'ASC', id: 'ASC' }, select: ['id', 'view', 'memo', 'tags', 'favorite', 'sources', 'photo_id', 'sort_key', 'next_on', 'next_reason', 'next_repeat', 'next_from'],
    });
    return people.map(person => ({
      id: person.id, data: dataOf(JSON.parse(person.view)), memo: person.memo, tags: parseTags(person.tags), favorite: !!person.favorite, sources: person.sources.split(',').filter(Boolean), photo_id: person.photo_id,
      ...(person.next_on ? { next: { on: person.next_on, reason: person.next_reason, repeat: person.next_repeat, from: person.next_from } } : {}),
    }));
  }

  /** What is written about being in touch, the newest first, by who the person is now. */
  private async logs(accountId: string): Promise<Map<string, PersonLog[]>> {
    const joined = new Map((await this.ds.getRepository(Contact).find({ where: { account_id: accountId, state: 'merged' }, select: ['id', 'merged_into'] })).map(person => [person.id, person.merged_into]));
    const found = new Map<string, PersonLog[]>();
    for (const { contact_id, day, kind, note } of await this.ds.getRepository(ContactLog).find({ where: { account_id: accountId }, order: { day: 'DESC', created_at: 'DESC' } })) {
      const id = joined.get(contact_id) ?? contact_id;
      if (!found.has(id)) found.set(id, []);
      const logs = found.get(id)!;
      if (logs.length < MAX_BACKUP_LOGS) logs.push({ day, kind, note });
    }
    return found;
  }

  // ── Inside ──

  private async read(bytes: Buffer, query: unknown): Promise<{ file: PeopleFile; source: 'phone' | 'remember' | 'file' }> {
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new HttpException('contact_file_unreadable', 400);
    const { source, map } = contactInput(importInput, query);
    return { file: await readApart(bytes, map), source };
  }

  private apply(book: ContactBook, file: PeopleFile, source: 'phone' | 'remember' | 'file', photos: Map<string, string>, each?: ApplyOptions['each'], undo?: ImportUndo): ApplyCounts {
    const connection_id = `file:${source}`;
    const before = new Map([...book.records.values()].filter(record => record.connection_id === connection_id).map(record => [record.external_id, record.data]));
    const incoming = new Map<string, Incoming>();
    const cards = new Map<string, string>();
    let [same, trashed] = [0, 0];
    for (const person of file.people) {
      const known = person.backup ? whoIs(book, person.uid) : undefined;
      if (known && covers(book, known, person.data)) { if (known.state === 'trash') trashed++; else same++; continue; }
      let id = `uid:${person.uid}`;
      if (!person.backup) {
        const earlier = incoming.get(id)?.data ?? (before.has(id) ? JSON.parse(before.get(id)!) as PersonData : null);
        // An entry without a lasting id is known by all it says, and so is one whose id somebody else has.
        const says = `p:${digest(JSON.stringify(person.data)).slice(0, 40)}`;
        if (person.uid.length < SHORT_ID || (earlier && !akin(earlier, person.data))) id = says;
        // Phones can have one card many times over, each with an id of its own: that is one entry.
        id = cards.get(says) ?? id;
        cards.set(says, id);
      }
      const twin = incoming.get(id);
      if (twin) same++;
      const sha = person.photo && photoDigest(person.photo.bytes);
      incoming.set(id, {
        ...twin, external_id: id, source, data: twin ? unite(twin.data, person.data) : person.data, ...(known ? { contact_id: known.id } : {}),
        ...(sha && !twin?.photo ? { photo: { id: photos.get(sha) ?? null, src: `sha:${sha}` } } : {}),
        ...(person.own ? { own: { ...person.own, tags: cleanTags(person.own.tags ?? []) } } : {}),
      });
    }
    const counts = book.apply([...incoming.values()], { connection_id, mode: 'add', union: source === 'file', each }, undo);
    return { ...counts, same: counts.same + same, trashed: counts.trashed + trashed };
  }
}

const whoIs = (book: ContactBook, id: string): Contact | undefined => { const person = book.people.get(id); return person?.state === 'merged' ? book.people.get(person.merged_into) : person; };

const keysOf = (view: ContactView): string[] => [view.names, view.nicknames, view.phones, view.emails, view.jobs, view.addresses, view.urls, view.extras, view.groups, view.birthday ? [view.birthday] : []].flatMap(list => list.map(item => item.key));

/** Everything a card of a backup says is here already, or was taken away on purpose. */
function covers(book: ContactBook, person: Contact, data: PersonData): boolean {
  const view = book.viewOf(person);
  const here = new Set([...keysOf(view), ...book.cardOf(person).hidden ?? []]);
  const card = buildView([{ source: 'file', data }]);
  const bare = (text: string) => text.replace(/\s+/g, '');
  const notes = view.notes.map(note => bare(note.value)).join('');
  // Somebody without a name is exported under their company or number.
  return keysOf(card).every(key => here.has(key) || (key.startsWith('name:') && !view.names.length)) && card.notes.every(note => notes === bare(note.value) || notes.includes(bare(note.value)));
}

/** The view as one source would say it. */
function dataOf(view: ContactView): PersonData {
  const plain = <T extends { value: string; type: string; label?: string }>(items: T[]) => items.map(({ value, type, label }) => ({ value, type, ...(label ? { label } : {}) })) as Pick<T, 'value' | 'type' | 'label'>[];
  return {
    name: view.name, nickname: view.nicknames[0]?.value, reading: view.reading, phones: plain(view.phones), emails: plain(view.emails), addresses: plain(view.addresses), urls: plain(view.urls),
    jobs: view.jobs.map(({ company, department, title }) => ({ company, department, title })), birthday: view.birthday?.value, extras: view.extras.map(({ label, value }) => ({ label, value })),
    note: view.notes.map(note => note.value).join('\n\n'), groups: view.groups.map(group => group.value),
  };
}
