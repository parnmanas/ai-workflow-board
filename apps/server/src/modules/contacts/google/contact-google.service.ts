import { HttpException, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { In, LessThanOrEqual } from 'typeorm';
import { oauthCallbackBase } from '../../../common/public-url';
import { ContactConnection } from '../../../entities/ContactConnection';
import { SystemSetting } from '../../../entities/SystemSetting';
import { User } from '../../../entities/User';
import { decrypt } from '../../../services/encryption.service';
import type { Incoming } from '../contact-book';
import { ContactLinkError, ContactLinksService } from '../contact-links.service';
import { ContactPhotosService, photoDigest } from '../contact-photos.service';
import { CONTACTS_SCOPE, GOOGLE_AUTH_URL, GOOGLE_SCOPES, GoogleClient, GoogleError, type GoogleClientKey, type GoogleErrorCode, type GoogleToken } from './google-client';
import { changedAt, incomingOf, PERSON_FIELDS, photoOf } from './google-people';

export const GOOGLE_CALLBACK_PATH = '/api/contacts/google/callback';
export const GOOGLE_CLIENT_ID = 'contacts.google.client_id';
export const GOOGLE_CLIENT_SECRET = 'contacts.google.client_secret';

const FLOW_MS = 10 * 60_000;
const MINUTE = 60_000;
const SYNC_MINUTES = 30;
/** Google forgets a sync token seven days after the full sync it came from. */
const FULL_SYNC_MS = 6 * 24 * 60 * MINUTE;
const PHOTOS_AT_ONCE = 6;

interface Flow { accountId: string; userId: string; verifier: string; redirectUri: string; cookie: string; locale: string; expires: number; code?: string; pass?: string }
interface GoogleData { refresh_token: string; access_token: string; expires_at: number; scope: string; sync_token: string; full_at: number; fields: string }
type SyncError = GoogleErrorCode | 'many_gone';

/** What the page shows that Google sends the browser back to. */
export type GoogleReturn =
  | { step: 'done'; locale: string }
  | { step: 'ask'; locale: string; account: string; state: string; pass: string }
  | { step: 'failed'; locale: string; reason: 'expired' | 'denied' | 'scope' | 'client' | 'failed'; known: boolean };

const sha = (text: string) => createHash('sha256').update(text).digest('base64url');
const random = () => randomBytes(32).toString('base64url');
const nowIso = (ms = 0) => new Date(Date.now() + ms).toISOString();

/**
 * The owner's Google address book (docs/contacts.md). It has an OAuth client and a consent of its own, apart from signing in
 * with Google: read only, and everything that changed since the last time every half hour.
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

  async start(accountId: string, userId: string, origin: string, locale: string): Promise<{ url: string; cookie: string; secure: boolean }> {
    const client = await this.client();
    if (!client) throw new HttpException('contact_google_missing', 409);
    for (const [key, flow] of this.flows) if (flow.expires < Date.now()) this.flows.delete(key);
    const [state, verifier, cookie] = [random(), random(), random()];
    const redirectUri = `${oauthCallbackBase(origin)}${GOOGLE_CALLBACK_PATH}`;
    this.flows.set(sha(state), { accountId, userId, verifier, redirectUri, cookie: sha(cookie), locale, expires: Date.now() + FLOW_MS });
    const url = `${GOOGLE_AUTH_URL}?${new URLSearchParams({
      client_id: client.id, redirect_uri: redirectUri, response_type: 'code', scope: GOOGLE_SCOPES, state, code_challenge: sha(verifier), code_challenge_method: 'S256',
      // Google hands out a refresh token only when it asks for the consent again.
      access_type: 'offline', prompt: 'consent select_account', include_granted_scopes: 'false',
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
      return { step: 'failed', locale: flow.locale, reason: query.error === 'access_denied' ? 'denied' : 'failed', known };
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
    const failed = (reason: 'scope' | 'client' | 'failed'): GoogleReturn => ({ step: 'failed', locale: flow.locale, reason, known: true });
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
    if (!token.scope.split(' ').includes(CONTACTS_SCOPE)) return failed('scope');
    if (!token.refresh_token || !token.sub) return failed('failed');
    const before = await this.links.rows().findOneBy({ account_id: flow.accountId, provider: 'google', external_account: token.sub });
    const data: GoogleData = {
      sync_token: '', full_at: 0, fields: '', ...(before ? this.links.read<GoogleData>(before) : {}),
      refresh_token: token.refresh_token, access_token: token.access_token, expires_at: token.expires_at, scope: token.scope,
    };
    const row = await this.links.rows().save({
      ...before, account_id: flow.accountId, provider: 'google' as const, label: token.email, external_account: token.sub, encrypted_data: this.links.seal(data),
      status: 'connected' as const, auto_sync: true, next_sync_at: nowIso(), last_error: '', failures: 0,
    });
    await this.links.books.flush();
    await this.links.books.emit(flow.accountId, 'connections');
    setTimeout(() => void this.sync(flow.accountId, row.id).catch(() => { /* The connection says what went wrong. */ }), 0).unref();
    return { step: 'done', locale: flow.locale };
  }

  async revoke(row: ContactConnection): Promise<void> {
    const [key, data] = [await this.client(), this.links.read<GoogleData>(row)];
    if (key && data.refresh_token) await new GoogleClient(key, this.fetchImpl).revoke(data.refresh_token);
  }

  // ── Importing ──

  /** Fetches what changed, or everybody. `confirmed`: the owner knows that most people are gone. */
  async sync(accountId: string, id: string, confirmed = false): Promise<void> {
    const row = await this.links.owned(accountId, id);
    if (row.provider !== 'google' || row.status === 'disconnected') throw new HttpException('contact_google_reconnect', 409);
    await this.links.alone(row, async () => {
      await this.links.books.emit(accountId, 'connections');
      const data = this.links.read<GoogleData>(row) as GoogleData;
      try {
        const counts = await this.pull(row, data, confirmed);
        await this.links.rows().update({ id: row.id }, {
          encrypted_data: this.links.seal(data), status: 'connected', last_error: '', failures: 0, synced_at: nowIso(), next_sync_at: nowIso(SYNC_MINUTES * MINUTE), ...(counts ? { last_result: { ...counts } } : {}),
        });
      } catch (error) {
        const code: SyncError = error instanceof GoogleError || error instanceof ContactLinkError ? error.code : 'failed';
        const failures = row.failures + 1;
        const wait = error instanceof GoogleError && code === 'rate_limited' ? Math.max(15, error.retryAfterSeconds / 60) : Math.min(360, SYNC_MINUTES * 2 ** Math.min(failures - 1, 4));
        await this.links.rows().update({ id: row.id }, {
          encrypted_data: this.links.seal(data), status: 'error', last_error: code, failures,
          // These need a person; asking Google again would change nothing.
          next_sync_at: ['reconnect', 'scope', 'many_gone'].includes(code) ? null : nowIso(wait * MINUTE),
        });
        this.links.logger.warn(`google sync failed connection=${row.id} code=${code}`);
        throw new HttpException(`contact_google_${code}`, 502);
      }
    }).finally(() => this.links.books.emit(accountId, 'connections'));
  }

  private async pull(row: ContactConnection, data: GoogleData, confirmed: boolean) {
    const key = await this.client();
    if (!key) throw new GoogleError('client');
    if (!data.refresh_token || !(await this.links.ownerIsActive(row.account_id))) throw new GoogleError('reconnect');
    const client = new GoogleClient(key, this.fetchImpl);
    const refresh = async () => {
      const token = await client.token({ grant_type: 'refresh_token', refresh_token: data.refresh_token });
      Object.assign(data, { access_token: token.access_token, expires_at: token.expires_at, ...(token.refresh_token ? { refresh_token: token.refresh_token } : {}) });
    };
    if (data.expires_at < Date.now() + 2 * MINUTE) await refresh();

    let full = !data.sync_token || data.fields !== PERSON_FIELDS || data.full_at < Date.now() - FULL_SYNC_MS;
    const ask = async () => ({ groups: await client.groups(data.access_token), ...await client.people(data.access_token, full ? '' : data.sync_token) });
    const answer = await ask().catch(async error => {
      if (!(error instanceof GoogleError)) throw error;
      if (error.code === 'sync_expired' && !full) full = true;
      else if (error.code === 'reconnect') await refresh(); // An access token can end before its time.
      else throw error;
      return ask();
    });

    const incoming: Incoming[] = []; const deleted: string[] = []; const pictures = new Map<Incoming, string>();
    const known = await this.links.pictures(row);
    for (const person of answer.people.sort((a, b) => changedAt(a) > changedAt(b) ? -1 : 1)) {
      const item = person.metadata?.deleted ? null : incomingOf(person, answer.groups);
      if (!item) { deleted.push(person.resourceName); continue; }
      incoming.push(item);
      const picture = photoOf(person);
      if (!picture) item.photo = { id: null, src: '' };
      else if (picture !== (known.get(item.external_id) ?? '')) pictures.set(item, picture);
    }
    await this.fetchPictures(client, row.account_id, pictures);
    const counts = incoming.length || deleted.length || full ? await this.links.take(row, incoming, full ? null : deleted, confirmed) : null;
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
