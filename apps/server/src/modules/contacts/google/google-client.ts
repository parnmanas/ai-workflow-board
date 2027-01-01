import { pictureType, MAX_PHOTO_BYTES } from '../contact-photos.service';
import { AWB_KEY, PERSON_FIELDS, type GoogleGroup, type GooglePerson } from './google-people';
import type { RawFields } from './google-write';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const PEOPLE_URL = 'https://people.googleapis.com/v1';
export const CONTACTS_SCOPE = 'https://www.googleapis.com/auth/contacts.readonly';
/** Reading and writing. Asked for only when the owner turns on that AWB writes at Google. */
export const WRITE_SCOPE = 'https://www.googleapis.com/auth/contacts';
/** `openid email` tells which Google account it is, for the owner to recognise it. */
export const googleScopes = (write: boolean) => `openid email ${write ? WRITE_SCOPE : CONTACTS_SCOPE}`;

/**
 * What went wrong, in words of ours: Google's own text could name people or hold a token. Of one person: `gone` they are not there
 * any more, `stale` somebody changed them since they were read, `refused` Google does not take these values.
 */
export type GoogleErrorCode = 'reconnect' | 'scope' | 'client' | 'api_disabled' | 'rate_limited' | 'unavailable' | 'sync_expired' | 'gone' | 'stale' | 'refused' | 'failed';
export class GoogleError extends Error {
  constructor(readonly code: GoogleErrorCode, readonly retryAfterSeconds = 0) { super(`google_${code}`); }
}
export interface GoogleClientKey { id: string; secret: string }
export interface GoogleToken { access_token: string; refresh_token?: string; expires_at: number; scope: string; sub: string; email: string }

/** 1,000 people with every field are a few MB. */
const MAX_JSON = 32 * 1024 * 1024;

