// A mission step that runs again starts clean (docs/orchestration.md "step 재실행").
//
// Every attempt already had a room of its own, so its CLI conversation was new —
// but the re-run still ran on the roster frozen at mission start (a slot whose
// model or credential was changed meanwhile kept the old one), the previous
// attempt's CLI kept running, the host kept the credential it had applied for
// the identity, and a Hermes step in an isolated mission restored the failed
// attempt's ACP session (its run id was the step id). A person's reopen also
// kept the orchestrator's old settings.

import test from 'node:test';
import assert from 'node:assert/strict';
import { OrchestrationRunnerService } from '../dist/modules/orchestration/orchestration-runner.service.js';
import { replaceRosterSlot, runtimesForSlot } from '../dist/modules/orchestration/orchestration-roster.js';
import { runtimeIdentityKey } from '../dist/common/runtime-spec.js';

const PROJECT_FOLDER = '/work/app';
const slot = (overrides = {}) => ({
  manager_agent_id: 'host-1', cli: 'claude', credential_id: 'credential-1', model: 'opus',
  runtime_config: { strategy: 'single', permission_mode: 'trusted' }, ...overrides,
});
const human = { type: 'user', id: 'human', name: 'Operator' };

function fixture({ folderScope = 'shared' } = {}) {
  const team = { id: 'team', name: 'Team', enabled: 1, account_id: 'account', orchestrator_agent_id: null,
    orchestrator_spec: slot({ model: 'opus' }) };
  const mission = { id: 'mission', title: 'Mission', account_id: 'account', team_id: team.id, status: 'draft',
    room_id: null, orchestrator_agent_id: null, orchestrator_spec: null, finished_at: null, failure_reason: '',
    result_summary: '', projects: [{ project_id: 'project-1', branch: '' }], folder_scope: folderScope,
    runtime_roster: null, excluded_member_ids: [], extra_member_specs: [], user_chat_mode: 'open',
    workspace_folder: '', repo_ref: null, checkout_mode: 'reuse', graph_spec: null, step_timeout_minutes: 30 };
  const members = [
    { id: 'slot-builder', agent_id: null, spec: slot({ credential_id: 'credential-2' }), role_label: 'builder',
      capabilities: '', max_concurrent: 1 },
  ];
  const projects = {
    getInAccount: async (id, accountId) => (id === 'project-1' && accountId === 'account'
      ? { id, account_id: accountId, name: 'App', repo_url: '', default_branch: 'main', instructions: '' }
      : null),
    hostFolders: async () => new Map([['host-1', PROJECT_FOLDER], ['host-2', '/srv/app']]),
  };
  const calls = [];
  const commands = {
    provisionResult: { ok: true, reason: 'provisioned' },
    stopResult: { ok: true, reason: 'stop_chat_session ok' },
    async provisionSlotIdentity(spec, opts) {
      calls.push({ kind: 'prepare', spec, opts });
      return commands.provisionResult;
    },
    async stopChatSession(hostId, target, opts) {
      calls.push({ kind: 'stop', hostId, target, opts });
      return commands.stopResult;
    },
  };
  const events = [];
  const posted = [];
  const participants = { saved: [], updated: [] };
  const dataSource = { getRepository: () => ({ find: async () => [], findOne: async () => null }) };
  let roomSeq = 0;
  const runner = new OrchestrationRunnerService(
    { save: async () => {}, find: async () => [] },
    { save: async (s) => s },
    { findOne: async () => team },
    { find: async () => members, findOne: async () => null },
    { create: (r) => ({ ...r, id: `room-${++roomSeq}` }), save: async (r) => r },
    {
      create: (r) => r,
      save: async (r) => { for (const row of [r].flat()) participants.saved.push(row); return r; },
      update: async (where, values) => { participants.updated.push({ where, values }); },
      findOne: async ({ where }) => participants.saved.find((p) => p.room_id === where.room_id
        && p.participant_type === where.participant_type) ?? null,
    },
    {}, {}, dataSource, {},
    { requireMission: async () => mission, listSteps: async () => [], recordEvent: async (_m, e) => { events.push(e); } },
    { listMembers: async () => members, listRuntimeHosts: async () => [] },
    {}, { info() {}, warn() {}, error() {} }, undefined, undefined, projects, commands,
  );
  runner.postToRoom = async (roomId, _account, content, runProvision) => {
    calls.push({ kind: 'post', roomId });
    posted.push({ roomId, content, runProvision });
  };
  return { runner, mission, team, members, commands, calls, events, posted, participants };
}

