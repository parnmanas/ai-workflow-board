import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { until } from './until.mjs';

/** The OAuth client that an administrator entered, and the two permissions AWB can ask for. */
export const CLIENT = { id: 'contacts-client.apps.googleusercontent.com', secret: 'client-secret-fixture' };
export const READ = 'https://www.googleapis.com/auth/contacts.readonly';
export const WRITE = 'https://www.googleapis.com/auth/contacts';
const jwt = claims => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
const invalid = message => ({ error: { code: 400, status: 'INVALID_ARGUMENT', message } });
/** What may be changed, and the fields of which a contact has only one. */
const EDITABLE = ['addresses', 'birthdays', 'clientData', 'emailAddresses', 'memberships', 'names', 'nicknames', 'organizations', 'phoneNumbers', 'urls'];
const SINGLE = ['names', 'birthdays'];

/**
 * A stand-in for Google (docs/contacts.md): its OAuth and People API as their documents describe them. Nothing can be deleted
 * through it, and it insists on one write at a time.
 */
export class FakeGoogle {
  people = new Map(); groups = new Map([['contactGroups/starred', { name: 'starred', groupType: 'SYSTEM_CONTACT_GROUP' }], ['contactGroups/myContacts', { name: 'myContacts', groupType: 'SYSTEM_CONTACT_GROUP' }], ['contactGroups/r', { name: 'Remember', groupType: 'USER_CONTACT_GROUP' }], ['contactGroups/f', { name: '거래처', groupType: 'USER_CONTACT_GROUP' }]]);
  log = []; version = 0; pageSize = 2; account = { sub: 'google-1', email: 'me@example.com' }; codes = new Map(); revoked = []; fail = null; wait = null; expired = false; photos = new Map();
  /** What the owner ticks on the page of consent; by default all that is asked for. */
  scope = null;
  /** What each of our keys may do. Google forgets an earlier consent only when it is asked to. */
  consents = new Map(); keys = new Map(); refresh = '';
  /** Lists follow what was written only when `settle` is called. */
  lag = false; listed = new Map(); page = 0; clock = 0; writing = false; made = 0;
  /** Called with every write before it happens; may answer in its place. */
  onWrite = null;
  /** The n-th write from now waits for `go`; `here` tells that it has come. */
  holdAt(n) {
    let go, came;
    const gate = new Promise(resolve => { go = resolve; }), here = new Promise(resolve => { came = resolve; });
    this.onWrite = async () => { if (--n === 0) { came(); await gate; } };
    return { go, here };
  }
  /** With `slow`, asking for somebody tells how they were before the last write, until `settle`. */
  slow = false; old = new Map();
  /** What somebody was called before Google gave their entry another id. */
  moved = new Map();

  /** What a browser does on Google's page: agree, and come back with a code. */
  consent(url) {
    const params = new URL(url).searchParams;
    const code = `code-${this.codes.size + 1}-${++this.made}`;
    this.codes.set(code, { challenge: params.get('code_challenge'), redirect: params.get('redirect_uri'), scope: this.scope ?? params.get('scope') });
    return `?${new URLSearchParams({ state: params.get('state'), code })}`;
  }

