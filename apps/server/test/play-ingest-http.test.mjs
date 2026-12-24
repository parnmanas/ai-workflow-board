import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createUser } from './helpers/fixtures.mjs';
import { PlayAdminService } from '../dist/modules/play-analytics/play-admin.service.js';
import { forgetPlayKeys } from '../dist/modules/play-analytics/play-keys.js';
import { PlayRollupService } from '../dist/modules/play-analytics/play-rollup.service.js';
import { playAddressBucket, playIngestHosts, playJsonTooDeep } from '../dist/modules/play-analytics/play-ingest.http.js';
import { PLAY_INGEST_LOAD, PLAY_INGEST_RATES, PlayIngestService } from '../dist/modules/play-analytics/play-ingest.service.js';
import { PLAY_LIMITS } from '../dist/modules/play-analytics/play-schema.js';
import { fakeScenario, rng } from './play-analytics/fake-sessions.mjs';
import { referenceOverview } from './play-analytics/reference-calc.mjs';
import { addDays, anchorDay, expandScenario, uuidFrom } from './play-analytics/scenario.mjs';

// docs/play-analytics.md "수집 경로", "투영", "집계", "검증" — the public ingest route end to end, and the numbers the
// screen reads checked three ways: a scenario worked out by hand, the server, and a calculator that shares no
// code with the server. All names, hosts and addresses here are made up.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEEK = JSON.parse(fs.readFileSync(path.join(HERE, 'play-analytics', 'fixtures', 'scenario-week.json'), 'utf8'));
const INGEST_HOST = 'play.example.test';
const MAIN_HOST = 'board.example.test';
process.env.PLAY_INGEST_HOSTS = `${INGEST_HOST}, second-play.example.test`;

const iso = at => new Date(at).toISOString();
const shuffled = (items, random) => {
  const out = [...items];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [out[index], out[other]] = [out[other], out[index]];
  }
  return out;
};

