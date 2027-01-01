import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { csv, JPEG, openContacts } from './helpers/contacts.mjs';

const { ContactGoogleService } = await import('../dist/modules/contacts/google/contact-google.service.js');
const { LogService } = await import('../dist/services/log.service.js');
const { decryptRowForExport, reencryptRowForImport } = await import('../dist/modules/migration/migration-crypto.js');
const { setConfiguredPublicUrl } = await import('../dist/common/public-url.js');

// docs/contacts.md — the Google address book, against a stand-in for Google: its OAuth and People API as their documents describe them.

const READ = 'https://www.googleapis.com/auth/contacts.readonly';
const CLIENT = { id: 'contacts-client.apps.googleusercontent.com', secret: 'client-secret-fixture' };
const jwt = claims => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

class FakeGoogle {
  people = new Map(); groups = new Map([['contactGroups/starred', { name: 'starred', groupType: 'SYSTEM_CONTACT_GROUP' }], ['contactGroups/r', { name: 'Remember', groupType: 'USER_CONTACT_GROUP' }], ['contactGroups/f', { name: '거래처', groupType: 'USER_CONTACT_GROUP' }]]);
  log = []; version = 0; pageSize = 2; scope = `openid email ${READ}`; account = { sub: 'google-1', email: 'me@example.com' }; codes = new Map(); refresh = ''; access = ''; revoked = []; fail = null; wait = null; expired = false; photos = new Map();

  /** What a browser does on Google's page: agree, and come back with a code. */
  consent(url) {
    const params = new URL(url).searchParams;
    const code = `code-${this.codes.size + 1}`;
    this.codes.set(code, { challenge: params.get('code_challenge'), redirect: params.get('redirect_uri') });
    return `?${new URLSearchParams({ state: params.get('state'), code })}`;
  }
  put(id, name, { phones = [], emails = [], org, groups = [], photo, ...more } = {}) {
    const metadata = { source: { type: 'CONTACT' } };
    this.people.set(id, { at: ++this.version, person: {
      resourceName: `people/${id}`, names: [{ metadata: { ...metadata, primary: true }, displayName: name, givenName: name }], phoneNumbers: phones.map(value => ({ metadata, value, type: 'mobile' })), emailAddresses: emails.map(value => ({ metadata, value, type: 'work' })),
      ...(org ? { organizations: [{ metadata, name: org }] } : {}), memberships: groups.map(group => ({ metadata, contactGroupMembership: { contactGroupResourceName: `contactGroups/${group}` } })),
      photos: [photo ? { metadata, url: `https://lh3.googleusercontent.com/${photo}=s100?x=1` } : { metadata, url: 'https://lh3.googleusercontent.com/letter', default: true }], ...more,
    } });
  }
  remove(id) { this.people.set(id, { at: ++this.version, person: { resourceName: `people/${id}`, metadata: { deleted: true } } }); }

  fetch = async (input, init = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const form = Object.fromEntries(new URLSearchParams(init.body ?? ''));
    this.log.push({ url, headers, form });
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
        this.refresh = `refresh-${this.log.length}`;
      } else if (form.refresh_token !== this.refresh) return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
      this.access = `access-${this.log.length}`;
      return json({ access_token: this.access, expires_in: 3599, scope: this.scope, token_type: 'Bearer', ...(code ? { refresh_token: this.refresh, id_token: jwt(this.account) } : {}) });
    }
    if (headers.get('authorization') !== `Bearer ${this.access}`) return json({ error: { code: 401, status: 'UNAUTHENTICATED' } }, 401);
    if (this.fail) return this.fail(json);
    await this.wait;
    if (url.pathname === '/v1/contactGroups') return json({ contactGroups: [...this.groups].map(([resourceName, group]) => ({ resourceName, ...group })) });
    assert.equal(url.pathname, '/v1/people/me/connections');
    const query = url.searchParams;
    const since = query.get('syncToken');
    assert.ok(Number(query.get('pageSize')) <= 1000 && query.get('requestSyncToken') === 'true');
    if (since && this.expired) return json({ error: { code: 400, status: 'FAILED_PRECONDITION', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'EXPIRED_SYNC_TOKEN', domain: 'googleapis.com' }] } }, 400);
    const list = [...this.people.values()].filter(({ at, person }) => since ? at > Number(since) : !person.metadata?.deleted).map(({ person }) => person);
    const from = Number(query.get('pageToken') ?? 0);
    const more = from + this.pageSize < list.length;
    return json({ connections: list.slice(from, from + this.pageSize), ...(more ? { nextPageToken: String(from + this.pageSize) } : { nextSyncToken: String(this.version) }) });
  };
}

