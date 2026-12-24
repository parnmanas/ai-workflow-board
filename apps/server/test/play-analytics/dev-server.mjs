// A local play analytics server on a throwaway database (docs/play-analytics.md "로컬에서 받아 보기").
//
// For SDK work — a real ingest endpoint with an app and keys, no login, nothing shared with a real server —
// and for looking at the screens with fake data. Build first:
//
//   npm run build -w server            (and `npm run build -w client` if you want the screens)
//   node apps/server/test/play-analytics/dev-server.mjs --port 7461 --app mygame-ue,mygame-web
//
//   --app a,b        app keys to register (default: sample-ue). Each gets a client key for the dev channel.
//   --server-key     also issue a game-server key (dev channel) per app
//   --week           post the hand-computed week (fixtures/scenario-week.json) into the first app
//   --fake N         post N installs of generated sessions into the first app (--seed S, default 1)
//   --data-dir DIR   keep the database there instead of a temp folder that is removed on exit
//   --out FILE       also write the summary (JSON, with the keys and the sign-in) to FILE, mode 0600
//
// It prints one JSON summary and keeps serving until Ctrl-C. Everything it creates is local and disposable:
// the keys work only against this process.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeScenario } from './fake-sessions.mjs';
import { addDays, anchorDay, expandScenario } from './scenario.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, '..', '..', 'dist');
const args = process.argv.slice(2);
const flag = name => args.includes(`--${name}`);
const value = (name, fallback) => { const at = args.indexOf(`--${name}`); return at === -1 || at + 1 >= args.length ? fallback : args[at + 1]; };

const port = Number(value('port', 7461));
const appKeys = String(value('app', 'sample-ue')).split(',').map(item => item.trim()).filter(Boolean);
const keep = value('data-dir', '');
const dataDir = keep ? path.resolve(keep) : fs.mkdtempSync(path.join(os.tmpdir(), 'awb-play-dev-'));
fs.mkdirSync(dataDir, { recursive: true });
if (!fs.existsSync(path.join(DIST, 'main.js'))) {
  console.error('apps/server/dist is missing — run `npm run build -w server` first.');
  process.exit(1);
}

Object.assign(process.env, {
  DB_TYPE: 'sqlite', PORT: String(port), AWB_DATA_DIR: dataDir,
  SQLJS_DB_PATH: path.join(dataDir, 'data.db'), SQLJS_ONTOLOGY_DB_PATH: path.join(dataDir, 'ontology.db'),
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY || randomBytes(32).toString('hex'),
});
// The server handles the signal first (it saves its database on the way out) and then either raises it again
// or exits by itself. The temp folder goes as the process leaves, whichever way that is — never earlier, or the
// server's last save would have nowhere to write.
process.on('exit', () => { if (!keep) fs.rmSync(dataDir, { recursive: true, force: true }); });
const leave = () => process.exit(0);
let signals = 0;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    signals += 1;
    if (signals > 1) leave();
    else setTimeout(leave, 10_000).unref();
  });
}

const base = `http://127.0.0.1:${port}`;
// main.js is the real server (same middleware order and response headers as a deployment), and it keeps its
// database handle to itself. Registering an app normally takes the owner's session tools; here the handle is
// picked up as the server opens it, so the same service those tools call can be used directly.
const { InstantDataSource } = await import('file://' + path.join(DIST, 'database', 'instant-data-source.js'));
const opened = [];
const initialize = InstantDataSource.prototype.initialize;
InstantDataSource.prototype.initialize = function (...rest) { opened.push(this); return initialize.apply(this, rest); };
await import('file://' + path.join(DIST, 'main.js'));
for (let attempt = 0; ; attempt += 1) {
  try { if ((await fetch(`${base}/api/play/v1/health`)).ok) break; } catch { /* not listening yet */ }
  if (attempt > 240) { console.error('The server did not start.'); process.exit(1); }
  await new Promise(resolve => setTimeout(resolve, 500));
}

const password = randomBytes(9).toString('base64url');
const setup = await (await fetch(`${base}/api/auth/setup`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Local Dev', email: 'dev@example.test', password }),
})).json();
if (!setup.token) { console.error(`Could not create the local sign-in: ${JSON.stringify(setup)} (is --data-dir already set up? delete it to start over)`); process.exit(1); }
const accountId = setup.accounts[0].id;