async function bytesOf(response: Response, limit: number): Promise<Buffer> {
  const parts: Uint8Array[] = []; let size = 0;
  for await (const part of response.body ?? []) {
    size += part.length;
    if (size > limit) throw new GoogleError('failed');
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** Google's OAuth and People API, as far as contacts need them. It has no way to delete anybody. */
export class GoogleClient {
  constructor(private readonly key: GoogleClientKey, private readonly fetchImpl: typeof fetch) {}

  /** Trades the code of a consent, or a refresh token, for an access token. */
  async token(form: Record<string, string>): Promise<GoogleToken> {
    const body = await this.request(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...form, client_id: this.key.id, client_secret: this.key.secret }).toString() });
    if (typeof body?.access_token !== 'string') throw new GoogleError('failed');
    // It came straight from Google over TLS, so its signature needs no check.
    const claims = (() => { try { return JSON.parse(Buffer.from(String(body.id_token).split('.')[1], 'base64url').toString('utf8')); } catch { return {}; } })();
    return {
      access_token: body.access_token, ...(typeof body.refresh_token === 'string' ? { refresh_token: body.refresh_token } : {}), expires_at: Date.now() + Math.max(60, Number(body.expires_in) || 0) * 1000,
      scope: String(body.scope ?? ''), sub: String(claims.sub ?? ''), email: String(claims.email ?? ''),
    };
  }

  /** Google forgets the consent. Whether it does or not, the tokens are gone here. */
  async revoke(token: string): Promise<void> {
    await this.request(REVOKE_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }).toString() }).catch(() => {});
  }

  async groups(token: string): Promise<Map<string, GoogleGroup>> {
    const groups = new Map<string, GoogleGroup>();
    for (let page = ''; ;) {
      const body = await this.get(`${PEOPLE_URL}/contactGroups?${new URLSearchParams({ pageSize: '1000', groupFields: 'name,groupType', ...(page ? { pageToken: page } : {}) })}`, token);
      for (const group of body.contactGroups ?? []) groups.set(group.resourceName, group);
      if (!(page = body.nextPageToken ?? '')) return groups;
    }
  }

  /** All people, or with a sync token those who changed since. */
  async people(token: string, syncToken: string): Promise<{ people: GooglePerson[]; syncToken: string }> {
    const people: GooglePerson[] = [];
    for (let page = ''; ;) {
      const body = await this.get(`${PEOPLE_URL}/people/me/connections?${new URLSearchParams({
        personFields: PERSON_FIELDS, pageSize: '1000', requestSyncToken: 'true', ...(syncToken ? { syncToken } : {}), ...(page ? { pageToken: page } : {}),
      })}`, token);
      people.push(...(body.connections ?? []).filter((person: GooglePerson) => typeof person?.resourceName === 'string'));
      if (!(page = body.nextPageToken ?? '')) return { people, syncToken: body.nextSyncToken ?? '' };
    }
  }

  /** One person as they are now. */
  person(token: string, id: string): Promise<GooglePerson> { return this.one(`${id}?${new URLSearchParams({ personFields: PERSON_FIELDS })}`, token); }

  /** Several people as they are now, each under the id that was asked for: Google can call them something else by now. Who is not there any more is not in it. */
  async several(token: string, ids: string[]): Promise<Map<string, GooglePerson>> {
    const people = new Map<string, GooglePerson>();
    for (let at = 0; at < ids.length; at += 100) {
      const query = new URLSearchParams([['personFields', PERSON_FIELDS], ...ids.slice(at, at + 100).map(id => ['resourceNames', id])]);
      for (const { person, requestedResourceName: id } of (await this.get(`${PEOPLE_URL}/people:batchGet?${query}`, token)).responses ?? []) if (typeof person?.resourceName === 'string') people.set(id || person.resourceName, person);
    }
    return people;
  }

  /** Replaces these fields of a person. Google refuses it when they were changed since `person` was read. Writes of one owner go one after the other. */
  update(token: string, { resourceName, etag, metadata }: GooglePerson, fields: RawFields): Promise<GooglePerson> {
    return this.one(`${resourceName}:updateContact?${new URLSearchParams({ updatePersonFields: Object.keys(fields).join(','), personFields: PERSON_FIELDS })}`, token, 'PATCH', { resourceName, etag, metadata: { sources: metadata?.sources ?? [] }, ...fields });
  }

  /** Adds somebody. `contactId` is who they are here: if the answer is lost, the next import knows them by it. */
  create(token: string, fields: RawFields, contactId: string): Promise<GooglePerson> {
    return this.one(`people:createContact?${new URLSearchParams({ personFields: PERSON_FIELDS })}`, token, 'POST', {
      ...fields, clientData: [{ key: AWB_KEY, value: contactId }], memberships: [{ contactGroupMembership: { contactGroupResourceName: 'contactGroups/myContacts' } }],
    });
  }

  private async one(path: string, token: string, method = 'GET', body?: object): Promise<GooglePerson> {
    const person = await this.request(`${PEOPLE_URL}/${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }, true);
    if (typeof person?.resourceName !== 'string') throw new GoogleError('failed');
    return person;
  }

  /** A picture. It is public behind its address, so our token stays here; null when there is none to be had now. */
  async photo(address: string): Promise<Buffer | null> {
    try {
      const url = new URL(address);
      if (url.protocol !== 'https:' || url.port || !/^lh\d\.googleusercontent\.com$/.test(url.hostname)) return null;
      // Large enough for a phone's screen. Newer addresses end in their size (=s100), older ones take it as a parameter.
      url.pathname = url.pathname.replace(/=[\w-]+$/, '=s256');
      url.search = '?sz=256';
      const response = await this.fetchImpl(url.toString(), { redirect: 'error', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) { await response.body?.cancel(); return null; }
      const bytes = await bytesOf(response, MAX_PHOTO_BYTES);
      return pictureType(bytes) ? bytes : null;
    } catch { return null; }
  }

  private get(url: string, token: string): Promise<any> { return this.request(url, { headers: { Authorization: `Bearer ${token}` } }); }

  private async request(url: string, init: RequestInit, onePerson = false): Promise<any> {
    let response: Response; let body: any;
    try {
      response = await this.fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(60_000) });
      const bytes = await bytesOf(response, MAX_JSON);
      try { body = JSON.parse(bytes.toString('utf8') || '{}'); } catch { body = null; }
    } catch (error) { throw error instanceof GoogleError ? error : new GoogleError('unavailable'); }
    if (response.ok && body) return body;
    throw new GoogleError((onePerson && personCode(response.status, body)) || codeOf(response.status, body), Math.min(86_400, Number(response.headers.get('retry-after')) || 0));
  }
}

const reasonsIn = (error: any): string => [error?.status, ...(Array.isArray(error?.details) ? error.details.map((detail: any) => detail?.reason) : []), ...(Array.isArray(error?.errors) ? error.errors.map((detail: any) => detail?.reason) : [])].join(' ');

function personCode(status: number, body: any): GoogleErrorCode | null {
  if (status === 404) return 'gone';
  if (status !== 400) return null;
  return /FAILED_?PRECONDITION/i.test(reasonsIn(body?.error)) ? 'stale' : 'refused';
}

function codeOf(status: number, body: any): GoogleErrorCode {
  // The token address answers with a word, the People API with an object that has reasons in it.
  const error = body?.error;
  if (error === 'invalid_grant') return 'reconnect';
  if (typeof error === 'string' && status < 500) return /client|redirect_uri/.test(error) ? 'client' : 'failed';
  const reasons = reasonsIn(error);
  if (status === 410 || /EXPIRED_SYNC_TOKEN/.test(reasons)) return 'sync_expired';
  if (status === 401) return 'reconnect';
  if (status === 429 || /RATE_LIMIT|rateLimit|quotaExceeded|RESOURCE_EXHAUSTED/.test(reasons)) return 'rate_limited';
  if (/SERVICE_DISABLED|accessNotConfigured/.test(reasons)) return 'api_disabled';
  if (status === 403) return 'scope';
  return status >= 500 || !status ? 'unavailable' : 'failed';
}
