import { HttpException, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { type EntityManager, In, LessThanOrEqual } from 'typeorm';
import { oauthCallbackBase } from '../../../common/public-url';
import type { Contact } from '../../../entities/Contact';
import { ContactConnection } from '../../../entities/ContactConnection';
import { ContactRecord } from '../../../entities/ContactRecord';
import { ContactWrite } from '../../../entities/ContactWrite';
import { SystemSetting } from '../../../entities/SystemSetting';
import { User } from '../../../entities/User';
import { decrypt } from '../../../services/encryption.service';
import type { ContactBook, Incoming } from '../contact-book';
import { ContactLinkError, ContactLinksService, recordsOf, type TakeMore } from '../contact-links.service';
import { ContactPhotosService, photoDigest } from '../contact-photos.service';
import type { PersonData } from '../contact-types';
import { atGoogle } from './google-choice';
import { CONTACTS_SCOPE, GOOGLE_AUTH_URL, GoogleClient, GoogleError, googleScopes, WRITE_SCOPE, type GoogleClientKey, type GoogleErrorCode, type GoogleToken } from './google-client';
import { changedAt, incomingOf, PERSON_FIELDS, photoOf, type GooglePerson } from './google-people';
import { arrived, release, SHOWN, sidesOf, welcome, written } from './google-words';
import { justWritten, type WriteStep } from './google-write';

export const GOOGLE_CALLBACK_PATH = '/api/contacts/google/callback';
export const GOOGLE_CLIENT_ID = 'contacts.google.client_id';
export const GOOGLE_CLIENT_SECRET = 'contacts.google.client_secret';

const FLOW_MS = 10 * 60_000;
const MINUTE = 60_000;
const SYNC_MINUTES = 30;
/** Google forgets a sync token seven days after the full sync it came from. */
const FULL_SYNC_MS = 6 * 24 * 60 * MINUTE;
const PHOTOS_AT_ONCE = 6;
/** Google's lists show what was written only after some minutes. */
const SETTLED_MS = 60 * MINUTE;

/** `write`: the connection at whose Google account AWB is to write. */
interface Flow { accountId: string; userId: string; verifier: string; redirectUri: string; cookie: string; locale: string; write: string; expires: number; code?: string; pass?: string }
export interface GoogleData { refresh_token: string; access_token: string; expires_at: number; scope: string; sync_token: string; full_at: number; fields: string }
type SyncError = GoogleErrorCode | 'many_gone';
/** Asks Google with a key that works. */
export type AskGoogle = <T>(ask: (client: GoogleClient, token: string) => Promise<T>) => Promise<T>;

/** What the page shows that Google sends the browser back to. */
export type GoogleReturn =
  | { step: 'done'; locale: string; write: boolean }
  | { step: 'ask'; locale: string; account: string; state: string; pass: string }
  | { step: 'failed'; locale: string; reason: GoogleRefusal; known: boolean };
/** `write_…`: the owner was asked whether AWB may write there. The connection stays as it was. */
export type GoogleRefusal = 'expired' | 'denied' | 'scope' | 'write_denied' | 'write_scope' | 'write_account' | 'client' | 'failed';

const sha = (text: string) => createHash('sha256').update(text).digest('base64url');
const random = () => randomBytes(32).toString('base64url');
const nowIso = (ms = 0) => new Date(Date.now() + ms).toISOString();

export const mayWrite = (data: Partial<GoogleData>): boolean => !!data.scope?.split(' ').includes(WRITE_SCOPE);
const isRecent = (writtenAt: string): boolean => Date.parse(writtenAt) > Date.now() - SETTLED_MS;
/** Google says how somebody was before AWB wrote this. */
export const isOld = (person: GooglePerson, writtenAt: string): boolean => isRecent(writtenAt) && !(Date.parse(changedAt(person)) >= Date.parse(writtenAt));

/**
 * The owner's Google address book (docs/contacts.md). It has an OAuth client and a consent of its own, apart from signing in
 * with Google: read only, unless the owner lets AWB write there, and everything that changed since the last time every half hour.
 */
@Injectable()
export class ContactGoogleService {
  /** Consents under way, by the digest of their state. Ten minutes are worth no table. */
  private readonly flows = new Map<string, Flow>();
  private ticking = false;
  /** Tests answer for Google here. */
  fetchImpl: typeof fetch = (input, init) => fetch(input, init);

  constructor(private readonly links: ContactLinksService, private readonly photos: ContactPhotosService) {}

  // ── Connecting ──

  /** The OAuth client an administrator entered, or null. */
  async client(): Promise<GoogleClientKey | null> {
    const rows = await this.links.ds.getRepository(SystemSetting).findBy({ key: In([GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET]) });
    const [id, secret] = [GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET].map(key => rows.find(row => row.key === key)?.value ?? '');
    return id && secret ? { id, secret: decrypt(secret) } : null;
  }

  /** Asks for reading, or with the id of a connection for writing at that Google account as well. */
  async start(accountId: string, userId: string, origin: string, locale: string, write = ''): Promise<{ url: string; cookie: string; secure: boolean }> {
    const client = await this.client();
    if (!client) throw new HttpException('contact_google_missing', 409);
    const row = write ? await this.links.owned(accountId, write) : null;
    for (const [key, flow] of this.flows) if (flow.expires < Date.now()) this.flows.delete(key);
    const [state, verifier, cookie] = [random(), random(), random()];
    const redirectUri = `${oauthCallbackBase(origin)}${GOOGLE_CALLBACK_PATH}`;
    this.flows.set(sha(state), { accountId, userId, verifier, redirectUri, cookie: sha(cookie), locale, write: row?.id ?? '', expires: Date.now() + FLOW_MS });
    const url = `${GOOGLE_AUTH_URL}?${new URLSearchParams({
      client_id: client.id, redirect_uri: redirectUri, response_type: 'code', scope: googleScopes(!!row), state, code_challenge: sha(verifier), code_challenge_method: 'S256',
      // Google hands out a refresh token only when it asks for the consent again.
      access_type: 'offline', prompt: row ? 'consent' : 'consent select_account', include_granted_scopes: 'false', ...(row ? { login_hint: row.external_account } : {}),
    })}`;
    return { url, cookie, secure: redirectUri.startsWith('https:') };
  }

  /**
   * Google sends the browser back. The browser that began is known by its cookie. The Android app opens Google in a browser
   * beside it, which has no cookie of ours: there the person is asked whose AWB account the address book is for, because
   * somebody else could have sent them the link. Whoever did knows the state; the answer needs `pass` as well, which only the
   * page that asks holds, and which is made anew with every code.
   */
  async returned(query: { state?: unknown; code?: unknown; error?: unknown }, cookie: string): Promise<GoogleReturn> {
    const state = typeof query.state === 'string' ? query.state : '';
    const flow = this.flows.get(sha(state));
    if (!flow || flow.expires < Date.now()) return { step: 'failed', locale: '', reason: 'expired', known: false };
    const known = !!cookie && sha(cookie) === flow.cookie;
    if (typeof query.code !== 'string' || !query.code) {
      this.flows.delete(sha(state));
      return { step: 'failed', locale: flow.locale, reason: query.error !== 'access_denied' ? 'failed' : flow.write ? 'write_denied' : 'denied', known };
    }
    const pass = random();
    Object.assign(flow, { code: query.code, pass: sha(pass) });
    if (known) return this.confirmed(state, pass);
    const user = await this.links.ds.getRepository(User).findOneBy({ id: flow.userId });
    return { step: 'ask', locale: flow.locale, account: [user?.name, user?.email].filter(Boolean).join(' · '), state, pass };
  }

  /** Trades the code for keys, and begins the first import. */
  async confirmed(state: unknown, pass: unknown): Promise<GoogleReturn> {
    const id = typeof state === 'string' ? sha(state) : '';
    const flow = this.flows.get(id);
    if (!flow?.code || flow.expires < Date.now() || typeof pass !== 'string' || sha(pass) !== flow.pass) return { step: 'failed', locale: flow?.locale ?? '', reason: 'expired', known: false };
    this.flows.delete(id);
    const failed = (reason: GoogleRefusal): GoogleReturn => ({ step: 'failed', locale: flow.locale, reason, known: true });
    const key = await this.client();
    if (!key || !(await this.links.ownerIsActive(flow.accountId))) return failed('failed');
    const client = new GoogleClient(key, this.fetchImpl);
    let token: GoogleToken;
    try { token = await client.token({ grant_type: 'authorization_code', code: flow.code, code_verifier: flow.verifier, redirect_uri: flow.redirectUri }); }
    catch (error) {
      const code = error instanceof GoogleError ? error.code : 'failed';
      this.links.logger.warn(`google consent failed code=${code}`);
      return failed(code === 'client' ? 'client' : 'failed');
    }
    // Each permission has its own check mark on Google's page, and this one may have been left empty. The token is only dropped:
    // to revoke it would end every consent of this Google account, also that of a connection that works.
    const writes = mayWrite(token);
    if (flow.write && !writes) return failed('write_scope');
    if (!writes && !token.scope.split(' ').includes(CONTACTS_SCOPE)) return failed('scope');
    if (!token.refresh_token || !token.sub) return failed('failed');
    const before = await this.links.rows().findOneBy({ account_id: flow.accountId, provider: 'google', external_account: token.sub });
    if (flow.write && before?.id !== flow.write) return failed('write_account');
    const data: GoogleData = {
      sync_token: '', full_at: 0, fields: '', ...(before ? this.links.read<GoogleData>(before) : {}),
      refresh_token: token.refresh_token, access_token: token.access_token, expires_at: token.expires_at, scope: token.scope,
    };
    const connection = await this.links.connect({ account_id: flow.accountId, provider: 'google', external_account: token.sub }, before, {
      label: token.email, encrypted_data: this.links.seal(data), status: 'connected', auto_sync: true, next_sync_at: nowIso(), last_error: '', failures: 0,
      // Nothing is written before the owner has seen what. What waited for this consent goes on.
      write_mode: !writes ? '' : before?.write_mode || (flow.write ? 'review' : ''), write_error: '', write_next_at: writes ? nowIso() : null,
    });
    await this.links.books.flush();
    await this.links.books.emit(flow.accountId, 'connections');
    this.begin(flow.accountId, connection);
    return { step: 'done', locale: flow.locale, write: !!flow.write };
  }

  async revoke(row: ContactConnection): Promise<void> {
    const [key, data] = [await this.client(), this.links.read<GoogleData>(row)];
    if (key && data.refresh_token) await new GoogleClient(key, this.fetchImpl).revoke(data.refresh_token);
  }

  // ── Importing ──

  /** Begins an import that nobody waits for. */
  begin(accountId: string, id: string): void { setTimeout(() => void this.sync(accountId, id).catch(() => { /* The connection says what went wrong. */ }), 0).unref(); }

  /** Fetches what changed, or everybody. `confirmed`: the owner knows that most people are gone. */
  async sync(accountId: string, id: string, confirmed = false): Promise<void> {
    const row = await this.links.owned(accountId, id);
    if (row.provider !== 'google' || row.status === 'disconnected') throw new HttpException('contact_google_reconnect', 409);
    let kept = true;
    await this.links.alone(row, async () => {
      await this.links.books.emit(accountId, 'connections');
      const data = this.links.read<GoogleData>(row) as GoogleData;
      try {
        const counts = await this.pull(row, data, confirmed);
        kept = await this.keep(row, data, { status: 'connected', last_error: '', failures: 0, synced_at: nowIso(), next_sync_at: nowIso(SYNC_MINUTES * MINUTE), ...(counts ? { last_result: { ...counts } } : {}) });
      } catch (error) {
        const code: SyncError = error instanceof GoogleError || error instanceof ContactLinkError ? error.code : 'failed';
        const failures = row.failures + 1;
        const wait = error instanceof GoogleError && code === 'rate_limited' ? Math.max(15, error.retryAfterSeconds / 60) : Math.min(360, SYNC_MINUTES * 2 ** Math.min(failures - 1, 4));
        // Some need a person; asking Google again would change nothing.
        kept = await this.keep(row, data, { status: 'error', last_error: code, failures, next_sync_at: ['reconnect', 'scope', 'many_gone'].includes(code) ? null : nowIso(wait * MINUTE) });
        this.links.logger.warn(`google sync failed connection=${row.id} code=${code}`);
        throw new HttpException(`contact_google_${code}`, 502);
      }
    }).finally(async () => {
      await this.links.books.emit(accountId, 'connections');
      // The owner has connected anew in the meantime: the import of that consent could not begin while this one was at it.
      if (!kept) this.begin(accountId, id);
    });
  }

  /** A way to ask Google for this connection: with a fresh key, and once more when Google ends one before its time. */
  async open(row: ContactConnection, data: GoogleData): Promise<AskGoogle> {
    const key = await this.client();
    if (!key) throw new GoogleError('client');
    if (!data.refresh_token || !(await this.links.ownerIsActive(row.account_id))) throw new GoogleError('reconnect');
    const client = new GoogleClient(key, this.fetchImpl);
    const refresh = async () => {
      const token = await client.token({ grant_type: 'refresh_token', refresh_token: data.refresh_token });
      Object.assign(data, { access_token: token.access_token, expires_at: token.expires_at, ...(token.refresh_token ? { refresh_token: token.refresh_token } : {}) });
    };
    return async ask => {
      if (data.expires_at < Date.now() + 2 * MINUTE) await refresh();
      try { return await ask(client, data.access_token); } catch (error) {
        if (!(error instanceof GoogleError) || error.code !== 'reconnect') throw error;
        await refresh();
        return ask(client, data.access_token);
      }
    };
  }

  /** Keeps the keys with how it went, unless the owner has connected anew in the meantime: then the row has newer ones. */
  async keep(row: ContactConnection, data: GoogleData, values: Partial<ContactConnection>): Promise<boolean> {
    return (await this.links.rows().update({ id: row.id, encrypted_data: row.encrypted_data }, { encrypted_data: this.links.seal(data), ...values })).affected === 1;
  }

  /**
   * What news from Google mean for what AWB writes there. Who is gone is not added again. And where AWB writes, the owner keeps one
   * address book: what they change or enter at Google goes for AWB's copy as well. Remember's cards are another program's: what it
   * puts back is no word of the owner. Where AWB does not write, the two go different ways: before it writes again the owner sees
   * how they differ. What AWB wrote itself and never got an answer to is no news, but the answer.
   */
  readonly told = async (book: ContactBook, row: ContactConnection, manager: EntityManager): Promise<TakeMore> => {
    const writes = (person: Contact) => row.write_mode === 'on' && atGoogle(person, row.id) !== 'no';
    const open = await manager.find(ContactWrite, { where: { connection_id: row.id, kind: 'change', state: In(['sending', 'undo']) }, order: { created_at: 'ASC', id: 'ASC' } });
    const [entries, answers] = [new Map(open.length ? recordsOf(book, row.id).map(record => [record.external_id, record]) : []), new Map<string, 'done' | 'undo'>()];
    const openOf = new Map(open.map(write => [write, entries.get(write.external_id)]));
    return {
      after: async () => { for (const [id, state] of answers) await manager.update(ContactWrite, { id, state: 'sending' }, { state }); },
      gone: (person, record) => { if (atGoogle(person, row.id) !== 'no') book.choose(person, row.id, 'gone', book.homeOf(record)); },
      added: (person, record) => { if (record.source === 'google' && writes(person)) welcome(book, record); },
      changed: (person, before, now, record, { at }) => {
        for (const write of open) {
          const steps = openOf.get(write) === record ? JSON.parse(write.steps) as WriteStep[] : [], then = steps.length ? justWritten(before, now, steps) : null;
          if (!then) continue;
          // As if the answer had come: what is different now has been changed since.
          book.write(record, then);
          if (write.state === 'sending') answers.set(write.id, arrived(book, record, write, steps));
          else record.written_for = written(record, steps);
          book.write(record, now);
          before = then;
          record.written_at = at || record.written_at;
        }
        // Google can still show how they were before this.
        if (isRecent(record.written_at)) record.written_at = at || record.written_at;
        if (!writes(person)) { record.written_mark = ''; return; }
        const waiting = (data: PersonData) => sidesOf(book.recordsOf(person).map(other => other === record ? { ...record, data: JSON.stringify(data) } : other), book.cardOf(person), row.id).find(side => side.record.id === record.id)?.steps ?? [];
        const seen = record.written_mark === SHOWN ? waiting(before).map(({ field, from }) => JSON.stringify([field, from])) : null;
        if (record.source === 'google') release(book, record, before, now);
        const left = waiting(now);
        // The owner said yes to what the list had in the place of these values. These are newer, and nobody has seen that they go.
        const unseen = !!seen && left.some(({ field, from }) => from && !seen.includes(JSON.stringify([field, from])));
        if (unseen) book.choose(person, row.id, 'no');
        // The two say the same now. Whatever AWB says from here on is written, also what it said before.
        if (unseen || !left.length) record.written_mark = '';
      },
    };
  };

  private async pull(row: ContactConnection, data: GoogleData, confirmed: boolean) {
    const google = await this.open(row, data);
    let full = !data.sync_token || data.fields !== PERSON_FIELDS || data.full_at < Date.now() - FULL_SYNC_MS;
    const ask = () => google(async (client, token) => ({ client, groups: await client.groups(token), ...await client.people(token, full ? '' : data.sync_token) }));
    const answer = await ask().catch(error => {
      if (!(error instanceof GoogleError) || error.code !== 'sync_expired' || full) throw error;
      full = true;
      return ask();
    });

    const incoming: Incoming[] = []; const deleted: string[] = []; const pictures = new Map<Incoming, string>();
    const known = await this.links.entries(row);
    const settled = new Set<string>(), placed = new Set([...known.values()].map(entry => entry.home_id));
    for (const person of answer.people.sort((a, b) => changedAt(a) > changedAt(b) ? -1 : 1)) {
      const before = known.get(person.resourceName);
      const item = person.metadata?.deleted ? null : incomingOf(person, answer.groups);
      if (!item) { deleted.push(person.resourceName); continue; }
      if (before && isOld(person, before.written_at)) continue;
      settled.add(item.external_id);
      incoming.push(item);
      // AWB added them, and did not hear of it. A copy that was made of them at Google is somebody else.
      if (!before && item.contact_id) { if (placed.has(item.contact_id)) delete item.contact_id; else placed.add(item.contact_id); }
      const picture = photoOf(person);
      if (!picture) item.photo = { id: null, src: '' };
      else if (picture !== (before?.photo_src ?? '')) pictures.set(item, picture);
    }
    // Whom AWB has just written to can be missing in the list, or be in it as they were: they are as AWB left them.
    if (full) {
      const written = [...known.values()].filter(entry => !settled.has(entry.external_id) && !deleted.includes(entry.external_id) && isRecent(entry.written_at)).map(entry => entry.id);
      const entries = written.length ? await this.links.ds.getRepository(ContactRecord).findBy({ id: In(written) }) : [];
      incoming.push(...entries.map(({ external_id, source, data }) => ({ external_id, source, data: JSON.parse(data) })));
    }
    await this.fetchPictures(answer.client, row.account_id, pictures);
    const counts = incoming.length || deleted.length || full ? await this.links.take(row, incoming, full ? null : deleted, confirmed, this.told) : null;
    Object.assign(data, { sync_token: answer.syncToken, fields: PERSON_FIELDS, ...(full ? { full_at: Date.now() } : {}) });
    return counts;
  }

  /** One that cannot be had now is left alone: the next full sync asks for it again. */
  private async fetchPictures(client: GoogleClient, accountId: string, wanted: Map<Incoming, string>): Promise<void> {
    const queue = [...wanted];
    const end = Date.now() + 5 * MINUTE;
    await Promise.all(Array.from({ length: PHOTOS_AT_ONCE }, async () => {
      for (let next = queue.pop(); next && Date.now() < end; next = queue.pop()) {
        const [item, address] = next;
        const bytes = await client.photo(address);
        const id = bytes && (await this.photos.store(accountId, [bytes])).get(photoDigest(bytes));
        if (id) item.photo = { id, src: address };
      }
    }));
  }

  /** Every minute: whose half hour is over. */
  async tick(): Promise<void> {
    if (this.ticking || !this.links.ds.isInitialized) return;
    this.ticking = true;
    try {
      const due = await this.links.rows().find({
        where: { provider: 'google', auto_sync: true, status: In(['connected', 'error']), next_sync_at: LessThanOrEqual(nowIso()), lease_until: LessThanOrEqual(nowIso()) }, order: { next_sync_at: 'ASC' }, take: 10,
      });
      for (const row of due) await this.sync(row.account_id, row.id).catch(() => {});
    } finally { this.ticking = false; }
  }
}