  /** The owner writes somebody on their phone. */
  put(id, name, { phones = [], emails = [], org, groups = [], photo, ...more } = {}) {
    const metadata = { source: { type: 'CONTACT', id } };
    this.keep(id, {
      names: [{ metadata: { ...metadata, primary: true }, displayName: name, givenName: name }], phoneNumbers: phones.map(value => ({ metadata, value, type: 'mobile' })), emailAddresses: emails.map(value => ({ metadata, value, type: 'work' })),
      ...(org ? { organizations: [{ metadata, name: org }] } : {}), memberships: groups.map(group => ({ metadata, contactGroupMembership: { contactGroupResourceName: `contactGroups/${group}` } })),
      photos: [photo ? { metadata, url: `https://lh3.googleusercontent.com/${photo}=s100?x=1` } : { metadata, url: 'https://lh3.googleusercontent.com/letter', default: true }], ...more,
    });
  }
  /** The owner changes some fields of somebody on their phone. */
  edit(id, fields) { this.keep(id, { ...this.people.get(id).person, ...this.shown(id, fields) }); }
  /** The owner ends every consent in their Google account. */
  end() { this.consents.clear(); this.keys.clear(); }
  /** Whether a request is about this Google account. */
  knows(input, init = {}) { const text = `${init.body ?? ''} ${new Headers(init.headers).get('authorization') ?? ''}`; return [...this.codes.keys(), ...this.consents.keys(), ...this.keys.keys()].some(key => text.includes(key)); }
  remove(id) { this.set(id, { resourceName: `people/${id}`, metadata: { deleted: true } }); this.show(id); }
  /** What was written is in the lists now, and in every answer. */
  settle() { this.old.clear(); for (const id of this.people.keys()) this.show(id); }
  /** Google gives an entry another id, as it can when a mail address in it turns out to be somebody's account. */
  move(id, to) {
    const { person } = this.people.get(id);
    for (const all of [this.people, this.listed]) all.delete(id);
    this.moved.set(id, to);
    this.keep(to, { ...person, metadata: { previousResourceNames: [`people/${id}`] } });
  }
  one(id) { const person = this.old.get(id) ?? this.people.get(this.moved.get(id) ?? id)?.person; return person && !person.metadata.deleted ? person : null; }
  /** Name, numbers and companies of everybody who is there. */
  all() { return [...this.people.values()].filter(({ person }) => !person.metadata.deleted).map(({ person }) => [person.names?.[0]?.displayName ?? '', (person.phoneNumbers ?? []).map(phone => phone.value).join(' '), (person.organizations ?? []).map(job => job.name).join(' ')].filter(Boolean).join(' | ')).sort(); }
  /** What AWB sent to change somebody, in order. */
  get writes() { return this.log.filter(({ method, url }) => method !== 'GET' && url.hostname === 'people.googleapis.com').map(({ method, url, body }) => ({ method, path: url.pathname.replace('/v1/', ''), fields: url.searchParams.get('updatePersonFields')?.split(',') ?? null, body })); }

  set(id, person) { this.people.set(id, { person: { ...person, etag: `"${++this.version}"` } }); }
  show(id) { const now = this.people.get(id); if (now && this.listed.get(id)?.person !== now.person) this.listed.set(id, { person: now.person, at: ++this.page }); }
  keep(id, { metadata: given, ...fields }, lists = true) {
    this.clock = Math.max(Date.now(), this.clock + 1);
    const metadata = { sources: [{ type: 'CONTACT', id, etag: `"${this.version + 1}"`, updateTime: new Date(this.clock).toISOString() }], ...(given?.previousResourceNames ? { previousResourceNames: given.previousResourceNames } : {}), ...(this.people.has(id) ? {} : given) };
    this.set(id, { ...fields, resourceName: `people/${id}`, metadata });
    if (lists) this.show(id);
    return this.people.get(id).person;
  }

  /** What Google makes of the fields it is sent. */
  shown(id, fields) {
    const own = item => ({ ...item, metadata: { ...item.metadata, source: { type: 'CONTACT', id } } });
    return Object.fromEntries(Object.entries(fields).map(([name, items]) => [name, items.map(own).map((item, at) => {
      if (name === 'names') return { ...item, displayName: /^[\uac00-\ud7a3]/.test(item.familyName ?? '') ? `${item.familyName}${item.givenName ?? ''}` : [item.givenName, item.familyName].filter(Boolean).join(' ') };
      if (name === 'addresses') return { ...item, formattedValue: item.formattedValue ?? [item.streetAddress, item.city].filter(Boolean).join('\n') };
      if (name === 'organizations') return { ...item, metadata: { ...item.metadata, primary: items.some(other => other.metadata?.sourcePrimary) ? !!item.metadata.sourcePrimary : at === 0 } };
      return item;
    })]));
  }

