import { HttpException, Injectable } from '@nestjs/common';
import { type EntityManager, type FindOptionsWhere, In, IsNull, LessThan, Not } from 'typeorm';
import { z } from 'zod';
import { Contact } from '../../../entities/Contact';
import { ContactConnection } from '../../../entities/ContactConnection';
import { ContactRecord } from '../../../entities/ContactRecord';
import { ContactSettings } from '../../../entities/ContactSettings';
import { ContactWrite, type ContactWriteState } from '../../../entities/ContactWrite';
import type { ContactBook, Incoming } from '../contact-book';
import { ContactLinksService, recordsOf } from '../contact-links.service';
import { ContactSearchService } from '../contact-search.service';
import { contactInput } from '../contact-types';
import { isByAwb } from '../contact-view';
import { ContactGoogleService, isOld, mayWrite, type AskGoogle, type GoogleData } from './contact-google.service';
import { addedLike, atGoogle, type GoogleChoice } from './google-choice';
import { GoogleError } from './google-client';
import { changedAt, incomingOf, type GoogleGroup, type GooglePerson } from './google-people';
import { arrived, markOf, newSteps, SHOWN, sidesOf, written } from './google-words';
import { fieldsAfter, isWritten, justWritten, KEYS, keysOfSteps, rawFields, stepsBack, type RawFields, type WriteStep } from './google-write';

const MINUTE = 60_000;
/** One run ends well before its lease does; the next minute goes on. */
const RUN_MS = 4 * MINUTE;
/** Older than this, what Google has is asked for before anything is written there. */
const FRESH_MS = 5 * MINUTE;
/** So long after an answer was lost Google surely tells what it has of somebody, and its lists who is new. */
const SETTLED_MS = 10 * MINUTE;
const LISTED_MS = 60 * MINUTE;
const TOLD_MS = 5_000;
/** What was there before can be put back for so long. */
export const WRITES_KEPT_DAYS = 30;
/** Asking Google again changes nothing: the owner has to do something. */
const NEEDS_OWNER = ['reconnect', 'scope'];

const nowIso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const people = z.array(z.string().uuid()).max(20_000);
const choice = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('') }),
  /** Yes to what was shown at this `revision` of the contacts, without the people in `leave` and with those in `take`. */
  z.strictObject({ mode: z.literal('on'), revision: z.number().int().min(0), leave: people.default([]), take: people.default([]) }),
]);

/** Somebody whom Google does not know as AWB does; without a `record` they are not there at all. `out`: and that is to stay so. */
interface Todo { person: Contact; record: ContactRecord | null; steps: WriteStep[]; mark: string; out: boolean }
interface Run { row: ContactConnection; ask: AskGoogle; groups: () => Promise<Map<string, GoogleGroup>> }
/** `later`: Google does not show the last change yet. `gone`: the person is not there any more. */
type Outcome = 'written' | 'same' | 'later' | 'gone' | 'refused';

const codeOf = (error: unknown) => error instanceof GoogleError ? error.code : null;
const row = ({ id, name, company, photo_id }: Contact) => ({ id, name, company, photo: photo_id });
/** Also who is in the trash: they can come back from there. */
const everybody = (book: ContactBook): Contact[] => [...book.people.values()].filter(person => person.state !== 'merged');
/** A step as the owner sees it. */
const shown = ({ field, from, to }: WriteStep): WriteStep => ({ field, from, to });
/** One line for each person: two entries of theirs that lose the same number say it once. */
function linesOf(todo: Todo[]) {
  const lines = new Map<string, ReturnType<typeof row> & { out: boolean; steps: WriteStep[] }>();
  for (const { person, steps, out } of todo) {
    const line = lines.get(person.id) ?? { ...row(person), out, steps: [] };
    lines.set(person.id, line);
    line.steps.push(...steps.map(shown).filter(step => !line.steps.some(other => JSON.stringify(other) === JSON.stringify(step))));
  }
  return [...lines.values()];
}

/**
 * What the owner changes in AWB, at Google as well (docs/contacts.md). Off until they turn it on and have seen everything that
 * would change. Google's people are never deleted or joined. Every write reads the person first, and what was there is kept.
 */
@Injectable()
export class ContactGoogleWriterService {
  private ticking = false;
  /** Google allows about ninety writes a minute and wants one after the other. Nobody waits for this but the tests. */
  pace = 1_200;

  constructor(private readonly links: ContactLinksService, private readonly google: ContactGoogleService, private readonly finder: ContactSearchService) {}

  private writes() { return this.links.ds.getRepository(ContactWrite); }

  private async owned(accountId: string, id: string): Promise<ContactConnection> {
    const connection = await this.links.owned(accountId, id);
    if (connection.provider !== 'google') throw new HttpException('contact_input', 400);
    return connection;
  }

  // ── What the owner sees and decides ──

