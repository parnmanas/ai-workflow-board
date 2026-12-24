import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createUser } from './helpers/fixtures.mjs';
import { anchorDay, expandScenario, uuidFrom } from './play-analytics/scenario.mjs';

const week = JSON.parse(readFileSync(new URL('./play-analytics/fixtures/scenario-week.json', import.meta.url), 'utf8'));
const day = 86_400_000;
const tag = 'privacy-integration-test-sample:';
const secret = uuidFrom('secret1') + uuidFrom('secret2');
const ingest = '/api/play/v1/ingest';
const erase = '/api/play/v1/delete';

test('play analytics privacy requests and detail expiry', async t => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken());
  const { PlayAdminService } = await import('../dist/modules/play-analytics/play-admin.service.js');
  const { PlayIngestService } = await import('../dist/modules/play-analytics/play-ingest.service.js');
  const { PlayRetentionService } = await import('../dist/modules/play-analytics/play-retention.service.js');
  const { PlayRollupService } = await import('../dist/modules/play-analytics/play-rollup.service.js');
  const admin = app.get(PlayAdminService);
  const service = app.get(PlayIngestService);
  const expiry = app.get(PlayRetentionService);
  const rollup = app.get(PlayRollupService);
  const owner = await createUser(app, modules.getDataSourceToken, { name: 'play-owner', role: 'user' });
  const stranger = await createUser(app, modules.getDataSourceToken, { name: 'other-admin', role: 'admin' });
  const account = await createAccount(app, modules.getDataSourceToken, 'play-team', { ownerUserId: owner.id });
  const auth = app.get(modules.AuthService);
  const login = auth.createSession(owner.id);
  const outside = auth.createSession(stranger.id);

  const post = async (route, body, token, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    });
    return { status: response.status, body: await response.json() };
  };
  const makeGame = async appKey => {
    const { app: game } = await admin.saveApp(account.id, { app_key: appKey });
    const { value: key } = await admin.createKey(account.id, { app_key: appKey, kind: 'client', channels: ['release'] });
    const [{ body: start }, { body: later }] = expandScenario(week, { app: appKey, key, anchor: anchorDay(), tag });
    start.events[0].secret_hash = createHash('sha256').update(secret).digest('hex');
    assert.equal((await post(ingest, start)).body.accepted, start.events.length);
    const { install } = start;
    const request = { v: 1, app: appKey, install, key, secret };
    return { game, start, later, install, request, where: { app_id: game.id, install_id: install } };
  };
  const details = async where => Promise.all(['PlayInstall', 'PlaySession', 'PlaySectionVisit', 'PlayEvent']
    .map(name => ds.getRepository(name).countBy(where)));

  await t.test('the SDK proves the first secret, deletion remains available when disabled, and a replay is discarded', async () => {
    const { game, request, start, later, where } = await makeGame('erase-ue');
    const other = await makeGame('erase-web');
    assert.equal((await post(erase, request, null, { 'X-Forwarded-Proto': 'http' })).status, 403);
    assert.equal((await post(erase, { ...request, secret: 1 })).status, 400);
    assert.equal((await post(erase, { ...request, key: other.request.key })).status, 401);
    const wrong = await post(erase, { ...request, secret: 'x'.repeat(72) });
    assert.equal(wrong.status, 404);
    assert.deepEqual(wrong, await post(erase, { ...request, install: uuidFrom('unseen') }));
    later.events[0].secret_hash = 'f'.repeat(64);
    assert.equal((await post(ingest, later)).body.accepted, later.events.length);
    assert.deepEqual(await details(where), [1, 2, 3, start.events.length + later.events.length]);
    await rollup.flush(game.id);
    await admin.saveApp(account.id, { app_key: game.app_key, enabled: false });
    assert.deepEqual(await post(erase, request), { status: 200, body: { ok: true } });
    assert.deepEqual(await details(where), [0, 0, 0, 0]);
    assert.equal(await ds.getRepository('PlayDailyStat').countBy({ app_id: game.id }), 1);
    const [deletion] = await ds.getRepository('PlayDeletion').findBy({ app_id: game.id });
    assert.match(deletion.install_hash, /^[a-f0-9]{64}$/);
    for (const value of [request.install, request.key, secret]) assert.ok(!JSON.stringify(deletion).includes(value));
    await admin.saveApp(account.id, { app_key: game.app_key, enabled: true });
    assert.equal((await post(erase, request)).status, 404);
    const replay = await post(ingest, start);
    assert.deepEqual([replay.status, replay.body.code], [410, 'deleted']);
    // A single deleted installation must not shut down the game server's shared queue.
    const server = await admin.createKey(account.id, { app_key: game.app_key, kind: 'server', channels: ['release'] });
    const serverReplay = await post(ingest, { ...start, source: 'server', key: server.value, events: [start.events[1]] });
    assert.deepEqual(serverReplay, { status: 400, body: { ok: false, code: 'deleted' } });
    assert.deepEqual(await details(where), [0, 0, 0, 0]);
    assert.deepEqual(await details(other.where), [1, 1, 3, other.start.events.length]);
    assert.equal((await post(ingest, other.later)).body.accepted, other.later.events.length);
    await expiry.expire(game, Date.now() + 46 * day);
    assert.equal(await ds.getRepository('PlayDeletion').countBy({ app_id: game.id }), 0);
  });

  await t.test('only the account owner can reclassify or remove an install, even for a login with an admin role', async () => {
    const { game, install, start, later, where } = await makeGame('mark-ue');
    const prefix = `/api/play/apps/${game.id}/installs/`;
    const mark = { install, internal: true };
    for (const route of ['internal', 'delete']) {
      assert.equal((await post(prefix + route, mark)).status, 401);
      assert.equal((await post(prefix + route, mark, outside)).status, 404);
      assert.equal((await post(prefix + route, { ...mark, install: install.slice(0, 8) }, login)).status, 400);
    }
    assert.equal((await post(prefix + 'internal', { install, internal: 'false' }, login)).status, 400);
    await rollup.flush(game.id);
    assert.equal((await post(prefix + 'internal', mark, login)).status, 200);
    await rollup.flush(game.id);
    assert.equal(await ds.getRepository('PlayDailyStat').countBy({ app_id: game.id, internal: true }), 1);
    assert.equal((await post(ingest, later)).body.accepted, later.events.length);
    const row = await ds.getRepository('PlaySession').findOneByOrFail(where);
    await service.rebuildSession(row.id, Date.now());
    assert.equal(await ds.getRepository('PlaySession').countBy({ ...where, internal: true }), 2);
    assert.equal((await post(prefix + 'internal', { install, internal: false }, login)).status, 200);
    assert.equal(await ds.getRepository('PlaySession').countBy({ ...where, internal: false }), 2);
    assert.equal((await post(prefix + 'delete', { install: install.toUpperCase() }, login)).status, 200);
    assert.equal((await post(ingest, start)).status, 410);
    assert.deepEqual(await details(where), [0, 0, 0, 0]);
  });

  await t.test('a concurrent spool flush and server closure cannot bring back deleted rows', async () => {
    const { request, later, where } = await makeGame('race-ue');
    const row = await ds.getRepository('PlaySession').findOneByOrFail(where);
    const [result] = await Promise.all([post(erase, request), post(ingest, later), service.rebuildSession(row.id, Date.now())]);
    assert.equal(result.status, 200);
    assert.deepEqual(await details(where), [0, 0, 0, 0]);
  });

  await t.test('a server visit before the first client start defers proof until it arrives', async () => {
    const { game, start, request } = await makeGame('awaiting-proof');
    const server = await admin.createKey(account.id, { app_key: game.app_key, kind: 'server', channels: ['release'] });
    const install = uuidFrom('awaiting-proof');
    const sid = uuidFrom('awaiting-session');
    const enter = { ...start.events[1], sid, id: uuidFrom('awaiting-enter') };
    const venue = { ...start, source: 'server', key: server.value, install, events: [enter] };
    assert.equal((await post(ingest, venue)).body.accepted, 1);
    const waiting = await post(erase, { ...request, install });
    assert.deepEqual([waiting.status, waiting.body.code], [503, 'busy']);
    await ds.getRepository('PlayInstall').update({ app_id: game.id, install_id: install }, { created_at: new Date(Date.now() - 25 * 3_600_000) });
    assert.equal((await post(erase, { ...request, install })).status, 404, 'the SDK stops retrying if the start never arrives');
    const begin = { ...start.events[0], sid, id: uuidFrom('awaiting-start') };
    assert.equal((await post(ingest, { ...start, install, events: [begin] })).body.accepted, 1);
    assert.equal((await post(erase, { ...request, install })).status, 200);
    assert.deepEqual(await details({ app_id: game.id, install_id: install }), [0, 0, 0, 0]);
  });

  await t.test('90-day raw and 396-day detail expiry leave anonymous totals and separate apps intact', async () => {
    const { game, start, where } = await makeGame('expiry-ue');
    const other = await makeGame('keep-web');
    const now = Date.now();
    await expiry.expire(game, now + 89 * day);
    assert.deepEqual(await details(where), [1, 1, 3, start.events.length]);
    await expiry.expire(game, now + 91 * day);
    assert.deepEqual(await details(where), [1, 1, 3, 0]);
    const replay = await post(ingest, start);
    assert.equal(replay.body.accepted, 0);
    assert.deepEqual(await details(where), [1, 1, 3, 0], 'the retained projection cannot be overwritten with partial history');
    await expiry.expire(game, now + 397 * day);
    assert.deepEqual(await details(where), [0, 0, 0, 0]);
    const cell = await ds.getRepository('PlayDailyStat').findOneByOrFail({ app_id: game.id });
    assert.deepEqual([cell.sessions, cell.active_ms_sum], [1, 600_000]);
    assert.deepEqual(await details(other.where), [1, 1, 3, other.start.events.length]);
  });

  await t.test('one maintenance pass spans more than 5,000 rows and retains a recent deletion', async () => {
    const { game } = await makeGame('expiry-pages');
    const now = Date.now();
    const base = { app_id: game.id, account_id: account.id };
    const repo = ds.getRepository('PlayDeletion');
    for (let page = 0; page < 10; page++) {
      const values = Array.from({ length: 501 }, (_, i) => ({
        ...base, deleted_at: new Date(now - 46 * day).toISOString(),
        install_hash: createHash('sha256').update(`${page}:${i}`).digest('hex'),
      }));
      await repo.insert(values);
    }
    await repo.insert({ ...base, deleted_at: new Date(now - 44 * day).toISOString(), install_hash: 'a'.repeat(64) });
    await expiry.expire(game, now);
    assert.equal(await repo.countBy(base), 1);
    assert.equal((await repo.findOneByOrFail(base)).install_hash, 'a'.repeat(64));
  });
});
