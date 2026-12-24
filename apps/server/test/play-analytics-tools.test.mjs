import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createProject, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { uuidFrom } from './play-analytics/scenario.mjs';

// docs/play-analytics.md "앱 등록", "키", "구간 목록", "MCP 도구" — apps, ingest keys and section catalogs are
// registered only from the account owner's native session; any key of the account may read the list.
test('play analytics tools register apps, keys and catalogs only from the owner native session', async t => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const ds = app.get(modules.getDataSourceToken());
  const account = await createAccount(app, modules.getDataSourceToken, 'play-tools');
  const other = await createAccount(app, modules.getDataSourceToken, 'play-tools-other');
  const owner = await createUser(app, modules.getDataSourceToken, { role: 'admin' });
  const otherOwner = await createUser(app, modules.getDataSourceToken, { role: 'admin' });
  await ds.getRepository('Account').update(account.id, { owner_user_id: owner.id });
  await ds.getRepository('Account').update(other.id, { owner_user_id: otherOwner.id });
  const host = await createAgent(app, modules.getDataSourceToken, account.id, { type: 'manager' });
  const otherHost = await createAgent(app, modules.getDataSourceToken, other.id, { type: 'manager' });
  await ds.getRepository('AgentSessionExecution').insert([
    { account_id: account.id, manager_id: host.id, cli: 'claude', session_id: 'native' },
    { account_id: other.id, manager_id: otherHost.id, cli: 'claude', session_id: 'foreign' },
  ]);
  const base = `http://127.0.0.1:${port}`;
  function client(apiKey, session) {
    const mcp = new McpClient({ baseUrl: base, apiKey, extraHeaders: session ? { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': session } : {} });
    t.after(() => mcp.close());
    return mcp;
  }
  const native = client(runtimeHostKeyForAgent(host.id), 'native');
  const foreign = client(runtimeHostKeyForAgent(otherHost.id), 'foreign');
  const plain = client(runtimeHostKeyForAgent(host.id));
  const call = (name, args = {}) => native.callTool(name, args);
  const denied = (response, code) => assert.equal(response?.error?.code, code, JSON.stringify(response));
  /** Refused either by the tool or, for a malformed argument, by the schema in front of it. */
  const refused = (response, why) => assert.ok(response?.error || response?.isError, `${why}: ${JSON.stringify(response)}`);
  const APP = { app_key: 'sample-ue', name: 'Sample Game', client_kind: 'ue' };

  // ── who may register ──
  denied(await plain.callTool('save_play_app', APP), 'native_session_required');
  denied(await client(runtimeHostKeyForAgent(host.id), 'unknown').callTool('save_play_app', APP), 'native_session_required');
  const runtime = await createApiKey(app, modules.getDataSourceToken, host.id, { accountId: account.id });
  await ds.getRepository('ApiKey').update(runtime.id, { name: 'runtime:worker:rt-1234567890123456' });
  denied(await client(runtime.raw_key, 'native').callTool('save_play_app', APP), 'host_key_required');
  const users = ds.getRepository('User');
  await users.update(owner.id, { role: 'user', permissions: JSON.stringify(['agent_sessions.use']) });
  denied(await call('save_play_app', APP), 'owner_permission_required');
  denied(await call('create_play_ingest_key', { app_key: 'sample-ue', kind: 'client', channels: ['dev'] }), 'owner_permission_required');
  denied(await call('register_play_section_catalog', { app_key: 'sample-ue', catalog: { schema: 1, sections: [] } }), 'owner_permission_required');
  denied(await call('revoke_play_ingest_key', { app_key: 'sample-ue', prefix: 'pa_c_abcdefgh' }), 'owner_permission_required');
  assert.equal(await ds.getRepository('PlayApp').count(), 0, 'a refused call registers nothing');
  await users.update(owner.id, { role: 'user', permissions: JSON.stringify(['agent_sessions.use', 'admin.resources']) });

  // ── the app ──
  const project = await createProject(app, modules.getDataSourceToken, account.id, { name: 'game' });
  const foreignProject = await createProject(app, modules.getDataSourceToken, other.id, { name: 'foreign-game' });
  const created = await call('save_play_app', { ...APP, project_id: project.id });
  assert.equal(created.action, 'created', JSON.stringify(created));
  assert.deepEqual(
    [created.app.app_key, created.app.name, created.app.project_id, created.app.client_kind, created.app.enabled, created.app.consent_mode, created.app.privacy_contact, created.app.account_id],
    ['sample-ue', 'Sample Game', project.id, 'ue', true, 'ask', '', account.id]);
  assert.deepEqual([created.app.raw_retention_days, created.app.detail_retention_days, created.app.store_country], [90, 396, true]);
  const updated = await call('save_play_app', { app_key: 'sample-ue', privacy_contact: 'privacy@example.test' });
  assert.deepEqual([updated.action, updated.app.id, updated.app.name, updated.app.project_id, updated.app.privacy_contact], ['updated', created.app.id, 'Sample Game', project.id, 'privacy@example.test'],
    'only the fields passed change');
  // The shared tool gate refuses another account's project before this tool even runs.
  assert.match((await call('save_play_app', { app_key: 'sample-ue', project_id: foreignProject.id })).error.error, /not found in the caller account/);
  assert.equal((await ds.getRepository('PlayApp').findOneBy({ id: created.app.id })).project_id, project.id);
  refused(await call('save_play_app', { app_key: 'Bad Key' }), 'an app key is a lowercase id');
  // The account comes from the caller: the same app_key in another account is another app.
  const theirs = await foreign.callTool('save_play_app', { app_key: 'sample-ue', name: 'Their Game' });
  assert.equal(theirs.action, 'created');
  assert.notEqual(theirs.app.id, created.app.id);
  assert.equal(theirs.app.account_id, other.id);
  denied(await foreign.callTool('create_play_ingest_key', { app_key: 'only-mine', kind: 'client', channels: ['dev'] }), 'app_not_found');

  // ── keys ──
  denied(await call('create_play_ingest_key', { app_key: 'no-such-app', kind: 'client', channels: ['dev'] }), 'app_not_found');
  const clientKey = await call('create_play_ingest_key', { app_key: 'sample-ue', kind: 'client', channels: ['dev'], label: 'editor builds' });
  assert.match(clientKey.value, /^pa_c_[A-Za-z0-9_-]{40}$/, JSON.stringify(clientKey));
  assert.deepEqual([clientKey.key.kind, clientKey.key.channels, clientKey.key.label, clientKey.key.prefix, clientKey.app_key], ['client', ['dev'], 'editor builds', clientKey.value.slice(0, 13), 'sample-ue']);
  const keyRow = await ds.getRepository('PlayIngestKey').findOneBy({ id: clientKey.key.id });
  assert.equal(keyRow.key_hash, createHash('sha256').update(clientKey.value).digest('hex'));
  assert.ok(!JSON.stringify(keyRow).includes(clientKey.value), 'the value itself is stored nowhere');
  // A secret key is generated by its holder; only the hash is registered and no value comes back.
  const secret = `pa_s_${'k'.repeat(40)}`;
  const serverKey = await call('create_play_ingest_key', {
    app_key: 'sample-ue', kind: 'server', channels: ['dev', 'playtest'], key_sha256: createHash('sha256').update(secret).digest('hex'), prefix: secret.slice(0, 13),
  });
  assert.equal(serverKey.value, undefined, JSON.stringify(serverKey));
  assert.deepEqual([serverKey.key.kind, serverKey.key.prefix], ['server', 'pa_s_kkkkkkkk']);
  assert.ok(!JSON.stringify(serverKey).includes(secret));
  denied(await call('create_play_ingest_key', { app_key: 'sample-ue', kind: 'server', channels: ['dev'], key_sha256: createHash('sha256').update(secret).digest('hex') }), 'key_exists');
  refused(await call('create_play_ingest_key', { app_key: 'sample-ue', kind: 'server', channels: ['dev'], key_sha256: 'b'.repeat(64), prefix: secret }), 'the prefix cannot carry a whole key');
  refused(await call('create_play_ingest_key', { app_key: 'sample-ue', kind: 'client', channels: ['dev'], key_sha256: 'c'.repeat(64), prefix: 'pa_s_abc' }), 'the prefix must match the kind');
  assert.equal(await ds.getRepository('PlayIngestKey').countBy({ app_id: created.app.id }), 2);

  // ── the catalog ──
  const catalog = {
    schema: 1, app: 'sample-ue', generated_from: ['Content/Data/Chapters.json'],
    sections: [
      { id: 'ch01', lane: 'main', kind: 'chapter', order: 1, title: { en: 'Departure', ko: '출항' }, expect_s: 900 },
      { id: 'ch01.dive', lane: 'main', kind: 'mission', parent: 'ch01', order: 1, repeatable: true },
      { id: 'ch02', lane: 'main', kind: 'chapter', order: 2, since: '0.2.0' },
      { id: 'harbor', lane: 'place', kind: 'hub' },
      { id: 'side.salvage', lane: 'side' },
    ],
    steps: [{ id: 'ch01.s1', section: 'ch01', order: 1, title: { en: 'Cast off' } }],
    fail_causes: [{ id: 'hull_lost' }], marks: [{ id: 'boss_seen' }],
  };
  const registered = await call('register_play_section_catalog', { app_key: 'sample-ue', catalog });
  assert.deepEqual(
    [registered.sections, registered.aliases, registered.retired, registered.steps, registered.fail_causes, registered.marks, registered.by_lane, registered.dropped],
    [5, 0, 0, 1, 1, 1, { main: 3, side: 1, place: 1 }, []], JSON.stringify(registered));
  // The next build renames one section, retires one and forgets one.
  const next = {
    ...catalog,
    sections: [
      { id: 'chapter-1', lane: 'main', kind: 'chapter', order: 1 },
      { id: 'ch01.dive', lane: 'main', kind: 'mission', parent: 'chapter-1', order: 1 },
      { id: 'ch02', lane: 'main', kind: 'chapter', order: 2 },
    ],
    steps: [], aliases: { ch01: 'chapter-1' }, retired: [{ id: 'side.salvage', in: '0.3.0' }],
  };
  const replaced = await call('register_play_section_catalog', { app_key: 'sample-ue', catalog: next });
  assert.deepEqual([replaced.sections, replaced.aliases, replaced.retired, replaced.dropped], [3, 1, 1, ['harbor']], 'an id that vanished without an alias or a retirement is named');
  const sections = (await ds.getRepository('PlaySection').find({ where: { app_id: created.app.id } })).sort((a, b) => (a.section_id < b.section_id ? -1 : 1));
  assert.deepEqual(sections.map(row => [row.section_id, row.source, row.alias_of, row.retired_in, row.lane]), [
    ['ch01', 'alias', 'chapter-1', null, 'main'], ['ch01.dive', 'catalog', null, null, 'main'], ['ch02', 'catalog', null, null, 'main'],
    ['chapter-1', 'catalog', null, null, 'main'], ['side.salvage', 'retired', null, '0.3.0', ''],
  ]);
  for (const [bad, why] of [
    [{ ...next, schema: 2 }, 'schema'],
    [{ ...next, app: 'another-app' }, 'a catalog made for another app'],
    [{ ...next, sections: [...next.sections, { id: 'ch02', lane: 'main' }] }, 'duplicate id'],
    [{ ...next, sections: [...next.sections, { id: 'x', lane: 'main', parent: 'nowhere' }] }, 'unknown parent'],
    [{ ...next, sections: [...next.sections, { id: 'x', lane: 'side', parent: 'ch02' }] }, 'parent on another lane'],
    [{ ...next, sections: [...next.sections, { id: 'Bad Id', lane: 'main' }] }, 'bad id'],
    [{ ...next, sections: [...next.sections, { id: 'x', lane: 'main', title: { en: '<'.repeat(200) } }] }, 'title too long'],
    [{ ...next, aliases: { ch02: 'chapter-1' } }, 'alias of a live section'],
    [{ ...next, aliases: { old: 'nowhere' } }, 'alias to nothing'],
    [{ ...next, retired: [{ id: 'ch02' }] }, 'retiring a live section'],
  ]) {
    refused(await call('register_play_section_catalog', { app_key: 'sample-ue', catalog: bad }), why);
  }
  assert.equal(await ds.getRepository('PlaySection').countBy({ app_id: created.app.id }), 5, 'a refused catalog replaces nothing');
  denied(await foreign.callTool('register_play_section_catalog', { app_key: 'only-mine', catalog: next }), 'app_not_found');
  assert.equal(await ds.getRepository('PlaySection').countBy({ app_id: theirs.app.id }), 0);

  // ── the issued key collects, and an old section id counts under its new name ──
  const sid = uuidFrom('tools:session');
  const at = offset => new Date(Date.now() - 60_000 + offset).toISOString();
  const event = (seq, type, ms, more) => ({ id: uuidFrom(`tools:event:${seq}`), sid, seq, type, t: at(ms), ms, act: ms, ...more });
  const body = {
    v: 1, key: clientKey.value, app: 'sample-ue', batch: uuidFrom('tools:batch'), sent_at: new Date().toISOString(), install: uuidFrom('tools:install'), source: 'client', sdk: 'test/1.0.0',
    events: [
      event(0, 'session_start', 0, {
        launch: uuidFrom('tools:launch'), n: 1, build: { version: '0.3.0', channel: 'dev' }, actor: { kind: 'human' }, internal: true,
        platform: { client: 'ue', os: 'windows' }, consent: 'dev', secret_hash: 'd'.repeat(64),
      }),
      event(1, 'section_enter', 1000, { sec: 'ch01', lane: 'main', visit: '1', via: 'start' }),
      event(2, 'section_exit', 9000, { sec: 'ch01', lane: 'main', visit: '1', outcome: 'completed', vact: 8000, vdur: 8000 }),
      event(3, 'session_end', 10_000, { reason: 'menu_quit', dur_ms: 10_000, idle_ms: 0, bg_ms: 0, pause_ms: 0 }),
    ],
  };
  const ingest = async payload => {
    const response = await fetch(`${base}/api/play/v1/ingest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    return { status: response.status, body: await response.json() };
  };
  const taken = await ingest(body);
  assert.deepEqual([taken.status, taken.body.accepted, taken.body.rejected], [200, 4, []], JSON.stringify(taken.body));
  const visit = await ds.getRepository('PlaySectionVisit').findOneBy({ app_id: created.app.id, session_id: sid });
  assert.deepEqual([visit.section_id, visit.active_ms, visit.outcome], ['chapter-1', 8000, 'completed']);
  // The dev-only key is refused a release session; the game server's key may not open sessions at all.
  const release = await ingest({
    ...body, batch: uuidFrom('tools:batch:2'),
    events: [{ ...body.events[0], id: uuidFrom('tools:event:r'), sid: uuidFrom('tools:session:r'), build: { version: '0.3.0', channel: 'release' }, consent: 'granted' }],
  });
  assert.deepEqual(release.body.rejected, [{ i: 0, code: 'channel_not_allowed' }]);
  const fromServer = await ingest({ ...body, key: secret, source: 'server', batch: uuidFrom('tools:batch:3'), events: [{ ...body.events[0], id: uuidFrom('tools:event:s') }] });
  assert.deepEqual([fromServer.status, fromServer.body.rejected], [200, [{ i: 0, code: 'type_not_allowed', field: 'type' }]]);
  const mark = await ingest({ ...body, key: secret, source: 'server', batch: uuidFrom('tools:batch:4'), events: [event(0, 'mark', 5000, { id: uuidFrom('tools:event:m'), name: 'boss_seen' })] });
  assert.deepEqual([mark.status, mark.body.accepted], [200, 1], 'the server key adds to a session the client opened');

  // ── ending a key ──
  const spare = await call('create_play_ingest_key', { app_key: 'sample-ue', kind: 'client', channels: ['dev'], label: 'leaked' });
  assert.equal((await ingest({ ...body, key: spare.value, batch: uuidFrom('tools:batch:5') })).status, 200);
  const keyList = await call('revoke_play_ingest_key', { app_key: 'sample-ue' });
  assert.deepEqual([keyList.revoked, keyList.reason, keyList.keys.map(key => key.prefix).sort()], [null, 'no_prefix', [clientKey.key.prefix, serverKey.key.prefix, spare.key.prefix].sort()],
    'without a prefix it lists the keys and ends none');
  assert.ok(!JSON.stringify(keyList).includes(spare.value.slice(13)) && !JSON.stringify(keyList).includes(keyRow.key_hash), 'neither a value nor a hash is listed');
  denied(await foreign.callTool('revoke_play_ingest_key', { app_key: 'only-mine', prefix: spare.key.prefix }), 'app_not_found');
  assert.equal((await foreign.callTool('revoke_play_ingest_key', { app_key: 'sample-ue', prefix: spare.key.prefix })).reason, 'no_active_key_with_that_prefix', "another account's app of the same name holds no such key");
  const ended = await call('revoke_play_ingest_key', { app_key: 'sample-ue', prefix: spare.key.prefix });
  assert.equal(ended.revoked.id, spare.key.id, JSON.stringify(ended));
  assert.ok(ended.revoked.revoked_at);
  const afterEnd = await ingest({ ...body, key: spare.value, batch: uuidFrom('tools:batch:6') });
  assert.deepEqual([afterEnd.status, afterEnd.body.code], [401, 'bad_key'], JSON.stringify(afterEnd.body));
  assert.equal((await ingest({ ...body, batch: uuidFrom('tools:batch:7') })).status, 200, 'the other keys of the app go on working');
  assert.equal((await call('revoke_play_ingest_key', { app_key: 'sample-ue', prefix: spare.key.prefix })).reason, 'no_active_key_with_that_prefix', 'an ended key is not ended twice');

  // ── reading ──
  const listed = await plain.callTool('list_play_apps', {});
  assert.equal(listed.length, 1, JSON.stringify(listed));
  assert.deepEqual([listed[0].app_key, listed[0].project_name?.startsWith('game'), listed[0].keys, listed[0].week.sessions, listed[0].week.all_sessions],
    ['sample-ue', true, { client: 1, server: 1 }, 0, 1], 'a dev session is outside the default view but is counted in all_sessions');
  assert.ok(listed[0].catalog_at && listed[0].last_event_at);
  assert.ok(!JSON.stringify(listed).includes(clientKey.value.slice(13)), 'the list never carries a key value');
  const filters = { app_key: APP.app_key, channel: 'all', internal: 'include' };
  const aggregate = async (name, extra = {}) => {
    const result = await plain.callTool(name, { ...filters, ...extra });
    assert.ok(!result.error && !result.isError, name + JSON.stringify(result));
    for (const secret of [sid, body.install, body.install.slice(0, 8), clientKey.value]) assert.ok(!JSON.stringify(result).includes(secret));
    return result;
  };
  assert.equal((await aggregate('get_play_overview')).totals.sessions, 1);
  const rows = (await aggregate('get_play_sections', { lane: 'main' })).sections;
  assert.equal(rows.find(r => r.section_id === 'chapter-1').visits, 1);
  assert.equal((await aggregate('get_play_section', { section_id: 'chapter-1' })).section.median_active_ms, 8000);
  assert.equal((await aggregate('get_play_retention')).retention[0].pending, 1);
  assert.equal((await aggregate('get_play_sessions_summary')).totals.sessions, 1);
  assert.equal((await aggregate('get_play_performance')).os[0].sessions, 1);
  assert.equal((await aggregate('compare_play_versions', { version_a: '0.3.0', version_b: '0.4.0' })).versions[0].sessions, 1);
  assert.deepEqual((await aggregate('get_play_insights')).insights, []);
  assert.equal((await foreign.callTool('get_play_retention', filters)).cohorts.length, 0);
  assert.equal((await plain.callTool('get_play_sections', { app_key: APP.app_key })).sections[0].visits, 0);
  const theirList = await foreign.callTool('list_play_apps', {});
  assert.deepEqual(theirList.map(row => [row.name, row.keys]), [['Their Game', { client: 0, server: 0 }]], 'another account sees only its own apps');
});