  /** For the line of a Google account in the window of sources. */
  async status(connection: ContactConnection) {
    const now = nowIso(), { lease_until, lease_token, write_next_at, write_error, last_error } = connection;
    return {
      mode: connection.write_mode, allowed: connection.status !== 'disconnected' && mayWrite(this.links.read<GoogleData>(connection)), error: connection.write_error, left: connection.write_left,
      /** At it, or about to be. */
      busy: (lease_until > now && lease_token.startsWith('write:')) || (!!write_next_at && write_next_at <= now && !write_error && !last_error),
      written: await this.writes().countBy({ connection_id: connection.id, state: Not('sending') }), undoable: await this.undoable(connection.id),
    };
  }

  private undoable(id: string): Promise<number> { return this.writes().countBy({ connection_id: id, state: 'done', kind: 'change' }); }

  /** Everything that would be different at Google, and who is not there. `busy`: Google is asked first for what it has now. */
  async review(accountId: string, id: string) {
    const connection = await this.owned(accountId, id);
    const { revision } = await this.links.books.settings(accountId);
    const reads = connection.lease_until > nowIso(), old = connection.status === 'connected' && !isFresh(connection);
    if (old && !reads) this.google.begin(accountId, id);
    if (old || reads) return { busy: true, revision, changes: [], added: [], others: [], undecided: 0 };
    const todo = await this.plan(connection);
    const open = await this.undecided(accountId, todo);
    const there = new Set((await this.links.ds.getRepository(ContactRecord).createQueryBuilder('r').select('DISTINCT r.contact_id', 'id').where('r.connection_id = :id AND r.missing_at IS NULL AND r.dropped = :no', { id, no: false }).getRawMany<{ id: string }>()).map(item => item.id));
    const listed = new Set(todo.filter(({ record }) => !record).map(({ person }) => person.id));
    const all = await this.links.ds.getRepository(Contact).find({ where: { account_id: accountId, state: 'active' }, select: ['id', 'name', 'company', 'photo_id', 'sources', 'sort_key'] });
    return {
      busy: false, revision, changes: linesOf(todo.filter(item => item.record)), added: linesOf(todo.filter(item => !item.record && !open.has(item.person.id))),
      /** People of other sources. The owner picks who of them goes to Google. */
      others: all.filter(person => !there.has(person.id) && !listed.has(person.id)).sort(byName).map(person => ({ ...row(person), sources: person.sources.split(',') })),
      undecided: [...open].filter(id => listed.has(id)).length,
    };
  }

  async set(accountId: string, id: string, input: unknown): Promise<void> {
    const wanted = contactInput(choice, input);
    const connection = await this.owned(accountId, id);
    if (wanted.mode === 'on') {
      if (!mayWrite(this.links.read<GoogleData>(connection))) throw new HttpException('contact_google_consent', 409);
      const [leave, take] = [new Set(wanted.leave), new Set(wanted.take)];
      const [words, takesNew] = [await this.withWords(connection), await this.takesNew(connection)];
      await this.links.books.change(accountId, [...new Set([...leave, ...take, ...words])], async (book, manager) => {
        // Somebody changed something since the list was made: nobody has seen that.
        if ((await manager.findOneByOrFail(ContactSettings, { account_id: accountId })).revision !== wanted.revision) throw new HttpException('contact_review_changed', 409);
        for (const person of everybody(book)) {
          // The list does not have who is in the trash.
          if (leave.has(person.id) || (person.state === 'trash' && this.todoOf(book, person, id, takesNew).length)) this.choose(book, person, id, 'no');
          else if (take.has(person.id)) this.choose(book, person, id, this.place(book, person, id));
          this.seen(book, person, id);
        }
        await manager.update(ContactConnection, { id }, { write_mode: 'on', write_error: '', write_next_at: nowIso() });
      }, 'connections');
      this.start(connection);
      return;
    }
    await this.links.rows().update({ id }, { write_mode: '', write_error: '', write_left: 0 });
    await this.links.books.flush();
    await this.links.books.emit(accountId, 'connections');
  }

