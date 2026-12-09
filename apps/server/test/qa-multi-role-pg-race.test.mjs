// Regression (Postgres): the lanes of a coordinated QA run (docs/qa-multi-role.md)
// record their steps from different machines at the same time, and every record
// is a read-modify-write of the scenario run's step_results / context. On
// Postgres two server instances run those transactions truly in parallel, so
// without the parent-row lock (QaRunService._withRunLock → SELECT … FOR UPDATE)
// one lane's result silently overwrites another's. Also: lanes completing at
// once must finalize the scenario run exactly once (one fix-ticket decision).
//
// sql.js serializes transactions in-process (db.ts serializeSqljsTransactions),
// so the race only exists on Postgres. Runs when DB_TYPE=postgres (the CI
// `test:qa:pg` matrix) and self-skips otherwise.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, '..', 'dist');

const IS_PG = (process.env.DB_TYPE || 'sqlite') === 'postgres';
const SKIP = IS_PG ? false : 'requires DB_TYPE=postgres (CI test:qa:pg matrix only)';

const SCHEMA = `qa_multirole_${process.pid}`;
const ROLES = ['api', 'web', 'app', 'db', 'client', 'server'];

const pgConfig = () => ({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASS || '',
  database: process.env.DB_NAME || 'ai_workflow',
});

const dataSources = [];

after(async () => {
  for (const ds of dataSources) {
    try { if (ds.isInitialized) await ds.destroy(); } catch { /* best-effort */ }
  }
  if (IS_PG) {
    try {
      const { Client } = await import('pg');
      const c = new Client(pgConfig());
      await c.connect();
      await c.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await c.end();
    } catch { /* best-effort cleanup */ }
  }
});

test('lanes on two server instances record and complete concurrently without losing a result or finalizing twice', { skip: SKIP }, async () => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(SCHEMA)) throw new Error(`unsafe pg schema: ${SCHEMA}`);
  const { Client } = await import('pg');
  const admin = new Client(pgConfig());
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${SCHEMA}"`);
  await admin.end();
  process.env.DB_SCHEMA = SCHEMA;

  const { buildDataSourceOptions } = await import('file://' + path.join(DIST, 'db.js'));
  const entities = await import('file://' + path.join(DIST, 'entities', 'index.js'));
  const { QaRunService } = await import('file://' + path.join(DIST, 'modules', 'qa', 'qa-run.service.js'));
  const { normalizeQaRoles } = await import('file://' + path.join(DIST, 'modules', 'qa', 'qa-roles.js'));
  const { DataSource } = await import('typeorm');

  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const finalized = [];
  const instance = async () => {
    const ds = new DataSource(buildDataSourceOptions());
    await ds.initialize();
    dataSources.push(ds);
    const noRepo = { async delete() {}, async find() { return []; } };
    const svc = new QaRunService(
      ds.getRepository(entities.QaScenario), ds.getRepository(entities.QaRun), ds.getRepository(entities.QaRunBatch),
      ds.getRepository(entities.ChatRoom), ds.getRepository(entities.ChatRoomParticipant), noRepo, noRepo, noRepo,
      ds, { async sendMessage() { return { id: 'm' }; } }, log,
      { async maybeCreateOnFailure(run) { finalized.push(run.id); return null; }, async maybeCloseSiblingsOnPass(run) { finalized.push(run.id); return []; } },
      { async deliver() {} },
    );
    return { ds, svc };
  };
  const a = await instance();
  const b = await instance();

  const account = await a.ds.getRepository(entities.Account).save({ name: `qa-multi-role-${process.pid}` });
  const roles = [];
  for (const key of ROLES) {
    const host = await a.ds.getRepository(entities.RuntimeHost).save({ name: `host-${key}`, account_id: account.id, is_active: 1 });
    roles.push({ key, runtime: { manager_agent_id: host.id, cli: 'claude', working_dir: `/srv/${key}`, runtime_config: { strategy: 'single', permission_mode: 'approve' } }, qa_driver: 'http-api' });
  }
  // #0 api starts; every other role's step depends only on #0 — they all become
  // ready together and are recorded at once.
  const steps = ROLES.map((key, idx) => ({
    idx, action: `${key} step`, role: key, ...(idx === 0 ? { outputs: ['base_url'] } : { depends_on: [0], outputs: ['token'] }),
  }));
  const scenario = await a.ds.getRepository(entities.QaScenario).save({
    account_id: account.id, name: 'parallel lanes', roles: normalizeQaRoles(roles), steps, max_runs: 20,
  });

  const { run } = await a.svc.startQaRun({ scenarioId: scenario.id, triggeredByType: 'system', triggeredById: '' });
  const lanes = await a.ds.getRepository(entities.QaRun).find({ where: { parent_run_id: run.id } });
  const lane = (key) => lanes.find((l) => l.role_key === key);
  await a.svc.recordStep({ runId: lane('api').id, accountId: account.id, idx: 0, status: 'passed', outputs: { base_url: 'http://10.0.0.5:8080' } });

  // Five lanes, alternating between the two instances, record simultaneously.
  await Promise.all(ROLES.slice(1).map((key, i) => (i % 2 ? b : a).svc.recordStep({
    runId: lane(key).id, accountId: account.id, idx: i + 1, status: 'passed', outputs: { token: `t-${key}` },
  })));

  const parent = await a.ds.getRepository(entities.QaRun).findOneByOrFail({ id: run.id });
  assert.deepEqual(parent.step_results.map((r) => r.idx).sort((x, y) => x - y), [0, 1, 2, 3, 4, 5], 'no lane lost its result');
  for (const key of ROLES.slice(1)) assert.equal(parent.context[`${key}.token`], `t-${key}`, `${key}'s published value survived`);
  assert.equal(parent.context['api.base_url'], 'http://10.0.0.5:8080');
  for (const key of ROLES) {
    const row = await a.ds.getRepository(entities.QaRun).findOneByOrFail({ id: lane(key).id });
    assert.equal(row.step_results.length, 1, `${key}'s lane mirror holds its own step`);
  }

  // Every lane completes at once, across both instances → one finalization.
  await Promise.all(ROLES.map((key, i) => (i % 2 ? b : a).svc.completeRun(lane(key).id, account.id, 'passed', `${key} done`)));
  const done = await a.ds.getRepository(entities.QaRun).findOneByOrFail({ id: run.id });
  assert.equal(done.status, 'passed');
  assert.deepEqual(finalized.filter((id) => id === run.id), [run.id], 'the scenario run finalized exactly once');
});
