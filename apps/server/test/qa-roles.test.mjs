// Coordinated multi-role QA (docs/qa-multi-role.md) — the pure rules in
// modules/qa/qa-roles.ts: role/step normalization, plan validation (roles,
// dependencies, cycles), step states, failure blocking with `always` teardown,
// lane-end failure, published outputs and {{role.key}} placeholders, and the
// scenario outcome of a finished run.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateCoordinatedStatus,
  buildQaRunPlan,
  composeCoordinatedSummary,
  computeStepStates,
  failUnrecordedLaneSteps,
  firstFailingRole,
  hasRecordedDependents,
  joinHostPath,
  laneRepoRef,
  laneWorkspaceFolder,
  mergeContext,
  missingDeclaredOutputs,
  normalizeQaRoles,
  normalizeStepCoordinationFields,
  normalizeStepOutputs,
  propagateBlocks,
  resolveStepDependencies,
  roleLastBuiltCommit,
  substituteRolePlaceholders,
  unresolvedRolePlaceholders,
  validateQaPlan,
} from '../dist/modules/qa/qa-roles.js';
import { runtimeIdentityKey } from '../dist/common/runtime-spec.js';

const runtime = (host, dir = '/srv/qa') => ({
  manager_agent_id: host, cli: 'claude', working_dir: dir, runtime_config: { strategy: 'single', permission_mode: 'approve' },
});

function roles() {
  return normalizeQaRoles([
    { key: 'api', label: 'API server', project_id: 'p-api', runtime: runtime('host-a'), qa_driver: 'http-api', environment: 'staging' },
    { key: 'web', label: 'Web', project_id: 'p-web', runtime: runtime('host-b'), qa_driver: 'browser' },
    { key: 'db', runtime: runtime('host-c'), qa_driver: 'sql' },
  ]);
}

// #0 api start → (#1 web, #2 db in parallel) → #3 web check db result → #4 api stop (always)
function steps() {
  return [
    { idx: 0, action: 'start API', role: 'api', outputs: ['base_url'] },
    { idx: 1, action: 'log in at {{api.base_url}}/login', role: 'web', depends_on: [0], outputs: ['session'] },
    { idx: 2, action: 'seed rows', role: 'db', depends_on: [0] },
    { idx: 3, action: 'open dashboard with {{web.session}}', role: 'web', depends_on: [1, 2], params: { url: '{{api.base_url}}/d', note: '{{run.id}}' } },
    { idx: 4, action: 'stop API', role: 'api', depends_on: [3], always: true },
  ];
}

function plan() {
  const extras = new Map([
    ['api', { project_name: 'api-server', host_name: 'rolf', run_id: 'lane-api' }],
    ['web', { project_name: 'web-app', host_name: 'ralf', run_id: 'lane-web' }],
    ['db', { project_name: '', host_name: 'ragnar', run_id: 'lane-db' }],
  ]);
  return buildQaRunPlan(roles(), steps(), extras);
}

const rec = (idx, role, status, extra = {}) => ({ idx, role, status, ...extra });

test('roles normalize to a clean shape; bad keys, duplicates and missing runtimes are refused', () => {
  const r = roles();
  assert.equal(r.length, 3);
  assert.deepEqual(r.map((x) => x.key), ['api', 'web', 'db']);
  assert.equal(r[2].label, 'db', 'label defaults to the key');
  assert.equal(r[0].checkout_mode, 'reuse');
  assert.equal(r[0].build_mode, 'cold_then_warm');
  assert.equal(r[0].runtime.manager_agent_id, 'host-a');
  assert.equal(normalizeQaRoles(null), null);
  assert.equal(normalizeQaRoles([]), null, 'no roles = a single-agent scenario');
  assert.throws(() => normalizeQaRoles([{ key: 'API!', runtime: runtime('h') }]), /must start with a letter/);
  assert.throws(() => normalizeQaRoles([{ key: 'api', runtime: runtime('h') }, { key: 'API', runtime: runtime('h') }]), /declared twice/);
  assert.throws(() => normalizeQaRoles([{ key: 'api' }]), /runtime/);
  assert.throws(() => normalizeQaRoles([{ key: 'api', runtime: runtime('h'), qa_driver_config: [1] }]), /qa_driver_config/);
  assert.throws(() => normalizeQaRoles('api'), /array/);
});

