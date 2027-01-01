// 프로젝트마다 따로 고르는 자동 실행 에이전트 — docs/auto-runs.md "프로젝트마다 다르게".
//
// 고정하는 것:
//   1. 고르지 않은 프로젝트는 공통 에이전트를 따른다. 고른 프로젝트는 고른 에이전트끼리만 번갈아 맡고, 그것이 꺼졌거나 쉬거나 폴더가 없으면 그
//      까닭을 보이며 기다린다. 공통 에이전트가 대신 맡지 않는다.
//   2. 공통 에이전트에 없는 템플릿을 고르면 그 프로젝트만 맡는 에이전트가 된다. 꺼져 있던 에이전트를 골라도 다른 프로젝트까지 맡기 시작하지 않는다.
//      고른 프로젝트가 없어지면 맡는 일이 없고, 다시 켜면 공통 에이전트가 된다.
//   3. 호스트에 이 프로젝트의 폴더가 없거나 사람 없이 일할 수 없는 것은 고를 때 거절하고 아무것도 바꾸지 않는다. 이미 골라 둔 것은 그대로 두고 뺄 수 있다.
//   4. 동시에 맡을 수와 호스트당 동시 실행 수는 누가 골랐든 함께 센다.
//   5. 에이전트나 템플릿을 지우면 남은 것끼리 이어 가고, 하나도 남지 않으면 그렇다고 한다.
//   6. 바꾼 것은 다음 실행부터 쓴다. 도는 실행과 기다리는 실행은 맡은 에이전트가 끝내고, 세션을 여는 중이면 거둔다.
//   7. 같은 순간에 같은 템플릿을 골라도 에이전트는 하나다. 다른 계정의 것은 고를 수 없고, 프로젝트를 고칠 권한이 있어야 한다.
//   8. 말로: save_project 한 번으로 옵션 · 폴더 · 에이전트를 함께 정한다. operator 는 사용자가 시작한 턴에서만, 자동 실행의 세션은 바꾸지 못한다.
//
// 실행: node --test test/auto-runs-projects.test.mjs (dist 필요)

import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY, HOUR, MINUTE, openLab, until } from './helpers/auto-run-lab.mjs';

const CHOICES = { claude: { model: ['opus'], effort: ['max'] }, codex: { model: ['astra'], effort: ['ultra'] } };

