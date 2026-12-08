import assert from 'node:assert/strict';
import test from 'node:test';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createUser } from './helpers/fixtures.mjs';

test('one session-check operator reviews every account Host hourly and after manager restarts', async t => {
  const { app, modules } = await bootApp();
  t.after(() => closeTestApp(app));
  const { OperatorHostCheckService, SESSION_CHECK_SKILL } = await import('../dist/modules/voice/operator-host-check.service.js');
  const { OperatorReportService } = await import('../dist/modules/voice/operator-report.service.js');
  const { InstanceRegistryService } = await import('../dist/modules/agent-manager/instance-registry.service.js');
  const { AgentConnectivityRegistry } = await import('../dist/services/agent-connectivity.registry.js');
  const { AgentSessionsService } = await import('../dist/modules/agent-sessions/agent-sessions.service.js');
  const { LogService } = await import('../dist/services/log.service.js');
  const { createOperatorEntry, writeOperators } = await import('../dist/modules/voice/operator-config.js');
  const db = app.get(modules.getDataSourceToken());
  const registry = app.get(InstanceRegistryService);
  const channel = app.get(AgentConnectivityRegistry);
  const sessions = app.get(AgentSessionsService);
  const reports = app.get(OperatorReportService);
  const log = app.get(LogService);
  const scheduler = app.get(OperatorHostCheckService);
  scheduler.onModuleDestroy();
  const freshScheduler = () => new OperatorHostCheckService(db, registry, channel, sessions, reports, log);
  const owner = await createUser(app, modules.getDataSourceToken, { name: 'owner' });
  const other = await createUser(app, modules.getDataSourceToken, { name: 'other' });
  const account = await createAccount(app, modules.getDataSourceToken, 'enabled', { ownerUserId: owner.id });
  const host = await createAgent(app, modules.getDataSourceToken, account.id, { type: 'manager', name: 'alpha' });
  const remote = await createAgent(app, modules.getDataSourceToken, account.id, { type: 'manager', name: 'beta' });
  const op = (name, managerId, userId, over = {}) => createOperatorEntry({
    name, session_id: name, manager_id: managerId, account_id: account.id, cli: 'codex', ...over,
  }, userId, []);
  const checker = op('checker', host.id, owner.id, { session_checker: true });
  const regular = op('regular', host.id, owner.id);
  const remoteOp = op('remote', remote.id, owner.id);
  const foreignChecker = op('foreign', host.id, other.id, { session_checker: true });
  const storeOperators = (...ops) => writeOperators(db, ops);
  await storeOperators(regular, remoteOp);

  const start = Date.UTC(2026, 11, 7, 5, 10);
  const HOUR = 60 * 60_000;
  const manager = (agentId, instanceId, startedAt, over = {}) => ({
    agent_id: agentId, account_id: account.id, instance_id: instanceId, mode: 'manager',
    hostname: agentId, plugin_version: 'test', cli: 'codex', cli_adapters: ['codex'], acp_session_clis: ['codex'],
    pid: 123, started_at: new Date(startedAt).toISOString(), agent_sessions: [], ...over,
  });
  const initial = manager(host.id, 'boot-1', start);
  const remoteBoot = manager(remote.id, 'remote-1', start - HOUR);
  registry.upsert(initial);
  registry.upsert(remoteBoot);
  const prompts = [];
  const listen = p => { if (p.op === 'prompt') prompts.push(p); };
  modules.activityEvents.on('agent_session_request', listen);
  t.after(() => modules.activityEvents.removeListener('agent_session_request', listen));
  const finish = p => {
    sessions.relayEvents(host.id, 'codex', p.session_id, [{ type: 'turn', turn_id: p.turn_id, payload: { phase: 'finished' } }], { status: 'ready', reason: 'test' });
  };
  const repo = db.getRepository('Skill');
  const trusted = await repo.findOneBy({ slug: SESSION_CHECK_SKILL, source_kind: 'builtin', source_id: 'awb-builtin-pack' })
    ?? await repo.save({ account_id: null, slug: SESSION_CHECK_SKILL, name: 'Session check', source_kind: 'builtin', source_id: 'awb-builtin-pack' });
  const skillId = trusted.id;
  const versions = db.getRepository('SkillVersion');
  const version = await versions.findOneBy({ skill_id: skillId, created_by: 'builtin:awb-builtin-pack' })
    ?? await versions.save({ account_id: null, skill_id: skillId, version: 1, digest: 'test', body: 'current instructions', created_by: 'builtin:awb-builtin-pack' });
  const assignment = await db.getRepository('RuntimeSkillAssignment').save({
    account_id: account.id, runtime_key: '*', skill_id: skillId, skill_version_id: version.id,
  });
  channel.noteConnected('first-stream', host.id);
  channel.noteConnected('remote-stream', remote.id);
  await scheduler.sweep(start);
  assert.equal(prompts.length, 0, 'without a chosen session-check operator no operator is interrupted');
  await storeOperators(regular, remoteOp, foreignChecker);
  await scheduler.sweep(start);
  assert.equal(prompts.length, 0, 'a checker registered by someone other than the account owner cannot review');

  await storeOperators(regular, checker, remoteOp);
  await db.getRepository('RuntimeSkillAssignment').update(assignment.id, { runtime_key: 'rt-abc' });
  await scheduler.sweep(start);
  assert.equal(prompts.length, 0, 'a runtime-only skill assignment cannot enable the host check');
  await db.getRepository('RuntimeSkillAssignment').update(assignment.id, { runtime_key: '*' });
  const localSkill = await repo.save({ account_id: account.id, slug: SESSION_CHECK_SKILL, name: 'Local same-slug check' });
  const localVersion = await versions.save({ account_id: account.id, skill_id: localSkill.id, version: 1, digest: 'local', body: 'local' });
  await db.getRepository('RuntimeSkillAssignment').update(assignment.id, { skill_id: localSkill.id, skill_version_id: localVersion.id });
  await scheduler.sweep(start);
  assert.equal(prompts.length, 0, 'a shared account-local lookalike cannot enable the scheduler');
  await db.getRepository('RuntimeSkillAssignment').update(assignment.id, { skill_id: skillId, skill_version_id: version.id });
  channel.noteDisconnected('first-stream');
  await scheduler.sweep(start);
  assert.equal(prompts.length, 0, 'heartbeat alone has no delivery channel to the checker');
  channel.noteConnected('second-stream', host.id);
  registry.upsert({ ...initial, agent_sessions: [{ cli: 'codex', session_id: 'checker', status: 'awaiting_input' }] });
  await scheduler.sweep(start);
  assert.equal(prompts.length, 0, 'a busy checker is not interrupted and no other operator stands in');
  registry.upsert(initial);
  await Promise.all([scheduler.sweep(start), freshScheduler().sweep(start)]);
  assert.equal(prompts.length, 1);
  const first = prompts[0];
  assert.equal(first.session_id, 'checker', 'only the dedicated operator receives the review');
  assert.equal(first.manager_id, host.id);
  assert.equal(first.driver_user_id, owner.id);
  assert.match(first.text, /get_skill with slug "awb-session-status-check"/);
  assert.ok(first.text.includes(version.id) && first.text.includes(version.digest));
  assert.match(first.text, /dedicated session-check operator/);
  assert.match(first.text, new RegExp(`\\n- alpha\\S* \\(manager_id "${host.id}"\\) · manager process startup\\n`));
  assert.match(first.text, new RegExp(`\\n- beta\\S* \\(manager_id "${remote.id}"\\) · manager process startup\\n`), 'the other Host is reviewed by the same operator');
  assert.match(first.turn_id, /^awb-host-check-/);
  assert.equal(reports.hostCheckTurnInProgress(checker.id), null, 'dispatch alone cannot authorize a tool call');
  reports.noteOperatorTurn(checker.id, first.turn_id, 'started');
  assert.equal(reports.hostCheckTurnInProgress(checker.id), first.turn_id);
  assert.equal(reports.userTurnInProgress(checker.id), null);
  const freshReports = new OperatorReportService(db, sessions, log);
  freshReports.noteOperatorTurn(checker.id, first.turn_id, 'started');
  assert.equal(freshReports.hostCheckTurnInProgress(checker.id), null, 'replay after server restart grants no continuation');
  assert.equal(freshReports.userTurnInProgress(checker.id), null, 'replay grants no user approval');
  reports.noteOperatorTaskTurn(first.turn_id);
  assert.equal(reports.hostCheckTurnInProgress(checker.id), null, 'steering by an app invalidates the active review');
  await freshScheduler().sweep(start + HOUR);
  assert.equal(prompts.length, 1, 'a long-running review suppresses parallel reviews even in the next hour');
  finish(first);
  channel.noteDisconnected('second-stream');
  channel.noteConnected('reconnect', host.id);
  await freshScheduler().sweep(start + 60000);
  assert.equal(prompts.length, 1, 'server restart / manager stream reconnect retain the same stamp');

  await scheduler.sweep(start + HOUR);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text, /hourly check/);
  assert.equal(prompts[1].session_id, 'checker');
  assert.ok(prompts[1].text.includes(host.id) && prompts[1].text.includes(remote.id), 'the hourly review covers every connected Host');
  finish(prompts[1]);

  const restarted = manager(remote.id, 'remote-2', start + HOUR + 1000);
  registry.upsert(restarted);
  await scheduler.sweep(start + HOUR + 1000);
  assert.equal(prompts.length, 3, 'a genuinely new manager within the hour triggers another review');
  assert.match(prompts[2].text, /manager process startup/);
  assert.equal(prompts[2].session_id, 'checker');
  assert.ok(prompts[2].text.includes(remote.id) && !prompts[2].text.includes(host.id), 'only the restarted Host is listed');
  for (const { text } of [prompts[1], prompts[2]]) {
    assert.match(text, /prefer a lightweight, low-cost model/i);
    assert.match(text, /multiple lightweight subagents in parallel/i);
    assert.match(text, /call continue_unfinished_session yourself in this operator turn/i);
  }
  finish(prompts[2]);
  await freshScheduler().sweep(start + HOUR + 2000);
  registry.upsert(remoteBoot);
  await freshScheduler().sweep(start + HOUR + 3000);
  assert.equal(prompts.length, 3, 'a superseded heartbeat cannot reclaim a newer boot');
  registry.upsert(restarted);

  await db.getRepository('Skill').update(skillId, { status: 'quarantined' });
  await scheduler.sweep(start + 2 * HOUR);
  await db.getRepository('Skill').update(skillId, { status: 'active' });
  await storeOperators(regular, remoteOp);
  await scheduler.sweep(start + 2 * HOUR);
  assert.equal(prompts.length, 3, 'disabled skill or no chosen checker cannot dispatch');
  await storeOperators(checker);
  await db.getRepository('User').update(owner.id, { status: 'rejected' });
  await scheduler.sweep(start + 2 * HOUR);
  assert.equal(prompts.length, 3, 'a disabled owner cannot authorize a review');
  await db.getRepository('User').update(owner.id, { status: 'active' });
  await scheduler.sweep(start + 4 * HOUR);
  assert.equal(prompts.length, 4, 'only the current hour is checked when access returns');
  assert.equal(prompts[3].session_id, 'checker');
});
