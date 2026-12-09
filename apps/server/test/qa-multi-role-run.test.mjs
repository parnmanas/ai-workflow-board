// Coordinated multi-role QA run, end to end through the real services on a
// sql.js database (docs/qa-multi-role.md):
//   - a scenario declares roles (api / web / db), each on its own Runtime Host
//     and project; references outside the account are refused;
//   - starting it dispatches ONE lane per role — its own room, its own
//     run_provision (the lane id as run id, its role's repo and folder) and a
//     work order — and freezes the plan on the parent run;
//   - record_qa_step is gated on the DAG (waiting → 409), published outputs fill
//     other roles' {{role.key}} placeholders, wait_for_qa_steps wakes on change;
//   - a failure blocks its dependents; an `always` teardown waits for every
//     step it follows and still runs;
//   - lanes complete individually; the scenario run finalizes once, after the
//     last lane, with an aggregated status that drives the fix ticket;
//   - complete_qa_run is idempotent (the agent-manager exit backstop can no
//     longer overwrite a finished run — single-agent runs included);
//   - cancel, undispatchable lanes, reaper healing and the run budget.

import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { QaScenario } from '../dist/entities/QaScenario.js';
import { QaRun } from '../dist/entities/QaRun.js';
import { QaRunBatch } from '../dist/entities/QaRunBatch.js';
import { RuntimeHost } from '../dist/entities/RuntimeHost.js';
import { Project } from '../dist/entities/Project.js';
import { ProjectHostFolder } from '../dist/entities/ProjectHostFolder.js';
import { Account } from '../dist/entities/Account.js';
import { ChatRoom } from '../dist/entities/ChatRoom.js';
import { ChatRoomParticipant } from '../dist/entities/ChatRoomParticipant.js';
import { Deployment } from '../dist/entities/Deployment.js';
import { Credential } from '../dist/entities/Credential.js';
import { ApiKey } from '../dist/entities/ApiKey.js';
import { QaService } from '../dist/modules/qa/qa.service.js';
import { QaRunService } from '../dist/modules/qa/qa-run.service.js';
import { getLivenessDetector } from '../dist/modules/qa/qa-liveness-policy.js';
import { countRunsInWindow } from '../dist/common/run-budget-guard.js';
import { runtimeIdentityKey } from '../dist/common/runtime-spec.js';

const log = { info() {}, warn() {}, error() {}, debug() {} };
let ds, dir, qa, runs, hosts, projects, sent, failSendFor, tickets, deliveries;

const runtime = (hostId, dir = '/srv/qa') => ({
  manager_agent_id: hostId, cli: 'claude', working_dir: dir, runtime_config: { strategy: 'single', permission_mode: 'approve' },
});

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'awb-qa-multi-role-'));
  ds = new DataSource({
    type: 'sqljs', location: join(dir, 'test.db'), synchronize: true,
    entities: [QaScenario, QaRun, QaRunBatch, RuntimeHost, Project, ProjectHostFolder, Account, ChatRoom, ChatRoomParticipant, Deployment, Credential, ApiKey],
  });
  await ds.initialize();
  const hostRepo = ds.getRepository(RuntimeHost);
  hosts = {
    a: await hostRepo.save({ name: 'rolf', account_id: 'acct', is_active: 1 }),
    b: await hostRepo.save({ name: 'ralf', account_id: 'acct', is_active: 1 }),
    c: await hostRepo.save({ name: 'ragnar', account_id: 'acct', is_active: 1 }),
    foreign: await hostRepo.save({ name: 'elsewhere', account_id: 'other', is_active: 1 }),
  };
  const projectRepo = ds.getRepository(Project);
  projects = {
    api: await projectRepo.save({ account_id: 'acct', name: 'api-server', repo_url: 'https://git.example/api.git', default_branch: 'main' }),
    web: await projectRepo.save({ account_id: 'acct', name: 'web-app', repo_url: 'https://git.example/web.git', default_branch: 'main' }),
    foreign: await projectRepo.save({ account_id: 'other', name: 'private' }),
  };
  await ds.getRepository(Deployment).save({ account_id: 'acct', environment: 'staging', base_url: 'https://staging.example', deployed_commit_sha: 'deadbeef', deployed_at: new Date() });

  sent = [];
  failSendFor = new Set();
  const messaging = {
    async sendMessage(roomId, accountId, senderType, senderId, senderName, content, images, attachments, type, opts) {
      if (failSendFor.has(roomId)) throw new Error('room is gone');
      sent.push({ roomId, content, opts });
      return { id: `msg-${sent.length}` };
    },
  };
  tickets = [];
  const failureTickets = {
    async maybeCreateOnFailure(run, scenario) { tickets.push({ run: run.id, status: run.status, scenario: scenario.id }); return null; },
    async maybeCloseSiblingsOnPass() { return []; },
  };
  deliveries = [];
  const delivery = { async deliver(run) { deliveries.push({ run: run.id, status: run.status }); } };
  const noRepo = { async delete() {}, async find() { return []; } };
  runs = new QaRunService(
    ds.getRepository(QaScenario), ds.getRepository(QaRun), ds.getRepository(QaRunBatch),
    ds.getRepository(ChatRoom), ds.getRepository(ChatRoomParticipant), noRepo, noRepo, noRepo,
    ds, messaging, log, failureTickets, delivery,
  );
  qa = new QaService(ds.getRepository(QaScenario), ds.getRepository(QaRun), ds, hostRepo, runs);
});