  /** What was written in the last thirty days, newest first, and who is left out, with what Google does not have of them. */
  async history(accountId: string, id: string, limit: number, offset: number) {
    const connection = await this.owned(accountId, id);
    const [writes, total] = await this.writes().findAndCount({ where: { connection_id: id, state: Not('sending') }, order: { created_at: 'DESC', id: 'DESC' }, take: limit, skip: offset });
    const whose = await this.whose(connection, writes);
    return {
      total, undoable: await this.undoable(id),
      writes: writes.map(write => {
        const person = whose(write);
        return { id: write.id, kind: write.kind, state: write.state, at: write.created_at, google_id: write.external_id.replace(/^people\//, ''), person: person ? row(person) : null, steps: (JSON.parse(write.steps) as WriteStep[]).map(shown) };
      }),
      out: linesOf((await this.plan(connection)).filter(item => item.out)),
    };
  }

  /**
   * Puts back what was there before, for some writes or for all. What was written to the same entry later goes first, also what is
   * on its way now. From then on AWB leaves these people alone at Google.
   */
  async undo(accountId: string, id: string, input: unknown): Promise<void> {
    const { ids } = contactInput(z.strictObject({ ids: people.optional() }), input ?? {});
    const connection = await this.owned(accountId, id);
    const done = await this.writes().find({ where: { connection_id: id, state: In(['done', 'sending', 'undo']), kind: 'change' }, select: ['id', 'contact_id', 'external_id', 'created_at'] });
    const since = new Map<string, number>();
    for (const write of done) if (!ids || ids.includes(write.id)) since.set(write.external_id, Math.min(since.get(write.external_id) ?? Infinity, +new Date(write.created_at)));
    const back = done.filter(write => +new Date(write.created_at) >= (since.get(write.external_id) ?? Infinity));
    if (!back.length) return;
    const whose = await this.whose(connection, back);
    await this.links.books.change(accountId, [...new Set(back.flatMap(write => whose(write)?.id ?? []))], async (book, manager) => {
      for (const person of everybody(book)) this.choose(book, person, id, 'no');
      for (let at = 0; at < back.length; at += 500) await manager.update(ContactWrite, { id: In(back.slice(at, at + 500).map(write => write.id)) }, { state: 'undo' });
      await manager.update(ContactConnection, { id }, { write_next_at: nowIso(), write_error: '' });
    }, 'connections');
    this.start(connection);
  }

  /** People who were left out are written about again: what the list of them says. */
  async back(accountId: string, id: string, input: unknown): Promise<void> {
    const { ids } = contactInput(z.strictObject({ ids: people.min(1) }), input);
    const connection = await this.owned(accountId, id);
    await this.links.books.change(accountId, ids, async (book, manager) => {
      for (const person of book.active()) {
        this.choose(book, person, id, this.place(book, person, id));
        this.seen(book, person, id);
      }
      await manager.update(ContactConnection, { id }, { write_next_at: nowIso() });
    }, 'connections');
    this.start(connection);
  }

  /**
   * Before a connection goes: writes no more there. What the owner has taken back and Google still has comes first, for without the
   * connection nobody can put it back. With `purge` the list of what was written goes as well.
   */
  async leave(connection: ContactConnection, purge: boolean): Promise<void> {
    const check = async () => {
      const now = await this.links.owned(connection.account_id, connection.id), errors = [now.write_error, now.last_error].filter(Boolean);
      const able = now.status !== 'disconnected' && mayWrite(this.links.read<GoogleData>(now)) && !errors.some(error => NEEDS_OWNER.includes(error)) && (purge || !errors.length);
      if (able && await this.writes().countBy({ connection_id: now.id, state: 'undo' })) throw new HttpException('contact_taking_back', 409);
    };
    await check();
    if (!connection.write_mode && !connection.write_next_at) return;
    await this.stop(connection);
    await check().catch(async error => { await this.links.rows().update({ id: connection.id }, { write_mode: connection.write_mode }); throw error; });
  }

  /** Writes no more, and waits for the one that is on its way. */
  private async stop(connection: ContactConnection): Promise<void> {
    await this.links.rows().update({ id: connection.id }, { write_mode: '', write_left: 0 });
    for (let waited = 0; waited < 15_000; waited += 100) {
      const now = await this.links.rows().findOneBy({ id: connection.id });
      if (!now?.lease_token.startsWith('write:') || now.lease_until <= nowIso()) return;
      await sleep(100);
    }
  }

  /** What is older than thirty days is nobody's to take back, unless they have asked for it and Google could not be reached since. */
  async forget(now = Date.now()): Promise<void> {
    const old: FindOptionsWhere<ContactWrite> = { created_at: LessThan(new Date(now - WRITES_KEPT_DAYS * 24 * 60 * MINUTE)) };
    await this.writes().delete({ ...old, state: Not('undo') });
    const closed = await this.links.rows().findBy({ provider: 'google', status: 'disconnected' });
    if (closed.length) await this.writes().delete({ ...old, connection_id: In(closed.map(connection => connection.id)) });
  }

  // ── Who is waiting ──

  private choose(book: ContactBook, person: Contact, id: string, what: GoogleChoice | ''): void {
    if (atGoogle(person, id) === what) return;
    // No source has them any more, and the owner wants them at Google: so they are to stay.
    if (what === 'add' && person.notice === 'gone') book.keep(person);
    book.choose(person, id, what);
  }

  /** The choice about somebody who is to be written about. */
  private place(book: ContactBook, person: Contact, id: string): 'add' | '' { return recordsOf(book, id).some(record => record.contact_id === person.id) ? '' : 'add'; }

  /** The owner has seen in a list what is to be written about somebody. */
  private seen(book: ContactBook, person: Contact, id: string): void {
    for (const { record, out } of this.todoOf(book, person, id, false)) if (record && !out) { record.written_mark = SHOWN; book.changes.records.add(record); }
  }

  /** Everybody about whom AWB and Google do not agree: first who is there, then who is not, each by name. With `only`, of these people. */
  private async plan(connection: ContactConnection, only?: string[]): Promise<Todo[]> {
    const ids = only ?? await this.withWords(connection);
    if (!ids.length) return [];
    const [book, takesNew] = [await this.links.books.load(connection.account_id, ids), await this.takesNew(connection)];
    const todo = book.active().sort(byName).flatMap(person => this.todoOf(book, person, connection.id, takesNew));
    return [...todo.filter(item => item.record), ...todo.filter(item => !item.record)];
  }

  /** Of whom AWB has words of its own or wrote something there, also in the trash, and who is to be added. */
  private async withWords({ id, account_id: account }: ContactConnection): Promise<string[]> {
    const query = <T extends object>(entity: new () => T, alias: string) => this.links.ds.getRepository(entity).createQueryBuilder(alias);
    return [...new Set([
      ...await query(ContactRecord, 'r').select('DISTINCT r.contact_id', 'id').where("r.account_id = :account AND r.contact_id <> '' AND ((r.source IN ('manual', 'card') AND r.kept = :no) OR (r.connection_id = :id AND r.written_for <> '{}'))", { account, id, no: false }).getRawMany<{ id: string }>(),
      ...await query(Contact, 'c').select('c.id', 'id').where("c.account_id = :account AND c.state <> 'merged' AND (c.own <> '{}' OR c.google LIKE :added)", { account, added: addedLike(id) }).getRawMany<{ id: string }>(),
    ].map(item => item.id))];
  }

  /** With several Google accounts, somebody new goes to the first one AWB writes to. */
  private async takesNew(connection: ContactConnection): Promise<boolean> {
    const age = ({ created_at, id }: ContactConnection) => `${new Date(created_at).toISOString()} ${id}`;
    return (await this.links.rows().findBy({ account_id: connection.account_id, provider: 'google', write_mode: 'on', id: Not(connection.id) })).every(other => age(other) > age(connection));
  }

  private todoOf(book: ContactBook, person: Contact, id: string, takesNew: boolean): Todo[] {
    const [records, card, choice] = [book.recordsOf(person), book.cardOf(person), atGoogle(person, id)];
    const mark = markOf(records, card), sides = sidesOf(records, card, id);
    if (sides.length) return sides.filter(({ record, steps }) => steps.length && record.written_mark !== mark).map(({ record, steps }) => ({ person, record, steps, mark, out: choice === 'no' }));
    return choice === 'add' || (takesNew && records.every(isByAwb)) ? [{ person, record: null, steps: newSteps(person, records, card, book.viewOf(person)), mark, out: choice === 'no' || choice === 'gone' }] : [];
  }

  /** Somebody new who may be a person that is here already. Added now, they would be at Google twice; the owner answers first. */
  private async undecided(accountId: string, todo: Todo[]): Promise<Set<string>> {
    if (todo.every(item => item.record)) return new Set();
    return new Set((await this.finder.pairs(accountId)).flatMap(pair => [pair.a, pair.b]));
  }

  /** Who these people are now; one who was joined into another is that one. */
  private async whoNow(accountId: string, ids: string[]): Promise<Map<string, Contact>> {
    const find = async (ids: string[]): Promise<Contact[]> => ids.length ? this.links.ds.getRepository(Contact).findBy({ account_id: accountId, id: In([...new Set(ids)]) }) : [];
    const found = await find(ids);
    const joined = new Map((await find(found.filter(person => person.state === 'merged').map(person => person.merged_into))).map(person => [person.id, person]));
    return new Map(found.flatMap(person => { const now = person.state === 'merged' ? joined.get(person.merged_into) : person; return now ? [[person.id, now] as const] : []; }));
  }

  /** Whom writes are about now: whose entry it is, or where there is none here, who they were then. */
  private async whose(connection: ContactConnection, writes: Pick<ContactWrite, 'contact_id' | 'external_id'>[]): Promise<(write: Pick<ContactWrite, 'contact_id' | 'external_id'>) => Contact | undefined> {
    const entries = writes.length ? await this.links.entries(connection) : new Map<string, never>();
    const idOf = ({ contact_id, external_id }: Pick<ContactWrite, 'contact_id' | 'external_id'>): string => (entries.get(external_id) as ContactRecord | undefined)?.contact_id || contact_id;
    const now = await this.whoNow(connection.account_id, writes.map(idOf));
    return write => now.get(idOf(write));
  }

  // ── Writing ──

  private start(connection: ContactConnection): void { setTimeout(() => void this.run(connection.account_id, connection.id).catch(() => { /* The next minute tries again. */ }), 0).unref(); }

  /** Every minute: where somebody was changed since everything was written, or something is left from before. */
  async tick(): Promise<void> {
    if (this.ticking || !this.links.ds.isInitialized) return;
    this.ticking = true;
    try {
      const now = nowIso();
      const rows = (await this.links.rows().find({ where: [{ provider: 'google', write_mode: 'on' }, { provider: 'google', write_next_at: Not(IsNull()) }] }))
        .filter(item => item.status !== 'disconnected' && item.lease_until <= now && (item.write_next_at ?? '') <= now && !NEEDS_OWNER.includes(item.write_error));
      await Promise.all(rows.map(async item => {
        if (item.write_next_at || (await this.links.books.settings(item.account_id)).revision !== item.write_revision) await this.run(item.account_id, item.id);
      }).map(run => run.catch(() => { /* As above. */ })));
    } finally { this.ticking = false; }
  }

  async run(accountId: string, id: string): Promise<void> {
    let connection = await this.owned(accountId, id);
    // While Google cannot be read, it is not written to either.
    if (connection.status === 'disconnected' || connection.last_error) return;
    if (connection.write_mode === 'on' && !isFresh(connection) && (await this.plan(connection)).some(item => !item.out)) {
      await this.google.sync(accountId, id);
      connection = await this.owned(accountId, id);
    }
    await this.links.alone(connection, () => this.work(connection), 'write:').finally(() => this.links.books.emit(accountId, 'connections'));
  }

  private async work(connection: ContactConnection): Promise<void> {
    const { id, account_id: account } = connection;
    const { revision } = await this.links.books.settings(account);
    const data = this.links.read<GoogleData>(connection) as GoogleData;
    const end = Date.now() + RUN_MS;
    let result: Partial<ContactConnection>;
    let wrote = 0;
    try {
      const ask = await this.google.open(connection, data);
      let groups: Promise<Map<string, GoogleGroup>> | undefined;
      const run: Run = { row: connection, ask, groups: () => groups ??= ask((client, token) => client.groups(token)) };
      const unsure = await this.findAnswers(run);
      let more = unsure.people.size + unsure.entries.size > 0, stopped = false;
      /** Between two people: a moment's rest, and whether to go on. */
      const goesOn = async () => {
        if (wrote) await sleep(this.pace);
        const now = await this.links.rows().findOneBy({ id });
        return !!now && Date.now() < end && !(now.next_sync_at && now.next_sync_at <= nowIso()) && now.encrypted_data === connection.encrypted_data ? now : null;
      };
      /** Entries that Google can still show as they were before AWB's last change. What came before that waits as well. */
      const held = unsure.entries;
      for (const write of await this.writes().find({ where: { connection_id: id, state: 'undo' }, order: { created_at: 'DESC', id: 'DESC' } })) {
        if (held.has(write.external_id)) continue;
        if (!await goesOn()) { more = stopped = true; break; }
        if (await this.takeBack(run, write) === 'later') { held.add(write.external_id); more = true; }
        wrote++;
      }
      const todo = connection.write_mode === 'on' && !stopped ? (await this.plan(connection)).filter(item => !item.out && !unsure.people.has(item.person.id) && !held.has(item.record?.external_id ?? '')) : [];
      const open = await this.undecided(account, todo);
      const queue = todo.filter(item => item.record || !open.has(item.person.id));
      let told = 0, refused = 0, off = false, looked = false;
      for (const [at, item] of queue.entries()) {
        const now = await goesOn();
        off = now?.write_mode !== 'on' && !!now;
        if (!now || off) { more = true; break; }
        if (Date.now() > told + TOLD_MS) { told = Date.now(); await this.links.rows().update({ id }, { write_left: queue.length - at }); await this.links.books.emit(account, 'connections'); }
        if (!item.record && !looked) { looked = true; if (await this.takeUp(run, queue.slice(at))) more = true; }
        const outcome = await (item.record ? this.change(run, item.record.id) : this.add(run, item.person.id));
        if (outcome === 'same') continue;
        wrote++;
        if (outcome === 'later') more = true;
        if (outcome === 'gone') { more = true; await this.links.rows().update({ id }, { next_sync_at: nowIso() }); }
        // Once is this person's value. Three in a row are ours to put right, and nobody else is to be left out for it.
        refused = outcome === 'refused' ? refused + 1 : 0;
        if (refused >= 3) throw new GoogleError('refused');
      }
      result = { write_error: '', ...(off ? { write_next_at: null, write_left: 0 } : more ? { write_next_at: nowIso() } : { write_next_at: null, write_left: 0, write_revision: revision }) };
    } catch (error) {
      const code = codeOf(error) ?? 'failed';
      const wait = code === 'rate_limited' ? Math.max(2, (error as GoogleError).retryAfterSeconds / 60) : code === 'unavailable' ? 5 : 60;
      result = { write_error: code, write_next_at: NEEDS_OWNER.includes(code) ? null : nowIso(wait * MINUTE) };
      this.links.logger.warn(`google write failed connection=${id} code=${code}`);
    }
    await this.google.keep(connection, data, result);
    // What was taken back or taken apart while this was at it is for the next minute.
    if (await this.writes().countBy({ connection_id: id, state: 'undo' })) await this.links.rows().update({ id, write_next_at: IsNull() }, { write_next_at: nowIso() });
    if (wrote) await this.links.books.emit(account, 'people');
  }

  /** Somebody new who was deleted here for good before: Google still has them, and they are not to be there twice. */
  private async takeUp(run: Run, todo: Todo[]): Promise<boolean> {
    const { id, account_id } = run.row;
    const among = new Set(todo.map(item => item.person.id));
    const dropped = await this.links.ds.getRepository(ContactRecord).find({ where: { account_id, connection_id: id, dropped: true }, select: ['id', 'external_id'] });
    if (!dropped.length) return false;
    const [people, groups] = [await run.ask((client, token) => client.several(token, dropped.map(record => record.external_id))), await run.groups()];
    const there = dropped.flatMap(record => { const person = people.get(record.external_id), item = person && incomingOf(person, groups); return item ? [{ id: record.id, item }] : []; });
    return !!there.length && this.links.books.change(account_id, undefined, book => there.filter(({ id, item }) => { const record = book.records.get(id); return !!record?.dropped && book.again(record, item, among); }).length > 0);
  }

  /** Writes into an entry of somebody. It is read first: what was changed there in the meantime comes in before. */
  private async change(run: Run, id: string): Promise<Outcome> {
    for (let tries = 0; ; tries++) {
      // The list is some minutes old, and the owner goes on working.
      const entry = await this.links.ds.getRepository(ContactRecord).findOneBy({ id });
      if (!entry?.contact_id || !(await this.plan(run.row, [entry.contact_id])).some(item => item.record?.id === id && !item.out)) return 'same';
      const person = await run.ask((client, token) => client.person(token, entry.external_id)).catch(goneAs(null));
      if (!person) return 'gone';
      const fresh = incomingOf(person, await run.groups());
      if (!fresh || isOld(person, entry.written_at)) return 'later';
      await this.takeIn(run, entry, fresh);
      const next = await this.note(run, id, person);
      if (!next) return 'same';
      try {
        await this.store(run, next.write, await run.ask((client, token) => client.update(token, person, next.fields)));
        return 'written';
      } catch (error) {
        if (await this.failed(run, next.write, error) === 'refused') return 'refused';
        if (tries === 2) return 'later';
        await sleep(this.pace * (tries + 1));
      }
    }
  }

  /** What the owner has changed there in the meantime comes in before anything is written. */
  private async takeIn({ row }: Run, record: ContactRecord, fresh: Incoming): Promise<void> {
    if (JSON.stringify(fresh.data) === record.data && fresh.source === record.source && fresh.external_id === record.external_id) return;
    // Google can answer under another id than the one it was asked for.
    await this.links.take(row, [{ ...fresh, previous_ids: [...fresh.previous_ids ?? [], record.external_id] }], [], true, this.google.told);
  }

  /**
   * What is to be written now: into the entry `id`, which Google has as `person`, whosever it is by now, or about somebody new with
   * this id. It is noted with what was there before anything is sent, so that it can be put back whatever happens after that; and in
   * one change, so that nobody is joined or taken apart in between. Nothing while something is to go back there first.
   */
  private async note({ row }: Run, id: string, person?: GooglePerson): Promise<{ write: ContactWrite; fields: RawFields } | null> {
    const { id: connection_id, account_id } = row;
    const owner = person ? (await this.links.ds.getRepository(ContactRecord).findOneBy({ id }))?.contact_id : id, takesNew = !person && await this.takesNew(row);
    return !owner ? null : this.links.books.change(account_id, [owner], async (book, manager) => {
      const todo = book.active().flatMap(one => this.todoOf(book, one, connection_id, takesNew)).find(({ record, out }) => !out && (person ? record?.id === id : !record));
      const external_id = todo?.record?.external_id ?? '';
      if (!todo || (person && await manager.countBy(ContactWrite, { connection_id, external_id, state: 'undo' }))) return null;
      const fields = fieldsAfter(person ?? { resourceName: '' }, todo.steps);
      const write = await manager.save(manager.create(ContactWrite, {
        account_id, connection_id, external_id, contact_id: todo.person.id, kind: person ? 'change' : 'new', state: 'sending', steps: JSON.stringify(todo.steps), before: JSON.stringify(person ? rawFields(person, fields) : {}), mark: todo.mark,
        // To the millisecond, which SQLite's own clock is not: what was written last is taken back first.
        created_at: new Date(),
      }));
      return { write, fields };
    }, null);
  }

  /** Adds somebody who is not at Google. */
  private async add(run: Run, id: string): Promise<Outcome> {
    const next = await this.note(run, id);
    if (!next) return 'same';
    try {
      await this.store(run, next.write, await run.ask((client, token) => client.create(token, next.fields, id)));
      return 'written';
    } catch (error) {
      if (await this.failed(run, next.write, error) === 'refused') return 'refused';
      return 'later';
    }
  }

  /** Puts back what AWB changed, where Google still has it so. */
  private async takeBack(run: Run, write: ContactWrite): Promise<Outcome> {
    const sent = +new Date(write.created_at);
    for (let tries = 0; ; tries++) {
      const entry = await this.entryOf(write, write.external_id);
      // No answer came to this change. For a while Google can tell how they were before it, though it has it.
      const unsure = !(Date.parse(entry?.written_at ?? '') >= sent) && sent > Date.now() - SETTLED_MS;
      const person = await run.ask((client, token) => client.person(token, write.external_id)).catch(goneAs(null));
      // Google shows how they were before AWB changed them last: what is to go back would seem to be gone already.
      if (person && entry && isOld(person, entry.written_at)) return 'later';
      const fresh = person && incomingOf(person, await run.groups());
      if (fresh && entry) { await this.takeIn(run, entry, fresh); write.external_id = fresh.external_id; }
      const fields = person ? fieldsAfter(person, stepsBack(fresh?.data ?? {}, await this.returning(write, entry)), JSON.parse(write.before)) : {};
      if (!person || !Object.keys(fields).length) {
        if (person && unsure) return 'later';
        await this.writes().update({ id: write.id }, { state: 'undone' });
        return 'same';
      }
      try {
        await this.store(run, write, await run.ask((client, token) => client.update(token, person, fields)), true);
        return 'written';
      } catch (error) {
        const code = codeOf(error);
        // What Google does not take stays as AWB wrote it, and the owner sees that it does.
        if (code === 'refused') { await this.writes().update({ id: write.id }, { state: 'done' }); return 'refused'; }
        if (code !== 'stale') throw error;
        if (tries === 2) return 'later';
        await sleep(this.pace * (tries + 1));
      }
    }
  }

  /**
   * The steps of a write that is taken back. What AWB once put there itself, about somebody who is not on the card any more, does not
   * come back with it, unless the write that brought it goes back next.
   */
  private async returning(write: ContactWrite, entry: ContactRecord | null): Promise<WriteStep[]> {
    const { account_id, connection_id, external_id } = write, steps = JSON.parse(write.steps) as WriteStep[];
    if (!entry?.contact_id || steps.every(({ of }) => !of)) return steps;
    const card = (await this.links.ds.getRepository(Contact).find({ where: [{ account_id, id: entry.contact_id }, { account_id, merged_into: entry.contact_id }], select: ['id'] })).map(({ id }) => id);
    const next = await this.writes().findBy({ connection_id, external_id, kind: 'change', state: 'undo', id: Not(write.id) });
    const brought = keysOfSteps(next.flatMap(other => JSON.parse(other.steps) as WriteStep[]));
    return steps.map(step => step.of && !card.includes(step.of.home) && !brought.has(KEYS[step.field](step.from!)) ? { ...step, from: step.of.was ? { value: step.of.was } : null } : step)
      .filter(({ field, from, to }) => field === 'name' ? from?.value !== to?.value : from || to);
  }

  private entryOf({ account_id, connection_id }: ContactWrite, external_id: string): Promise<ContactRecord | null> {
    return this.links.ds.getRepository(ContactRecord).findOneBy({ account_id, connection_id, external_id });
  }

  /** What Google answers is what it says from now on: the next import finds nothing new in it. `back`: what was there before is there again. */
  private async store(run: Run, write: ContactWrite, answer: GooglePerson, back = false): Promise<void> {
    const said = incomingOf(answer, await run.groups());
    const { account_id, connection_id } = write;
    const id = write.external_id || answer.resourceName;
    const owner = (await this.entryOf(write, id))?.contact_id || (write.kind === 'new' ? (await this.whoNow(account_id, [write.contact_id])).get(write.contact_id)?.id : '');
    await this.links.books.change(account_id, owner ? [owner] : [], async (book, manager) => {
      let record = [...book.records.values()].find(item => item.connection_id === connection_id && item.external_id === id);
      if (!record && said && write.kind === 'new') {
        const person = book.people.get(owner ?? '');
        record = book.newRecord(said.source, connection_id, said.data, said.external_id);
        // Deleted here for good in this very moment: the next import must not bring them back.
        if (person) book.place(record, write.contact_id); else Object.assign(record, { data: '{}', hash: '', dropped: true });
      }
      if (record && said && !record.dropped) {
        if (record.external_id !== said.external_id) book.rename(record, said.external_id);
        Object.assign(record, { source: said.source, written_at: changedAt(answer) || nowIso(), written_mark: '' });
        book.write(record, said.data);
        if (back) record.written_for = written(record, JSON.parse(write.steps), true);
      }
      if (back) await manager.update(ContactWrite, { id: write.id }, { state: 'undone' }); else await this.arrived(book, manager, write, record);
      await manager.update(ContactWrite, { id: write.id }, { external_id: answer.resourceName });
    }, null);
  }

  /** It is at Google. */
  private async arrived(book: ContactBook, manager: EntityManager, write: ContactWrite, record?: ContactRecord): Promise<void> {
    await manager.update(ContactWrite, { id: write.id, state: 'sending' }, { state: record && !record.dropped ? arrived(book, record, write, JSON.parse(write.steps)) : 'done' });
  }

  /** Nothing was written, unless no answer came: whether it was then, the next run finds out. */
  private async failed(run: Run, write: ContactWrite, error: unknown): Promise<'refused' | 'stale'> {
    const code = codeOf(error);
    if (!code || code === 'unavailable') throw error;
    if (code !== 'refused') {
      await this.writes().delete({ id: write.id });
      if (code === 'stale') return 'stale';
      throw error;
    }
    const owner = (await this.whose(run.row, [write]))(write);
    await this.links.books.change(write.account_id, owner ? [owner.id] : [], async (book, manager) => {
      for (const person of everybody(book)) this.choose(book, person, run.row.id, 'no');
      await manager.update(ContactWrite, { id: write.id }, { state: 'refused' });
    }, null);
    return 'refused';
  }

  /**
   * Writes whose answer never came. Answers with those of whom it is not known yet whether it was a yes: entries that Google may
   * still show as they were, and new people whom its lists may not have yet.
   */
  private async findAnswers(run: Run): Promise<{ people: Set<string>; entries: Set<string> }> {
    const unsure = { people: new Set<string>(), entries: new Set<string>() };
    for (const write of await this.writes().findBy({ connection_id: run.row.id, state: 'sending' })) {
      const { account_id, connection_id } = write, sent = +new Date(write.created_at), steps = JSON.parse(write.steps) as WriteStep[];
      const found = (entry: ContactRecord | null, at = '', sure = true) => this.links.books.change(account_id, entry?.contact_id ? [entry.contact_id] : [], async (book, manager) => {
        const record = book.records.get(entry?.id ?? '');
        await this.arrived(book, manager, write, record);
        if (record) await manager.update(ContactWrite, { id: write.id }, { external_id: record.external_id });
        if (record && at) record.written_at = at;
        if (record && !sure) record.written_mark = '';
      }, null);
      if (write.kind === 'change') {
        const [entry, person] = [await this.entryOf(write, write.external_id), await run.ask((client, token) => client.person(token, write.external_id)).catch(goneAs(null))];
        // Google shows how they were even before the change whose answer came.
        if (person && entry && isOld(person, entry.written_at)) { unsure.entries.add(write.external_id); continue; }
        const fresh = person && incomingOf(person, await run.groups()), data = person && (fresh?.data ?? {}), settled = sent < Date.now() - SETTLED_MS;
        const sure = !!data && !!justWritten(entry ? JSON.parse(entry.data) : {}, data, steps);
        // What the owner has changed there since comes in with it, and that is the answer.
        if (sure && entry && fresh) await this.takeIn(run, entry, fresh);
        if (sure && !await this.writes().countBy({ id: write.id, state: 'sending' })) continue;
        // That something is gone is no proof. By then it is taken for one, and what AWB says and Google does not have is written again.
        if (sure || (data && settled && steps.some(step => isWritten(data, [step])))) await found(entry, changedAt(person!), sure);
        else if (data && !settled) unsure.entries.add(write.external_id);
        else await this.writes().delete({ id: write.id });
        continue;
      }
      const owner = (await this.whoNow(account_id, [write.contact_id])).get(write.contact_id);
      // Theirs, and one that came since then: they can be one by now with somebody who was there before.
      const entry = owner && (await this.links.ds.getRepository(ContactRecord).findBy({ account_id, connection_id, contact_id: owner.id, home_id: write.contact_id })).find(record => +new Date(record.created_at) > sent);
      if (entry) await found(entry);
      else if (!owner || Date.parse(run.row.synced_at ?? '') > sent + LISTED_MS) await this.writes().delete({ id: write.id });
      else unsure.people.add(owner.id);
    }
    return unsure;
  }
}

const isFresh = (connection: ContactConnection) => Date.parse(connection.synced_at ?? '') > Date.now() - FRESH_MS;
const byName = (a: Pick<Contact, 'sort_key' | 'id'>, b: Pick<Contact, 'sort_key' | 'id'>) => `${a.sort_key} ${a.id}` < `${b.sort_key} ${b.id}` ? -1 : 1;
/** Somebody who is not at Google is an answer, not a failure. */
const goneAs = <T>(value: T) => (error: unknown): T => { if (codeOf(error) === 'gone') return value; throw error; };
