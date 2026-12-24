// Local PostgreSQL only. Each invocation owns a random throwaway schema and a loopback-only HTTP server.
// See docs/play-analytics.md. No server URL, live app, key or existing schema is accepted as an argument.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Client } from 'pg';
import { bootAppModuleOnly, closeTestApp } from '../helpers/boot.mjs';
import { createAccount, createUser } from '../helpers/fixtures.mjs';

const { values } = parseArgs({ options: {
  'local-test-db': { type: 'boolean' }, sessions: { type: 'string', default: '100' }, rate: { type: 'string', default: '500' },
} });
const total = Number(values.sessions);
const rate = Number(values.rate);
const env = process.env;
const host = '127.0.0.1';
if (!values['local-test-db'] || env.DB_TYPE !== 'postgres' || env.DB_HOST !== host || !env.DB_PORT
    || !env.DB_NAME || !env.DB_USER || env.DB_SCHEMA || env.PLAY_INGEST_HOSTS) {
  throw new Error('Use --local-test-db with DB_TYPE=postgres, DB_HOST=127.0.0.1, DB_PORT, DB_NAME and DB_USER of a disposable local cluster.');
}
assert.ok(Number.isInteger(total) && total >= 1 && total <= 10_000, 'sessions: 1..10000');
assert.ok(Number.isInteger(rate) && rate >= 1 && rate <= 500, 'rate: 1..500');
const schema = 'qa_play_load_' + randomBytes(10).toString('hex');
const client = new Client({ host, port: Number(env.DB_PORT), user: env.DB_USER, password: env.DB_PASS, database: env.DB_NAME });
const appKey = 'load-test';
const round = n => Math.round(n * 100) / 100;
const summary = samples => {
  const sorted = [...samples].sort((a, b) => a - b);
  const p = q => round(sorted[Math.ceil(q * sorted.length) - 1]);
  return { n: sorted.length, p50_ms: p(0.5), p95_ms: p(0.95), p99_ms: p(0.99) };
};

// Exactly 100 persisted events. One new installation per session, one section, failures and progress.
function batch(index, key) {
  const sid = randomUUID();
  const install = randomUUID();
  const now = Date.now();
  const sec = 'chapter.' + index % 8;
  const events = Array.from({ length: 100 }, (_, seq) => {
    const ms = seq * 4_000;
    const t = new Date(now - 86_400_000 + ms).toISOString();
    const event = { id: randomUUID(), sid, seq, ms, act: ms, t };
    if (seq === 0) return { ...event, type: 'session_start', launch: randomUUID(), n: 1, build: { version: '1.0', channel: 'release' },
      platform: { client: 'ue', os: 'windows' }, actor: { kind: 'human' }, internal: false, consent: 'granted',
      secret_hash: createHash('sha256').update(randomUUID()).digest('hex') };
    if (seq === 1) return { ...event, type: 'section_enter', sec, lane: 'main', visit: '1', via: 'start' };
    if (seq === 98) return { ...event, type: 'section_exit', sec, lane: 'main', visit: '1',
      outcome: index % 3 ? 'completed' : 'interrupted', vact: ms - 4_000, vdur: ms - 4_000 };
    if (seq === 99) return { ...event, type: 'session_end', reason: 'menu_quit', dur_ms: ms, idle_ms: 0, bg_ms: 0, pause_ms: 0 };
    if (seq % 11 === 0) return { ...event, type: 'fail', sec, cause: 'fall' };
    return { ...event, type: 'progress', sec, step: 'step.' + seq };
  });
  return JSON.stringify({ v: 1, key, app: appKey, batch: randomUUID(), sent_at: new Date(now).toISOString(),
    source: 'client', sdk: 'load/1.0', install, events });
}