describe('Contacts from Google', { timeout: 180_000 }, () => {
  let lab, me, ds, google, service;
  const good = async (answer, status = 200) => { const { status: got, body } = await answer; assert.equal(got, status, JSON.stringify(body).slice(0, 500)); return body; };
  const people = async (q = '', more = {}) => (await good(me('POST', '/search', { q, ...more }))).people;
  const names = async more => (await people('', more)).map(person => person.name);
  const sources = () => good(me('GET', '/sources'));
  const connection = async () => (await sources()).google[0];
  const settings = (user, values) => fetch(`${lab.base}/api/admin/settings`, { method: 'PATCH', headers: { Authorization: `Bearer ${lab.login(user)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: values }) });
  const begin = async () => {
    const answer = await me('POST', '/google/start', { locale: 'ko' });
    assert.equal(answer.status, 200);
    const cookie = answer.headers.get('set-cookie');
    assert.match(cookie, /^awb_contacts_google=.+; Max-Age=600; Path=\/api\/contacts\/google; Expires=.+; HttpOnly; SameSite=Lax$/);
    return { url: answer.body.url, cookie: cookie.split(';')[0] };
  };
  const back = (query, cookie) => lab.as(null)('GET', `/google/callback${query}`, undefined, cookie ? { Cookie: cookie } : {});
  const settled = async () => { for (let at = 0; at < 200; at++) { const row = await connection(); if (row && !row.busy && (row.synced_at || row.last_error)) return row; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error('the first import did not end'); };
  const connect = async () => { const { url, cookie } = await begin(); const answer = await back(google.consent(url), cookie); assert.equal(answer.headers.get('location'), '/contacts?connect=done'); return settled(); };
  const sync = async (confirm = false) => me('POST', `/connections/${(await connection()).id}/sync`, { confirm });

  before(async () => {
    lab = await openContacts();
    ({ me, ds } = lab);
    setConfiguredPublicUrl(lab.base);
    service = lab.app.get(ContactGoogleService);
    service.fetchImpl = (...args) => google.fetch(...args);
  });
  beforeEach(async () => {
    google = new FakeGoogle();
    await lab.wipe();
  });
  after(async () => { setConfiguredPublicUrl(''); await lab.close(); });

  test('the OAuth client is entered by an administrator, and its secret stays inside', async () => {
    assert.equal((await sources()).google_ready, false);
    assert.deepEqual((await me('POST', '/google/start', {})).body, { error: 'contact_google_missing' });
    const values = { 'contacts.google.client_id': CLIENT.id, 'contacts.google.client_secret': CLIENT.secret };
    assert.equal((await settings(lab.owner, values)).status, 403);
    const saved = await settings(lab.admin, values);
    assert.equal(saved.status, 200);
    assert.ok(!(await saved.text()).includes(CLIENT.secret));
    assert.ok(!JSON.stringify(await ds.getRepository('SystemSetting').find()).includes(CLIENT.secret));
    assert.equal((await sources()).google_ready, true);
  });

  test('connecting brings everybody: numbers, stars, Remember\'s cards and pictures', async () => {
    google.photos.set('sua', JPEG(1, 2, 3));
    google.put('1', '이수아', { phones: ['+82 10-0000-1234'], org: '가람상사', groups: ['f'], photo: 'sua' });
    google.put('2', '박지훈', { phones: ['010-0000-5678'], groups: ['starred', 'myContacts'], photo: 'gone' });
    google.put('3', '정민', { emails: ['min@example.com'], groups: ['r'], org: '나무전자' });
    google.put('4', '', {});
    await good(me('POST', '', { name: '이수아', phones: [{ value: '010-0000-1234' }], memo: '원래 있던 사람' }), 201);

    const { url, cookie } = await begin();
    const params = Object.fromEntries(new URL(url).searchParams);
    assert.equal(new URL(url).origin, 'https://accounts.google.com');
    assert.deepEqual([params.client_id, params.redirect_uri, params.scope, params.access_type, params.response_type, params.code_challenge_method], [CLIENT.id, `${lab.base}/api/contacts/google/callback`, `openid email ${READ}`, 'offline', 'code', 'S256']);
    assert.match(params.prompt, /consent/);
    const returned = await back(google.consent(url), cookie);
    assert.deepEqual([returned.status, returned.headers.get('location'), returned.headers.get('cache-control'), returned.headers.get('referrer-policy')], [303, '/contacts?connect=done', 'no-store', 'no-referrer']);
    const row = await settled();
    assert.deepEqual([row.label, row.status, row.people, row.last_result.added, row.last_result.joined], ['me@example.com', 'connected', 3, 2, 1]);
    assert.deepEqual((await people()).map(person => [person.name, person.company, person.sources, person.favorite, !!person.photo]), [['박지훈', '', ['google'], true, false], ['이수아', '가람상사', ['manual', 'google'], false, true], ['정민', '나무전자', ['remember'], false, false]]);
    assert.equal((await sources()).remember_by_google, 1);
    const [sua] = await people('수아');
    const full = await good(me('GET', `/${sua.id}`));
    assert.deepEqual([full.memo, full.view.groups.map(group => group.value), full.view.phones[0].sources, full.records.find(record => record.source === 'google').from], ['원래 있던 사람', ['거래처'], ['manual', 'google'], 'me@example.com']);
    assert.ok(google.log.some(({ url: asked }) => asked.hostname === 'lh3.googleusercontent.com' && asked.pathname.endsWith('=s256') && asked.search === '?sz=256'));
    assert.ok(!google.log.some(({ url: asked }) => asked.pathname.includes('letter')), 'a letter on a colour is no picture');

    // Keys are stored encrypted and come along when AWB moves to a server with another key.
    const stored = await ds.getRepository('ContactConnection').findOneBy({ id: row.id });
    assert.ok(!JSON.stringify(stored).includes(google.refresh));
    const moved = decryptRowForExport('ContactConnection', stored);
    assert.ok(moved.encrypted_data.includes(google.refresh));
    assert.ok(!JSON.stringify(reencryptRowForImport('ContactConnection', moved)).includes(google.refresh));
  });

  test('of several business cards of one person the one that was changed last tells the job', async () => {
    const card = (id, org, updateTime) => google.put(id, '정민', { phones: ['010-0000-4444'], groups: ['r'], org, metadata: { sources: [{ type: 'CONTACT', updateTime }] } });
    card('1', '예전회사', '2020-01-02T03:04:05Z');
    card('2', '가람상사', '2026-05-06T07:08:09.123456Z');
    card('3', '나무전자', '2023-01-02T03:04:05Z');
    await connect();
    const jobs = async () => { const [{ id, company }, ...others] = await people(); assert.equal(others.length, 0); return [company, ...(await good(me('GET', `/${id}`))).view.jobs.map(job => job.company)]; };
    assert.deepEqual(await jobs(), ['가람상사', '가람상사', '나무전자', '예전회사']);
    card('4', '새회사', '2026-12-01T00:00:00Z');
    await good(sync());
    assert.equal((await jobs())[0], '새회사');

    // Four cards of one person. Remember's own file has one of them again, and somebody new.
    await good(me('POST', '/import?source=remember', csv(['이름', '휴대폰', '회사'], ['정민', '010-0000-4444', '새회사'], ['박지훈', '010-0000-5678', '가람상사'])));
    const { remember_by_google, remember_cards, files } = await sources();
    assert.deepEqual([remember_by_google, files.remember.people, remember_cards], [1, 2, 5]);
  });

  test('a browser without our cookie is asked whose account it is for; only that page can answer, and a link works once', async () => {
    const { url } = await begin();
    const query = google.consent(url);
    const ask = await back(query);
    const html = ask.body.toString();
    assert.equal(ask.status, 200);
    assert.ok(html.includes('contacts-owner') && /<form[^>]+method="post"/i.test(html) && !/<script/i.test(html), html);
    assert.equal(google.log.length, 0, 'nothing is traded before the answer');
    const confirm = fields => fetch(`${lab.base}/api/contacts/google/confirm`, { method: 'POST', body: new URLSearchParams(fields) });
    // Whoever sent somebody this link knows its state. They cannot press the button for them.
    const state = new URLSearchParams(query).get('state');
    for (const guess of [{ state }, { state, pass: '' }, { state, pass: state }]) assert.equal((await confirm(guess)).status, 400);
    assert.deepEqual([google.log.length, (await sources()).google.length], [0, 0]);
    const answer = Object.fromEntries([...html.matchAll(/<input type="hidden" name="(\w+)" value="([^"]+)">/g)].map(([, name, value]) => [name, value]));
    const done = await confirm(answer);
    assert.deepEqual([done.status, done.headers.get('cache-control')], [200, 'no-store']);
    await settled();
    assert.equal((await confirm(answer)).status, 400);
    assert.equal((await back(query)).status, 400);

    // Said no, left the check mark empty, or the client is wrong: each has its own message, and no connection begins.
    await ds.getRepository('ContactConnection').createQueryBuilder().delete().execute();
    const no = await begin();
    assert.equal((await back(`?${new URLSearchParams({ state: new URL(no.url).searchParams.get('state'), error: 'access_denied' })}`, no.cookie)).headers.get('location'), '/contacts?connect=denied');
    google.scope = 'openid email';
    const unticked = await begin();
    assert.equal((await back(google.consent(unticked.url), unticked.cookie)).headers.get('location'), '/contacts?connect=scope');
    assert.equal(google.revoked.length, 0, 'to revoke this consent would end that of a connection that works');
    await settings(lab.admin, { 'contacts.google.client_secret': 'wrong' });
    const wrong = await begin();
    assert.equal((await back(google.consent(wrong.url), wrong.cookie)).headers.get('location'), '/contacts?connect=client');
    await settings(lab.admin, { 'contacts.google.client_secret': CLIENT.secret });
    assert.equal((await sources()).google.length, 0);
  });

  test('after the first time only changes come, and nothing the owner wrote is undone', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'], org: '가람상사' });
    google.put('2', '박지훈', { phones: ['010-0000-5678'] });
    google.put('3', '정민', { phones: ['010-0000-4444'] });
    google.put('4', '한별', { phones: ['010-0000-8888'] });
    await connect();
    const [sua] = await people('수아');
    const before = await good(me('GET', `/${sua.id}`));
    await good(me('PATCH', `/${sua.id}`, { name: '이수아 부장', jobs: [{ company: '나무전자' }], removed: [before.view.jobs[0].key] }));
    const [min] = await people('정민');
    await good(me('PATCH', `/${min.id}`, { memo: '남길 사람' }));

    google.log = [];
    google.put('1', '이수아', { phones: ['010-0000-1234', '02-000-0000'], org: '가람상사' });
    google.remove('3');
    google.remove('4');
    google.put('5', '새사람', { phones: ['010-0000-5555'] });
    await good(sync());
    assert.deepEqual(google.log.filter(({ url }) => url.pathname.endsWith('/connections')).map(({ url }) => url.searchParams.get('syncToken')), ['4', '4'], 'only what changed since, page by page');
    const now = await good(me('GET', `/${sua.id}`));
    assert.deepEqual([now.name, now.company, now.view.jobs.length, now.view.phones.map(phone => phone.value)], ['이수아 부장', '나무전자', 1, ['010-0000-1234', '02-000-0000']]);
    assert.deepEqual([await names(), await names({ state: 'gone' }), await names({ state: 'trash' })], [['박지훈', '새사람', '이수아 부장', '정민'], ['정민'], ['한별']]);
    assert.deepEqual([(await connection()).last_result.changed, (await connection()).last_result.kept, (await connection()).last_result.removed], [1, 1, 1]);

    // Keep them: from now on an entry of AWB.
    assert.deepEqual((({ notice, records }) => [notice, records.map(record => record.source)])(await good(me('POST', `/${min.id}/keep`))), ['', ['manual']]);

    // A star on the phone's list changes nothing here, and a deleted person does not come back.
    await good(me('DELETE', `/${(await people('박지훈'))[0].id}`));
    google.put('2', '박지훈', { phones: ['010-0000-5678', '010-0000-0002'] });
    await good(sync());
    assert.deepEqual(await names(), ['새사람', '이수아 부장', '정민']);

    // Google forgot the sync token: everybody is fetched once more.
    google.expired = true;
    google.log = [];
    await good(sync());
    assert.deepEqual(google.log.filter(({ url }) => url.pathname.endsWith('/connections')).map(({ url }) => url.searchParams.get('syncToken')), ['9', null, null]);
    assert.deepEqual(await names(), ['새사람', '이수아 부장', '정민']);
  });

  test('what goes wrong is said in words of ours, and asked again only when that helps', async () => {
    for (let n = 0; n < 24; n++) google.put(`e${n}`, `직원${n}`, { phones: [`010-0000-${6000 + n}`] });
    google.pageSize = 1000;
    await connect();
    const row = () => ds.getRepository('ContactConnection').createQueryBuilder('c').getOne();
    const minutes = async () => Math.round((Date.parse((await row()).next_sync_at) - Date.now()) / 60_000);
    assert.equal(await minutes(), 30);

    for (const [fail, code, wait] of [
      [json => json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'secret text of Google' } }, 429, { 'retry-after': '3600' }), 'rate_limited', 60],
      [json => json({ error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }, 403), 'api_disabled', 60], [json => json({}, 503), 'unavailable', 120], [() => { throw new Error('socket'); }, 'unavailable', 240],
      [json => json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, 403), 'scope', null],
    ]) {
      google.fail = fail;
      assert.deepEqual([(await sync()).body, (await connection()).last_error, (await row()).next_sync_at && await minutes()], [{ error: `contact_google_${code}` }, code, wait]);
    }
    google.fail = null;
    await good(sync());
    assert.deepEqual([(await connection()).status, (await connection()).last_error, await minutes()], ['connected', '', 30]);

    // Most people are suddenly gone: that is asked first.
    for (let n = 0; n < 20; n++) google.remove(`e${n}`);
    assert.deepEqual([(await sync()).body, (await connection()).last_error, (await people('', { limit: 200 })).length], [{ error: 'contact_google_many_gone' }, 'many_gone', 24]);
    await good(sync(true));
    assert.equal((await people('', { limit: 200 })).length, 4);

    // The consent ended. Connecting the same Google account again goes on with the same people.
    google.refresh = 'another';
    await ds.getRepository('ContactConnection').createQueryBuilder().update().set({ next_sync_at: new Date(0).toISOString() }).execute();
    google.access = 'ended';
    await service.tick();
    assert.deepEqual([(await connection()).status, (await connection()).last_error, (await row()).next_sync_at], ['error', 'reconnect', null]);
    google.log = [];
    await service.tick();
    assert.equal(google.log.length, 0, 'nobody is asked again until the owner does something');
    await connect();
    assert.deepEqual([(await sources()).google.length, (await connection()).status, (await people('', { limit: 200 })).length], [1, 'connected', 4]);
    assert.ok(!JSON.stringify(lab.app.get(LogService).query({})).includes('secret text of Google'));

    // Somebody who may not sign in any more gets nothing fetched.
    await ds.getRepository('User').update({ id: lab.owner.id }, { status: 'disabled' });
    await ds.getRepository('ContactConnection').createQueryBuilder().update().set({ next_sync_at: new Date(0).toISOString() }).execute();
    google.log = [];
    await service.tick();
    assert.equal(google.log.length, 0);
    await ds.getRepository('User').update({ id: lab.owner.id }, { status: 'active' });
  });

  test('disconnecting waits for an import that runs, and Google is told only when it is done here', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'] });
    await connect();
    const { id } = await connection();
    google.put('2', '박지훈', { phones: ['010-0000-5678'] });
    let go;
    google.wait = new Promise(resolve => { go = resolve; });
    const running = sync();
    while (!(await connection()).busy) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual([await me('DELETE', `/connections/${id}`).then(({ status, body }) => [status, body.error]), google.revoked], [[409, 'contact_syncing'], []]);
    go();
    await good(running);
    assert.deepEqual([(await connection()).status, await names()], ['connected', ['박지훈', '이수아']]);
    await good(me('DELETE', `/connections/${id}`));
    assert.deepEqual([(await connection()).status, google.revoked.length], ['disconnected', 1]);
  });

  test('disconnecting ends the consent; the people stay, or go to the trash', async () => {
    google.put('1', '이수아', { phones: ['010-0000-1234'] });
    google.put('2', '박지훈', { phones: ['010-0000-5678'] });
    await connect();
    const { id } = await connection();
    const after = await good(me('DELETE', `/connections/${id}`));
    assert.deepEqual([after.google[0].status, google.revoked, await names()], ['disconnected', [google.refresh], ['박지훈', '이수아']]);
    assert.equal((await ds.getRepository('ContactConnection').findOneBy({ id })).encrypted_data, '');
    assert.equal((await sync()).body.error, 'contact_google_reconnect');
    await connect();
    assert.deepEqual([(await connection()).id, await names()], [id, ['박지훈', '이수아']]);
    const [sua] = await people('수아');
    await good(me('PATCH', `/${sua.id}`, { favorite: true }));
    await good(me('DELETE', `/connections/${id}?purge=1`));
    assert.deepEqual([(await sources()).google, (await people()).map(person => [person.name, person.sources]), await names({ state: 'trash' })], [[], [['이수아', ['manual']]], ['박지훈']]);
  });
});