test('step coordination fields: omitted depends_on stays omitted (= previous step); [] means none', () => {
  assert.deepEqual(normalizeStepCoordinationFields({ action: 'x' }, 0), {});
  assert.deepEqual(normalizeStepCoordinationFields({ role: 'API', depends_on: [], always: 1, outputs: ['base_url'] }, 0),
    { role: 'api', depends_on: [], always: true, outputs: ['base_url'] });
  assert.deepEqual(normalizeStepCoordinationFields({ depends_on: [1, '2', 1] }, 0).depends_on, [1, 2]);
  assert.throws(() => normalizeStepCoordinationFields({ depends_on: 3 }, 4), /steps\[4\]\.depends_on/);
  assert.throws(() => normalizeStepCoordinationFields({ outputs: ['bad key'] }, 0), /not a valid output name/);

  const deps = resolveStepDependencies([{ idx: 5, action: 'a' }, { idx: 6, action: 'b' }, { idx: 7, action: 'c', depends_on: [] }]);
  assert.deepEqual([...deps.entries()], [[5, []], [6, [5]], [7, []]]);
});

test('plan validation: every step needs a declared role, dependencies must exist and be acyclic, every role needs a step', () => {
  validateQaPlan(roles(), steps());
  validateQaPlan(null, [{ idx: 0, action: 'single agent' }]);
  assert.throws(() => validateQaPlan(null, [{ idx: 0, action: 'x', depends_on: [] }]), /only apply to a scenario with roles/);
  assert.throws(() => validateQaPlan(roles(), []), /needs steps/);
  assert.throws(() => validateQaPlan(roles(), steps().map((s) => (s.idx === 2 ? { ...s, role: undefined } : s))), /has no role/);
  assert.throws(() => validateQaPlan(roles(), steps().map((s) => (s.idx === 2 ? { ...s, role: 'mobile' } : s))), /not declared/);
  assert.throws(() => validateQaPlan(roles(), steps().map((s) => (s.idx === 1 ? { ...s, depends_on: [9] } : s))), /#9, which does not exist/);
  assert.throws(() => validateQaPlan(roles(), steps().map((s) => (s.idx === 1 ? { ...s, depends_on: [1] } : s))), /depends on itself/);
  assert.throws(() => validateQaPlan(roles(), steps().map((s) => (s.idx === 0 ? { ...s, depends_on: [4] } : s))), /dependency cycle/);
  assert.throws(() => validateQaPlan(roles(), steps().map((s) => (s.idx === 3 ? { ...s, idx: 1 } : s))), /used twice/);
  assert.throws(() => validateQaPlan(roles(), steps().filter((s) => s.role !== 'db').map((s) => ({ ...s, depends_on: s.depends_on?.filter((d) => d !== 2) }))), /role "db" has no steps/);
});

test('the frozen plan resolves dependencies and carries each role\'s host, project, lane and identity', () => {
  const p = plan();
  assert.deepEqual(p.steps.map((s) => [s.idx, s.depends_on, s.always]), [[0, [], false], [1, [0], false], [2, [0], false], [3, [1, 2], false], [4, [3], true]]);
  const api = p.roles.find((r) => r.key === 'api');
  assert.equal(api.host_name, 'rolf');
  assert.equal(api.run_id, 'lane-api');
  assert.equal(api.agent_id, runtimeIdentityKey(runtime('host-a')));
  assert.equal(api.environment, 'staging');
  assert.equal(laneWorkspaceFolder({ key: 'web', workspace_folder: '' }, 'abcdef1234'), 'abcdef12-web');
  assert.deepEqual(laneRepoRef({ project_id: 'p-web', repo_ref: { branch: 'qa' } }), { project_id: 'p-web', branch: 'qa' });
  assert.equal(joinHostPath('/srv/qa/', '.awb/qa/abc-web'), '/srv/qa/.awb/qa/abc-web');
  assert.equal(joinHostPath('C:\\work', '.awb/qa/abc-web'), 'C:\\work\\.awb\\qa\\abc-web');
  assert.deepEqual(laneRepoRef({ project_id: 'p-web', repo_ref: { url: 'https://x/y.git' } }), { url: 'https://x/y.git' });
});

test('step states follow the DAG: ready → waiting on unfinished deps → done', () => {
  const p = plan();
  let s = computeStepStates(p, []);
  assert.equal(s.get(0).state, 'ready');
  assert.equal(s.get(1).state, 'waiting');
  assert.deepEqual(s.get(1).waiting_on, [0]);
  assert.equal(s.get(3).state, 'waiting');

  s = computeStepStates(p, [rec(0, 'api', 'passed')]);
  assert.equal(s.get(0).state, 'done');
  assert.equal(s.get(1).state, 'ready');
  assert.equal(s.get(2).state, 'ready', 'two roles may run in parallel once their common dependency passes');

  s = computeStepStates(p, [rec(0, 'api', 'passed'), rec(1, 'web', 'passed'), rec(2, 'db', 'skipped')]);
  assert.equal(s.get(3).state, 'ready', 'a step its agent skipped (not applicable) does not block');
  s = computeStepStates(p, [rec(0, 'api', 'passed'), rec(1, 'web', 'pending')]);
  assert.equal(s.get(3).state, 'waiting', 'pending is not finished');
});

test('a failure blocks everything downstream except always-steps, to a fixpoint', () => {
  const p = plan();
  const now = new Date('2026-11-03T00:00:00Z');
  const { results, added } = propagateBlocks(p, [rec(0, 'api', 'passed'), rec(1, 'web', 'failed')], now);
  assert.deepEqual(added.map((a) => a.idx), [3], 'only #3 depends on the failure; #2 does not');
  const blocked = results.find((r) => r.idx === 3);
  assert.equal(blocked.status, 'skipped');
  assert.deepEqual(blocked.blocked_by, [1]);
  assert.match(blocked.log, /#1 \(web\) did not pass/);
  const states = computeStepStates(p, results);
  assert.equal(states.get(4).state, 'waiting', '#4 is always: never blocked');
  assert.deepEqual(states.get(4).waiting_on, [2],
    'a teardown waits for every step it follows — #3 was blocked early, but #2 (db) still runs against the API');

  // #3 is now finished (blocked) → the always teardown #4 is ready.
  assert.equal(computeStepStates(p, [...results, rec(2, 'db', 'passed')]).get(4).state, 'ready');

  // Without `always` the block cascades through #3 into #4.
  const strict = { ...p, steps: p.steps.map((x) => (x.idx === 4 ? { ...x, always: false } : x)) };
  const cascade = propagateBlocks(strict, [rec(0, 'api', 'failed')], now);
  assert.deepEqual(cascade.added.map((a) => a.idx).sort(), [1, 2, 3, 4]);
  assert.deepEqual(cascade.results.find((r) => r.idx === 4).blocked_by, [3], 'blocked by the blocked step it waited on');
});

test('a lane ending early fails its unrecorded steps and blocks their dependents', () => {
  const p = plan();
  const now = new Date();
  const { results, added } = failUnrecordedLaneSteps(p, [rec(0, 'api', 'passed')], 'web', 'lane "web" ended (error)', now);
  assert.deepEqual(added.map((a) => a.idx).sort(), [1, 3]);
  const failed = results.find((r) => r.idx === 1);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.lane_ended, true);
  assert.equal(results.find((r) => r.idx === 3).status, 'failed', '#3 was web\'s own step — failed by the lane end, not blocked');
  assert.equal(hasRecordedDependents(p, results, 1).includes(3), true);
});

test('outputs: validated, merged into the context as role.key, declared ones are required, placeholders fill deeply', () => {
  assert.deepEqual(normalizeStepOutputs({ base_url: 'http://10.0.0.5:8080', port: 8080 }), { base_url: 'http://10.0.0.5:8080', port: '8080' }); // port-guard-allow: step 출력값 정규화 픽스처이고 바인딩하는 포트가 아니다.
  assert.throws(() => normalizeStepOutputs({ 'bad key': 'x' }), /invalid/);
  assert.throws(() => normalizeStepOutputs({ big: 'x'.repeat(5000) }), /longer than/);
  assert.throws(() => normalizeStepOutputs(['x']), /object/);
  assert.deepEqual(missingDeclaredOutputs({ outputs: ['base_url', 'token'] }, { base_url: 'u', token: ' ' }), ['token']);

  const ctx = mergeContext({ 'api.base_url': 'http://old' }, 'api', { base_url: 'http://10.0.0.5:8080' });
  assert.equal(ctx['api.base_url'], 'http://10.0.0.5:8080', 'a later publish overwrites');
  const keys = new Set(['api', 'web', 'db']);
  const filled = substituteRolePlaceholders(
    { url: '{{api.base_url}}/d', list: ['{{ web.session }}', '{{run.id}}', '{{api.missing}}'], n: 3 },
    { ...ctx, 'web.session': 'S1' },
    keys,
  );
  assert.deepEqual(filled, { url: 'http://10.0.0.5:8080/d', list: ['S1', '{{run.id}}', '{{api.missing}}'], n: 3 },
    'only declared roles are filled; unknown tokens and unpublished values stay as written');
  assert.deepEqual(unresolvedRolePlaceholders(filled, keys), ['api.missing']);
});

test('outcome: a tested failure beats infra death; lane-ended steps read as error; otherwise passed', () => {
  assert.equal(aggregateCoordinatedStatus([rec(0, 'api', 'passed')], [{ role: 'api', status: 'passed' }]), 'passed');
  assert.equal(aggregateCoordinatedStatus([rec(1, 'web', 'failed')], [{ role: 'web', status: 'failed' }, { role: 'api', status: 'error' }]), 'failed');
  assert.equal(aggregateCoordinatedStatus([rec(1, 'web', 'failed', { lane_ended: true })], [{ role: 'web', status: 'error' }]), 'error');
  assert.equal(aggregateCoordinatedStatus([], [{ role: 'app', status: 'build_failed' }, { role: 'api', status: 'error' }]), 'build_failed');
  assert.equal(aggregateCoordinatedStatus([rec(0, 'api', 'passed')], [{ role: 'web', status: 'failed' }]), 'failed', 'evidence-gate downgrade of a lane');
  assert.equal(aggregateCoordinatedStatus([rec(1, 'web', 'failed')], [{ role: 'web', status: 'failed' }, { role: 'api', status: 'cancelled' }]), 'cancelled',
    'a person stopping the run is not a result, whatever was recorded before');

  assert.equal(firstFailingRole([rec(3, 'db', 'failed', { lane_ended: true }), rec(4, 'web', 'failed')]), 'web', 'a tested failure first');
  assert.equal(firstFailingRole([rec(3, 'db', 'failed', { lane_ended: true })]), 'db');
  assert.equal(firstFailingRole([rec(0, 'api', 'passed')]), null);

  const summary = composeCoordinatedSummary(plan(), [rec(0, 'api', 'passed'), rec(1, 'web', 'failed', { log: 'login 500' }), rec(3, 'web', 'skipped', { blocked_by: [1] })],
    [{ role: 'api', status: 'passed' }, { role: 'web', status: 'failed', summary: 'login broke' }, { role: 'db', status: 'passed' }]);
  assert.match(summary, /\[api\] passed — 1\/2 steps passed \(rolf · api-server\)/);
  assert.match(summary, /#1 \[web\] — login 500/);
  assert.match(summary, /Blocked: #3 \[web\]/);
  assert.match(summary, /\[web\] login broke/);
});

test('a role builds warm only while it still tests the project it built', () => {
  const state = { api: { last_built_commit: 'abc123', built_at: '2026-11-01T00:00:00Z', project_id: 'p-api' } };
  assert.equal(roleLastBuiltCommit(state, { key: 'api', project_id: 'p-api' }), 'abc123');
  assert.equal(roleLastBuiltCommit(state, { key: 'api', project_id: 'p-other' }), null);
  assert.equal(roleLastBuiltCommit(state, { key: 'web', project_id: 'p-web' }), null);
  assert.equal(roleLastBuiltCommit(null, { key: 'api', project_id: 'p-api' }), null);
});
