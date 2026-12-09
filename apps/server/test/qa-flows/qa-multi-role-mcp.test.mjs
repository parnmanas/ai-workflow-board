// QA flow: coordinated multi-role QA authored and run entirely over MCP
// (docs/qa-multi-role.md) — the way most scenarios are made.
//
//   list_projects (host_folders) → create_qa_scenario { roles, steps } (a role
//   names project + host and no folder: the server fills the project's folder
//   on that host) → get/list/update → start_qa_run → each role's dispatch
//   reaches ITS host's event stream with run_provision for ITS lane →
//   lane agents drive the run with wait_for_qa_steps / record_qa_step(outputs)
//   / complete_qa_run → get_qa_run / list_qa_runs show the scenario run with
//   its lanes → cancel_qa_run → back to a single agent with update_qa_scenario.
//
// Each Runtime Host's SSE stream stands in for its agent-manager; the lane
// "agents" are plain MCP clients scripted by the test.

import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp, step } from '../helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createProject, runtimeHostKeyForAgent } from '../helpers/fixtures.mjs';
import { McpClient } from '../helpers/mcp-client.mjs';
import { openSseStream } from '../helpers/sse-listener.mjs';

process.env.PORT = process.env.QA_MULTI_ROLE_MCP_PORT || '0';

const runtimeConfig = { strategy: 'single', permission_mode: 'strict' };

