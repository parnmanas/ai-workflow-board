// Coordinated multi-role QA editor logic (docs/qa-multi-role.md) — the
// client mirror of the server's plan rules and the role form ↔ payload shape.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  emptyRoleForm,
  exampleRoleSteps,
  laneViews,
  parseStepsText,
  planProblems,
  resolveStepDeps,
  roleFormFromRole,
  roleFormProblems,
  rolesPayload,
  stepResultBadge,
  stripCoordination,
} from '../src/components/admin/qaRoles.logic.ts';

const runtime = { manager_agent_id: 'host-a', cli: 'claude', working_dir: '/srv/qa', label: 'api/claude' };
const role = {
  key: 'api', label: 'API server', project_id: 'p-api', runtime, qa_driver: 'http-api', qa_driver_config: { base: '/v1' },
  environment: 'staging', workspace_folder: '', repo_ref: { branch: 'qa' }, checkout_mode: 'fresh', build_mode: 'always_cold', build_target: 'linux', instructions: 'docker compose up -d',
};

test('a role round-trips through the form unchanged; a new role gets a free key', () => {
  const form = roleFormFromRole(role);
  assert.equal(form.branch, 'qa');
  assert.deepEqual(rolesPayload([form]), [role]);
  const next = emptyRoleForm([{ key: 'role2' }, form]);
  assert.equal(next.key, 'role3');
  assert.notEqual(next.uid, form.uid);
  assert.deepEqual(rolesPayload([{ ...emptyRoleForm(), key: 'Web ', runtime, branch: '' }])[0].repo_ref, null);
  assert.equal(rolesPayload([{ ...emptyRoleForm(), key: 'web', runtime }])[0].label, 'web', 'label defaults to the key');
});

test('role problems: bad or duplicate keys, a missing runtime, a non-object driver config', () => {
  assert.deepEqual(roleFormProblems([]).map((p) => p.key), ['Add at least one role']);
  const ok = roleFormFromRole(role);
  assert.deepEqual(roleFormProblems([ok]), []);
  const problems = roleFormProblems([ok, { ...ok, uid: 'x' }, { ...emptyRoleForm(), key: '9web', driverConfigText: '[1]' }]);
  assert.deepEqual(problems.map((p) => p.key), [
    'Role key "{key}" is used twice',
    'Role {n}: the key must start with a letter and use only a-z, 0-9, - or _',
    'Role "{key}": choose its runtime (host, CLI and folder)',
    'Role "{key}": the driver config must be a JSON object',
  ]);
  assert.deepEqual(problems[1].params, { n: 3 });
});

test('plan problems mirror the server: roles, unique idx, dependencies, cycles, roles without steps', () => {
  const keys = ['api', 'web'];
  const steps = exampleRoleSteps(keys);
  assert.deepEqual(planProblems(keys, steps), [], 'the example is a valid plan');
  assert.deepEqual(planProblems(keys, []).map((p) => p.key), ['Add steps — each one names the role that performs it']);
  const keysOf = (s) => planProblems(keys, s).map((p) => p.key);
  assert.ok(keysOf(steps.map((s) => (s.idx === 1 ? { ...s, role: 'app' } : s))).includes('Step #{idx} names role "{role}", which is not declared'));
  assert.ok(keysOf(steps.map((s) => (s.idx === 1 ? { ...s, role: undefined } : s))).includes('Step #{idx} has no role'));
  assert.ok(keysOf(steps.map((s) => (s.idx === 2 ? { ...s, depends_on: [7] } : s))).includes('Step #{idx} depends on #{dep}, which does not exist'));
  assert.ok(keysOf(steps.map((s) => (s.idx === 0 ? { ...s, depends_on: [3] } : s))).includes('Steps form a dependency cycle: {cycle}'));
  assert.ok(keysOf(steps.map((s) => (s.idx === 3 ? { ...s, idx: 1 } : s))).includes('Step idx {idx} is used twice'));
  assert.ok(planProblems(['api', 'web', 'db'], steps).some((p) => p.key === 'Role "{key}" has no steps' && p.params.key === 'db'));
});

test('steps parse from the editor text; dependencies default to the previous step', () => {
  assert.deepEqual(parseStepsText('').steps, []);
  assert.equal(parseStepsText('{').error, 'Steps must be valid JSON array');
  assert.equal(parseStepsText('{"a":1}').error, 'Steps must be valid JSON array');
  const { steps } = parseStepsText(JSON.stringify([{ action: 'a', role: 'api' }, { action: 'b', role: 'web' }, { action: 'c', role: 'web', depends_on: [] }]));
  assert.deepEqual(steps.map((s) => s.idx), [0, 1, 2]);
  assert.deepEqual([...resolveStepDeps(steps).entries()], [[0, []], [1, [0]], [2, []]]);
});

test('lanes group steps per role with resolved dependencies and results; badges read a server skip as blocked', () => {
  const steps = exampleRoleSteps(['api', 'web', 'db']);
  const results = [
    { idx: 0, status: 'passed', role: 'api' },
    { idx: 1, status: 'failed', role: 'web' },
    { idx: 2, status: 'skipped', role: 'db', blocked_by: [1] },
  ];
  const lanes = laneViews([{ key: 'api', label: 'API' }, { key: 'web' }, { key: 'db' }], steps, results);
  assert.deepEqual(lanes.map((l) => [l.key, l.label, l.steps.map((s) => s.step.idx)]), [['api', 'API', [0, 3]], ['web', 'web', [1]], ['db', 'db', [2]]]);
  assert.deepEqual(lanes[1].steps[0].deps, [{ idx: 0, role: 'api' }]);
  assert.equal(lanes[2].steps[0].result.status, 'skipped');
  assert.deepEqual(stepResultBadge(results[2]), { label: 'blocked', variant: 'warning', laneEnded: false });
  assert.deepEqual(stepResultBadge({ idx: 4, status: 'failed', lane_ended: true }), { label: 'failed', variant: 'danger', laneEnded: true });
  assert.deepEqual(stepResultBadge({ idx: 5, status: 'skipped' }), { label: 'skipped', variant: 'neutral', laneEnded: false });
  assert.equal(stepResultBadge(undefined), null);
});

test('turning roles off drops only the coordination fields', () => {
  const [step] = stripCoordination([{ idx: 0, action: 'a', expect: 'b', params: { x: 1 }, role: 'api', depends_on: [], always: true, outputs: ['u'] }]);
  assert.deepEqual(step, { idx: 0, action: 'a', expect: 'b', params: { x: 1 } });
});