after(async () => { await ds?.destroy(); await rm(dir, { recursive: true, force: true }); });

function roles() {
  return [
    { key: 'api', label: 'API server', project_id: projects.api.id, runtime: runtime(hosts.a.id, '/srv/api'), qa_driver: 'http-api', environment: 'staging' },
    { key: 'web', label: 'Web', project_id: projects.web.id, runtime: runtime(hosts.b.id, 'D:\\qa\\web'), qa_driver: 'http-api', repo_ref: { branch: 'qa' } },
    { key: 'db', label: 'Database', runtime: runtime(hosts.c.id), qa_driver: 'sql', instructions: 'Use the read replica.' },
  ];
}

function steps() {
  return [
    { idx: 0, action: 'start the API server', role: 'api', outputs: ['base_url'] },
    { idx: 1, action: 'log in at {{api.base_url}}/login', role: 'web', depends_on: [0], params: { url: '{{api.base_url}}/login' } },
    { idx: 2, action: 'seed rows', role: 'db', depends_on: [0] },
    { idx: 3, action: 'open the dashboard', role: 'web', depends_on: [1, 2] },
    { idx: 4, action: 'stop the API server', role: 'api', depends_on: [3], always: true },
  ];
}

async function createScenario(patch = {}) {
  return qa.create({ account_id: 'acct', name: `checkout flow ${Math.random().toString(36).slice(2, 7)}`, roles: roles(), steps: steps(), ...patch });
}

const lanesOf = async (parentId) => (await runs.listLanes([parentId])).get(parentId) ?? [];
const laneFor = async (parentId, role) => (await lanesOf(parentId)).find((l) => l.role_key === role);
const record = (run, idx, status, extra = {}) => runs.recordStep({ runId: run.id, accountId: 'acct', idx, status, log: `#${idx} ${status}`, ...extra });
const status409 = (re) => (e) => e.status === 409 && re.test(e.message);

test('roles are validated against the account; a scenario with roles needs no scenario-level runtime', async () => {
  const s = await createScenario();
  assert.equal(s.roles.length, 3);
  assert.equal(s.target_runtime, null);
  assert.equal(s.steps[1].role, 'web');
  assert.deepEqual(s.steps[4].depends_on, [3]);
  await assert.rejects(createScenario({ roles: roles().map((r) => (r.key === 'db' ? { ...r, runtime: runtime(hosts.foreign.id) } : r)) }), /role "db": .*outside this account/);
  await assert.rejects(createScenario({ roles: roles().map((r) => (r.key === 'web' ? { ...r, project_id: projects.foreign.id } : r)) }), /role "web": .*같은 계정/);
  await assert.rejects(createScenario({ steps: steps().map((x) => (x.idx === 2 ? { ...x, role: 'mobile' } : x)) }), /not declared/);
  const plain = steps().map(({ idx, action }) => ({ idx, action }));
  await assert.rejects(qa.update(s.id, 'acct', { roles: null, steps: plain }), /target_runtime is required/, 'dropping roles needs a runtime again');
  await assert.rejects(qa.update(s.id, 'acct', { roles: null, target_runtime: runtime(hosts.a.id) }), /only apply to a scenario with roles/,
    'and the steps must drop their coordination fields too');
});

