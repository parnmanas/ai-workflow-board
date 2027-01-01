// 자동 실행의 MCP 도구 — docs/auto-runs.md "말로 다루기".
//
// 고정하는 것:
//   1. 자기 계정의 상태 · 옵션 · 에이전트 · 실행만 다룬다.
//   2. 결과는 그 실행의 세션만 남길 수 있고, 자동 실행의 세션은 자기를 돌리는 설정을 바꾸지 못한다.
//   3. operator 는 켜기 · 에이전트 지정 · 간격 바꾸기 · 지금 실행을 사용자가 시작한 턴에서만 하고, 끄기와 멈춤은 언제든 한다.
//   4. 한 호스트에서 동시에 돌 수를 정하고 지울 수 있고, 그 수에 걸린 프로젝트의 까닭이 글로 보인다.
//
// 실행: node --test test/auto-runs-mcp.test.mjs (dist 필요)

import assert from 'node:assert/strict';
import test from 'node:test';
import { openLab } from './helpers/auto-run-lab.mjs';

test('auto runs over MCP', async (t) => {
  const lab = await openLab(t);

  await t.test('MCP: state, options, agents and stopping for the own account; an auto run and an operator outside a user turn cannot turn it on', async () => {
    const [account, foreign] = [await lab.account('mcp'), await lab.account('mcp-other')];
    const [host, outside] = [await lab.host(account, 'xi'), await lab.host(foreign, 'omicron')];
    const project = await lab.project(account, 'spoken', [[host, '/spoken']]);
    const theirs = await lab.project(foreign, 'secret-project', [[outside, '/secret']], { auto_improve: true });
    const client = host.mcp('a-person');
    const call = async (name, args = {}, from = client) => from.callTool(name, args);
    const code = (result) => { assert.equal(result.isError, true, JSON.stringify(result)); return result.error?.code; };

    const on = await call('save_project', { project_id: project.id, auto_improve: true, auto_qa: true, auto_min_interval_hours: 24 });
    assert.deepEqual([on.auto_improve, on.auto_qa, on.auto_min_interval_hours], [true, true, 24], JSON.stringify(on));
    const agent = await call('save_auto_agent', { host_id: host.id, cli: 'claude', max_concurrent: 2, name: 'Night shift' });
    assert.equal(agent.max_concurrent, 2, JSON.stringify(agent));
    assert.equal(code(await call('save_auto_agent', { host_id: outside.id, cli: 'claude' })), 'host_not_found');
    const state = await call('get_auto_runs');
    assert.deepEqual(state.projects.map((item) => item.name), ['spoken']);
    assert.equal(JSON.stringify(state).includes('secret-project'), false);
    const denied = await call('run_project_auto_now', { project_id: theirs.id });
    assert.equal(denied.isError, true, 'a project of another account cannot be started');
    assert.equal(outside.opens.length, 0);

    const started = await call('run_project_auto_now', { project_id: project.id });
    assert.ok(started.run_id, JSON.stringify(started));
    const { run, prompt } = await lab.sent(project, host);
    await host.startTurn(run.session_id, prompt.turn_id, { tool: true });
    // 결과는 그 실행의 세션만 남긴다.
    const report = { run_id: run.id, result: 'committed', summary: 'Done.' };
    assert.equal(code(await call('finish_auto_run', report)), 'run_not_found', 'another session of the same host');
    assert.equal(code(await call('finish_auto_run', report, outside.mcp('x'))), 'run_not_found', 'another account');
    // 자동 실행의 세션은 자기를 돌리는 설정을 바꾸지 못한다.
    const inside = host.mcp(run.session_id);
    assert.equal(code(await call('save_project', { project_id: project.id, auto_min_interval_hours: 1 }, inside)), 'auto_run_session');
    assert.equal(code(await call('set_auto_runs', { paused: false }, inside)), 'auto_run_session');
    assert.equal(code(await call('save_auto_agent', { agent_id: agent.id, max_concurrent: 8 }, inside)), 'auto_run_session');
    assert.ok(!(await call('save_project', { project_id: project.id, description: 'Notes' }, inside)).isError, 'other project fields are not affected');
    assert.equal((await call('stop_auto_run', { run_id: run.id })).stopping, true);
    await host.endTurn(run.session_id, prompt.turn_id, { cancelled: true });
    await lab.ended(run.id);
    const history = await call('list_auto_runs', { project_id: project.id });
    assert.deepEqual(history.runs.map((item) => [item.id, item.status]), [[run.id, 'stopped']]);
    assert.equal(code(await call('stop_auto_run', { run_id: run.id }, outside.mcp('x'))), 'run_not_found');

    // operator — 사용자가 시작한 턴이 아니면 켜거나 바꿀 수 없고, 끄고 멈추는 것은 된다.
    const registered = await account.http('POST', 'voice/operators', { name: 'Jarvis', manager_id: host.id, cli: 'claude', session_id: 'op-session', title: 'Jarvis' });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const operator = host.mcp('op-session');
    assert.equal(code(await call('save_auto_agent', { agent_id: agent.id, max_concurrent: 1 }, operator)), 'not_user_turn');
    assert.equal(code(await call('run_project_auto_now', { project_id: project.id }, operator)), 'not_user_turn');
    assert.equal(code(await call('set_auto_runs', { min_interval_hours: 24 }, operator)), 'not_user_turn');
    assert.equal(code(await call('set_auto_runs', { max_per_host: 1 }, operator)), 'not_user_turn');
    assert.ok(!(await call('save_project', { project_id: project.id, auto_improve: false }, operator)).isError, 'turning off');
    assert.equal(code(await call('save_project', { project_id: project.id, auto_improve: true }, operator)), 'not_user_turn');
    assert.equal(code(await call('set_auto_runs', { paused: false, stop_running: true }, operator)), 'invalid_value');
    assert.equal((await call('set_auto_runs', { stop_running: true }, operator)).settings.paused, true, 'stopping everything also keeps anything new from starting');
    assert.equal((await call('save_auto_agent', { agent_id: agent.id, enabled: false }, operator)).enabled, false);
    const asked = await account.http('POST', `agent-sessions/hosts/${host.id}/claude/sessions/op-session/prompt`, { text: '자동 개선 켜 줘' });
    assert.equal(asked.status, 202, JSON.stringify(asked.body));
    await host.startTurn('op-session', asked.body.turn_id);
    assert.equal((await call('save_project', { project_id: project.id, auto_improve: true }, operator)).auto_improve, true, 'in a turn the user started it is allowed');
    assert.equal((await call('set_auto_runs', { paused: false }, operator)).settings.paused, false);
    assert.ok(!(await call('delete_auto_agent', { agent_id: agent.id }, operator)).isError);
  });

  await t.test('MCP: two agents on one host, one run at a time', async () => {
    const account = await lab.account('mcp-pair');
    const host = await lab.host(account, 'rho');
    const client = host.mcp('a-person');
    const call = (name, args = {}) => client.callTool(name, args);
    const [first, second] = [await lab.project(account, 'pair-a', [[host, '/pair-a']], { auto_improve: true }), await lab.project(account, 'pair-b', [[host, '/pair-b']], { auto_improve: true })];
    for (const cli of ['claude', 'codex']) assert.ok((await call('save_auto_agent', { host_id: host.id, cli })).id);
    assert.equal((await call('get_auto_runs')).settings.max_per_host, null, 'no limit until somebody sets one');
    assert.equal((await call('set_auto_runs', { max_per_host: 1 })).settings.max_per_host, 1);
    assert.equal((await call('set_auto_runs', { max_per_host: 0 })).isError, true, '0 is not "no limit"');
    await lab.sweep(account);
    const sent = await lab.sent(first, host);
    const state = await call('get_auto_runs');
    const [working, waiting] = [first, second].map((project) => state.projects.find((item) => item.project_id === project.id));
    assert.deepEqual([working.running.id, working.running.waits_for_host, working.running.model], [sent.run.id, false, '']);
    assert.deepEqual(waiting.skip, { code: 'host_full', host: host.name, count: 1 });
    assert.equal(waiting.reason, `Waiting for another auto run on ${host.name} to finish; the limit is 1 at once on one host (max_per_host)`);
    assert.equal((await call('set_auto_runs', { max_per_host: null })).settings.max_per_host, null);
    await lab.sweep(account);
    const beside = await lab.sent(second, host);
    assert.notEqual(beside.run.cli, sent.run.cli, 'without a limit both agents work at once');
    for (const item of [sent, beside]) await lab.halt(host, item);
  });

  assert.deepEqual(lab.errors, []);
});