test('coordinated QA over MCP: author with roles, dispatch per host, lanes run through MCP tools', async (t) => {
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(() => closeTestApp(app));
  const { getDataSourceToken } = modules;

  const account = await createAccount(app, getDataSourceToken, 'qa-multi-role-mcp');
  // Two Runtime Hosts (one per fixture agent), each with its own event stream.
  const apiHostAgent = await createAgent(app, getDataSourceToken, account.id, { name: 'api-host', runtime: true });
  const webHostAgent = await createAgent(app, getDataSourceToken, account.id, { name: 'web-host', runtime: true });
  const hostA = apiHostAgent.runtime_spec.manager_agent_id;
  const hostB = webHostAgent.runtime_spec.manager_agent_id;
  const apiProject = await createProject(app, getDataSourceToken, account.id, {
    name: 'api-server', repoUrl: 'https://git.example/api.git', hostFolders: [{ hostId: hostA, path: '/srv/api-clone' }],
  });
  const webProject = await createProject(app, getDataSourceToken, account.id, {
    name: 'web-app', repoUrl: 'https://git.example/web.git', hostFolders: [{ hostId: hostB, path: 'D:\\clones\\web' }],
  });

  const key = async (agent, label) => (await createApiKey(app, getDataSourceToken, agent.id, { accountId: account.id, label })).raw_key;
  const author = new McpClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: await key(apiHostAgent, 'author') });
  const apiAgent = new McpClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: await key(apiHostAgent, 'api-lane') });
  const webAgent = new McpClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: await key(webHostAgent, 'web-lane') });
  t.after(() => Promise.all([author, apiAgent, webAgent].map((c) => c.close().catch(() => {}))));
  const sseA = await openSseStream(port, runtimeHostKeyForAgent(apiHostAgent.id));
  const sseB = await openSseStream(port, runtimeHostKeyForAgent(webHostAgent.id));
  t.after(() => { sseA.close(); sseB.close(); });

  const ok = (res, what) => {
    assert.ok(res && !res.isError, `${what} failed: ${JSON.stringify(res)}`);
    return res;
  };
  const failed = (res, re, what) => {
    assert.ok(res?.isError, `${what} should fail: ${JSON.stringify(res)}`);
    const message = res.raw ?? (typeof res.error === 'string' ? res.error : res.error?.error ?? JSON.stringify(res.error));
    assert.match(String(message), re, what);
  };

  step('list_projects shows where each project lives on which host');
  const projects = ok(await author.callTool('list_projects', { account_id: account.id }), 'list_projects');
  assert.deepEqual(projects.find((p) => p.id === webProject.id).host_folders.map((f) => [f.host_id, f.path]), [[hostB, 'D:\\clones\\web']]);

  step('create_qa_scenario with roles: a role names project + host; the server fills the folder');
  const steps = [
    { idx: 0, role: 'api', action: 'Start the API and publish its address', outputs: ['base_url'] },
    { idx: 1, role: 'web', action: 'Log in at {{api.base_url}}/login', depends_on: [0], params: { url: '{{api.base_url}}/login' } },
    { idx: 2, role: 'api', action: 'Stop the API', depends_on: [1], always: true },
  ];
  const roles = [
    { key: 'api', label: 'API server', project_id: apiProject.id, runtime: { manager_agent_id: hostA, cli: 'claude', runtime_config: runtimeConfig }, qa_driver: 'http-api' },
    { key: 'web', label: 'Web', project_id: webProject.id, runtime: { manager_agent_id: hostB, cli: 'codex', runtime_config: runtimeConfig }, qa_driver: 'http-api', repo_ref: { branch: 'qa' } },
  ];
  const created = ok(await author.callTool('create_qa_scenario', {
    account_id: account.id, name: 'checkout across hosts', project_id: webProject.id, roles, steps,
  }), 'create_qa_scenario');
  assert.equal(created.target_agent_id, '', 'no scenario-level runtime is needed with roles');
  assert.equal(created.roles.find((r) => r.key === 'api').runtime.working_dir, '/srv/api-clone');
  assert.equal(created.roles.find((r) => r.key === 'web').runtime.working_dir, 'D:\\clones\\web');
  assert.deepEqual(created.steps.map((s) => [s.idx, s.role, s.depends_on, s.always, s.outputs]),
    [[0, 'api', undefined, undefined, ['base_url']], [1, 'web', [0], undefined, undefined], [2, 'api', [1], true, undefined]],
    'coordination fields survive the MCP schema');

  failed(await author.callTool('create_qa_scenario', {
    account_id: account.id, name: 'no folder', steps: [{ idx: 0, role: 'web', action: 'x' }],
    roles: [{ key: 'web', project_id: webProject.id, runtime: { manager_agent_id: hostA, cli: 'claude', runtime_config: runtimeConfig } }],
  }), /has no folder registered on host/, 'a host without the project folder');
  failed(await author.callTool('create_qa_scenario', {
    account_id: account.id, name: 'bad step', roles, steps: [...steps, { idx: 3, role: 'mobile', action: 'x', depends_on: [] }],
  }), /role "mobile", which is not declared/, 'an undeclared role');

  step('get / list / update over MCP');
  const fetched = ok(await author.callTool('get_qa_scenario', { scenario_id: created.id }), 'get_qa_scenario');
  assert.deepEqual(fetched.roles.map((r) => r.key), ['api', 'web']);
  const listed = ok(await author.callTool('list_qa_scenarios', { account_id: account.id }), 'list_qa_scenarios');
  assert.equal(listed.find((s) => s.id === created.id).roles.length, 2);
  const updated = ok(await author.callTool('update_qa_scenario', {
    scenario_id: created.id, account_id: account.id,
    roles: roles.map((r) => (r.key === 'web' ? { ...r, label: 'Web client', instructions: 'Use the QA test account.' } : r)),
  }), 'update_qa_scenario');
  assert.equal(updated.roles.find((r) => r.key === 'web').label, 'Web client');

  step('start_qa_run dispatches one lane per role, each to its own host');
  const started = ok(await author.callTool('start_qa_run', { scenario_id: created.id }), 'start_qa_run');
  assert.equal(started.lanes.length, 2);
  const lane = Object.fromEntries(started.lanes.map((l) => [l.role, l]));
  assert.ok(started.lanes.every((l) => l.dispatched && !('prompt' in l)));
  const isLaneDispatch = (l) => (d) => d.room_id === l.room_id && d.sender_id === 'system' && d.run_provision?.run_id === l.run_id;
  const onA = await sseA.waitFor('chat_room_message', isLaneDispatch(lane.api), 8_000);
  const onB = await sseB.waitFor('chat_room_message', isLaneDispatch(lane.web), 8_000);
  assert.equal(onA.data.run_provision.kind, 'qa');
  assert.equal(onA.data.run_provision.repo.url, 'https://git.example/api.git');
  assert.equal(onB.data.run_provision.repo.branch, 'qa');
  assert.match(onB.data.content, /You are the `web` role \(Web client\)/);
  assert.match(onB.data.content, /Use the QA test account\./);
  assert.ok(onB.data.content.includes(`D:\\clones\\web\\.awb\\qa\\${created.id.slice(0, 8)}-web`), 'the lane folder in its host\'s path style');
  // A host only receives its own lanes' dispatches.
  assert.equal((await sseA.drainOfType('chat_room_message', 300)).filter(isLaneDispatch(lane.web)).length, 0);

  step('the lanes run through MCP: wait → record(outputs) → wake → record → teardown → complete');
  const waiting = ok(await webAgent.callTool('wait_for_qa_steps', { run_id: lane.web.run_id, account_id: account.id, idxs: [1], timeout_sec: 0 }), 'wait (immediate)');
  assert.deepEqual(waiting.waiting, [1]);
  failed(await webAgent.callTool('record_qa_step', { run_id: lane.web.run_id, account_id: account.id, idx: 1, status: 'passed' }),
    /still waiting on #0 \[api\]/, 'recording before the dependency finished');

  const longPoll = webAgent.callTool('wait_for_qa_steps', { run_id: lane.web.run_id, account_id: account.id, idxs: [1], timeout_sec: 20 });
  ok(await apiAgent.callTool('record_qa_step', {
    run_id: lane.api.run_id, account_id: account.id, idx: 0, status: 'passed', log: 'API up', outputs: { base_url: 'http://10.1.2.3:8080' },
  }), 'record #0');
  const ready = ok(await longPoll, 'wait (long-poll)');
  assert.deepEqual(ready.ready, [1]);
  assert.equal(ready.steps[0].params.url, 'http://10.1.2.3:8080/login', 'the other role\'s published value is filled in');
  assert.equal(ready.context['api.base_url'], 'http://10.1.2.3:8080');

  ok(await webAgent.callTool('record_qa_step', { run_id: lane.web.run_id, account_id: account.id, idx: 1, status: 'passed', log: 'logged in' }), 'record #1');
  const teardown = ok(await apiAgent.callTool('wait_for_qa_steps', { run_id: lane.api.run_id, account_id: account.id, timeout_sec: 0 }), 'wait teardown');
  assert.deepEqual(teardown.ready, [2]);
  ok(await apiAgent.callTool('record_qa_step', { run_id: lane.api.run_id, account_id: account.id, idx: 2, status: 'passed' }), 'record #2');

  failed(await author.callTool('complete_qa_run', { run_id: started.run_id, account_id: account.id, status: 'passed' }),
    /finishes by itself/, 'completing the scenario run directly');
  const webDone = ok(await webAgent.callTool('complete_qa_run', { run_id: lane.web.run_id, account_id: account.id, status: 'passed', summary: 'web ok' }), 'complete web lane');
  assert.equal(webDone.status, 'passed');
  let parent = ok(await author.callTool('get_qa_run', { run_id: started.run_id, account_id: account.id }), 'get_qa_run');
  assert.equal(parent.status, 'running', 'still waiting on the api lane');
  ok(await apiAgent.callTool('complete_qa_run', { run_id: lane.api.run_id, account_id: account.id, status: 'passed', summary: 'api ok', built_commit: 'abc1234' }), 'complete api lane');

  parent = ok(await author.callTool('get_qa_run', { run_id: started.run_id, account_id: account.id }), 'get_qa_run');
  assert.equal(parent.status, 'passed');
  assert.deepEqual(parent.lanes.map((l) => [l.role, l.status]).sort(), [['api', 'passed'], ['web', 'passed']]);
  assert.deepEqual(parent.step_results.map((r) => [r.idx, r.role, r.status]), [[0, 'api', 'passed'], [1, 'web', 'passed'], [2, 'api', 'passed']]);
  assert.equal(parent.context['api.base_url'], 'http://10.1.2.3:8080');
  assert.equal(parent.plan.roles.find((r) => r.key === 'web').host_name, webHostAgent.name);
  const history = ok(await author.callTool('list_qa_runs', { scenario_id: created.id, account_id: account.id }), 'list_qa_runs');
  assert.deepEqual(history.map((r) => r.id), [started.run_id], 'lanes are not separate history entries');
  assert.equal(history[0].lanes.length, 2);
  const warm = ok(await author.callTool('get_qa_scenario', { scenario_id: created.id }), 'get_qa_scenario');
  assert.equal(warm.role_build_state.api.last_built_commit, 'abc1234');

  step('cancel_qa_run through a lane id stops the whole run; the lanes are told to stop');
  const second = ok(await author.callTool('start_qa_run', { scenario_id: created.id }), 'start_qa_run #2');
  const webLane2 = second.lanes.find((l) => l.role === 'web');
  const cancelled = ok(await author.callTool('cancel_qa_run', { run_id: webLane2.run_id, account_id: account.id, reason: 'wrong build' }), 'cancel_qa_run');
  assert.equal(cancelled.id, second.run_id);
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(cancelled.lanes.every((l) => l.status === 'cancelled'));
  failed(await webAgent.callTool('record_qa_step', { run_id: webLane2.run_id, account_id: account.id, idx: 1, status: 'passed' }),
    /cancelled — stop now/, 'recording on a cancelled run');
  const stop = ok(await webAgent.callTool('wait_for_qa_steps', { run_id: webLane2.run_id, account_id: account.id, timeout_sec: 0 }), 'wait on cancelled');
  assert.match(stop.message, /cancelled — stop now/);

  step('back to a single agent: roles null + a runtime + steps without coordination fields');
  const single = ok(await author.callTool('update_qa_scenario', {
    scenario_id: created.id, account_id: account.id, roles: null, target_runtime: apiHostAgent.runtime_spec,
    steps: steps.map(({ idx, action }) => ({ idx, action })),
  }), 'update to single agent');
  assert.equal(single.roles, null);
  const plain = ok(await author.callTool('start_qa_run', { scenario_id: created.id }), 'start single-agent run');
  assert.equal(plain.lanes, undefined);
  failed(await apiAgent.callTool('wait_for_qa_steps', { run_id: plain.run_id, account_id: account.id }), /single agent/, 'waiting on a single-agent run');
});