/** A started mission and its builder step as it stood after attempt 1 failed. */
async function failedStep(f) {
  await f.runner.startMission(f.mission.id, f.mission.account_id, human);
  const runtime = runtimesForSlot(f.mission.runtime_roster, 'slot-builder')[0];
  f.calls.length = 0;
  f.events.length = 0;
  f.posted.length = 0;
  // Attempt 1's room, as dispatchStep left it.
  f.participants.saved.push({ room_id: 'room-attempt-1', participant_type: 'agent', participant_id: runtime.agent_id,
    runtime_spec: { ...runtime.spec } });
  return {
    id: 'step-1', mission_id: f.mission.id, step_key: 'build', title: 'Build', instructions: 'build it',
    acceptance_criteria: '', depends_on: null, assignee_slot: 'slot-builder', project_id: 'project-1',
    assignee_agent_id: runtime.agent_id, assignee_spec: { ...runtime.spec }, status: 'pending',
    room_id: 'room-attempt-1', attempt: 1, max_attempts: 3, visit: 1, checkpoint: null,
    lease_token: 'lease-1', retry_policy: 'auto', recovery_reason: '', result_summary: '[failed]', artifacts: null,
  };
}

test('a re-run re-reads its slot, stops the previous attempt and prepares the runtime before sending', async () => {
  const f = fixture();
  const step = await failedStep(f);
  const previousIdentity = step.assignee_agent_id;
  // The operator fixes the slot between attempts: another model and credential.
  f.members[0].spec = slot({ model: 'sonnet', credential_id: 'credential-3' });

  await f.runner.dispatchStep(f.mission, step, [step]);

  assert.deepEqual(f.calls.map((c) => c.kind), ['stop', 'prepare', 'post'],
    'the old session is stopped and the runtime prepared before the work order goes out');
  const [stop, prepare] = f.calls;
  assert.equal(stop.hostId, 'host-1');
  assert.deepEqual(stop.target, { agent_id: previousIdentity, room_id: 'room-attempt-1', run_ids: ['step-1:1', 'step-1'] });
  assert.equal(prepare.spec.model, 'sonnet');
  assert.equal(prepare.spec.credential_id, 'credential-3');
  assert.equal(prepare.spec.working_dir, PROJECT_FOLDER);
  assert.equal(prepare.opts.refresh, true, 're-applies the credential without reaping the identity');
  assert.ok(!prepare.opts.restart, 'restart_agent would also kill the orchestrator and sibling steps sharing the identity');
  assert.equal(prepare.opts.waitForAckMs, 30_000);

  const expected = runtimeIdentityKey({ cli: 'claude', working_dir: PROJECT_FOLDER, credential_id: 'credential-3' });
  assert.equal(step.assignee_agent_id, expected, 'the step runs as the identity of its current settings');
  assert.equal(step.assignee_spec.model, 'sonnet');
  assert.equal(step.attempt, 2);
  assert.notEqual(f.posted[0].roomId, 'room-attempt-1', 'a new attempt gets a new room, so a new CLI session');
  const builder = f.mission.runtime_roster.members.find((m) => m.slot_id === 'slot-builder');
  assert.equal(builder.spec.model, 'sonnet', 'the roster carries the re-read slot for later steps and the credential route');
  assert.equal(runtimesForSlot(f.mission.runtime_roster, 'slot-builder')[0].agent_id, expected);

  const note = f.events.find((e) => e.type === 'step_rerun_prepared');
  assert.match(note.message, /model opus → sonnet/);
  assert.match(note.message, /credential changed/);
  assert.match(note.message, /stopped attempt 1's session/);
  assert.match(note.message, /runtime prepared again/);
});

test('a reassigned step stops the runtime that actually ran, not its new assignee', async () => {
  const f = fixture();
  const step = await failedStep(f);
  const ran = step.assignee_agent_id;
  // `update_orchestration_step` reassign has already written the new assignment.
  Object.assign(step, { assignee_agent_id: 'rt-ffffffffffffffff', assignee_spec: { ...step.assignee_spec, manager_agent_id: 'host-2' } });
  await f.runner.dispatchStep(f.mission, step, [step]);
  const stop = f.calls.find((c) => c.kind === 'stop');
  assert.equal(stop.hostId, 'host-1');
  assert.equal(stop.target.agent_id, ran);
});

test('a first dispatch sends no stop and no extra preparation', async () => {
  const f = fixture();
  const step = await failedStep(f);
  Object.assign(step, { attempt: 0, room_id: null });
  await f.runner.dispatchStep(f.mission, step, [step]);
  assert.deepEqual(f.calls.map((c) => c.kind), ['post']);
  assert.ok(!f.events.some((e) => e.type === 'step_rerun_prepared'));
});

test('a host that refuses the fresh runtime fails the re-run before anything is sent', async () => {
  const f = fixture();
  const step = await failedStep(f);
  f.commands.provisionResult = { ok: false, refused: true, reason: 'configured credential could not be loaded' };
  await assert.rejects(f.runner.dispatchStep(f.mission, step, [step]), (e) => {
    assert.equal(e.status, 502);
    assert.match(e.message, /refused to prepare the runtime again.*could not be loaded/);
    return true;
  });
  assert.ok(!f.calls.some((c) => c.kind === 'post'), 'no work order on a runtime that was not prepared');
  assert.equal(step.attempt, 1, 'the attempt is not spent');
  assert.match(f.events.find((e) => e.type === 'step_rerun_prepared').message, /refused/);
});

test('an offline host or an older manager does not block the re-run, and the timeline says so', async () => {
  const f = fixture();
  const step = await failedStep(f);
  f.commands.provisionResult = { ok: false, reason: 'manager_offline' };
  f.commands.stopResult = { ok: false, reason: 'unknown command: stop_chat_session' };
  await f.runner.dispatchStep(f.mission, step, [step]);
  assert.equal(f.posted.length, 1);
  const note = f.events.find((e) => e.type === 'step_rerun_prepared').message;
  assert.match(note, /could not confirm attempt 1's session stopped \(unknown command/);
  assert.match(note, /did not confirm a fresh runtime \(manager_offline\)/);
});

test('a slot no longer on the team re-runs with the settings it last ran with', async () => {
  const f = fixture();
  const step = await failedStep(f);
  const before = { ...step.assignee_spec };
  f.members.length = 0;
  await f.runner.dispatchStep(f.mission, step, [step]);
  assert.deepEqual(step.assignee_spec, before);
  assert.match(f.events.find((e) => e.type === 'step_rerun_prepared').message, /no longer on the team/);
});

test('a slot moved to a host without the project folder fails with what to fix', async () => {
  const f = fixture();
  const step = await failedStep(f);
  f.members[0].spec = slot({ manager_agent_id: 'host-3' });
  await assert.rejects(f.runner.dispatchStep(f.mission, step, [step]), (e) => {
    assert.equal(e.status, 409);
    assert.match(e.message, /step "build": .*no folder registered/);
    return true;
  });
  assert.ok(!f.calls.some((c) => c.kind === 'post'));
});

test('an isolated step carries a run id per attempt, so Hermes opens a new ACP session', async () => {
  const f = fixture({ folderScope: 'isolated' });
  const step = await failedStep(f);
  await f.runner.dispatchStep(f.mission, step, [step]);
  assert.equal(f.posted[0].runProvision.kind, 'orchestration');
  assert.equal(f.posted[0].runProvision.run_id, 'step-1:2');
});

test('replaceRosterSlot re-places one slot and leaves the others and their order', () => {
  const runtime = (slotId, folder) => ({ slot_id: slotId, project_id: 'project-1', agent_id: `rt-${slotId}`, spec: { working_dir: folder } });
  const member = (id, spec) => ({ slot_id: id, kind: 'member', name: id, role_label: '', capabilities: '', max_concurrent: 1, spec });
  const roster = {
    version: 1, folder_scope: 'shared',
    orchestrator: member('orchestrator', slot()),
    members: [member('a', slot()), member('b', slot())],
    runtimes: [runtime('orchestrator', PROJECT_FOLDER), runtime('a', PROJECT_FOLDER), runtime('b', PROJECT_FOLDER)],
  };
  const projects = [{ id: 'project-1', name: 'App', host_folders: new Map([['host-1', PROJECT_FOLDER], ['host-2', '/srv/app']]) }];
  const moved = replaceRosterSlot(roster, member('a', slot({ manager_agent_id: 'host-2' })), projects, (id) => id);
  assert.deepEqual(moved.roster.members.map((m) => m.slot_id), ['a', 'b']);
  assert.deepEqual(moved.roster.runtimes.map((r) => r.slot_id), ['orchestrator', 'a', 'b']);
  assert.equal(moved.roster.runtimes[1].spec.working_dir, '/srv/app');
  assert.equal(moved.roster.runtimes[2], roster.runtimes[2], 'other slots keep their runtimes');
  const nowhere = replaceRosterSlot(roster, member('a', slot({ manager_agent_id: 'host-9' })), projects, (id) => id);
  assert.match(nowhere.error, /no folder registered/);
});

// ── the orchestrator on a person's reopen ──────────────────────────────────

async function finishedMission(f) {
  await f.runner.startMission(f.mission.id, f.mission.account_id, human);
  Object.assign(f.mission, { status: 'failed', finished_at: new Date(), failure_reason: 'auth' });
  f.calls.length = 0;
  f.posted.length = 0;
  f.participants.saved.length = 0;
}

test("a person's reopen restarts the orchestrator on its slot's current settings", async () => {
  const f = fixture();
  await finishedMission(f);
  const identity = f.mission.orchestrator_agent_id;
  f.team.orchestrator_spec = slot({ model: 'sonnet' });
  await f.runner.reopenMission(f.mission.id, f.mission.account_id, human);

  assert.equal(f.mission.status, 'running');
  assert.equal(f.mission.orchestrator_agent_id, identity, 'a model change keeps the identity');
  assert.equal(f.mission.orchestrator_spec.model, 'sonnet');
  const restarted = f.calls.filter((c) => c.kind === 'prepare' && c.opts.restart).map((c) => c.spec.model);
  assert.ok(restarted.includes('sonnet'), 'its process is restarted on the new settings');
  const rebound = f.participants.updated.find((u) => u.where.participant_id === identity && u.values.runtime_spec);
  assert.equal(rebound.values.runtime_spec.model, 'sonnet', 'the room hands the next turn the new model');
  assert.ok(!f.calls.some((c) => c.kind === 'stop'), 'the restart already ended its session');
});

test("a person's reopen moves the mission room to the orchestrator's new identity", async () => {
  const f = fixture();
  await finishedMission(f);
  const previous = f.mission.orchestrator_agent_id;
  f.team.orchestrator_spec = slot({ credential_id: 'credential-9' });
  await f.runner.reopenMission(f.mission.id, f.mission.account_id, human);

  const next = runtimeIdentityKey({ cli: 'claude', working_dir: PROJECT_FOLDER, credential_id: 'credential-9' });
  assert.equal(f.mission.orchestrator_agent_id, next);
  assert.ok(f.participants.updated.some((u) => u.where.participant_id === previous && u.values.left_at instanceof Date),
    'the previous identity leaves the mission room');
  assert.ok(f.participants.saved.some((p) => p.participant_id === next && p.runtime_spec.credential_id === 'credential-9'),
    'the new identity joins it with its spec');
  const stop = f.calls.find((c) => c.kind === 'stop');
  assert.deepEqual(stop.target, { agent_id: previous, room_id: f.mission.room_id });
});

test('an orchestrator reopening over MCP keeps its own runtime', async () => {
  const f = fixture();
  await finishedMission(f);
  const identity = f.mission.orchestrator_agent_id;
  f.team.orchestrator_spec = slot({ credential_id: 'credential-9' });
  f.runner.requireOrchestrator = () => {};
  await f.runner.reopenMission(f.mission.id, f.mission.account_id, { type: 'agent', id: identity, runtimeKey: identity });
  assert.equal(f.mission.orchestrator_agent_id, identity);
  assert.equal(f.mission.orchestrator_spec.credential_id, 'credential-1');
  assert.ok(!f.calls.some((c) => c.kind === 'stop'));
});
