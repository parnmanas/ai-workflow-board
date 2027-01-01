// 등록해 둔 Agent 템플릿에서 고르는 자동 실행 에이전트 — docs/auto-runs.md "맡을 에이전트".
//
// 고정하는 것:
//   1. 템플릿만 주면 에이전트가 된다(호스트의 로그인, 한 번에 1개, 켜짐). 끄고 다시 골라도 같은 에이전트이고, 둘을 고르면 번갈아 맡는다.
//   2. 템플릿을 고치면 다음 실행부터 그 값으로 돈다. 도는 실행은 시작할 때의 값으로 끝까지 가고, 그 실행이 만난 한도 때문에 옮긴
//      에이전트가 쉬지 않는다.
//   3. 쓰는 템플릿을 지우거나 다른 계정의 호스트로 옮기면 에이전트도 없어진다. 하던 일은 끝낸다.
//   4. 맡길 수 없는 템플릿은 까닭과 함께 보이고 고를 수 없다. 끄는 것은 언제든 되고, 켜져 있으면 다른 에이전트가 맡는다.
//   5. id 나 정확한 이름으로 고른다. 없거나 여럿이면 고를 것을 알려 주고, 다른 계정의 템플릿은 없는 것과 같다. 같은 순간에 두 번
//      골라도, 고르는 사이에 템플릿이 바뀌어도 템플릿과 값이 다른 에이전트는 남지 않는다.
//   6. 템플릿이 정하는 값은 에이전트에서 바꿀 수 없다. 따르지 않게 하면 그 값을 가진 채 직접 설정한 에이전트가 된다.
//   7. 연결이 생기기 전의 에이전트는 값이 같은 템플릿이 하나뿐일 때만 이어진다.
//
// 실행: node --test test/auto-runs-templates.test.mjs (dist 필요)

import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY, iso, openLab, until } from './helpers/auto-run-lab.mjs';

const CHOICES = { claude: { model: ['opus', 'sonnet'], effort: ['high', 'max'] }, codex: { model: ['astra'], effort: ['high', 'ultra'] } };