test('a coordinated run: one lane per role on its own host, gated steps, outputs, blocking, teardown, aggregated result', async () => {
  const scenario = await createScenario();
  sent.length = 0;
  const started = await runs.startQaRun({ scenarioId: scenario.id, triggeredByType: 'user', triggeredById: 'u1' });
  const parent = started.run;
  assert.equal(started.lanes.length, 3);
  assert.ok(started.lanes.every((l) => l.dispatched));
  assert.ok(parent.plan_snapshot, 'the plan is frozen on the parent');
  assert.equal(parent.plan_snapshot.roles.find((r) => r.key === 'web').host_name, 'ralf');
  assert.equal(parent.context['api.base_url'], 'https://staging.example', 'a role bound to an environment exposes its base URL up front');

  // One dispatch per lane, each provisioning that lane's own checkout.
  assert.equal(sent.length, 3);
  const lanes = await lanesOf(parent.id);
  assert.deepEqual(lanes.map((l) => l.role_key).sort(), ['api', 'db', 'web']);
  for (const lane of lanes) {
    const msg = sent.find((m) => m.roomId === lane.room_id);
    assert.ok(msg, `lane ${lane.role_key} got its work order in its own room`);
    assert.equal(msg.opts.runProvision.kind, 'qa');
    assert.equal(msg.opts.runProvision.run_id, lane.id, 'the manager binds the lane id, so its sweep/backstop target the lane');
    assert.equal(msg.opts.runProvision.workspace_folder, `.awb/qa/${scenario.id.slice(0, 8)}-${lane.role_key}`);
    assert.equal(msg.opts.bypassContentLimit, true);
    assert.ok(msg.content.includes(`\`${lane.id}\``) && msg.content.includes('wait_for_qa_steps'));
    assert.equal(lane.parent_run_id, parent.id);
    assert.equal(lane.agent_id, runtimeIdentityKey(roles().find((r) => r.key === lane.role_key).runtime));
  }
  const web = lanes.find((l) => l.role_key === 'web');
  const api = lanes.find((l) => l.role_key === 'api');
  const db = lanes.find((l) => l.role_key === 'db');
  const webMsg = sent.find((m) => m.roomId === web.room_id);
  assert.equal(webMsg.opts.runProvision.repo.url, 'https://git.example/web.git');
  assert.equal(webMsg.opts.runProvision.repo.branch, 'qa', 'the role branch override reaches the provisioner');
  assert.match(webMsg.content, /log in at https:\/\/staging\.example\/login/, 'known values are already filled into the work order');
  const webDir = `D:\\qa\\web\\.awb\\qa\\${scenario.id.slice(0, 8)}-web`;
  assert.equal(parent.plan_snapshot.roles.find((r) => r.key === 'web').work_dir, webDir, 'a Windows host gets its own path style');
  assert.ok(webMsg.content.includes(webDir) && webMsg.content.includes('Stay in this turn'));
  assert.match(sent.find((m) => m.roomId === db.room_id).content, /Use the read replica\./);
  assert.equal(api.tested_commit, 'deadbeef', 'the lane records what was live in its environment');

  // History shows scenario runs only.
  assert.deepEqual((await runs.listRuns(scenario.id, 'acct')).map((r) => r.id), [parent.id]);

  // ── gating ──
  await assert.rejects(record(web, 1, 'passed'), status409(/still waiting on #0 \[api\]/));
  await assert.rejects(record(web, 2, 'passed'), /belongs to role "db"/);
  let snap = await runs.waitForSteps({ runId: web.id, accountId: 'acct', idxs: [1], timeoutMs: 0 });
  assert.deepEqual(snap.waiting, [1]);
  assert.match(snap.message, /Waiting: #1 on #0 \[api\]/);

  // A waiting lane wakes when the API publishes its address.
  const pending = runs.waitForSteps({ runId: web.id, accountId: 'acct', idxs: [1], timeoutMs: 5_000 });
  const t0 = Date.now();
  await record(api, 0, 'passed', { outputs: { base_url: 'http://10.0.0.5:8080' } });
  snap = await pending;
  assert.ok(Date.now() - t0 < 4_000, 'the long-poll returned on the change, not on its timeout');
  assert.deepEqual(snap.ready, [1]);
  assert.equal(snap.steps[0].params.url, 'http://10.0.0.5:8080/login', 'published values replace the deployment seed');
  assert.deepEqual(snap.steps[0].unresolved_placeholders, []);
  assert.ok((await runs.getRun(web.id, 'acct')).last_seen_at, 'waiting is a sign of life for the lane');

  // Re-recording without outputs keeps the published ones; changing a value later steps may use is refused once they ran.
  const rerecorded = await record(api, 0, 'passed', { artifactResourceIds: ['evidence-0'] });
  assert.equal(rerecorded.step_results.find((r) => r.idx === 0).status, 'passed');
  assert.equal(rerecorded.step_results.find((r) => r.idx === 0).outputs.base_url, 'http://10.0.0.5:8080');

  // ── failure blocks dependents; recording through the parent id is routed to the lane ──
  await record(parent, 1, 'failed', { log: 'login returned 500' });
  const afterFail = await runs.getRun(parent.id, 'acct');
  const blocked = afterFail.step_results.find((r) => r.idx === 3);
  assert.equal(blocked.status, 'skipped');
  assert.deepEqual(blocked.blocked_by, [1]);
  assert.equal((await runs.getRun(web.id, 'acct')).step_results.find((r) => r.idx === 3).status, 'skipped', 'the lane mirror sees the block');
  await assert.rejects(record(web, 3, 'passed'), status409(/already recorded by the server/));
  await assert.rejects(record(web, 1, 'passed'), status409(/can no longer change/), 'a result later steps went on from is final');
  await assert.rejects(record(api, 0, 'passed', { outputs: { base_url: 'http://elsewhere' } }), status409(/can no longer change/),
    'so is a value they may have used');
  snap = await runs.waitForSteps({ runId: web.id, accountId: 'acct', timeoutMs: 0 });
  assert.equal(snap.steps.length, 0, 'every web step is recorded or blocked');
  assert.match(snap.message, /complete your lane/);

  // ── the always-teardown waits for db, then runs ──
  snap = await runs.waitForSteps({ runId: api.id, accountId: 'acct', idxs: [4], timeoutMs: 0 });
  assert.deepEqual(snap.waiting, [4]);
  assert.deepEqual(snap.steps[0].waiting_on.map((w) => w.idx), [2]);
  await record(db, 2, 'passed');
  snap = await runs.waitForSteps({ runId: api.id, accountId: 'acct', idxs: [4], timeoutMs: 0 });
  assert.deepEqual(snap.ready, [4]);
  await record(api, 4, 'passed');

  // ── lanes complete one by one; the scenario run finalizes after the last ──
  await assert.rejects(runs.completeRun(parent.id, 'acct', 'passed'), status409(/coordinated .* finishes by itself/));
  const webDone = await runs.completeRun(web.id, 'acct', 'passed', 'web done');
  assert.equal(webDone.status, 'failed', 'the step gate still applies to a lane');
  await runs.completeRun(db.id, 'acct', 'passed', 'db done');
  assert.equal((await runs.getRun(parent.id, 'acct')).status, 'running', 'not before the last lane');
  await runs.completeRun(api.id, 'acct', 'passed', 'api done', 'cafebabe');

  const final = await runs.getRun(parent.id, 'acct');
  assert.equal(final.status, 'failed');
  assert.match(final.summary, /\[web\] failed — 0\/2 steps passed \(ralf · web-app\)/);
  assert.match(final.summary, /#1 \[web\] — login returned 500/);
  assert.match(final.summary, /Blocked: #3 \[web\]/);
  assert.deepEqual(tickets.filter((t) => t.run === parent.id), [{ run: parent.id, status: 'failed', scenario: scenario.id }],
    'one fix ticket decision, for the scenario run — never per lane');
  assert.deepEqual(deliveries.filter((d) => d.run === parent.id).length, 1);
  const warm = (await qa.get(scenario.id)).role_build_state;
  assert.equal(warm.api.last_built_commit, 'cafebabe', 'the passed lane advances its role\'s warm build');
  assert.equal(warm.web, undefined);

  // ── the exit backstop's late complete_qa_run(error) changes nothing ──
  const again = await runs.completeRun(api.id, 'acct', 'error', 'run 세션 프로세스가 결과 없이 종료됐습니다');
  assert.equal(again.status, 'passed');
  assert.equal(again.summary, 'api done');
  assert.equal(tickets.filter((t) => t.run === parent.id).length, 1);
});

test('complete_qa_run is idempotent for single-agent runs too (the exit backstop no longer flips a passed run)', async () => {
  const single = await qa.create({ account_id: 'acct', name: 'single', target_runtime: runtime(hosts.a.id), steps: [{ idx: 0, action: 'x' }], qa_driver: 'http-api' });
  const { run } = await runs.startQaRun({ scenarioId: single.id, triggeredByType: 'user', triggeredById: '' });
  assert.equal(run.agent_id, single.target_agent_id, 'the executor is stamped on the run');
  await runs.recordStep({ runId: run.id, accountId: 'acct', idx: 0, status: 'passed' });
  await assert.rejects(runs.recordStep({ runId: run.id, accountId: 'acct', idx: 0, status: 'passed', outputs: { a: 'b' } }), /coordinated/);
  assert.equal((await runs.completeRun(run.id, 'acct', 'passed', 'all good')).status, 'passed');
  const backstop = await runs.completeRun(run.id, 'acct', 'error', 'run 세션 프로세스가 매니저 주도 종료로 중단됐습니다(reason=idle)');
  assert.equal(backstop.status, 'passed');
  assert.equal(backstop.summary, 'all good');
  assert.equal(tickets.filter((t) => t.run === run.id).length, 0);
  await assert.rejects(runs.waitForSteps({ runId: run.id, accountId: 'acct' }), /coordinated/);
});

test('a declared output that is not published fails the step instead of letting dependents run blind', async () => {
  const scenario = await createScenario();
  const { run } = await runs.startQaRun({ scenarioId: scenario.id, triggeredByType: 'user', triggeredById: '' });
  const api = await laneFor(run.id, 'api');
  const rec0 = await record(api, 0, 'passed');
  const result = rec0.step_results.find((r) => r.idx === 0);
  assert.equal(result.status, 'failed');
  assert.match(result.log, /declared output\(s\) not published: base_url/);
  const parent = await runs.getRun(run.id, 'acct');
  assert.deepEqual(parent.step_results.filter((r) => r.blocked_by).map((r) => r.idx).sort(), [1, 2, 3]);
  await runs.cancelRun(run.id, 'acct', 'test');
});

test('cancel stops the whole coordinated run: no ticket, no report, agents are told to stop', async () => {
  const scenario = await createScenario();
  const { run } = await runs.startQaRun({ scenarioId: scenario.id, triggeredByType: 'user', triggeredById: '' });
  const web = await laneFor(run.id, 'web');
  const cancelled = await runs.cancelRun(web.id, 'acct', 'user tester');
  assert.equal(cancelled.id, run.id, 'a lane id cancels its run');
  assert.equal(cancelled.status, 'cancelled');
  assert.match(cancelled.summary, /\[cancelled by user tester\]/);
  assert.ok((await lanesOf(run.id)).every((l) => l.status === 'cancelled'));
  await assert.rejects(record(await laneFor(run.id, 'api'), 0, 'passed', { outputs: { base_url: 'x' } }), status409(/cancelled — stop now/));
  const snap = await runs.waitForSteps({ runId: web.id, accountId: 'acct', timeoutMs: 0 });
  assert.match(snap.message, /cancelled — stop now/);
  assert.equal(tickets.filter((t) => t.run === run.id).length, 0);
  assert.equal(deliveries.filter((d) => d.run === run.id).length, 0);
  assert.equal((await runs.cancelRun(run.id, 'acct')).status, 'cancelled', 'cancelling twice is a no-op');
});

test('an undispatchable lane fails its steps and blocks dependents; nothing dispatched at all fails the start', async () => {
  const scenario = await createScenario();
  const rooms = ds.getRepository(ChatRoom);
  // Fail the db lane's dispatch: find its room right after it is created.
  const origSave = rooms.save.bind(rooms);
  rooms.save = async (row) => { const saved = await origSave(row); if (/· db$/.test(saved.name)) failSendFor.add(saved.id); return saved; };
  const started = await runs.startQaRun({ scenarioId: scenario.id, triggeredByType: 'user', triggeredById: '' });
  rooms.save = origSave;
  const dbLane = started.lanes.find((l) => l.role === 'db');
  assert.equal(dbLane.dispatched, false);
  assert.match(dbLane.error, /dispatch failed/);
  const parent = await runs.getRun(started.run.id, 'acct');
  assert.equal(parent.status, 'running', 'the other lanes keep going');
  const r2 = parent.step_results.find((r) => r.idx === 2);
  assert.equal(r2.status, 'failed');
  assert.equal(r2.lane_ended, true);
  assert.deepEqual(parent.step_results.find((r) => r.idx === 3).blocked_by, [2]);
  await runs.cancelRun(parent.id, 'acct');

  failSendFor.clear();
  const s2 = await createScenario();
  rooms.save = async (row) => { const saved = await origSave(row); failSendFor.add(saved.id); return saved; };
  await assert.rejects(runs.startQaRun({ scenarioId: s2.id, triggeredByType: 'user', triggeredById: '' }), (e) => e.status === 502);
  rooms.save = origSave;
  failSendFor.clear();
  const [dead] = await runs.listRuns(s2.id, 'acct');
  assert.equal(dead.status, 'error');
});

test('reaper support: a lane waiting with zero steps is alive while it polls; a parent whose lanes all ended is closed', async () => {
  const detector = getLivenessDetector('zero_progress');
  const now = new Date();
  const ctx = { now, defaultTtlMs: 6 * 3600_000, defaultZeroProgressMs: 40 * 60_000 };
  const startedAt = new Date(now.getTime() - 60 * 60_000);
  assert.ok(detector.evaluate({ started_at: startedAt, step_results: [] }, { type: 'zero_progress' }, ctx), 'a single-agent run keeps the age rule');
  assert.equal(detector.evaluate({ started_at: startedAt, step_results: [], last_seen_at: new Date(now.getTime() - 5 * 60_000) }, { type: 'zero_progress' }, ctx), null);
  assert.match(detector.evaluate({ started_at: startedAt, step_results: [], last_seen_at: new Date(now.getTime() - 45 * 60_000) }, { type: 'zero_progress' }, ctx), /silent for ~45 min/);

  const scenario = await createScenario();
  const { run } = await runs.startQaRun({ scenarioId: scenario.id, triggeredByType: 'user', triggeredById: '' });
  assert.equal(await runs.healCoordinatedRun(await runs.getRun(run.id, 'acct')), null, 'lanes still running');
  // Lanes ended while the closing step was lost (e.g. a crash): flip them directly.
  await ds.getRepository(QaRun).update({ parent_run_id: run.id }, { status: 'error', summary: 'reaped' });
  const reason = await runs.healCoordinatedRun(await runs.getRun(run.id, 'acct'));
  assert.match(reason, /every lane had finished/);
  const healed = await runs.getRun(run.id, 'acct');
  assert.equal(healed.status, 'error');
  assert.ok(healed.step_results.every((r) => r.status !== 'pending'));
});

test('the run budget counts scenario runs, not lanes', async () => {
  const since = new Date(Date.now() - 3600_000);
  const all = await ds.getRepository(QaRun).count();
  const parents = await ds.getRepository(QaRun).createQueryBuilder('r').where('r.parent_run_id IS NULL').getCount();
  assert.ok(all > parents, 'lanes exist');
  assert.equal(await countRunsInWindow(ds, 'qa', 'acct', since), parents);
});
