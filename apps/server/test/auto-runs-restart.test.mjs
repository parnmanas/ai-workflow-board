// 자동 실행의 중복과 재시작 — docs/auto-runs.md "두 번 시작하지 않기".
//
// 고정하는 것:
//   1. 같은 순간에 두 서버가 점검하고 사람이 "지금 실행" 을 눌러도 에이전트의 자리 수를 넘지 않고, 같은 프로젝트를 두 번 시작하지
//      않는다. 자리를 잡지 못한 쪽은 세션을 열지 않는다.
//   2. 다시 뜬 서버는 돌던 실행을 이어서 살핀다. 턴이 사라졌으면 같은 세션에서 잇고, 결과를 남긴 뒤였으면 마무리만 한다.
//   3. 앞 서버가 세션을 여는 중이던 실행은 겹침이 끝난 뒤 거두고 다시 고른다 — 글은 한 번만 나간다.
//
// 실행: node --test test/auto-runs-restart.test.mjs (dist 필요)

import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY, MINUTE, iso, openLab, until } from './helpers/auto-run-lab.mjs';

test('auto runs: never twice, never over the limit, nothing lost on a restart', async (t) => {
  const lab = await openLab(t);
  const { runs, agents, scheduler, runner } = lab;

  await t.test('the same moment: two servers sweeping together never pass the limit or start a project twice', async () => {
    const account = await lab.account('race');
    const host = await lab.host(account, 'delta');
    const projects = [];
    for (let i = 0; i < 5; i += 1) projects.push(await lab.project(account, `race-${i}`, [[host, `/race-${i}`]], { auto_improve: true }));
    const agent = await lab.agent(account, host, { max_concurrent: 2 });
    const other = lab.secondServer();
    const both = () => Promise.all([scheduler, other.scheduler].map((server) => server.sweep(Date.now(), { accounts: [account.id], force: true })));
    await Promise.all([both(), scheduler.runNow(account.id, projects[3].id), other.scheduler.runNow(account.id, projects[3].id)]);
    await both();
    await Promise.all([runner.settled(), other.runner.settled()]);
    const active = (await runs.findBy({ account_id: account.id })).filter((run) => run.project_lock);
    assert.equal(active.length, 2, JSON.stringify(active.map((run) => [run.project_name, run.status, run.slot_lock])));
    assert.deepEqual(active.map((run) => run.slot_lock).sort(), [`${agent.id}#0`, `${agent.id}#1`]);
    assert.equal(new Set(active.map((run) => run.project_id)).size, 2);
    await until(() => host.prompts.length === 2, 'both prompts');
    assert.equal(host.opens.length, 2, 'no session was opened for a lost claim');
    assert.equal(host.prompts.length, 2);
    // 줄인 개수는 도는 것을 끊지 않는다 — 끝날 때까지 새것을 시작하지 않을 뿐이다.
    await agents.update({ id: agent.id }, { max_concurrent: 1 });
    await runner.stop(active[0].id);
    const prompt = host.prompts.find((item) => item.session_id === active[0].session_id || item.turn_id === active[0].turn_id);
    await host.endTurn(prompt.session_id, prompt.turn_id, { cancelled: true });
    await lab.ended(active[0].id);
    await both();
    assert.equal(await runs.createQueryBuilder('r').where('r.account_id = :id AND r.project_lock IS NOT NULL', { id: account.id }).getCount(), 1);
    await runner.stop(active[1].id);
    const rest = host.prompts.find((item) => item.turn_id === active[1].turn_id);
    await host.endTurn(rest.session_id, rest.turn_id, { cancelled: true });
    await lab.ended(active[1].id);
  });

  await t.test('the server restarts: a running run is followed to its end, a lost turn goes on in the same session, an opening one is taken back', async () => {
    const account = await lab.account('restart');
    const host = await lab.host(account, 'epsilon');
    const project = await lab.project(account, 'reborn', [[host, '/reborn']], { auto_improve: true });
    const next = await lab.project(account, 'queued', [[host, '/queued']], { auto_improve: true });
    await lab.agent(account, host, { max_concurrent: 1 });
    lab.remotes.set(project.repo_url, { at: Date.now() - 30 * DAY, sha: '2'.repeat(40) });
    await lab.sweep(account);
    const { run, prompt } = await lab.sent(project, host);
    await host.startTurn(run.session_id, prompt.turn_id, { tool: true });

    // 서버가 다시 뜬다 — 메모리의 라이브 상태는 비고, 매니저의 하트비트만 남는다.
    runner.onModuleDestroy();
    lab.sessions.live.clear();
    const reborn = lab.secondServer();
    const force = { accounts: [account.id], force: true };
    await host.beat();
    await reborn.runner.sweep(Date.now());
    await reborn.scheduler.sweep(Date.now(), force);
    assert.deepEqual([host.opens.length, host.prompts.length], [1, 1], 'the run is neither started again nor joined by another');
    assert.equal((await runs.findOneBy({ id: run.id })).status, 'running');

    // 매니저도 다시 떠서 턴이 사라졌다 — 두 번 확인한 뒤 같은 세션에서 잇는다.
    host.live.clear();
    await host.beat();
    lab.sessions.live.clear();
    const later = Date.now() + 5 * MINUTE;
    await reborn.runner.sweep(later);
    assert.equal(host.prompts.length, 1, 'one look is not enough to give a turn up');
    await reborn.runner.sweep(later + 30_000);
    await until(() => host.prompts.length === 2, 'the run to go on');
    await reborn.runner.settled();
    const resumed = await runs.findOneBy({ id: run.id });
    assert.deepEqual([resumed.status, resumed.session_id, resumed.resumes, resumed.turn_id], ['running', run.session_id, 1, host.prompts[1].turn_id]);
    assert.equal(host.opens.length, 1, 'no second session');
    assert.match(host.prompts[1].text, /이어서 하세요/);
    assert.ok(host.prompts[1].text.includes(run.id));

    // 결과를 남긴 뒤 끝난 소식을 놓쳤다 — 다시 시키지 않고 마무리한다.
    await host.startTurn(run.session_id, resumed.turn_id, { tool: true });
    Object.assign(host.repos[0].main, { head: 'c'.repeat(40), last_commit_at: iso(Date.now()) });
    await lab.report(host, run);
    host.live.clear();
    await host.beat();
    lab.sessions.live.clear();
    await reborn.runner.sweep(later + 10 * MINUTE);
    await reborn.runner.sweep(later + 11 * MINUTE);
    await reborn.runner.settled();
    const done = await runs.findOneBy({ id: run.id });
    assert.deepEqual([done.status, done.outcome, host.prompts.length], ['done', 'committed', 2]);

    // 세션을 여는 중에 서버가 다시 떴다 — 글은 나가지 않았으므로 거두고 다시 고른다. 그 사이에도 자리는 하나뿐이다.
    await runs.insert({ account_id: account.id, project_id: next.id, project_name: next.name, agent_id: run.agent_id, manager_id: host.id, cli: 'claude', cwd: '/queued', kind: 'improve',
      status: 'starting', summary: '', project_lock: next.id, slot_lock: `${run.agent_id}#0`, boot_id: 'the-server-before' });
    await reborn.scheduler.sweep(Date.now(), force);
    await reborn.runner.sweep(Date.now());
    assert.deepEqual([host.opens.length, await runs.countBy({ project_id: next.id })], [1, 1], 'the server before may still be opening it');
    await reborn.runner.sweep(Date.now() + 3 * MINUTE);
    assert.equal(await runs.countBy({ project_id: next.id }), 0);
    await reborn.scheduler.sweep(Date.now(), force);
    const started = await lab.sent(next, host);
    assert.equal(started.run.boot_id, reborn.runner.bootId);
    assert.equal(host.opens.length, 2);
    await host.startTurn(started.run.session_id, started.prompt.turn_id, { tool: true });
    Object.assign(host.repos[1].main, { head: 'd'.repeat(40), last_commit_at: iso(Date.now()) });
    await lab.report(host, started.run);
    await host.endTurn(started.run.session_id, started.prompt.turn_id);
    await until(async () => (await runs.findOneBy({ id: started.run.id })).finished_at, 'the end');
  });

  assert.deepEqual(lab.errors, []);
});