test('the agents of one project', async (t) => {
  const lab = await openLab(t);
  const { agents, runner, scheduler } = lab;
  const pick = (account, project, chosen) => account.http('PUT', `auto-runs/projects/${project.id}/agents`, { agents: chosen && chosen.map((item) => item.id ?? item) });
  const picked = async (account, project, chosen) => {
    const { status, body } = await pick(account, project, chosen);
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  const common = async (account, template) => {
    const { status, body } = await account.http('POST', 'auto-runs/agents', { template: template.id });
    assert.equal(status, 201, JSON.stringify(body));
    return body;
  };
  const named = async (account, name) => (await account.overview()).agents.find((item) => item.name === name);
  const shown = async (account, project) => (await account.overview()).projects.find((item) => item.project_id === project.id);
  const names = (items) => items && items.map((item) => item.name);
  const makeHost = async (account, name) => Object.assign(await lab.host(account, name), { choices: CHOICES });
  const templates = async (account, host, prefix) => [
    await lab.template(account, host, { name: `${prefix} Opus` }), await lab.template(account, host, { name: `${prefix} Astra`, cli: 'codex', model: 'astra', effort: 'ultra' }),
  ];
  /** 끝난 실행을 닷새씩 옮긴다 — 최소 기간이 지났고, 먼저 끝난 것은 그대로 더 오래됐다. 폴더를 막 쓴 세션도 없다. */
  const daysLater = async (account, hosts) => {
    for (const run of await lab.runs.findBy({ account_id: account.id })) {
      const back = (at) => at && new Date(new Date(at).getTime() - 5 * DAY);
      await lab.runs.update({ id: run.id }, { created_at: back(run.created_at), started_at: back(run.started_at), finished_at: back(run.finished_at) });
    }
    for (const host of hosts) for (const repo of host.repos) repo.last_session = null;
  };
  /** 그 프로젝트를 한 번 돌리고, 맡은 에이전트의 이름을 돌려준다. */
  const ranBy = async (account, project, host) => {
    await lab.sweep(account);
    const { run } = await lab.sent(project, host);
    await lab.complete(host, project, { commit: false });
    return run.agent_name;
  };

  await t.test('the chosen agents take turns only among themselves, and one chosen here takes no other project', async () => {
    const account = await lab.account('mix');
    const [near, far] = [await makeHost(account, 'near'), await makeHost(account, 'far')];
    const [opus, astra] = await templates(account, near, 'Near');
    const [farOpus] = await templates(account, far, 'Far');
    for (const template of [opus, astra]) await common(account, template);
    const everywhere = (name) => lab.project(account, name, [[near, `/${name}`], [far, `/${name}`]], { auto_improve: true });
    const special = await everywhere('special');
    const before = await shown(account, special);
    assert.deepEqual([before.agents, [...before.folder_hosts].sort()], [null, [near.id, far.id].sort()]);

    const own = await picked(account, special, [farOpus]);
    assert.deepEqual([names(own.agents), own.agents[0].enabled], [['Far Opus'], true]);
    const only = await named(account, 'Far Opus');
    assert.deepEqual([only.common, only.enabled, names(only.projects), only.template_id, only.max_concurrent], [false, true, ['special'], farOpus.id, 1]);
    assert.deepEqual((await account.overview()).agents.map((item) => [item.name, item.common, item.enabled]), [['Near Opus', true, true], ['Near Astra', true, true], ['Far Opus', false, true]]);

    // 몇 번을 돌아도 늘 그 에이전트다. 다른 프로젝트는 공통 에이전트끼리 맡는다.
    const others = [await everywhere('other-1'), await everywhere('other-2')];
    await lab.sweep(account);
    const first = await lab.sent(special, far);
    assert.deepEqual([first.run.agent_name, first.run.host_name], ['Far Opus', far.name]);
    const taken = await Promise.all(others.map((project) => lab.sent(project, near)));
    assert.deepEqual(taken.map((item) => item.run.agent_name).sort(), ['Near Astra', 'Near Opus']);
    for (const [host, project] of [[far, special], ...others.map((project) => [near, project])]) await lab.complete(host, project, { commit: false });

    // 공통 에이전트가 모두 꺼져도 이 에이전트는 다른 프로젝트를 맡지 않는다.
    for (const name of ['Near Opus', 'Near Astra']) await account.http('PATCH', `auto-runs/agents/${(await named(account, name)).id}`, { enabled: false });
    const order = [];
    for (let i = 0; i < 2; i += 1) {
      await daysLater(account, [near, far]);
      order.push(await ranBy(account, special, far));
    }
    assert.deepEqual(order, ['Far Opus', 'Far Opus'], 'it does not wait for a turn of somebody else');
    for (const project of others) assert.deepEqual([await lab.skipOf(account, project), await lab.runOf(project.id)], [{ code: 'no_agent' }, null]);

    // 둘을 고르면 둘이 번갈아 맡는다 — 공통 에이전트를 골라도 그것은 그대로 공통이다.
    await common(account, opus);
    assert.deepEqual(names((await picked(account, special, [farOpus, opus])).agents), ['Far Opus', 'Near Opus']);
    assert.deepEqual([(await named(account, 'Near Opus')).common, names((await named(account, 'Near Opus')).projects)], [true, ['special']]);
    await lab.projects.update(others.map((project) => project.id), { auto_improve: false });
    const turns = [];
    for (let i = 0; i < 4; i += 1) {
      await daysLater(account, [near, far]);
      await lab.sweep(account);
      const sent = await until(async () => {
        const run = await lab.runOf(special.id);
        return run && [near, far].flatMap((host) => host.prompts).some((item) => item.turn_id === run.turn_id) ? run : null;
      }, 'a run of the special project');
      turns.push(sent.agent_name);
      await lab.complete(sent.manager_id === near.id ? near : far, special, { commit: false });
    }
    assert.notEqual(turns[0], turns[1], JSON.stringify(turns));
    assert.deepEqual(turns, [turns[0], turns[1], turns[0], turns[1]]);
  });

  await t.test('chosen agents that are off, resting, without a folder or deleted: the project says so and waits; the common agents do not step in', async () => {
    const account = await lab.account('wait');
    const [near, far] = [await makeHost(account, 'wait-near'), await makeHost(account, 'wait-far')];
    const [opus] = await templates(account, near, 'Common');
    const [farOpus, farAstra] = await templates(account, far, 'Own');
    await common(account, opus);
    const project = await lab.project(account, 'waiting-game', [[near, '/waiting'], [far, '/waiting']], { auto_improve: true });
    await picked(account, project, [farOpus, farAstra]);
    const [one, two] = [await named(account, 'Own Opus'), await named(account, 'Own Astra')];
    const skip = async () => {
      await lab.sweep(account);
      assert.equal(await lab.runOf(project.id), null, 'nobody else takes it');
      return lab.skipOf(account, project);
    };
    const turn = (agent, enabled) => account.http('PATCH', `auto-runs/agents/${agent.id}`, { enabled });

    await turn(one, false);
    await agents.update({ id: two.id }, { rest_until: new Date(Date.now() + DAY), rest_code: 'limit', rest_reason: 'weekly limit' });
    const resting = await skip();
    assert.deepEqual([resting.code, resting.agent], ['agent_resting', 'Own Astra']);
    await turn(two, false);
    assert.deepEqual(await skip(), { code: 'chosen_off', agent: 'Own Opus, Own Astra' });
    assert.deepEqual((await shown(account, project)).agents.map((item) => [item.name, item.enabled]), [['Own Opus', false], ['Own Astra', false]]);
    assert.deepEqual((await account.http('GET', `auto-runs/projects/${project.id}`)).body.project.agents.length, 2);

    // 꺼 둔 것을 다시 켜면 그 프로젝트만 맡는다 — 공통 에이전트가 되지 않는다.
    await turn(one, true);
    assert.deepEqual([(await named(account, 'Own Opus')).common, (await named(account, 'Own Opus')).enabled], [false, true]);
    await account.http('DELETE', `projects/${project.id}/host-folders/${far.id}`);
    assert.deepEqual(await skip(), { code: 'no_folder', host: far.name });
    // 폴더가 없어진 것도 골라 둔 채 남길 수 있고, 뺄 수 있다.
    assert.deepEqual(names((await picked(account, project, [one])).agents), ['Own Opus']);
    await account.http('PUT', `projects/${project.id}/host-folders/${far.id}`, { path: '/waiting' });

    // 하나를 지우면 남은 것이 이어 가고, 마지막 하나까지 지우면 그렇다고 한다.
    await picked(account, project, [one, two]);
    assert.deepEqual((await account.http('GET', 'agent-templates')).body.map((item) => [item.name, item.auto_runs, item.auto_run_projects]), [['Common Astra', false, []], ['Common Opus', true, []], ['Own Astra', true, []], ['Own Opus', true, []]]);
    assert.deepEqual((await account.http('DELETE', `auto-runs/agents/${two.id}`)).body, { ok: true, id: two.id, projects_left: [] });
    assert.deepEqual(names((await shown(account, project)).agents), ['Own Opus']);
    assert.deepEqual((await account.http('GET', 'agent-templates')).body.find((item) => item.name === 'Own Opus').auto_run_projects, ['waiting-game'], 'the screen can say it before deleting');
    assert.equal((await account.http('DELETE', `agent-templates/${farOpus.id}`)).status, 200);
    assert.deepEqual(await skip(), { code: 'chosen_gone' });
    assert.deepEqual((await shown(account, project)).agents, [], 'not null: it does not follow the common agents');

    const again = await picked(account, project, [farAstra]);
    assert.deepEqual(names(again.agents), ['Own Astra']);
    const last = await named(account, 'Own Astra');
    assert.deepEqual((await account.http('DELETE', `auto-runs/agents/${last.id}`)).body.projects_left, [{ id: project.id, name: 'waiting-game' }]);
    assert.deepEqual(await skip(), { code: 'chosen_gone' });

    // 공통 에이전트로 되돌리면 공통 에이전트가 맡는다.
    assert.equal((await picked(account, project, null)).agents, null);
    assert.equal(await ranBy(account, project, near), 'Common Opus');
  });

  await t.test('an agent nobody chooses any more takes nothing; turning it on puts it among the common ones', async () => {
    const account = await lab.account('idle');
    const host = await makeHost(account, 'idle-host');
    const [opus, astra] = await templates(account, host, 'Idle');
    const project = await lab.project(account, 'idle-game', [[host, '/idle']], { auto_improve: true });
    await picked(account, project, [opus]);
    await picked(account, project, []);
    const row = await named(account, 'Idle Opus');
    assert.deepEqual([row.enabled, row.common, row.projects], [false, false, []], 'an empty list is the common agents, too');
    await lab.sweep(account);
    assert.deepEqual([await lab.skipOf(account, project), await lab.runOf(project.id)], [{ code: 'no_agent' }, null]);
    assert.deepEqual([(await account.http('PATCH', `auto-runs/agents/${row.id}`, { max_concurrent: 2 })).body.common], [false], 'another change leaves it as it is');
    const on = (await account.http('PATCH', `auto-runs/agents/${row.id}`, { enabled: true })).body;
    assert.deepEqual([on.enabled, on.common, on.max_concurrent], [true, true, 2]);

    // 꺼진 공통 에이전트를 프로젝트에서 고르면 켜지지만, 다른 프로젝트를 맡기 시작하지는 않는다.
    await account.http('PATCH', `auto-runs/agents/${row.id}`, { enabled: false });
    await picked(account, project, [row]);
    assert.deepEqual([(await named(account, 'Idle Opus')).enabled, (await named(account, 'Idle Opus')).common], [true, false]);
    // 공통 에이전트에서 빼도 고른 프로젝트는 계속 맡는다. 템플릿을 다시 골라 넣으면 둘 다 맡는다.
    await common(account, opus);
    assert.deepEqual([(await named(account, 'Idle Opus')).common, names((await named(account, 'Idle Opus')).projects)], [true, ['idle-game']]);
    const out = (await account.http('PATCH', `auto-runs/agents/${row.id}`, { common: false })).body;
    assert.deepEqual([out.enabled, out.common, names(out.projects)], [true, false, ['idle-game']]);
    assert.equal(await ranBy(account, project, host), 'Idle Opus');
    assert.deepEqual([(await account.http('PATCH', `auto-runs/agents/${row.id}`, { common: 'no' })).body.code, (await account.http('PATCH', `auto-runs/agents/${row.id}`, { common: true })).body.common], ['invalid_value', true]);
    // 프로젝트를 지우면 그것만 맡던 에이전트도 맡을 일이 없다.
    await picked(account, project, [astra]);
    await lab.projects.update({ id: project.id }, { auto_improve: false });
    assert.equal((await named(account, 'Idle Astra')).enabled, true, 'an option that is off does not change the choice');
    assert.equal((await account.http('DELETE', `projects/${project.id}?force=1`)).status, 200);
    assert.equal((await named(account, 'Idle Astra')).enabled, false);
  });

  await t.test('what cannot work on the project is refused when it is chosen, and nothing changes', async () => {
    const account = await lab.account('refuse');
    const foreign = await lab.account('refuse-other');
    const [near, far] = [Object.assign(await lab.host(account, 'refuse-near', { clis: ['claude', 'codex', 'opencode'] }), { choices: CHOICES }), await makeHost(account, 'refuse-far')];
    const abroad = await makeHost(foreign, 'refuse-abroad');
    const [opus] = await templates(account, near, 'Here');
    const [farOpus] = await templates(account, far, 'There');
    const [theirs] = await templates(foreign, abroad, 'Theirs');
    const asks = await lab.template(account, near, { name: 'Asks', cli: 'opencode', model: '', effort: '' });
    const twins = [await lab.template(account, near, { name: 'Twin' }), await lab.template(account, near, { name: 'Twin' })];
    const project = await lab.project(account, 'strict', [[near, '/strict']], { auto_improve: true });
    await picked(account, project, [opus]);
    const count = await agents.countBy({ account_id: account.id });
    const refused = async (chosen) => { const { status, body } = await pick(account, project, chosen); assert.ok(status >= 400, JSON.stringify(body)); return body; };
    const folder = await refused([opus, farOpus]);
    assert.equal(folder.code, 'no_project_folder');
    assert.ok(folder.message.includes(far.name), folder.message);
    assert.equal((await refused([asks])).code, 'cli_not_unattended');
    assert.equal((await refused([theirs])).code, 'template_not_found');
    const unknown = await refused(['Nobody']);
    assert.equal(unknown.code, 'template_not_found');
    assert.ok(unknown.message.includes('"Nobody"') && unknown.message.includes(`Here Opus (${opus.id})`) && !unknown.message.includes('Theirs'), unknown.message);
    const ambiguous = await refused(['Twin']);
    assert.ok(ambiguous.code === 'template_ambiguous' && twins.every(({ id }) => ambiguous.message.includes(id)), JSON.stringify(ambiguous));
    for (const chosen of ['Here Opus', [''], [5], { 0: 'x' }]) assert.equal((await account.http('PUT', `auto-runs/projects/${project.id}/agents`, { agents: chosen })).body.code, 'invalid_value', JSON.stringify(chosen));
    assert.equal((await account.http('PUT', `auto-runs/projects/${project.id}/agents`, {})).body.code, 'invalid_value', 'leaving it out is not "back to the common agents"');
    assert.deepEqual(names((await shown(account, project)).agents), ['Here Opus']);
    assert.equal(await agents.countBy({ account_id: account.id }), count, 'no agent is left behind by a refused choice');

    // 직접 설정한 에이전트도 이름으로 고를 수 있다.
    const manual = (await account.http('POST', 'auto-runs/agents', { host_id: near.id, cli: 'codex', name: 'By hand' })).body;
    assert.deepEqual(names((await picked(account, project, ['By hand', 'Here Opus'])).agents), ['By hand', 'Here Opus']);
    assert.deepEqual([(await named(account, 'By hand')).id, (await named(account, 'By hand')).common], [manual.id, true]);
    assert.equal((await account.http('PUT', `auto-runs/projects/${project.id}/agents`, { agents: [theirs.id] })).status, 404);
    assert.ok([403, 404].includes((await pick(foreign, project, null)).status), 'a project of another account');
    assert.deepEqual(names((await shown(account, project)).agents), ['By hand', 'Here Opus']);

    // 프로젝트를 고칠 권한이 없으면 자동 실행을 쓸 수 있어도 바꾸지 못한다.
    await lab.ds.getRepository('User').update({ id: account.user.id }, { role: 'user', permissions: JSON.stringify(['agent_sessions.use']) });
    assert.equal((await account.http('GET', 'auto-runs')).status, 200);
    assert.deepEqual([(await pick(account, project, null)).status, (await account.http('PATCH', `projects/${project.id}`, { auto_improve: false })).status], [403, 403]);
  });

  await t.test('slots, rest and the limit per host count all projects together', async () => {
    const account = await lab.account('shared');
    const host = await makeHost(account, 'shared-host');
    const [opus, astra] = await templates(account, host, 'Shared');
    await common(account, opus);
    await account.http('PATCH', 'auto-runs/settings', { max_per_host: 1 });
    const special = await lab.project(account, 'shared-special', [[host, '/shared-special']], { auto_improve: true });
    const other = await lab.project(account, 'shared-other', [[host, '/shared-other']], { auto_improve: true });
    await picked(account, special, [astra]);
    await lab.sweep(account);
    const [active] = await lab.runs.findBy({ account_id: account.id });
    assert.equal(await lab.runs.countBy({ account_id: account.id }), 1, 'one at a time on the host, whoever chose the agent');
    const [working, waiting] = active.project_id === special.id ? [special, other] : [other, special];
    await lab.sent(working, host);
    assert.deepEqual(await lab.skipOf(account, waiting), { code: 'host_full', host: host.name, count: 1 });
    await account.http('PATCH', 'auto-runs/settings', { max_per_host: null });
    await lab.halt(host, await lab.sent(working, host));
    await lab.projects.update({ id: working.id }, { auto_improve: false });

    // 두 프로젝트가 같은 에이전트를 쓰면 그 에이전트의 자리도 함께 센다.
    const [a, b] = [await lab.project(account, 'slot-a', [[host, '/slot-a']], { auto_improve: true }), await lab.project(account, 'slot-b', [[host, '/slot-b']], { auto_improve: true })];
    await lab.projects.update({ id: waiting.id }, { auto_improve: false });
    await picked(account, a, [opus]);
    await lab.sweep(account);
    const [holder, left] = await lab.runOf(a.id) ? [a, b] : [b, a];
    const sent = await lab.sent(holder, host);
    assert.equal((await lab.skipOf(account, left)).code, 'no_slot');
    await lab.halt(host, sent);
  });

  await t.test('a change counts from the next run: work in progress goes on, a session that is being opened is taken back', async () => {
    const account = await lab.account('meanwhile');
    const host = await makeHost(account, 'meanwhile-host');
    const [opus, astra] = await templates(account, host, 'While');
    await common(account, opus);
    const project = await lab.project(account, 'meanwhile', [[host, '/meanwhile']], { auto_improve: true });

    // 도는 중 — 끝까지 가고, 다음 실행은 새로 고른 에이전트가 맡는다.
    await lab.sweep(account);
    const running = await lab.sent(project, host);
    await host.startTurn(running.run.session_id, running.prompt.turn_id, { tool: true });
    await picked(account, project, [astra]);
    await runner.sweep();
    assert.equal((await lab.runOf(project.id)).id, running.run.id);
    // 한도에 걸려 기다리는 실행도 맡은 에이전트가 잇는다.
    await host.endTurn(running.run.session_id, running.prompt.turn_id, { error: 'Usage limit reached. Try again in 3 hours.' });
    await until(async () => (await lab.runOf(project.id))?.status === 'waiting', 'the run to wait');
    await until(() => !host.live.has(running.run.session_id), 'its session to be closed');
    await host.beat();
    await runner.settled();
    await runner.sweep(Date.now() + 4 * HOUR);
    const resumed = await lab.sent(project, host, 2);
    assert.deepEqual([resumed.run.id, resumed.run.agent_name], [running.run.id, 'While Opus']);
    await lab.halt(host, resumed);
    await daysLater(account, [host]);
    await agents.update({ account_id: account.id }, { rest_until: null });

    // 세션을 여는 중 — 글을 보내기 전에 거두고, 새로 고른 에이전트가 맡는다.
    await picked(account, project, null);
    let open;
    host.on_open = (p, reply) => { open = () => host.opened(p, reply); };
    await lab.sweep(account);
    await until(() => open, 'the session to be opened');
    assert.equal((await lab.runOf(project.id)).agent_name, 'While Opus');
    await picked(account, project, [astra]);
    host.on_open = null;
    const sentBefore = host.prompts.length;
    open();
    await until(async () => !(await lab.runOf(project.id)), 'the run to be taken back');
    await runner.settled();
    assert.equal(host.prompts.length, sentBefore);
    await lab.sweep(account);
    const next = await lab.sent(project, host);
    assert.equal(next.run.agent_name, 'While Astra');
    await lab.halt(host, next);

    // 사람이 "지금 실행" 을 누른 것이면 까닭을 남긴다.
    open = null;
    host.on_open = (p, reply) => { open = () => host.opened(p, reply); };
    const pressed = account.http('POST', `auto-runs/projects/${project.id}/run`, { kind: 'improve' });
    await until(() => open, 'the session to be opened');
    const { body } = await pressed;
    await picked(account, project, [opus]);
    host.on_open = null;
    open();
    const ended = await lab.ended(body.run_id);
    assert.deepEqual([ended.status, ended.error_code, ended.agent_name, ended.started_at], ['failed', 'agent_changed', 'While Astra', null]);
  });

  await t.test('a changed choice is looked at with the next check', async () => {
    const account = await lab.account('soon-own');
    const [near, far] = [await makeHost(account, 'soon-near'), await makeHost(account, 'soon-far')];
    const [opus] = await templates(account, near, 'Soon');
    await common(account, opus);
    const project = await lab.project(account, 'soon-own', [[near, '/soon-own'], [far, '/soon-own']], { auto_improve: true });
    near.repos[0].main.staged = 1;
    await lab.sweep(account);
    assert.equal((await lab.skipOf(account, project)).code, 'dirty');
    await scheduler.sweep(Date.now() + MINUTE, { accounts: [account.id] });
    assert.equal(await lab.runOf(project.id), null);
    const [farOpus] = await templates(account, far, 'Sooner');
    await picked(account, project, [farOpus]);
    await scheduler.sweep(Date.now() + MINUTE, { accounts: [account.id] });
    await lab.halt(far, await lab.sent(project, far));
  });

  await t.test('two requests at the same moment for one template: one agent, and both projects have it', async () => {
    const account = await lab.account('twice');
    const host = await makeHost(account, 'twice-host');
    const [opus] = await templates(account, host, 'Twice');
    const projects = [];
    for (let i = 0; i < 4; i += 1) projects.push(await lab.project(account, `twice-${i}`, [[host, `/twice-${i}`]]));
    const answers = await Promise.all(projects.map((project) => pick(account, project, [opus])));
    assert.deepEqual(answers.map((item) => item.status), [200, 200, 200, 200], JSON.stringify(answers));
    assert.equal(await agents.countBy({ account_id: account.id }), 1);
    const agent = await named(account, 'Twice Opus');
    assert.deepEqual([agent.common, names(agent.projects)], [false, ['twice-0', 'twice-1', 'twice-2', 'twice-3']]);

    // 공통 에이전트에 넣는 요청과 겹쳐도 공통 에이전트에서 빠지지 않는다.
    await account.http('DELETE', `auto-runs/agents/${agent.id}`);
    const [added] = await Promise.all([account.http('POST', 'auto-runs/agents', { template: opus.id }), pick(account, projects[0], [opus])]);
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const both = await named(account, 'Twice Opus');
    assert.deepEqual([both.common, both.enabled], [true, true]);
    assert.equal(await agents.countBy({ account_id: account.id }), 1);
  });

  await t.test('by voice: options, folder and agents in one save_project; only in a turn of the user, never by an auto run', async () => {
    const account = await lab.account('spoken');
    const [near, far] = [await makeHost(account, 'spoken-near'), await makeHost(account, 'spoken-far')];
    const [opus] = await templates(account, near, 'Spoken');
    const [farOpus] = await templates(account, far, 'Distant');
    const registered = await account.http('POST', 'voice/operators', { name: 'Jarvis', manager_id: near.id, cli: 'claude', session_id: 'op-projects', title: 'Jarvis' });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const [person, operator] = [near.mcp('a-person'), near.mcp('op-projects')];
    const call = (name, args = {}, from = person) => from.callTool(name, args);
    const code = (result) => { assert.equal(result.isError, true, JSON.stringify(result)); return result.error?.code; };
    assert.equal((await call('save_auto_agent', { template: 'Spoken Opus' })).common, true);
    const project = await lab.project(account, 'spoken-game', [[near, '/spoken-game']]);

    // 폴더가 없으면 거절하고, 같은 호출로 폴더를 등록하면 된다. 옵션을 켠 순간부터 공통 에이전트가 아니라 고른 에이전트가 맡는다.
    const refused = await call('save_project', { project_id: project.id, auto_improve: true, auto_agents: ['Distant Opus'] });
    assert.equal(code(refused), 'no_project_folder');
    assert.equal((await lab.projects.findOneBy({ id: project.id })).auto_improve, false, 'nothing is saved');
    far.repos.push({ ...near.repos[0], path: '/spoken-game', main: { ...near.repos[0].main } });
    const saved = await call('save_project', { project_id: project.id, auto_improve: true, auto_agents: ['Distant Opus'], host_folders: [{ host_id: far.id, path: '/spoken-game' }] });
    assert.deepEqual([saved.auto_improve, saved.auto_agents.map((item) => [item.name, item.enabled])], [true, [['Distant Opus', true]]], JSON.stringify(saved));
    assert.equal(code(await call('save_project', { project_id: project.id, auto_agents: ['Spoken Opus'], host_folders: [{ host_id: near.id, path: '' }] })), 'no_project_folder', 'a folder removed by the same call does not count');
    await scheduler.sweep(Date.now(), { accounts: [account.id] });
    const { run, prompt } = await lab.sent(project, far);
    assert.equal(run.agent_name, 'Distant Opus');
    await far.startTurn(run.session_id, prompt.turn_id, { tool: true });

    const state = await call('get_auto_runs');
    assert.deepEqual(state.agents.map((item) => [item.name, item.common, item.projects.map((entry) => entry.name)]), [['Spoken Opus', true, []], ['Distant Opus', false, ['spoken-game']]]);
    assert.deepEqual(state.projects.map((item) => [item.name, item.agents.map((agent) => agent.name), [...item.folder_hosts].sort()]), [['spoken-game', ['Distant Opus'], [near.id, far.id].sort()]]);
    assert.deepEqual((await call('get_project', { project_id: project.id })).auto_agents.map((item) => item.name), ['Distant Opus']);

    // 자동 실행의 세션과, 사용자가 시작하지 않은 턴의 operator.
    assert.equal(code(await call('save_project', { project_id: project.id, auto_agents: null }, far.mcp(run.session_id))), 'auto_run_session');
    for (const auto_agents of [null, ['Spoken Opus']]) assert.equal(code(await call('save_project', { project_id: project.id, auto_agents }, operator)), 'not_user_turn');
    assert.ok(!(await call('save_project', { project_id: project.id, auto_agents: [farOpus.id], description: 'Notes' }, operator)).isError, 'the same agents are no change');
    assert.equal(code(await call('save_auto_agent', { template: 'Spoken Opus', common: false }, operator)), 'not_user_turn');
    await lab.halt(far, { run, prompt });
    const asked = await account.http('POST', `agent-sessions/hosts/${near.id}/claude/sessions/op-projects/prompt`, { text: '이 게임은 다시 공통으로 돌려 줘' });
    assert.equal(asked.status, 202, JSON.stringify(asked.body));
    await near.startTurn('op-projects', asked.body.turn_id);
    // 고른 차례대로 돌려준다 — 만든 차례도, 이름의 차례도 아니다.
    for (const wanted of [['Distant Opus', 'Spoken Opus'], null, ['Spoken Opus', 'Distant Opus']]) {
      assert.deepEqual((await call('save_project', { project_id: project.id, auto_agents: wanted }, operator)).auto_agents?.map((item) => item.name) ?? null, wanted);
      assert.deepEqual((await call('get_auto_runs', {}, operator)).projects[0].agents?.map((item) => item.name) ?? null, wanted);
    }
    assert.equal((await call('save_project', { project_id: project.id, auto_agents: [] }, operator)).auto_agents, null);
    assert.equal((await call('get_auto_runs', {}, operator)).projects[0].agents, null);

    // 공통 에이전트에서 빼기와, 이 에이전트만 고른 프로젝트가 있을 때의 삭제.
    await call('save_project', { project_id: project.id, auto_agents: ['Distant Opus'] }, operator);
    const taken = await call('save_auto_agent', { agent_id: (await named(account, 'Spoken Opus')).id, common: false }, operator);
    assert.deepEqual([taken.enabled, taken.common], [false, false], JSON.stringify(taken));
    assert.deepEqual(await call('delete_auto_agent', { agent_id: (await named(account, 'Distant Opus')).id }, operator), { deleted: run.agent_id, projects_left: [{ id: project.id, name: 'spoken-game' }] });
    const stuck = (await call('get_auto_runs', {}, operator)).projects[0];
    assert.deepEqual([stuck.agents, stuck.skip, stuck.reason], [[], { code: 'chosen_gone' }, 'Every agent chosen for this project was deleted; choose again or go back to the common agents (save_project auto_agents)']);

    // 새 프로젝트도 한 번에 만든다.
    const made = await call('save_project', { name: 'made-in-one', repo_url: 'https://github.com/acme/made.git', auto_qa: true, auto_agents: [opus.id], host_folders: [{ host_id: near.id, path: '/made' }] }, operator);
    assert.deepEqual([made.auto_qa, made.auto_agents.map((item) => item.name), made.host_folders.map((item) => item.path)], [true, ['Spoken Opus'], ['/made']], JSON.stringify(made));
    assert.equal(code(await call('save_project', { name: 'not-made', auto_agents: ['Spoken Opus'] }, operator)), 'no_project_folder');
    assert.equal(await lab.projects.countBy({ account_id: account.id, name: 'not-made' }), 0);
  });

  assert.deepEqual(lab.errors, []);
});