test('play analytics: public ingest route, projection and rollup against hand-computed numbers', { timeout: 600_000 }, async t => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken());
  const owner = await createUser(app, modules.getDataSourceToken, { name: 'play-owner', role: 'user' });
  const stranger = await createUser(app, modules.getDataSourceToken, { name: 'play-stranger', role: 'admin' });
  const account = await createAccount(app, modules.getDataSourceToken, 'play-mine', { ownerUserId: owner.id });
  await createAccount(app, modules.getDataSourceToken, 'play-theirs', { ownerUserId: stranger.id });
  const auth = app.get(modules.AuthService);
  const session = new Map([owner, stranger].map(user => [user.id, auth.createSession(user.id)]));
  const admin = app.get(PlayAdminService, { strict: false });
  const rollup = app.get(PlayRollupService, { strict: false });

  /** One raw HTTP request, so the Host header and the body bytes are exactly what the test says. */
  const raw = (method, url, { host = MAIN_HOST, headers = {}, body, chunked = false } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const request = http.request({
      host: '127.0.0.1', port, method, path: url, agent: false,
      headers: { Host: host, ...(payload && !chunked ? { 'Content-Length': payload.length } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text; try { parsed = JSON.parse(text); } catch { /* text answer */ }
        resolve({ status: response.statusCode, headers: response.headers, body: parsed, text });
      });
    });
    // A refused upload is cut off by the server on purpose; the answer has already arrived by then.
    request.on('error', error => { if (!['EPIPE', 'ECONNRESET'].includes(error.code)) reject(error); });
    if (payload) request.write(payload);
    request.end();
  });
  let addressSerial = 0;
  /** Each call comes from its own made-up address unless the test names one, so the per-address limit is not what is measured. */
  const post = (body, { address, host = INGEST_HOST, headers = {}, ...more } = {}) => raw('POST', '/api/play/v1/ingest', {
    host, body, headers: { 'CF-Connecting-IP': address ?? `198.51.100.${(addressSerial++ % 250) + 1}`, ...headers }, ...more,
  });
  const api = async (url, user = owner) => {
    const response = await raw('GET', `/api/play/apps${url}`, { headers: { Authorization: `Bearer ${session.get(user.id)}`, ...(user === owner ? { 'X-Account-Id': account.id } : {}) } });
    return { status: response.status, body: response.body };
  };
  async function newApp(appKey, channels = ['dev', 'playtest', 'release']) {
    const { app: saved } = await admin.saveApp(account.id, { app_key: appKey, name: `Sample ${appKey}`, client_kind: 'ue' });
    const { value } = await admin.createKey(account.id, { app_key: appKey, kind: 'client', channels });
    return { id: saved.id, appKey, key: value };
  }
  const batch = (target, events, more = {}) => ({
    v: 1, key: target.key, app: target.appKey, batch: uuidFrom(`batch:${Math.random()}`), sent_at: iso(Date.now()),
    install: uuidFrom('install:probe'), source: 'client', sdk: 'test/1.0.0', events, ...more,
  });
  const beat = (sid, seq = 0) => ({ id: uuidFrom(`beat:${sid}:${seq}:${Math.random()}`), sid: uuidFrom(`sid:${sid}`), seq, type: 'heartbeat', t: iso(Date.now() - 1000), ms: 5000 + seq, act: 4000, state: 'active' });

  const probe = await newApp('probe-ue');

  await t.test('a dedicated ingest hostname answers the ingest paths and nothing else', async () => {
    const health = await raw('GET', '/api/play/v1/health', { host: INGEST_HOST });
    assert.deepEqual([health.status, health.body], [200, { ok: true }]);
    assert.equal(health.headers['cache-control'], 'no-store');
    assert.equal((await raw('HEAD', '/api/play/v1/health', { host: INGEST_HOST })).status, 200);
    for (const host of [`${INGEST_HOST}:443`, 'PLAY.Example.Test', `${INGEST_HOST}.`, 'second-play.example.test']) {
      assert.equal((await raw('GET', '/api/play/v1/health', { host })).status, 200, host);
      assert.equal((await raw('GET', '/api/play/apps', { host })).status, 404, host);
    }
    const closed = [
      ['GET', '/'], ['GET', '/login'], ['GET', '/play'], ['GET', '/index.html'], ['GET', '/assets/index.js'], ['GET', '/favicon.ico'],
      ['GET', '/api/health'], ['GET', '/api/auth/status'], ['POST', '/api/auth/login'], ['POST', '/api/auth/setup'], ['GET', '/api/play/apps'], ['GET', '/api/play'],
      ['GET', '/api/play/v2/health'], ['GET', '/api/play/v1'], ['GET', '/api/play/v1/'], ['GET', '/api/play/v1/apps'], ['GET', '/api/play/v1/health/x'],
      ['GET', '/api/play/v1/../../auth/status'], ['GET', '/api/play/v1/..%2f..%2fauth%2fstatus'], ['GET', '//api/play/v1/health'], ['GET', '/API/PLAY/V1/HEALTH'],
      ['POST', '/mcp'], ['GET', '/mcp'], ['GET', '/.well-known/oauth-authorization-server'], ['GET', '/docs'], ['GET', '/api/tickets'], ['DELETE', '/api/play/v1/ingest/x'],
    ];
    for (const [method, url] of closed) {
      const response = await raw(method, url, { host: INGEST_HOST, ...(method === 'POST' ? { body: {} } : {}) });
      assert.equal(response.status, 404, `${method} ${url} → ${response.status}`);
      assert.ok(!/<html|<!doctype/i.test(response.text), `${method} ${url} must not serve the app shell`);
    }
    // A session that is valid on the main hostname opens nothing on the ingest hostname.
    const withSession = await raw('GET', '/api/play/apps', { host: INGEST_HOST, headers: { Authorization: `Bearer ${session.get(owner.id)}` } });
    assert.equal(withSession.status, 404);
    // Nothing on this hostname says what serves it.
    for (const response of [health, await raw('GET', '/', { host: INGEST_HOST }), await raw('GET', '/api/play/v1/nothing', { host: INGEST_HOST })]) {
      assert.equal(response.headers['x-powered-by'], undefined);
    }
    // A name written as a URL or with a port would guard nothing, so it is reported instead of used.
    const parsed = playIngestHosts('play.example.test, https://play.example.test, other.example.test:8443, Second.Example.Test., ');
    assert.deepEqual([[...parsed.hosts], parsed.ignored], [['play.example.test', 'second.example.test'], ['https://play.example.test', 'other.example.test:8443']]);
    // A key must not travel in the clear: when the proxy in front says the visitor used plain http, nothing is served.
    for (const [method, url] of [['GET', '/api/play/v1/health'], ['POST', '/api/play/v1/ingest'], ['OPTIONS', '/api/play/v1/ingest']]) {
      const plain = await raw(method, url, { host: INGEST_HOST, headers: { 'X-Forwarded-Proto': 'http' }, ...(method === 'POST' ? { body: {} } : {}) });
      assert.deepEqual([plain.status, plain.body.code], [403, 'https_required'], `${method} ${url}`);
    }
    assert.equal((await raw('GET', '/api/play/v1/health', { host: INGEST_HOST, headers: { 'X-Forwarded-Proto': 'https' } })).status, 200);
    assert.equal((await raw('GET', '/api/play/v1/health', { headers: { 'X-Forwarded-Proto': 'http' } })).status, 403, 'on any hostname');
    // On any other hostname the rest of the server is where it always was, and ingest answers there too.
    assert.equal((await raw('GET', '/api/play/apps')).status, 401);
    assert.equal((await api('')).status, 200);
    assert.equal((await raw('GET', '/api/play/v1/health')).status, 200);
    assert.equal((await raw('GET', '/api/play/v1/nothing')).status, 404);
  });

  await t.test('methods, preflight and content types', async () => {
    const preflight = await raw('OPTIONS', '/api/play/v1/ingest', { host: INGEST_HOST, headers: { Origin: 'https://game.example.test', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], '*');
    assert.match(preflight.headers['access-control-allow-headers'], /Content-Type/);
    assert.equal(preflight.headers['access-control-allow-credentials'], undefined, 'the route never takes cookies');
    assert.equal((await raw('GET', '/api/play/v1/ingest', { host: INGEST_HOST })).status, 405);
    assert.equal((await raw('POST', '/api/play/v1/health', { host: INGEST_HOST, body: {} })).status, 405);
    const one = () => batch(probe, [beat('types')]);
    assert.equal((await post(one(), { headers: { 'Content-Type': 'application/xml' } })).status, 415);
    assert.equal((await post(one(), { headers: { 'Content-Type': 'multipart/form-data; boundary=x' } })).status, 415);
    assert.equal((await post(one(), { headers: { 'Content-Encoding': 'br' } })).status, 415);
    // sendBeacon posts text/plain; a browser build has no other way to send while the page closes.
    const plain = await post(one(), { headers: { 'Content-Type': 'text/plain;charset=UTF-8' } });
    assert.deepEqual([plain.status, plain.body.ok, plain.body.accepted], [200, true, 1]);
    assert.equal(plain.headers['access-control-allow-origin'], '*');
    assert.deepEqual(plain.body.config, { enabled: true, min_interval_s: 30, perf_sample_s: 300 });
    assert.ok(Math.abs(Date.parse(plain.body.server_time) - Date.now()) < 60_000);
    const zipped = await post(zlib.gzipSync(JSON.stringify(one())), { headers: { 'Content-Encoding': 'gzip' } });
    assert.deepEqual([zipped.status, zipped.body.accepted], [200, 1]);
    assert.deepEqual([(await post(Buffer.from('not gzip at all'), { headers: { 'Content-Encoding': 'gzip' } })).status], [400]);
  });

  await t.test('the body is bounded before, while and after it is read', async () => {
    const padded = size => JSON.stringify({ ...batch(probe, [beat('size')]), pad: 'x'.repeat(size) });
    const under = await post(padded(PLAY_LIMITS.bodyBytes - 2000));
    assert.equal(under.status, 200, JSON.stringify(under.body));
    assert.deepEqual(under.body.warnings, [{ i: -1, field: 'pad' }], 'an unknown property is ignored and named back');
    const over = await post(padded(PLAY_LIMITS.bodyBytes + 10));
    assert.deepEqual([over.status, over.body.code], [413, 'too_large']);
    const streamed = await post(padded(PLAY_LIMITS.bodyBytes + 10), { chunked: true });
    assert.deepEqual([streamed.status, streamed.body.code], [413, 'too_large'], 'no Content-Length does not get around the cap');
    // Small on the wire, large once inflated.
    const bomb = zlib.gzipSync(padded(PLAY_LIMITS.bodyBytesInflated + 10));
    assert.ok(bomb.length < PLAY_LIMITS.bodyBytes);
    const inflated = await post(bomb, { headers: { 'Content-Encoding': 'gzip' } });
    assert.deepEqual([inflated.status, inflated.body.code], [413, 'too_large']);
    const many = await post(batch(probe, Array.from({ length: PLAY_LIMITS.eventsPerBatch + 1 }, (_, n) => beat('many', n))));
    assert.deepEqual([many.status, many.body.code], [413, 'too_many_events']);
  });

  await t.test('a batch needs a live key that matches its app, source and channel', async () => {
    const good = () => batch(probe, [beat('keys')]);
    assert.deepEqual([(await post('{"v":1,"events":[]}')).status, (await post('this is not json')).status], [401, 401], 'nothing key-shaped: refused before parsing');
    const broken = await post(`{"key":"${probe.key}", oops`);
    assert.deepEqual([broken.status, broken.body.code], [400, 'bad_json']);
    const unknown = await post({ ...good(), key: `pa_c_${'A'.repeat(40)}` });
    assert.deepEqual([unknown.status, unknown.body.code], [401, 'bad_key']);
    const wrongApp = await post({ ...good(), app: 'another-app' });
    assert.deepEqual([wrongApp.status, wrongApp.body.code], [403, 'app_mismatch']);
    const asServer = await post({ ...good(), source: 'server', events: [{ ...beat('keys'), type: 'mark', name: 'boss_seen', state: undefined }] });
    assert.deepEqual([asServer.status, asServer.body.code], [403, 'source_not_allowed'], 'a client key cannot speak as the game server');
    const shape = await post({ ...good(), install: 'not-a-uuid' });
    assert.deepEqual([shape.status, shape.body.code, shape.body.field], [400, 'bad_batch', 'install']);

    // A key issued for development builds takes only the dev channel.
    const devOnly = await newApp('devonly-ue', ['dev']);
    const startOf = (name, channel) => ({
      id: uuidFrom(`start:${name}`), sid: uuidFrom(`sid:${name}`), seq: 0, type: 'session_start', t: iso(Date.now() - 5000), ms: 0, act: 0,
      launch: uuidFrom(`launch:${name}`), n: 1, build: { version: '0.1.0', channel }, actor: { kind: 'human' }, internal: true,
      platform: { client: 'ue', os: 'windows' }, consent: channel === 'dev' ? 'dev' : 'granted', secret_hash: 'a'.repeat(64),
    });
    const mark = (name, seq) => ({ id: uuidFrom(`mark:${name}:${seq}`), sid: uuidFrom(`sid:${name}`), seq, type: 'mark', t: iso(Date.now() - 4000), ms: 1000, act: 1000, name: 'boss_seen' });
    const mixed = await post(batch(devOnly, [startOf('rel', 'release'), mark('rel', 1), startOf('dev', 'dev'), mark('dev', 1)]));
    assert.equal(mixed.status, 200);
    assert.deepEqual([mixed.body.accepted, mixed.body.rejected], [2, [{ i: 0, code: 'channel_not_allowed' }, { i: 1, code: 'channel_not_allowed' }]]);
    assert.equal(await ds.getRepository('PlaySession').countBy({ app_id: devOnly.id }), 1, 'only the dev session exists');
    // Another install cannot write into a session it did not open.
    const hijack = await post(batch(devOnly, [mark('dev', 2)], { install: uuidFrom('install:someone-else') }));
    assert.deepEqual([hijack.body.accepted, hijack.body.rejected], [0, [{ i: 0, code: 'bad_field', field: 'sid' }]]);

    await ds.getRepository('PlayIngestKey').update({ app_id: probe.id }, { revoked_at: iso(Date.now()) });
    forgetPlayKeys();
    assert.deepEqual([(await post(good())).status], [401], 'a revoked key is refused like an unknown one');
    await ds.getRepository('PlayIngestKey').update({ app_id: probe.id }, { revoked_at: null });
    await admin.saveApp(account.id, { app_key: probe.appKey, enabled: false });
    const off = await post(good());
    assert.deepEqual([off.status, off.body.code, off.body.config.enabled], [410, 'disabled', false], 'tells the SDK to stop');
    await admin.saveApp(account.id, { app_key: probe.appKey, enabled: true });
    assert.equal((await post(good())).status, 200);
  });

  await t.test('rate limits: per address, per install, and a daily cap per key', async () => {
    const address = '203.0.113.77';
    // Every request counts against its address, refused ones included — that is the point.
    const statuses = [];
    for (let n = 0; n < PLAY_INGEST_RATES.perIp + 1; n += 1) statuses.push((await post('x', { address, headers: { 'Content-Type': 'application/xml' } })));
    assert.ok(statuses.slice(0, PLAY_INGEST_RATES.perIp).every(response => response.status === 415));
    const limited = statuses[PLAY_INGEST_RATES.perIp];
    assert.deepEqual([limited.status, limited.body.code, limited.body.scope], [429, 'rate_limited', 'address']);
    assert.ok(Number(limited.headers['retry-after']) >= 1 && Number(limited.headers['retry-after']) <= 60);
    // The address is taken from the edge header only because the peer is this machine; other addresses are untouched.
    assert.equal((await post(batch(probe, [beat('rate')]))).status, 200);

    const limitedApp = await newApp('limits-ue');
    const install = uuidFrom('install:chatty');
    const replies = [];
    for (let n = 0; n < PLAY_INGEST_RATES.perInstall + 1; n += 1) replies.push(await post(batch(limitedApp, [beat('chatty', n)], { install })));
    assert.ok(replies.slice(0, PLAY_INGEST_RATES.perInstall).every(response => response.status === 200));
    const tooChatty = replies[PLAY_INGEST_RATES.perInstall];
    assert.deepEqual([tooChatty.status, tooChatty.body.scope], [429, 'install']);
    assert.equal((await post(batch(limitedApp, [beat('quiet')], { install: uuidFrom('install:quiet') }))).status, 200, 'another install of the same app is not held back');

    const capped = await newApp('capped-ue');
    await ds.getRepository('PlayApp').update({ id: capped.id }, { daily_event_cap: 3 });
    forgetPlayKeys();
    const marks = n => Array.from({ length: n }, (_, index) => ({
      id: uuidFrom(`cap:${index}:${Math.random()}`), sid: uuidFrom('sid:cap'), seq: index, type: 'mark', t: iso(Date.now() - 1000), ms: 100 + index, act: 100, name: 'tick',
    }));
    assert.equal((await post(batch(capped, marks(3)))).body.accepted, 3);
    const full = await post(batch(capped, marks(1)));
    assert.deepEqual([full.status, full.body.code], [429, 'daily_cap']);
    assert.ok(Number(full.headers['retry-after']) >= 1);
    // The cap is counted per key: a key that used up its day does not take the app's other keys with it.
    const { value: second } = await admin.createKey(account.id, { app_key: capped.appKey, kind: 'client', channels: ['release'] });
    assert.equal((await post(batch({ ...capped, key: second }, marks(2)))).body.accepted, 2);

    // An IPv6 subscriber owns a whole /64, so the address limit counts the /64, not each address in it.
    assert.equal(playAddressBucket('2001:db8:aa:bb::1'), playAddressBucket('2001:0db8:00aa:00bb:ffff:ffff:ffff:fffe'));
    assert.notEqual(playAddressBucket('2001:db8:aa:bb::1'), playAddressBucket('2001:db8:aa:bc::1'));
    assert.equal(playAddressBucket('::ffff:203.0.113.9'), '203.0.113.9');
    assert.equal(playAddressBucket('203.0.113.9'), '203.0.113.9');
    let sameNet;
    for (let n = 0; n < PLAY_INGEST_RATES.perIp + 1; n += 1) sameNet = await post('x', { address: `2001:db8:77:1::${(n + 1).toString(16)}`, headers: { 'Content-Type': 'application/xml' } });
    assert.deepEqual([sameNet.status, sameNet.body.scope], [429, 'address']);
    // Only the edge's own header names the caller. Any other forwarding header is the sender's to write.
    let spoofed;
    for (let n = 0; n < PLAY_INGEST_RATES.perIp + 1; n += 1) {
      spoofed = await raw('POST', '/api/play/v1/ingest', { host: INGEST_HOST, body: 'x', headers: { 'Content-Type': 'application/xml', 'X-Forwarded-For': `192.0.2.${n + 1}` } });
    }
    assert.deepEqual([spoofed.status, spoofed.body.scope], [429, 'address'], 'a new X-Forwarded-For does not buy a new allowance');
  });

  await t.test('what one batch can make the server do is bounded', async () => {
    const bounded = await newApp('bounded-ue');
    const sessionsOf = () => ds.getRepository('PlaySession').countBy({ app_id: bounded.id });
    const markOf = (sid, seq, more = {}) => ({ id: uuidFrom(`b:${sid}:${seq}:${Math.random()}`), sid: uuidFrom(`sid:${sid}`), seq, type: 'mark', t: iso(Date.now() - 1000), ms: 100 + seq, act: 100, name: 'tick', ...more });

    // A batch names a few sessions at most: each one is read back and rebuilt.
    const wide = n => batch(bounded, Array.from({ length: n }, (_, index) => markOf(`wide-${index}`, 0)), { install: uuidFrom('install:wide') });
    const tooWide = await post(wide(PLAY_LIMITS.sessionsPerBatch + 1));
    assert.deepEqual([tooWide.status, tooWide.body.code], [413, 'too_many_sessions'], 'refused like an oversized batch: halve it and send again');
    assert.equal(await sessionsOf(), 0);
    assert.equal((await post(wide(PLAY_LIMITS.sessionsPerBatch))).body.accepted, PLAY_LIMITS.sessionsPerBatch);
    assert.equal(await sessionsOf(), PLAY_LIMITS.sessionsPerBatch);

    // A heartbeat alone makes no row — rows would then cost nothing against the daily cap. It is held in
    // memory and applied when an event of its session arrives.
    const install = uuidFrom('install:early');
    const early = await post(batch(bounded, [beat('early', 7)], { install }));
    assert.deepEqual([early.status, early.body.accepted, early.body.rejected], [200, 1, []]);
    assert.equal(await ds.getRepository('PlaySession').countBy({ app_id: bounded.id, session_id: uuidFrom('sid:early') }), 0, 'no session row from a heartbeat');
    assert.equal(await ds.getRepository('PlayEvent').countBy({ app_id: bounded.id, session_id: uuidFrom('sid:early') }), 0);
    await post(batch(bounded, [markOf('early', 1)], { install }));
    const kept = await ds.getRepository('PlaySession').findOneBy({ app_id: bounded.id, session_id: uuidFrom('sid:early') });
    assert.deepEqual([kept.hb_seq, kept.dur_ms], [7, 5007], 'the held heartbeat was applied once the session existed');

    // Past the per-session cap only an end is still taken, and only twice (the game's own, and one rebuilt
    // from its journal) — otherwise the exception would be the way around the cap.
    const long = uuidFrom('install:long');
    let seq = 0;
    for (let sent = 0; sent < PLAY_LIMITS.storedEventsPerSession; sent += PLAY_LIMITS.eventsPerBatch) {
      const filled = await post(batch(bounded, Array.from({ length: PLAY_LIMITS.eventsPerBatch }, () => markOf('long', seq++)), { install: long }));
      assert.equal(filled.body.accepted, PLAY_LIMITS.eventsPerBatch);
    }
    const endOf = n => ({
      id: uuidFrom(`long:end:${n}`), sid: uuidFrom('sid:long'), seq: seq++, type: 'session_end', t: iso(Date.now() - 500), ms: 9000, act: 8000,
      reason: 'menu_quit', dur_ms: 9000, idle_ms: 1000, bg_ms: 0, pause_ms: 0,
    });
    const past = await post(batch(bounded, [markOf('long', seq++), endOf(1), endOf(2), endOf(3)], { install: long }));
    assert.deepEqual([past.body.accepted, past.body.rejected], [2, [{ i: 0, code: 'session_event_cap' }, { i: 3, code: 'session_event_cap' }]]);
    assert.equal(await ds.getRepository('PlayEvent').countBy({ app_id: bounded.id, session_id: uuidFrom('sid:long') }), PLAY_LIMITS.storedEventsPerSession + PLAY_LIMITS.endsPastSessionCap);

    // A body of nothing but brackets is a kilobyte on the wire and a long parse; it is refused unparsed.
    const brackets = `${'['.repeat(900_000)}"key":"${bounded.key}"`;
    const packed = zlib.gzipSync(brackets);
    assert.ok(packed.length < 4000);
    const deep = await post(packed, { headers: { 'Content-Encoding': 'gzip' } });
    assert.deepEqual([deep.status, deep.body.code], [400, 'bad_json']);
    assert.equal(playJsonTooDeep('{"a":{"b":{"c":"[[[[[[[[[[ \\" [[[["}}}', 3), false, 'brackets inside strings are text');
    assert.equal(playJsonTooDeep('[[[[1]]]]', 3), true);

    // When too much is already in hand the route says so and the SDK comes back later; nothing queues without limit.
    const service = app.get(PlayIngestService, { strict: false });
    service.inFlight = PLAY_INGEST_LOAD.inFlight;
    try {
      const busy = await post(batch(bounded, [markOf('busy', 0)], { install: uuidFrom('install:busy') }));
      assert.deepEqual([busy.status, busy.body.code, busy.headers['retry-after']], [503, 'busy', String(PLAY_INGEST_LOAD.busyRetryS)]);
    } finally { service.inFlight = 0; }
    assert.equal((await post(batch(bounded, [markOf('busy', 0)], { install: uuidFrom('install:busy') }))).body.accepted, 1);

    // A key can be ended on its own; the app's other keys keep working.
    const { value: spare, key: spareKey } = await admin.createKey(account.id, { app_key: bounded.appKey, kind: 'client', channels: ['dev'], label: 'spare' });
    const listed = await admin.revokeKey(account.id, { app_key: bounded.appKey });
    assert.deepEqual([listed.revoked, listed.reason, listed.keys.length], [null, 'no_prefix', 2], 'without a prefix nothing is revoked and the keys are listed');
    assert.ok(listed.keys.every(key => !('key_hash' in key) && !('value' in key)));
    const revoked = await admin.revokeKey(account.id, { app_key: bounded.appKey, prefix: spareKey.prefix });
    assert.equal(revoked.revoked.id, spareKey.id);
    assert.deepEqual([(await post(batch({ ...bounded, key: spare }, [markOf('spare', 0)]))).status, (await post(batch(bounded, [markOf('spare', 0)]))).status], [401, 200]);
    assert.equal((await admin.revokeKey(account.id, { app_key: bounded.appKey, prefix: spareKey.prefix })).reason, 'no_active_key_with_that_prefix');
  });

  // ── the numbers ──
  const now = Date.now();
  const anchor = anchorDay(now);
  const day = offset => addDays(anchor, offset);
  const range = `from=${day(0)}&to=${day(6)}`;
  const seconds = value => value / 1000;
  const sendAll = async entries => {
    for (const entry of entries) {
      const response = await post(entry.body, { address: `198.51.100.${(Object.keys(WEEK.installs).indexOf(entry.install) % 250) + 1}`, headers: { 'CF-IPCountry': 'KR' } });
      assert.equal(response.status, 200, `${entry.id}: ${JSON.stringify(response.body)}`);
      assert.deepEqual(response.body.rejected, [], entry.id);
    }
  };
  /** E1 never ended. Pretend its last word came more than a day ago and let the rollup pass close it. */
  const closeStale = async (target, entries) => {
    for (const entry of entries.filter(item => item.stale)) {
      await ds.getRepository('PlaySession').update({ app_id: target.id, session_id: entry.sid }, { last_seen_at: iso(Date.now() - 25 * 3_600_000) });
    }
    return rollup.closeStaleSessions();
  };
  const overviewOf = async (target, query = range) => {
    const response = await api(`/${target.id}/overview?${query}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  /** Everything the screen shows that the hand scenario states, as one comparable object. */
  const picture = async target => {
    const shown = await overviewOf(target);
    const everything = await overviewOf(target, `${range}&channel=all&actor=all&internal=include`);
    const tab = (await api(`/${target.id}/sessions?${range}`)).body;
    return {
      totals: shown.totals, days: shown.days, all_totals: everything.totals, all_days: everything.days, facets: shown.facets,
      length: tab.length, per_install: tab.per_install, tab_totals: tab.totals,
      list: tab.list.map(row => [row.local_day, row.n, row.dur_ms, row.active_ms, row.end_reason, row.version, row.channel, row.os, row.fails, row.end_main]),
    };
  };
  const game = await newApp('sample-ue');
  const entries = expandScenario(WEEK, { anchor, key: game.key, app: game.appKey, sentAt: now });

  await t.test('the hand-computed week: the screen shows exactly what the arithmetic says', async () => {
    await sendAll(entries);
    const before = await overviewOf(game);
    assert.deepEqual([before.totals.end_reasons.open, before.totals.end_reasons.unknown, before.totals.abnormal_sessions], [2, undefined, 2], 'until a day has passed, a session without an end is simply open');
    assert.equal(await closeStale(game, entries), 1);

    const response = await api(`/${game.id}/analysis?${range}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const report = response.body;
    const [d1] = report.retention;
    assert.deepEqual([report.installs, report.new_installs, d1.count, d1.n, d1.pending], [6, 6, 2, 5, 1]);
    assert.deepEqual(report.insights, []);
    const chapter = report.sections.find(s => s.section_id === 'ch01');
    assert.deepEqual([chapter.visits, chapter.median_active_ms, chapter.completion.count, chapter.stopped.count, chapter.pending], [2, 362500, 1, 1, 1]);
    assert.equal(chapter.churn.rate, null);
    assert.deepEqual(chapter.fail_causes, [{ name: 'hull_lost', count: 2 }]);
    assert.deepEqual([chapter.reached_d1.count, chapter.reached_d1.n, chapter.missed_d1.count, chapter.missed_d1.n], [1, 2, 1, 3]);
    const narrow = (await api(`/${game.id}/analysis?from=${day(0)}&to=${day(0)}&version=1.0.0`)).body;
    assert.deepEqual([narrow.retention[0].count, narrow.retention[0].n], [1, 2], 'A came back past the end of the selected range');
    const stop = narrow.sections.find(s => s.section_id === 'ch02');
    assert.deepEqual([stop.returned_1d, stop.churn.n, stop.churn.rate, stop.pending], [1, 0, null, 1],
      'show an early return immediately but wait for the full window to calculate churn');
    const stored = await ds.getRepository('PlayApp').findOneBy({ id: game.id });
    await rollup.refreshAnalysis(stored, now);
    for (const name of ['PlaySectionDaily', 'PlaySectionChurn', 'PlayRetentionCohort']) {
      const record = await ds.getRepository(name).findOneBy({ app_id: game.id, local_day: day(0) });
      assert.ok(record.cells.length > 0);
      assert.ok(!JSON.stringify(record.cells).includes(entries[0].body.install));
      if (name === 'PlayRetentionCohort') assert.equal(record.cells[0].points[0].rate, 0.5);
    }
    const want = WEEK.expected.default_view;
    const shown = await overviewOf(game);
    assert.deepEqual(shown.filters, { versions: [], channels: ['release', 'playtest'], actors: ['human'], os: [], internal: 'exclude' });
    assert.equal(shown.totals.sessions, want.sessions);
    assert.equal(shown.totals.active_installs, want.active_installs);
    assert.equal(shown.totals.new_installs, want.new_installs);
    assert.equal(seconds(shown.totals.active_ms_sum), want.active_s_sum);
    assert.equal(seconds(shown.totals.dur_ms_sum), want.dur_s_sum);
    assert.equal(seconds(shown.totals.median_active_ms), want.median_active_s);
    assert.equal(seconds(shown.totals.p90_active_ms), want.p90_active_s);
    assert.equal(seconds(shown.totals.active_ms_per_install), want.active_s_per_install);
    assert.equal(shown.totals.abnormal_sessions, want.abnormal_sessions);
    assert.equal(shown.totals.abnormal_rate, want.abnormal_rate);
    assert.deepEqual(shown.totals.end_reasons, want.end_reasons);
    assert.deepEqual(
      shown.days.map(row => ({ day: row.day, sessions: row.sessions, active_installs: row.active_installs, new_installs: row.new_installs, active_s_sum: seconds(row.active_ms_sum) })),
      want.days.map(row => ({ ...row, day: day(row.day) })),
    );

    const tab = (await api(`/${game.id}/sessions?${range}`)).body;
    assert.deepEqual(tab.length, { edges_ms: [60_000, 300_000, 900_000, 1_800_000, 3_600_000, 7_200_000], buckets: want.length_buckets });
    assert.deepEqual(tab.per_install, want.per_install);
    assert.equal(tab.list.length, want.sessions);
    assert.equal(tab.next_before, null);
    assert.deepEqual(tab.totals.end_reasons, want.end_reasons);

    const all = WEEK.expected.all_view;
    const everything = await overviewOf(game, `${range}&channel=all&actor=all&internal=include`);
    assert.deepEqual(
      [everything.totals.sessions, everything.totals.active_installs, everything.totals.new_installs, seconds(everything.totals.active_ms_sum), everything.totals.end_reasons],
      [all.sessions, all.active_installs, all.new_installs, all.active_s_sum, all.end_reasons]);
    for (const row of all.days) {
      const got = everything.days.find(item => item.day === day(row.day));
      assert.deepEqual([got.sessions, got.active_installs], [row.sessions, row.active_installs], `all view, day ${row.day}`);
    }
    const agents = (await overviewOf(game, `${range}&channel=all&actor=agent&internal=include`)).totals;
    const wantAgents = WEEK.expected.agent_view;
    assert.deepEqual([agents.sessions, agents.active_installs, seconds(agents.active_ms_sum), seconds(agents.median_active_ms)],
      [wantAgents.sessions, wantAgents.active_installs, wantAgents.active_s_sum, wantAgents.median_active_s]);

    const facets = WEEK.expected.facets;
    const counted = list => Object.fromEntries(list.map(item => [item.value, item.sessions]));
    assert.deepEqual(counted(shown.facets.versions), facets.versions);
    assert.deepEqual(counted(shown.facets.channels), facets.channels);
    assert.deepEqual(counted(shown.facets.actors), facets.actors);
    assert.deepEqual(counted(shown.facets.os), facets.os);
    assert.deepEqual([shown.facets.internal_sessions, shown.facets.sessions], [facets.internal_sessions, all.sessions]);

    // Narrowing filters: one version, one OS, team machines only.
    assert.equal((await overviewOf(game, `${range}&version=1.1.0`)).totals.sessions, 2, 'D1 D2: playtest people on 1.1.0');
    assert.equal((await overviewOf(game, `${range}&os=linux`)).totals.sessions, 2, 'C1 C2');
    assert.equal((await overviewOf(game, `${range}&channel=all&actor=all&internal=only`)).totals.sessions, 4, 'F1 F2 G1 H1');
    assert.equal((await overviewOf(game, `from=${day(2)}&to=${day(2)}`)).totals.sessions, 2, 'B2 D2');

    for (const [name, id] of [['session_A1', 'A1'], ['session_E1', 'E1']]) {
      const wantSession = WEEK.expected[name];
      const detail = (await api(`/${game.id}/sessions/${entries.find(entry => entry.id === id).sid}`)).body;
      assert.deepEqual([seconds(detail.session.dur_ms), seconds(detail.session.active_ms), detail.session.end_reason, detail.session.end_main],
        [wantSession.dur_s, wantSession.active_s, wantSession.end_reason, wantSession.end_main], name);
      if (wantSession.fails !== undefined) assert.equal(detail.session.fails, wantSession.fails);
      assert.deepEqual(detail.visits.map(visit => Object.fromEntries(Object.keys(wantSession.visits[0]).map(key => [key,
        key === 'active_s' ? seconds(visit.active_ms) : key === 'dur_s' ? seconds(visit.dur_ms) : visit[key]]))), wantSession.visits, name);
      assert.equal(detail.session.install.length, 8, 'the install id is shown shortened');
    }

    // The calculator that shares no code with the server reaches the same numbers from the posted batches.
    const bodies = entries.map(entry => entry.body);
    const closed = entries.filter(entry => entry.stale).map(entry => entry.sid);
    for (const [query, filters] of [
      [range, {}],
      [`${range}&channel=all&actor=all&internal=include`, { channels: [], actors: [], internal: 'include' }],
      [`${range}&channel=dev&actor=all&internal=only`, { channels: ['dev'], actors: [], internal: 'only' }],
    ]) {
      const reference = referenceOverview(bodies, { from: day(0), to: day(6), serverClosed: closed, ...filters });
      const server = await overviewOf(game, query);
      for (const key of ['sessions', 'active_installs', 'new_installs', 'active_ms_sum', 'dur_ms_sum', 'median_active_ms', 'p90_active_ms', 'abnormal_sessions', 'end_reasons']) {
        assert.deepEqual(server.totals[key], reference[key], `${query}: ${key}`);
      }
      const empty = { sessions: 0, active_installs: 0, new_installs: 0, active_ms_sum: 0 };
      for (const row of server.days) assert.deepEqual({ ...row, day: undefined }, { ...(reference.days[row.day] ?? empty), day: undefined }, `${query}: ${row.day}`);
    }
  });

  await t.test('sending the same batches again, in any order, changes no number', async () => {
    const first = await picture(game);
    const random = rng(3);
    for (let round = 0; round < 3; round += 1) {
      for (const entry of shuffled(entries, random)) {
        const response = await post(entry.body, { address: `198.51.100.${200 + round}` });
        assert.equal(response.status, 200);
        const stored = entry.body.events.filter(event => event.type !== 'heartbeat').length;
        assert.deepEqual([response.body.duplicate, response.body.rejected], [stored, []], `${entry.id}: every stored event is recognised as a repeat`);
      }
      assert.deepEqual(await picture(game), first, `round ${round + 1}`);
    }
    assert.equal(await rollup.closeStaleSessions(), 0, 'a repeat does not reopen a session the server closed');
    await rollup.flush();
    assert.deepEqual(await picture(game), first);
    const sessions = await ds.getRepository('PlaySession').countBy({ app_id: game.id });
    const events = await ds.getRepository('PlayEvent').countBy({ app_id: game.id });
    assert.deepEqual([sessions, events], [16, entries.reduce((sum, entry) => sum + entry.body.events.filter(event => event.type !== 'heartbeat').length, 0)]);
  });

  await t.test('one event per batch, shuffled, with repeats mixed in: the same numbers', async () => {
    // A second app fed the same week one event at a time, in a different random order per install, each
    // batch possibly sent twice. Events of a session reach the server before its start as often as after.
    const scrambled = await newApp('scrambled-ue');
    const again = expandScenario(WEEK, { anchor, key: scrambled.key, app: scrambled.appKey, sentAt: Date.now() });
    const random = rng(29);
    const singles = again.flatMap(entry => entry.body.events.map((event, index) => ({
      install: entry.install, body: { ...entry.body, batch: uuidFrom(`single:${entry.id}:${index}`), events: [event] },
    })));
    // 30 batches a minute per install is the limit; the busiest install here sends fewer than that.
    const perInstall = new Map();
    for (const single of shuffled(singles, random)) {
      const repeat = random() < 0.2 && (perInstall.get(single.install) || 0) < 20 ? 2 : 1;
      for (let n = 0; n < repeat; n += 1) {
        perInstall.set(single.install, (perInstall.get(single.install) || 0) + 1);
        const response = await post(single.body);
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.deepEqual(response.body.rejected, []);
      }
    }
    assert.equal(await closeStale(scrambled, again), 1);
    const [one, other] = [await picture(game), await picture(scrambled)];
    assert.deepEqual(other, one);
    // Not only the totals: every session and visit row came out the same.
    const rows = async (target, entity, order) => (await ds.getRepository(entity).find({ where: { app_id: target.id }, order })).map(row => {
      // Ids differ by app; wall-clock times differ by a few milliseconds of transport. Everything else must match.
      const { id, app_id, account_id, session_id, install_id, launch_id, created_at, updated_at, last_seen_at, started_at, ended_at, entered_at, exited_at, hb_event_time, ...rest } = row;
      return rest;
    });
    assert.deepEqual(await rows(scrambled, 'PlaySession', { local_day: 'ASC', n: 'ASC', os: 'ASC', version: 'ASC', active_ms: 'ASC' }),
      await rows(game, 'PlaySession', { local_day: 'ASC', n: 'ASC', os: 'ASC', version: 'ASC', active_ms: 'ASC' }));
    assert.deepEqual(await rows(scrambled, 'PlaySectionVisit', { local_day: 'ASC', enter_ms: 'ASC', section_id: 'ASC' }),
      await rows(game, 'PlaySectionVisit', { local_day: 'ASC', enter_ms: 'ASC', section_id: 'ASC' }));
    const installs = async target => (await ds.getRepository('PlayInstall').find({ where: { app_id: target.id }, order: { first_local_day: 'ASC', sessions: 'ASC', active_ms_total: 'ASC' } }))
      .map(row => [row.first_local_day, row.first_version, row.first_channel, row.sessions, row.active_ms_total, row.os, row.actor_kind, row.internal, row.secret_hash.length]);
    assert.deepEqual(await installs(scrambled), await installs(game));
    assert.deepEqual((await installs(game)).map(row => row[3]).sort(), [1, 1, 1, 1, 2, 2, 2, 2, 4], 'sessions per install: E G H I have 1, B C D F have 2, A has 4');
  });

  await t.test('every event of the week posted at the same moment: the same numbers', async () => {
    // Client and game server may post for one install at once, and a spool may flush many batches together.
    // Rebuilding a session from "all its events" must not lose one that another request was storing meanwhile
    // (sql.js runs transactions one at a time; PostgreSQL takes a per-install lock — this runs on both).
    const parallel = await newApp('parallel-ue');
    const again = expandScenario(WEEK, { anchor, key: parallel.key, app: parallel.appKey, sentAt: Date.now() });
    const singles = again.flatMap(entry => entry.body.events.map((event, index) => ({ ...entry.body, batch: uuidFrom(`parallel:${entry.id}:${index}`), events: [event] })));
    const twice = [...singles, ...singles.filter((_, index) => index % 5 === 0)];
    const replies = await Promise.all(shuffled(twice, rng(41)).map(body => post(body)));
    assert.deepEqual(replies.filter(response => response.status !== 200).map(response => [response.status, response.body]), []);
    assert.equal(replies.reduce((sum, response) => sum + response.body.rejected.length, 0), 0);
    assert.equal(await closeStale(parallel, again), 1);
    assert.deepEqual(await picture(parallel), await picture(game));
    assert.equal(await ds.getRepository('PlayEvent').countBy({ app_id: parallel.id }), await ds.getRepository('PlayEvent').countBy({ app_id: game.id }));
    // Several readers asking at once while the days are still marked: each gets the finished numbers.
    await ds.getRepository('PlayDirtyDay').insert([0, 1, 2, 3, 4, 6].map(offset => ({ account_id: account.id, app_id: parallel.id, local_day: day(offset), marked_at: iso(Date.now()) })));
    const readers = await Promise.all(Array.from({ length: 6 }, () => overviewOf(parallel)));
    for (const reader of readers) assert.deepEqual(reader.totals, (await overviewOf(game)).totals);
    assert.equal(await ds.getRepository('PlayDirtyDay').countBy({ app_id: parallel.id }), 0);
  });

  await t.test('a few hundred generated sessions: the server and the reference calculator agree', async () => {
    const generated = fakeScenario({ seed: 20261224, installs: 70 });
    assert.deepEqual(fakeScenario({ seed: 20261224, installs: 70 }), generated, 'the same seed gives the same sessions');
    assert.notDeepEqual(fakeScenario({ seed: 20261225, installs: 70 }).sessions.slice(0, 5), generated.sessions.slice(0, 5));
    assert.ok(generated.sessions.length > 100, `${generated.sessions.length} sessions`);
    const bulk = await newApp('generated-ue');
    // Two days further back than the hand-computed week: an evening session at UTC-8 on the last day ends in
    // the next UTC day, and nothing sent may lie in the future.
    const anchor = addDays(anchorDay(now), -2);
    const day = offset => addDays(anchor, offset);
    const sent = expandScenario(generated, { anchor, key: bulk.key, app: bulk.appKey, sentAt: Date.now() });
    for (const entry of shuffled(sent, rng(5))) {
      const response = await post(entry.body);
      assert.deepEqual([response.status, response.body.rejected], [200, []], entry.id);
    }
    const bodies = sent.map(entry => entry.body);
    const views = [
      ['', {}],
      ['&channel=all&actor=all&internal=include', { channels: [], actors: [], internal: 'include' }],
      ['&channel=release', { channels: ['release'] }],
      ['&channel=playtest&actor=human', { channels: ['playtest'] }],
      ['&channel=dev&actor=agent&internal=only', { channels: ['dev'], actors: ['agent'], internal: 'only' }],
      ['&channel=all&actor=human&internal=only', { channels: [], actors: ['human'], internal: 'only' }],
    ];
    for (const [query, filters] of views) {
      const reference = referenceOverview(bodies, { from: day(0), to: day(7), ...filters });
      const server = await overviewOf(bulk, `from=${day(0)}&to=${day(7)}${query}`);
      for (const key of ['sessions', 'active_installs', 'new_installs', 'active_ms_sum', 'dur_ms_sum', 'median_active_ms', 'p90_active_ms', 'abnormal_sessions', 'end_reasons']) {
        assert.deepEqual(server.totals[key], reference[key], `"${query}": ${key}`);
      }
      const tab = (await api(`/${bulk.id}/sessions?from=${day(0)}&to=${day(7)}${query}`)).body;
      assert.deepEqual(tab.length.buckets, reference.length_buckets, `"${query}": length buckets`);
      const empty = { sessions: 0, active_installs: 0, new_installs: 0, active_ms_sum: 0 };
      for (const row of server.days) assert.deepEqual({ ...row, day: undefined }, { ...(reference.days[row.day] ?? empty), day: undefined }, `"${query}": ${row.day}`);
      assert.ok(reference.sessions > 0, `"${query}" is not an empty comparison`);
    }
    // More than one page of sessions: the list pages by start time without losing or repeating a row.
    const seen = new Set();
    let before = '';
    for (let page = 0; page < 20; page += 1) {
      const tab = (await api(`/${bulk.id}/sessions?from=${day(0)}&to=${day(7)}&channel=all&actor=all&internal=include${before ? `&before=${encodeURIComponent(before)}` : ''}`)).body;
      for (const row of tab.list) { assert.ok(!seen.has(row.session_id)); seen.add(row.session_id); }
      if (!tab.next_before) break;
      before = tab.next_before;
    }
    assert.equal(seen.size, generated.sessions.length);
  });

  await t.test('the list of apps, ownership, and what is never stored', async () => {
    const list = (await api('')).body;
    const row = list.find(item => item.id === game.id);
    assert.deepEqual([row.app_key, row.name, row.enabled, row.consent_mode, row.privacy_contact, row.keys], ['sample-ue', 'Sample sample-ue', true, 'ask', '', { client: 1, server: 0 }]);
    assert.deepEqual([row.retention.d1.count, row.retention.d1.n, row.retention.d7.rate], [2, 5, null]);
    assert.ok(row.last_event_at, 'the list says when an event last arrived');
    // "The last week" starts six days ago, so day 0 of the scenario (seven days ago: A1 A2 B1) has dropped out.
    assert.deepEqual([row.week.from, row.week.sessions, row.week.all_sessions, row.week.active_installs], [day(1), 12 - 3, 16 - 3, 6]);
    assert.equal(seconds(row.week.active_ms_sum), 19150 - 2130);
    const idle = list.find(item => item.app_key === 'devonly-ue');
    assert.deepEqual([idle.week.sessions, idle.week.all_sessions], [0, 1], 'a dev-only app shows nothing in the default view but says it has sessions');

    // Someone who cannot access the account sees no app, and an app id they learned is "not found", not "forbidden".
    assert.deepEqual((await api('', stranger)).body, []);
    for (const url of [`/${game.id}/analysis`, `/${game.id}/overview`, `/${game.id}/sessions`, `/${game.id}/sessions/${entries[0].sid}`]) {
      const refused = await api(url, stranger);
      assert.deepEqual([refused.status, refused.body], [404, { error: 'Play app not found' }], url);
    }
    assert.equal((await api('/not-a-uuid/overview')).status, 404);
    assert.equal((await api(`/${game.id}/sessions/${uuidFrom('nobody')}`)).status, 404);
    assert.equal((await api(`/${game.id}/overview?from=${day(6)}&to=${day(0)}`)).status, 400);
    assert.equal((await raw('GET', `/api/play/apps/${game.id}/overview`)).status, 401);

    // Country is kept (two letters); the address the request came from is nowhere.
    const install = await ds.getRepository('PlayInstall').findOneBy({ app_id: game.id, install_id: entries[0].body.install });
    assert.equal(install.country, 'KR');
    let dump = '';
    for (const entity of ['PlayApp', 'PlayIngestKey', 'PlayInstall', 'PlaySession', 'PlaySectionVisit', 'PlayEvent', 'PlayDailyStat', 'PlayDirtyDay']) {
      dump += JSON.stringify(await ds.getRepository(entity).find());
    }
    assert.ok(!/198\.51\.100\.|203\.0\.113\./.test(dump), 'no client address in any play table');
    assert.ok(!dump.includes(game.key) && !dump.includes(probe.key), 'no key value in any play table');
    // secret_hash is for the deletion request path only: it is stored once per install and never served.
    assert.ok(!JSON.stringify([(await api(`/${game.id}/sessions?${range}`)).body, (await api(`/${game.id}/sessions/${entries[0].sid}`)).body]).includes(install.secret_hash));
  });
});