  async write(json, method, url, body, scope) {
    assert.equal(this.writing, false, 'one write of an owner after the other');
    this.writing = true;
    try {
      await new Promise(resolve => setTimeout(resolve, 2));
      if (!scope.split(' ').includes(WRITE)) return json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, 403);
      const answer = await this.onWrite?.({ method, path: url.pathname, body, json });
      if (answer) return answer;
      const { resourceName, etag, metadata, ...fields } = body;
      for (const name of Object.keys(fields)) assert.ok(EDITABLE.includes(name) && Array.isArray(fields[name]), name);
      if (SINGLE.some(name => (fields[name]?.length ?? 0) > 1)) return json(invalid('More than one value of a field that has only one.'), 400);
      let id;
      if (method === 'POST') {
        assert.equal(url.pathname, '/v1/people:createContact');
        this.keep(id = `new${++this.made}`, this.shown(id, fields), !this.lag);
      } else {
        id = /^\/v1\/people\/(\w+):updateContact$/.exec(url.pathname)?.[1];
        assert.ok(id, url.pathname);
        const now = this.people.get(id);
        if (!now || now.person.metadata.deleted) return json({ error: { code: 404, status: 'NOT_FOUND' } }, 404);
        if (!metadata?.sources?.some(source => source.type === 'CONTACT')) return json(invalid('person.metadata.sources is required'), 400);
        if (etag !== now.person.etag || metadata.sources[0].etag !== now.person.metadata.sources[0].etag) return json({ error: { code: 400, status: 'FAILED_PRECONDITION', details: [{ reason: 'failedPrecondition' }] } }, 400);
        assert.deepEqual(url.searchParams.get('updatePersonFields').split(',').sort(), Object.keys(fields).sort(), 'the mask names what is sent');
        if (this.slow) this.old.set(id, now.person);
        this.keep(id, { ...now.person, ...this.shown(id, fields) }, !this.lag);
      }
      if (this.lost) { this.lost = false; throw new Error('the line broke'); }
      return json(this.people.get(id).person);
    } finally { this.writing = false; }
  }

  fetch = async (input, init = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const method = init.method ?? 'GET';
    const isJson = headers.get('content-type') === 'application/json';
    const form = isJson ? {} : Object.fromEntries(new URLSearchParams(init.body ?? ''));
    const body = isJson ? JSON.parse(init.body) : undefined;
    this.log.push({ url, headers, form, method, body });
    const json = (body, status = 200, more = {}) => Response.json(body, { status, headers: more });
    if (url.hostname === 'lh3.googleusercontent.com') {
      assert.equal(headers.get('authorization'), null, 'a picture is asked for without our token');
      const bytes = this.photos.get(url.pathname.slice(1).split('=')[0]);
      return bytes ? new Response(bytes, { headers: { 'content-type': 'image/jpeg' } }) : new Response('', { status: 404 });
    }
    if (url.href === 'https://oauth2.googleapis.com/revoke') { this.revoked.push(form.token); return json({}); }
    if (url.href === 'https://oauth2.googleapis.com/token') {
      if (form.client_id !== CLIENT.id || form.client_secret !== CLIENT.secret) return json({ error: 'invalid_client', error_description: 'The OAuth client was not found.' }, 401);
      const code = this.codes.get(form.code);
      if (form.grant_type === 'authorization_code') {
        this.codes.delete(form.code);
        if (!code || code.redirect !== form.redirect_uri || createHash('sha256').update(form.code_verifier).digest('base64url') !== code.challenge) return json({ error: 'invalid_grant' }, 400);
        this.refresh = `refresh-${this.account.sub}-${++this.made}.`;
        this.consents.set(this.refresh, code.scope);
      } else if (!this.consents.has(form.refresh_token)) return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
      const scope = code?.scope ?? this.consents.get(form.refresh_token);
      const access = `access-${this.account.sub}-${++this.made}.`;
      this.keys.set(access, scope);
      return json({ access_token: access, expires_in: 3599, scope, token_type: 'Bearer', ...(code ? { refresh_token: this.refresh, id_token: jwt(this.account) } : {}) });
    }
    const scope = this.keys.get(headers.get('authorization')?.replace('Bearer ', ''));
    if (!scope) return json({ error: { code: 401, status: 'UNAUTHENTICATED' } }, 401);
    if (this.fail) return this.fail(json);
    await this.wait;
    if (method !== 'GET') { assert.ok(['PATCH', 'POST'].includes(method), `AWB never asks for ${method}`); return this.write(json, method, url, body, scope); }
    if (url.pathname === '/v1/contactGroups') return json({ contactGroups: [...this.groups].map(([resourceName, group]) => ({ resourceName, ...group })) });
    const query = url.searchParams;
    assert.ok(query.get('personFields').split(',').includes('metadata'));
    const one = /^\/v1\/people\/(\w+)$/.exec(url.pathname)?.[1];
    if (one && one !== 'me') return this.one(one) ? json(this.one(one)) : json({ error: { code: 404, status: 'NOT_FOUND' } }, 404);
    if (url.pathname === '/v1/people:batchGet') {
      const names = query.getAll('resourceNames');
      assert.ok(names.length > 0 && names.length <= 200);
      return json({ responses: names.map(name => { const person = this.one(name.replace('people/', '')); return { requestedResourceName: name, ...(person ? { person } : { status: { code: 5 } }) }; }) });
    }
    assert.equal(url.pathname, '/v1/people/me/connections');
    const since = query.get('syncToken');
    assert.ok(Number(query.get('pageSize')) <= 1000 && query.get('requestSyncToken') === 'true');
    if (since && this.expired) return json({ error: { code: 400, status: 'FAILED_PRECONDITION', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'EXPIRED_SYNC_TOKEN', domain: 'googleapis.com' }] } }, 400);
    const list = [...this.listed.values()].filter(({ at, person }) => since ? at > Number(since) : !person.metadata?.deleted).map(({ person }) => person);
    const from = Number(query.get('pageToken') ?? 0);
    const more = from + this.pageSize < list.length;
    return json({ connections: list.slice(from, from + this.pageSize), ...(more ? { nextPageToken: String(from + this.pageSize) } : { nextSyncToken: String(this.page) }) });
  };
}