const AppDataSource = opened.find(source => source.isInitialized && source.hasMetadata('PlayApp'));
if (!AppDataSource) { console.error('Could not find the server database handle.'); process.exit(1); }
const { PlayAdminService } = await import('file://' + path.join(DIST, 'modules', 'play-analytics', 'play-admin.service.js'));
const { PlayIngestService } = await import('file://' + path.join(DIST, 'modules', 'play-analytics', 'play-ingest.service.js'));
const { PlayRollupService } = await import('file://' + path.join(DIST, 'modules', 'play-analytics', 'play-rollup.service.js'));
const admin = new PlayAdminService(AppDataSource);

const apps = [];
for (const appKey of appKeys) {
  const { app } = await admin.saveApp(accountId, { app_key: appKey, name: appKey, client_kind: appKey.endsWith('-web') ? 'web' : appKey.endsWith('-ue') ? 'ue' : 'other' });
  const dev = await admin.createKey(accountId, { app_key: appKey, kind: 'client', channels: ['dev'], label: 'local dev' });
  const entry = { app_key: appKey, id: app.id, client_key_dev: dev.value };
  if (flag('server-key')) entry.server_key_dev = (await admin.createKey(accountId, { app_key: appKey, kind: 'server', channels: ['dev'], label: 'local dev server' })).value;
  apps.push(entry);
}

/** Fake data covers every channel, so it is posted with a key of its own. One address per install, as in real life. */
async function seed(target, scenario, anchor, tag) {
  const { value: key } = await admin.createKey(accountId, { app_key: target.app_key, kind: 'client', channels: ['dev', 'playtest', 'release'], label: 'fake data' });
  const installs = Object.keys(scenario.installs);
  const entries = expandScenario(scenario, { anchor, key, app: target.app_key, tag });
  let refused = 0;
  for (const entry of entries) {
    const index = installs.indexOf(entry.install);
    const send = () => fetch(`${base}/api/play/v1/ingest`, {
      method: 'POST', body: JSON.stringify(entry.body),
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `198.51.${100 + (index >> 8) % 100}.${(index & 255) || 1}`, 'CF-IPCountry': ['KR', 'US', 'JP', 'DE'][index % 4] },
    });
    let response = await send();
    // The per-key limit is 1200 batches a minute; a large --fake run waits it out like an SDK would.
    while (response.status === 429) {
      await new Promise(resolve => setTimeout(resolve, (Number(response.headers.get('retry-after')) || 5) * 1000));
      response = await send();
    }
    const answer = await response.json();
    if (response.status !== 200 || answer.rejected.length > 0) refused += 1;
  }
  // A session marked `stale` in a scenario never ended: age it and let the rollup pass close it, as a day would.
  const stale = entries.filter(entry => entry.stale).map(entry => entry.sid);
  for (const sid of stale) await AppDataSource.getRepository('PlaySession').update({ app_id: target.id, session_id: sid }, { last_seen_at: new Date(Date.now() - 25 * 3_600_000).toISOString() });
  const rollup = new PlayRollupService(AppDataSource, new PlayIngestService(AppDataSource), { warn: () => undefined });
  await rollup.closeStaleSessions();
  await rollup.flush(target.id);
  return { sessions: entries.length, refused };
}
const seeded = {};
if (flag('week')) {
  const week = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'scenario-week.json'), 'utf8'));
  seeded.week = await seed(apps[0], week, anchorDay(), 'week:');
}
if (value('fake', '')) {
  const scenario = fakeScenario({ seed: Number(value('seed', 1)), installs: Number(value('fake', 100)) });
  // Two days further back than the week, so an evening session west of UTC is never in the future.
  seeded.fake = await seed(apps[0], scenario, addDays(anchorDay(), -2), 'fake:');
}

const summary = {
  ingest_url: `${base}/api/play/v1`, health: `${base}/api/play/v1/health`, ingest: `POST ${base}/api/play/v1/ingest`,
  apps, ...(Object.keys(seeded).length > 0 ? { seeded } : {}),
  screens: { url: `${base}/play`, email: 'dev@example.test', password, note: 'needs apps/client/dist (npm run build -w client)' },
  read_back: {
    token: setup.token, account_id: accountId,
    list: `curl -s -H "Authorization: Bearer $TOKEN" ${base}/api/play/apps`,
    sessions: `curl -s -H "Authorization: Bearer $TOKEN" "${base}/api/play/apps/${apps[0].id}/sessions?channel=all&actor=all&internal=include"`,
  },
  data_dir: keep ? dataDir : `${dataDir} (removed on exit)`,
};
const text = JSON.stringify(summary, null, 2);
const out = value('out', '');
if (out) fs.writeFileSync(path.resolve(out), `${text}\n`, { mode: 0o600 });
console.log(text);
console.log(`\nServing on ${base} — Ctrl-C to stop.`);