async function measure(server) {
  const { getDataSourceToken } = await import('@nestjs/typeorm');
  const { applyPlayIngest } = await import('../../dist/modules/play-analytics/play-ingest.http.js');
  const { PlayAdminService } = await import('../../dist/modules/play-analytics/play-admin.service.js');
  const { PlayRollupService } = await import('../../dist/modules/play-analytics/play-rollup.service.js');
  const ds = server.get(getDataSourceToken());
  assert.equal(ds.options.schema, schema);
  applyPlayIngest(server);
  await server.listen(0, host);
  const base = `http://${host}:${server.getHttpServer().address().port}`;
  const owner = await createUser(server, getDataSourceToken, { name: 'load-owner', role: 'user' });
  const account = await createAccount(server, getDataSourceToken, 'load-team', { ownerUserId: owner.id });
  const admin = server.get(PlayAdminService);
  const { app } = await admin.saveApp(account.id, { app_key: appKey });
  const game = await admin.findApp(account.id, appKey);
  // A key sees at most 200 initial requests. Retried attempts pass through the same rate limits.
  const keys = [];
  for (let i = 0; i < Math.ceil(total / 200); i++) {
    keys.push((await admin.createKey(account.id, { app_key: appKey, kind: 'client', channels: ['release'] })).value);
  }
  const probe = async () => {
    const start = performance.now();
    const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(10_000) });
    assert.equal((await response.json()).database, 'ok');
    return performance.now() - start;
  };
  const baseline = [], loaded = [];
  for (let i = 0; i < 90; i++) {
    const elapsed = await probe();
    if (i >= 10) baseline.push(elapsed);
    await sleep(25);
  }
  const accepted = [], first = [], attempt = [], endToEnd = [];
  const statuses = {};
  const issued = [], spool = new Map();
  let probing = true, sending = true;
  const sampler = (async () => {
    while (probing) {
      if (sending) loaded.push(await probe());
      await sleep(25);
    }
  })();
  const started = performance.now();
  let pending = Array.from({ length: total }, (_, i) => i);
  let initialEnd = 0;
  try {
    // First pass at requested arrival rate, including 503 responses. Retry the same bytes after Retry-After
    // with only six outstanding requests to avoid a second spike.
    for (let pass = 0; pending.length; pass++) {
      if (pass >= 10) throw new Error('Too many retries');
      const retry = [], active = new Set();
      const limit = pass ? 6 : 128;
      const begin = performance.now();
      let nextRound = 0, sent = 0;
      sending = true;
      const post = async index => {
        const body = spool.get(index) ?? batch(index, keys[index % keys.length]);
        const at = performance.now();
        issued[index] ??= at;
        const response = await fetch(base + '/api/play/v1/ingest', {
          method: 'POST', body, signal: AbortSignal.timeout(60_000),
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `198.18.${Math.floor(index / 250)}.${index % 250 + 1}` },
        });
        const reply = await response.json();
        const end = performance.now();
        const status = response.status;
        statuses[status] = (statuses[status] || 0) + 1;
        attempt.push(end - at);
        if (!pass) first.push(end - at);
        if (status === 429 || status === 503) {
          spool.set(index, body);
          retry.push(index);
          nextRound = Math.max(nextRound, end + 1000 * (Number(response.headers.get('retry-after')) || 5));
          return;
        }
        if (status !== 200 || reply.accepted !== 100) throw new Error('Invalid ingest response ' + status + '/' + (reply.code || reply.rejected?.[0]?.code));
        spool.delete(index);
        accepted.push(end - at);
        endToEnd.push(end - issued[index]);
      };
      let error;
      for (const index of pending) {
        if (active.size >= limit) await Promise.race(active);
        if (error) break;
        const delay = begin + sent * 1000 / rate - performance.now();
        if (delay > 0) await sleep(delay);
        const task = post(index).catch(caught => { error = caught; }).finally(() => active.delete(task));
        active.add(task);
        sent++;
        if (sent % 1000 === 0) console.log(JSON.stringify({ pass, sent, accepted_total: accepted.length, seconds: round((performance.now() - started) / 1000) }));
      }
      const lastSent = performance.now();
      await Promise.all(active);
      if (error) throw error;
      if (!pass) initialEnd = lastSent;
      console.log(JSON.stringify({ pass, target_rps: rate, sent, accepted_total: accepted.length, retries: retry.length }));
      pending = retry;
      sending = false;
      if (retry.length) await sleep(Math.max(0, nextRound - performance.now()));
    }
  } finally {
    probing = false;
    await sampler;
  }
  const seconds = (performance.now() - started) / 1000;
  const where = { app_id: app.id };
  assert.equal(await ds.getRepository('PlaySession').countBy(where), total);
  assert.equal(await ds.getRepository('PlayEvent').countBy(where), total * 100);
  const rollup = server.get(PlayRollupService);
  const before = performance.now();
  await rollup.flush(app.id);
  const dailyMs = performance.now() - before;
  await rollup.refreshAnalysis(game);
  const rollupMs = performance.now() - before;
  const days = await ds.getRepository('PlayDailyStat').findBy(where);
  assert.equal(days.reduce((n, row) => n + row.sessions, 0), total);
  const { rows } = await client.query(`SELECT SUM(pg_total_relation_size(c.oid)) AS bytes FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind='r' AND c.relname LIKE 'play_%'`, [schema]);
  const apiBefore = summary(baseline), apiDuring = summary(loaded);
  console.log(JSON.stringify({
    sessions: total, events: total * 100, target_rps: rate, first_dispatch_rps: round(total * 1000 / (initialEnd - started)),
    seconds: round(seconds), sessions_per_s: round(total / seconds), statuses, first: summary(first),
    all_attempts: summary(attempt), accepted: summary(accepted), with_retries: summary(endToEnd),
    api_before: apiBefore, api_during: apiDuring, api_p95_delta_pct: round(100 * (apiDuring.p95_ms / apiBefore.p95_ms - 1)),
    daily_ms: round(dailyMs), daily_and_analysis_ms: round(rollupMs), play_bytes_with_indexes: Number(rows[0].bytes),
  }));
}

let server;
await client.connect();
try {
  const check = await client.query("SELECT to_regclass('public.accounts') AS accounts, to_regclass('public.play_apps') AS games");
  if (check.rows[0].accounts || check.rows[0].games) throw new Error('Use an empty local test database');
  await client.query(`CREATE SCHEMA "${schema}"`);
  try {
    env.DB_SCHEMA = schema;
    server = await bootAppModuleOnly();
    await measure(server);
  } finally {
    if (server) await closeTestApp(server);
    await client.query(`DROP SCHEMA "${schema}" CASCADE`);
  }
} finally {
  await client.end();
}