/** The owner's way through Google's page of consent, and what the window of sources says. `google` answers for Google. */
export function googleSteps(lab, google) {
  const { me } = lab;
  const good = async (answer, status = 200) => { const { status: got, body } = await answer; assert.equal(got, status, JSON.stringify(body).slice(0, 500)); return body; };
  const sources = () => good(me('GET', '/sources'));
  const connection = async () => (await sources()).google[0];
  const begin = async (more = {}) => {
    const answer = await me('POST', '/google/start', { locale: 'ko', ...more });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const cookie = answer.headers.get('set-cookie');
    assert.match(cookie, /^awb_contacts_google=.+; Max-Age=600; Path=\/api\/contacts\/google; Expires=.+; HttpOnly; SameSite=Lax$/);
    return { url: answer.body.url, cookie: cookie.split(';')[0] };
  };
  const back = (query, cookie) => lab.as(null)('GET', `/google/callback${query}`, undefined, cookie ? { Cookie: cookie } : {});
  /** Waits for the import that a consent begins. Until it has ended, the connection is due. */
  const settled = async () => {
    await until(async () => {
      const rows = await lab.ds.getRepository('ContactConnection').findBy({ provider: 'google' }), now = new Date().toISOString();
      return rows.length > 0 && rows.every(row => !row.lease_until && (!row.next_sync_at || row.next_sync_at > now));
    });
    return connection();
  };
  const connect = async () => { const { url, cookie } = await begin(); const answer = await back(google().consent(url), cookie); assert.equal(answer.headers.get('location'), '/contacts?connect=done'); return settled(); };
  const enterClient = async () => {
    const response = await fetch(`${lab.base}/api/admin/settings`, { method: 'PATCH', headers: { Authorization: `Bearer ${lab.login(lab.admin)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { 'contacts.google.client_id': CLIENT.id, 'contacts.google.client_secret': CLIENT.secret } }) });
    assert.equal(response.status, 200);
  };
  return { good, sources, connection, begin, back, settled, connect, enterClient, sync: async (confirm = false) => me('POST', `/connections/${(await connection()).id}/sync`, { confirm }) };
}