test('auto-run agents chosen from the registered Agent templates', async (t) => {
  const lab = await openLab(t);
  const { agents, runs, runner, scheduler } = lab;
  const choose = (account, template, over = {}) => account.http('POST', 'auto-runs/agents', { template: template.id ?? template, ...over });
  const edit = async (account, template, body) => {
    const { status, body: saved } = await account.http('PATCH', `agent-templates/${template.id}`, body);
    assert.equal(status, 200, JSON.stringify(saved));
    return saved;
  };
  const agentOf = async (account, id) => (await account.overview()).agents.find((item) => item.id === id);
  const values = ({ name, host_id, cli, model, effort }) => [name, host_id, cli, model, effort];
  const pair = async (account, host) => [
    await lab.template(account, host, { name: 'Opus' }), await lab.template(account, host, { name: 'Astra', cli: 'codex', model: 'astra', effort: 'ultra' }),
  ];

  await t.test('choosing: nothing but the template is asked, off and on again is the same agent, and two of them take turns', async () => {
    const account = await lab.account('pick');
    const host = await lab.host(account, 'north');
    host.choices = CHOICES;
    const [opus, astra] = await pair(account, host);
    const offered = (await account.overview()).templates;
    assert.deepEqual(offered.map((item) => [item.name, item.host_name, item.host_online, item.cli, item.model, item.effort, item.problem, item.agent_id]), [
      ['Astra', host.name, true, 'codex', 'astra', 'ultra', null, null], ['Opus', host.name, true, 'claude', 'opus', 'max', null, null],
    ]);

    const first = await choose(account, opus);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.deepEqual(values(first.body), ['Opus', host.id, 'claude', 'opus', 'max']);
    assert.deepEqual([first.body.template_id, first.body.credential_id, first.body.max_concurrent, first.body.enabled, first.body.problem], [opus.id, null, 1, true, null]);
    await account.http('PATCH', `auto-runs/agents/${first.body.id}`, { max_concurrent: 2, enabled: false });
    const again = await choose(account, opus);
    assert.deepEqual([again.body.id, again.body.enabled, again.body.max_concurrent], [first.body.id, true, 2], 'its own settings stay');
    const second = (await choose(account, astra)).body;
    const view = await account.overview();
    assert.deepEqual(view.agents.map((item) => item.id), [first.body.id, second.id], 'in the order they were added');
    assert.deepEqual(view.templates.map((item) => item.agent_id), [second.id, first.body.id]);
    assert.deepEqual((await account.http('GET', 'agent-templates')).body.map((item) => [item.name, item.auto_runs]), [['Astra', true], ['Opus', true]]);

    await account.http('PATCH', 'auto-runs/settings', { max_per_host: 1 });
    const order = [];
    for (let i = 0; i < 4; i += 1) {
      const project = await lab.project(account, `pick-${i}`, [[host, `/pick-${i}`]], { auto_improve: true });
      await lab.sweep(account);
      const { run } = await lab.sent(project, host);
      order.push(run.agent_name);
      assert.deepEqual(host.picked[run.session_id], run.cli === 'codex' ? { model: 'astra', effort: 'ultra' } : { model: 'opus', effort: 'max' });
      await lab.complete(host, project, { commit: false });
    }
    assert.deepEqual(order, ['Opus', 'Astra', 'Opus', 'Astra']);
  });

  await t.test('a changed template: the run that works keeps what it started with, the next one follows; the login stays until the CLI changes', async () => {
    const account = await lab.account('edit');
    const [host, second] = [await lab.host(account, 'east'), await lab.host(account, 'west')];
    for (const item of [host, second]) item.choices = CHOICES;
    const template = await lab.template(account, host, { name: 'Night' });
    const [project, next] = [
      await lab.project(account, 'edit-a', [[host, '/edit-a'], [second, '/edit-a']], { auto_improve: true }), await lab.project(account, 'edit-b', [[host, '/edit-b'], [second, '/edit-b']]),
    ];
    const login = await lab.ds.getRepository('Credential').save({ name: 'spare-login', provider: 'claude_subscription', account_id: account.id, encrypted_data: '' });
    const agent = (await choose(account, template, { credential: 'spare-login' })).body;
    assert.deepEqual([agent.credential_id, agent.credential_name], [login.id, 'spare-login']);
    await lab.sweep(account);
    const sent = await lab.sent(project, host);
    await host.startTurn(sent.run.session_id, sent.prompt.turn_id, { tool: true });

    // 이름과 모델 — 도는 실행의 행과 세션은 그대로다.
    await edit(account, template, { name: 'Night shift', model: 'sonnet', effort: 'high' });
    assert.deepEqual(values(await agentOf(account, agent.id)), ['Night shift', host.id, 'claude', 'sonnet', 'high']);
    assert.equal((await agentOf(account, agent.id)).credential_id, login.id);
    const working = (await account.overview()).projects.find((item) => item.project_id === project.id).running;
    assert.deepEqual([working.agent_name, working.model], ['Night', 'opus']);
    assert.deepEqual(host.picked[sent.run.session_id], { model: 'opus', effort: 'max' });

    // 다른 호스트로 옮긴다. 도는 실행은 원래 호스트에서 한도를 만나 기다리지만, 옮긴 에이전트는 쉬지 않는다.
    await edit(account, template, { host_id: second.id });
    await account.http('PATCH', `auto-runs/agents/${agent.id}`, { max_concurrent: 2 });
    await host.endTurn(sent.run.session_id, sent.prompt.turn_id, { error: 'Usage limit reached. Try again in 3 days.' });
    await until(async () => (await lab.runOf(project.id))?.status === 'waiting', 'the run to wait');
    await runner.settled();
    const moved = await agentOf(account, agent.id);
    assert.deepEqual([moved.host_id, moved.rest, moved.credential_id, moved.active, moved.waiting], [second.id, null, login.id, 1, 1]);
    await lab.projects.update({ id: next.id }, { auto_improve: true });
    await lab.sweep(account);
    const there = await lab.sent(next, second);
    assert.deepEqual([there.run.agent_name, there.run.model, second.picked[there.run.session_id]], ['Night shift', 'sonnet', { model: 'sonnet', effort: 'high' }]);
    // 그 에이전트를 다시 일하게 해도, 예전 호스트에서 기다리는 실행은 그 한도를 계속 기다린다.
    await account.http('POST', `auto-runs/agents/${agent.id}/wake`);
    await runner.settled();
    assert.equal((await lab.runOf(project.id)).status, 'waiting');
    await lab.complete(second, next, { commit: false });

    // CLI 를 바꾼다 — 쉬던 까닭과 로그인은 예전 CLI 의 것이라 없어지고, 기다리던 실행은 때가 되면 원래 CLI 로 잇는다.
    await agents.update({ id: agent.id }, { rest_until: new Date(Date.now() + DAY), rest_code: 'limit', rest_reason: 'limit', start_failures: 2 });
    await edit(account, template, { cli: 'codex', model: 'astra', effort: 'ultra' });
    const switched = await agentOf(account, agent.id);
    assert.deepEqual([switched.cli, switched.rest, switched.credential_id, switched.enabled, switched.max_concurrent], ['codex', null, null, true, 2]);
    assert.equal((await agents.findOneBy({ id: agent.id })).start_failures, 0);
    await runner.sweep(Date.now() + 4 * DAY);
    const resumed = await lab.sent(project, host, 2);
    assert.deepEqual([resumed.run.id, resumed.run.cli, resumed.run.session_id], [sent.run.id, 'claude', sent.run.session_id]);
    await lab.halt(host, resumed);
  });

  await t.test('a template changed while the session of a run is being opened: the run goes on with what it was given', async () => {
    const account = await lab.account('opening');
    const host = await lab.host(account, 'south');
    host.choices = CHOICES;
    const template = await lab.template(account, host, { name: 'Early' });
    const project = await lab.project(account, 'opening', [[host, '/opening']], { auto_improve: true });
    await choose(account, template);
    let release;
    host.on_open = (p, reply) => { release = () => host.opened(p, reply); };
    await lab.sweep(account);
    await until(() => release, 'the request to open');
    await edit(account, template, { model: 'sonnet', effort: 'high' });
    release();
    const sent = await lab.sent(project, host);
    assert.deepEqual([sent.run.model, host.picked[sent.run.session_id]], ['opus', { model: 'opus', effort: 'max' }], 'the record and the session agree');
    await lab.halt(host, sent);
    host.on_open = null;
  });

  await t.test('a deleted template takes its agent along, and the work in progress is finished', async () => {
    const account = await lab.account('gone');
    const other = await lab.account('gone-other');
    const [host, theirs] = [await lab.host(account, 'harbor'), await lab.host(other, 'island')];
    host.choices = CHOICES;
    const [opus, astra] = await pair(account, host);
    const [project, waiting] = [await lab.project(account, 'gone-a', [[host, '/gone-a']], { auto_improve: true }), await lab.project(account, 'gone-b', [[host, '/gone-b']])];
    await choose(account, opus);
    await lab.sweep(account);
    const sent = await lab.sent(project, host);
    await host.startTurn(sent.run.session_id, sent.prompt.turn_id, { tool: true });
    assert.equal((await account.http('DELETE', `auto-runs/agents/${sent.run.agent_id}`)).body.code, 'agent_busy', 'the agent itself is not deleted while it works');
    assert.equal((await account.http('DELETE', `agent-templates/${opus.id}`)).status, 200);
    const view = await account.overview();
    assert.deepEqual([view.agents, view.templates.map((item) => item.name)], [[], ['Astra']]);
    assert.equal(view.projects.find((item) => item.project_id === project.id).running.status, 'running');
    Object.assign(host.repos.find((repo) => repo.project_id === project.id).main, { head: 'b'.repeat(40), last_commit_at: iso(Date.now()), ahead: 1 });
    await lab.report(host, sent.run);
    await host.endTurn(sent.run.session_id, sent.prompt.turn_id, { answer: 'Done.' });
    const ended = await lab.ended(sent.run.id);
    assert.deepEqual([ended.status, ended.outcome, ended.agent_name], ['done', 'committed', 'Opus'], JSON.stringify(ended));
    await lab.projects.update({ id: waiting.id }, { auto_improve: true });
    await lab.sweep(account);
    assert.equal((await lab.skipOf(account, waiting)).code, 'no_agent');

    // 한 사용자가 여러 계정을 볼 수 있다 — 템플릿을 다른 계정의 호스트로 옮기면 이 계정의 에이전트가 아니다.
    const agent = (await choose(account, astra)).body;
    const { AgentTemplatesController } = await import('../dist/modules/agent-manager/agent-templates.controller.js');
    await lab.app.get(AgentTemplatesController).update(astra.id, { host_id: theirs.id }, { accessibleAccountIds: [account.id, other.id] });
    assert.equal(await agents.findOneBy({ id: agent.id }), null);
    assert.deepEqual([(await account.overview()).templates, (await other.overview()).agents, (await other.overview()).templates.map((item) => item.name)], [[], [], ['Astra']]);
  });

  await t.test('templates that cannot work unattended are shown with the reason; turning off always works, and others take over', async () => {
    const account = await lab.account('cannot');
    const host = await lab.host(account, 'hill', { clis: ['claude', 'opencode'] });
    const old = await lab.host(account, 'valley', { connected: false });
    old.old_manager = true;
    await old.connect();
    const away = await lab.host(account, 'moon', { connected: false });
    const make = (name, where, cli) => lab.template(account, where, { name, cli, model: '', effort: '' });
    const asks = await make('asks', host, 'opencode');
    const missing = await make('missing', host, 'codex');
    const outdated = await make('outdated', old, 'claude');
    const offline = await make('offline', away, 'claude');
    const fine = await make('fine', host, 'claude');
    const shown = Object.fromEntries((await account.overview()).templates.map((item) => [item.name, [item.host_online, item.problem]]));
    assert.deepEqual(shown, {
      asks: [true, 'cli_not_unattended'], missing: [true, 'cli_not_on_host'], outdated: [true, 'manager_too_old'], offline: [false, null], fine: [true, null],
    });
    for (const [template, code] of [[asks, 'cli_not_unattended'], [missing, 'cli_not_on_host'], [outdated, 'manager_too_old']]) {
      const refused = await choose(account, template);
      assert.deepEqual([refused.status, refused.body.code], [400, code], JSON.stringify(refused.body));
    }
    assert.equal((await choose(account, offline)).status, 201, 'a host that is only off can be chosen');
    const agent = (await choose(account, fine)).body;
    const project = await lab.project(account, 'cannot', [[host, '/cannot']], { auto_improve: true });

    // 쓰던 템플릿의 CLI 를 맡길 수 없는 것으로 바꿨다 — 까닭이 보이고, 그 에이전트만 있으면 건너뛴다.
    await edit(account, fine, { cli: 'opencode' });
    assert.deepEqual([(await agentOf(account, agent.id)).enabled, (await agentOf(account, agent.id)).problem], [true, 'cli_not_unattended']);
    await lab.sweep(account);
    assert.deepEqual(await lab.skipOf(account, project), { code: 'agent_unusable', agent: 'fine', host: host.name, what: 'cli_not_unattended' });
    assert.equal(host.opens.length, 0);
    const count = await account.http('PATCH', `auto-runs/agents/${agent.id}`, { max_concurrent: 2 });
    assert.deepEqual([count.status, count.body.max_concurrent], [200, 2], 'its own settings can be changed');
    assert.equal((await account.http('PATCH', `auto-runs/agents/${agent.id}`, { enabled: false })).body.enabled, false);
    assert.equal((await account.http('PATCH', `auto-runs/agents/${agent.id}`, { enabled: true })).body.code, 'cli_not_unattended');
    await agents.update({ id: agent.id }, { enabled: true });
    const spare = (await choose(account, await make('spare', host, 'claude'))).body;
    await lab.sweep(account);
    const sent = await lab.sent(project, host);
    assert.equal(sent.run.agent_id, spare.id, 'the other one takes it');
    await lab.halt(host, sent);
  });

  await t.test('by ID or exact name; unknown, ambiguous and foreign templates name the choices', async () => {
    const [account, other] = [await lab.account('names'), await lab.account('names-other')];
    const [host, theirs] = [await lab.host(account, 'lake'), await lab.host(other, 'sea')];
    assert.match((await choose(account, 'Opus')).body.message, /Register one/);
    const [opus] = await pair(account, host);
    const foreign = await lab.template(other, theirs, { name: 'Secret' });
    assert.equal((await choose(account, 'Opus')).body.template_id, opus.id);
    for (const wanted of ['opus', 'Op', foreign.id, 'Secret']) {
      const unknown = await choose(account, wanted);
      assert.deepEqual([unknown.status, unknown.body.code], [404, 'template_not_found'], wanted);
      assert.ok(unknown.body.message.includes(`Opus (${opus.id})`) && !unknown.body.message.includes(theirs.id), unknown.body.message);
    }
    const twin = await lab.template(account, host, { name: 'Opus', effort: 'high' });
    const ambiguous = await choose(account, 'Opus');
    assert.deepEqual([ambiguous.status, ambiguous.body.code], [400, 'template_ambiguous']);
    assert.ok([opus.id, twin.id].every((id) => ambiguous.body.message.includes(id)), ambiguous.body.message);
    assert.equal((await choose(account, twin)).body.effort, 'high', 'two agents may share a name that templates share');
    assert.equal((await account.overview()).agents.length, 2);
  });

  await t.test('what a template sets is changed in the template; an agent can start or stop following one', async () => {
    const account = await lab.account('follow');
    const host = await lab.host(account, 'cliff');
    const [opus, astra] = await pair(account, host);
    const agent = (await choose(account, opus)).body;
    const patch = (body, id = agent.id) => account.http('PATCH', `auto-runs/agents/${id}`, body);
    for (const body of [{ name: 'Mine' }, { cli: 'codex' }, { model: 'sonnet' }, { effort: '' }, { host_id: 'x' }]) {
      const refused = await patch(body);
      assert.deepEqual([refused.status, refused.body.code], [409, 'follows_template'], JSON.stringify(body));
    }
    assert.equal((await patch({ model: 'opus', max_concurrent: 2 })).status, 200, 'the same value is no change');

    // 직접 설정한 에이전트가 템플릿을 따르게 한다. 이미 따르는 에이전트가 있는 템플릿은 줄 수 없다.
    const manual = (await account.http('POST', 'auto-runs/agents', { host_id: host.id, cli: 'claude', model: 'sonnet' })).body;
    assert.deepEqual([manual.template_id, manual.model], [null, 'sonnet']);
    assert.equal((await patch({ template: opus.id }, manual.id)).body.code, 'template_taken');
    const linked = (await patch({ template: astra.id }, manual.id)).body;
    assert.deepEqual([linked.id, linked.template_id, ...values(linked)], [manual.id, astra.id, 'Astra', host.id, 'codex', 'astra', 'ultra']);
    assert.equal((await account.http('POST', 'auto-runs/agents', { name: 'Opus', host_id: host.id, cli: 'claude' })).body.code, 'agent_name_taken');

    // 따르지 않게 한다 — 값은 그대로이고, 템플릿을 고치거나 지워도 그대로다.
    const freed = (await patch({ template: '' })).body;
    assert.deepEqual([freed.template_id, freed.max_concurrent, ...values(freed)], [null, 2, 'Opus', host.id, 'claude', 'opus', 'max']);
    await edit(account, opus, { model: 'sonnet' });
    await account.http('DELETE', `agent-templates/${opus.id}`);
    assert.deepEqual(values(await agentOf(account, agent.id)), ['Opus', host.id, 'claude', 'opus', 'max']);
    assert.equal((await patch({ model: 'sonnet' })).body.model, 'sonnet');
  });

  await t.test('at the same moment: one agent for one template, and never with values the template no longer has', async () => {
    const account = await lab.account('race');
    const host = await lab.host(account, 'ridge');
    const template = await lab.template(account, host, { name: 'Twice' });
    const answers = await Promise.all(Array.from({ length: 5 }, () => choose(account, template)));
    assert.deepEqual([...new Set(answers.map((item) => `${item.status} ${item.body.id}`))].length, 1, JSON.stringify(answers.map((item) => item.body)));
    assert.equal(await agents.countBy({ account_id: account.id }), 1);

    for (const model of ['sonnet', 'opus', 'sonnet']) {
      await agents.delete({ account_id: account.id });
      const [chosen] = await Promise.all([choose(account, template), edit(account, template, { model, effort: 'high' })]);
      assert.equal(chosen.status, 201, JSON.stringify(chosen.body));
      assert.deepEqual(values(await agentOf(account, chosen.body.id)), ['Twice', host.id, 'claude', model, 'high']);
    }
    const [chosen, removed] = await Promise.all([choose(account, template), account.http('DELETE', `agent-templates/${template.id}`)]);
    assert.equal(removed.status, 200);
    assert.ok([201, 404].includes(chosen.status), JSON.stringify(chosen.body));
    assert.equal(await agents.countBy({ account_id: account.id }), 0);
  });

  await t.test('a changed template is looked at with the next check, not only when the hosts are asked again', async () => {
    const account = await lab.account('soon');
    const host = await lab.host(account, 'brook');
    const template = await lab.template(account, host, { name: 'Later', cli: 'opencode', model: '', effort: '' });
    host.clis = ['claude', 'opencode'];
    await host.beat();
    const project = await lab.project(account, 'soon', [[host, '/soon']], { auto_improve: true });
    await agents.save(agents.create({ account_id: account.id, name: 'Later', host_id: host.id, cli: 'opencode', template_id: template.id }));
    await lab.sweep(account);
    await scheduler.sweep(Date.now(), { accounts: [account.id] });
    assert.equal((await lab.skipOf(account, project)).code, 'agent_unusable');
    await edit(account, template, { cli: 'claude' });
    await scheduler.sweep(Date.now(), { accounts: [account.id] });
    await lab.halt(host, await lab.sent(project, host));
  });

  await t.test('agents from before the link: joined only to the one template with the same host, CLI, model and effort', async () => {
    const { AutoAgentTemplates1760000000097 } = await import('../dist/database/migrations/1760000000097-AutoAgentTemplates.js');
    const account = await lab.account('before');
    const [host, second] = [await lab.host(account, 'grove'), await lab.host(account, 'field')];
    const [opus, astra] = await pair(account, host);
    await lab.template(account, second, { name: 'Opus elsewhere' });
    await lab.template(account, second, { name: 'Twin 1', cli: 'codex', model: 'astra', effort: 'high' });
    await lab.template(account, second, { name: 'Twin 2', cli: 'codex', model: 'astra', effort: 'high' });
    const plain = await lab.template(account, second, { name: 'Plain', model: null, effort: null });
    await lab.template(account, second, { name: 'Shared', cli: 'codex', model: 'astra', effort: 'ultra' });
    const old = (name, where, over) => lab.agent(account, where, { name, cli: 'claude', model: 'opus', effort: 'max', max_concurrent: 2, ...over });
    const expected = new Map([
      [await old('same', host), opus],
      [await old('same too', host, { cli: 'codex', model: 'astra', effort: 'ultra', enabled: false }), astra],
      [await old('other effort', host, { effort: 'high' }), null],
      [await old('two templates', second, { cli: 'codex', model: 'astra', effort: 'high' }), null],
      [await old('nothing set', second, { model: '', effort: '' }), plain],
      [await old('first of two agents', second, { cli: 'codex', model: 'astra', effort: 'ultra' }), null],
      [await old('second of two agents', second, { cli: 'codex', model: 'astra', effort: 'ultra' }), null],
    ]);
    const before = await agents.findBy({ account_id: account.id });
    const migrate = async () => {
      const qr = lab.ds.createQueryRunner();
      try { await new AutoAgentTemplates1760000000097().up(qr); } finally { await qr.release(); }
    };
    await migrate();
    for (const [agent, template] of expected) {
      const now = await agents.findOneBy({ id: agent.id });
      assert.deepEqual([now.template_id, now.name], [template?.id ?? null, template?.name ?? agent.name], agent.name);
      const { template_id: _t, name: _n, updated_at: _u, ...kept } = now;
      const { template_id: _t2, name: _n2, updated_at: _u2, ...was } = before.find((item) => item.id === agent.id);
      assert.deepEqual(kept, was, 'nothing else changes');
    }
    // 다시 돌아도 그대로다 — 이미 따르는 템플릿을 값이 같은 다른 에이전트에 주지 않는다.
    await old('added later', host);
    const links = async () => (await agents.find({ where: { account_id: account.id }, order: { id: 'ASC' } })).map((item) => [item.name, item.template_id]);
    const settled = await links();
    await migrate();
    assert.deepEqual(await links(), settled);
    assert.equal(settled.filter(([, template]) => template).length, 3);
  });

  assert.deepEqual(lab.errors, []);
  assert.equal(await runs.countBy({ status: 'running' }), 0);
});
