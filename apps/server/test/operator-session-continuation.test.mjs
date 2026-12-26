import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { HOST_CHECK_TURN_PREFIX } from '../dist/common/types/agent-sessions.js';
import { AgentSessionsService } from '../dist/modules/agent-sessions/agent-sessions.service.js';
import { SkillsService } from '../dist/modules/skills/skills.service.js';
import { createOperatorEntry, writeOperators } from '../dist/modules/voice/operator-config.js';
import { OperatorReportService } from '../dist/modules/voice/operator-report.service.js';
import { AgentConnectivityRegistry } from '../dist/services/agent-connectivity.registry.js';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';

test('the session-check operator can continue an existing human request once on any of its account Hosts', async (t) => {
  const { app, port, modules: { getDataSourceToken } } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const db = app.get(getDataSourceToken());
  const owner = await createUser(app, getDataSourceToken, { name: 'review-owner', role: 'admin' });
  const other = await createUser(app, getDataSourceToken, { name: 'other-owner', role: 'admin' });
  const account = await createAccount(app, getDataSourceToken, 'review', { ownerUserId: owner.id });
  const foreign = await createAccount(app, getDataSourceToken, 'foreign', { ownerUserId: other.id });
  const host = await createAgent(app, getDataSourceToken, account.id, { name: 'review-host', type: 'manager' });
  const anotherHost = await createAgent(app, getDataSourceToken, account.id, { name: 'another-host', type: 'manager' });
  const foreignHost = await createAgent(app, getDataSourceToken, foreign.id, { name: 'foreign-host', type: 'manager' });
  const op = createOperatorEntry({
    name: 'reviewer', manager_id: host.id, cli: 'claude', session_id: 'reviewer', account_id: account.id, session_checker: true,
  }, owner.id, []);
  const regular = createOperatorEntry({ name: 'regular', manager_id: anotherHost.id, cli: 'claude', session_id: 'regular', account_id: account.id }, owner.id, [op]);
  await writeOperators(db, [op, regular]);
  // The dedicated checker runs on one Host and continues sessions on the account's other Hosts.
  const target = { manager_id: anotherHost.id, cli: 'codex', session_id: 'target' };
  const executions = db.getRepository('AgentSessionExecution');
  await executions.save({ ...target, account_id: account.id });
  await executions.save({ ...target, session_id: 'foreign-account', account_id: foreign.id });

  const sessions = app.get(AgentSessionsService);
  const reports = app.get(OperatorReportService);
  const skills = app.get(SkillsService);
  const targetState = { driver_user_id: owner.id, status: 'ready' };
  const operatorState = { driver_user_id: owner.id, status: 'busy' };
  let pending = [];
  t.mock.method(sessions, 'liveSnapshot', (_host, _cli, id) => id === op.session_id ? operatorState : targetState);
  t.mock.method(sessions, 'pendingInteractions', () => pending);
  t.mock.method(app.get(AgentConnectivityRegistry), 'isReachable', id => id === host.id || id === anotherHost.id);

  const textEvent = (id, type, text) => ({ id, type, created_at: '2026-12-07T00:00:00.000Z', payload: { text } });
  const user = textEvent('user-1', 'user_prompt', 'Implement the change and run the tests.');
  const assistant = textEvent('assistant-1', 'text', 'Implementation finished. I will run the tests next.');
  let pages = [[assistant], [user]];
  let afterRead;
  t.mock.method(sessions, 'getSession', async (_account, _owner, _host, _cli, _id, before) => {
    const page = Number(before ?? 0);
    afterRead?.();
    return { live: targetState, events: pages[page], next_before: page + 1 < pages.length ? String(page + 1) : null };
  });

  const deliveries = [];
  t.mock.method(sessions, 'promptOnBehalf', async (accountId, userId, managerId, cli, sessionId, text, options) => {
    const turnId = 'continued-' + (deliveries.length + 1);
    options.beforeDispatch?.(turnId);
    deliveries.push({ accountId, userId, managerId, cli, sessionId, text });
    return { turn_id: turnId };
  });

  const mcp = new McpClient({
    baseUrl: 'http://127.0.0.1:' + port, apiKey: runtimeHostKeyForAgent(host.id),
    extraHeaders: { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': op.session_id },
  });
  t.after(() => mcp.close());
  const tool = 'continue_unfinished_session';
  const call = (over = {}) => mcp.callTool(tool, { ...target, last_message_id: assistant.id, ...over });
  const deny = async (code, over = {}) => {
    const count = deliveries.length;
    const result = await call(over);
    assert.equal(result.error?.code, code, JSON.stringify(result));
    assert.equal(deliveries.length, count);
  };
  const review = HOST_CHECK_TURN_PREFIX + 'authorized';
  function startReview() {
    reports.noteHostCheckTurn(op.id, review);
    reports.noteOperatorTurn(op.id, review, 'started');
  }

  await t.test('only the current dispatcher-authorized check turn with a trusted shared pin may act', async () => {
    const schema = (await mcp.listTools()).find(entry => entry.name === tool)?.inputSchema;
    assert.deepEqual(Object.keys(schema.properties).sort(), ['cli', 'last_message_id', 'manager_id', 'session_id']);
    reports.noteOperatorTurn(op.id, review, 'started');
    await deny('host_check_turn_required');
    reports.noteHostCheckTurn(op.id, review);
    reports.noteOperatorTurn(op.id, 'different-human-turn', 'started');
    await deny('host_check_turn_required');
    startReview();
    await deny('host_check_disabled');

    const builtin = (await skills.listGlobal()).find(skill => skill.slug === 'awb-session-status-check');
    assert.ok(builtin, 'the trusted check skill ships with the server');
    const version = (await skills.get(account.id, builtin.id)).versions[0];
    const pin = await skills.assign(account.id, builtin.id, { skill_version_id: version.id, target: { scope: 'account' } }, owner.id);
    await skills.unassign(account.id, pin.id);
    await deny('host_check_disabled');
    await skills.assign(account.id, builtin.id, { skill_version_id: version.id, target: { scope: 'account' } }, owner.id);
  });

  await t.test('checks the operator, owner, Host, AWB execution and recipient state', async () => {
    await deny('host_check_scope', { manager_id: foreignHost.id });
    await deny('operator_target', { manager_id: regular.manager_id, cli: regular.cli, session_id: regular.session_id });
    await writeOperators(db, [{ ...op, session_checker: false }, { ...regular, session_checker: true }]);
    await deny('host_check_scope');
    await writeOperators(db, [op, regular]);
    await deny('session_not_found', { session_id: 'terminal-only' });
    await deny('session_not_found', { session_id: 'foreign-account' });
    operatorState.driver_user_id = other.id;
    await deny('host_check_scope');
    operatorState.driver_user_id = owner.id;
    targetState.driver_user_id = other.id;
    await deny('session_driver_mismatch');
    targetState.driver_user_id = owner.id;
    for (const status of ['busy', 'starting', 'awaiting_permission', 'awaiting_input', 'closed']) {
      targetState.status = status;
      await deny('target_unavailable');
    }
    targetState.status = 'ready';
    await executions.update(target, { session_check_paused: true });
    await deny('target_unavailable');
    await executions.update(target, { session_check_paused: false });
    pending = [{ id: 'pending-question', async: true }];
    await deny('target_unavailable');
    pending = [];
  });

  await t.test('rejects a stale transcript and a check that ends during history retrieval', async () => {
    await deny('transcript_changed', { last_message_id: user.id });
    afterRead = () => reports.noteOperatorTurn(op.id, review, 'finished');
    await deny('host_check_turn_required');
    afterRead = undefined;
    startReview();
  });

  await t.test('concurrent calls send only the fixed continuation and preserve the per-request claim', async () => {
    const results = await Promise.all([call(), call()]);
    assert.equal(results.filter(result => result.resumed).length, 1, JSON.stringify(results));
    assert.equal(results.find(result => result.isError)?.error.code, 'already_continued');
    assert.equal(deliveries.length, 1);
    const { accountId, userId, managerId, cli, sessionId, text } = deliveries[0];
    assert.deepEqual([accountId, userId, managerId, cli, sessionId], [account.id, owner.id, anotherHost.id, target.cli, target.session_id]);
    assert.match(text, /^\[AWB 세션 점검 재개\]/);
    assert.ok(!text.includes(user.payload.text) && !text.includes(assistant.payload.text));
    await deny('already_continued');

    const additionalReply = textEvent('assistant-follow-up', 'text', 'Here is a further update.');
    pages = [[user, assistant, additionalReply]];
    await deny('already_continued', { last_message_id: additionalReply.id });

    // An Agent Manager update can give the same history other event ids.
    const renamed = [[{ ...user, id: 'renamed-user' }, { ...additionalReply, id: 'renamed-reply' }]];
    pages = renamed;
    await deny('already_continued', { last_message_id: 'renamed-reply' });
    // A claim recorded with the id, before that, still counts and moves to the current form.
    const { session_check_request: claimed } = await executions.findOneByOrFail(target);
    const older = createHash('sha256').update(JSON.stringify(['renamed-user', user.created_at, user.payload.text])).digest('hex');
    await executions.update(target, { session_check_request: older });
    await deny('already_continued', { last_message_id: 'renamed-reply' });
    assert.equal((await executions.findOneByOrFail(target)).session_check_request, claimed);
    assert.equal(deliveries.length, 1);
  });

  await t.test('an assistant reply to an automatic prompt cannot restart a chain; a new human request can', async () => {
    const reply = textEvent('assistant-auto', 'text', 'The next action is pending.');
    for (const [id, text] of [
      ['automatic-check', deliveries[0].text],
      ['automatic-report', '[AWB 작업 보고] other work'],
      ['automatic-cli', '[Your previous response had no visible output. Please continue and produce a user-visible response.]'],
    ]) {
      pages = [[user, assistant, textEvent(id, 'user_prompt', text), reply]];
      await deny('automatic_turn', { last_message_id: reply.id });
    }
    const nextUser = textEvent('user-2', 'user_prompt', 'Run the remaining verification now.');
    pages = [[nextUser]];
    assert.equal((await call({ last_message_id: nextUser.id })).resumed, true);
    assert.equal(deliveries.length, 2);
    assert.equal(deliveries[1].text, deliveries[0].text);
  });
});
