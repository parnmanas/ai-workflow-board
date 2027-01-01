// 여러 에이전트가 번갈아 맡는 자동 실행과 호스트의 자리 — docs/auto-runs.md "차례" · "한 호스트에서 동시에 돌 수".
//
// 고정하는 것:
//   1. 한 호스트에서 하나씩 돌게 하면 두 에이전트가 번갈아 맡고, 같은 프로젝트도 다음번에는 다른 에이전트가 맡는다. 차례인 쪽이 꺼져
//      있으면 다른 쪽이 바로 맡는다. 기다리는 프로젝트에는 까닭이 보인다.
//   2. 같은 순간에 두 서버가 점검하고 사람이 "지금 실행" 을 눌러도, 서버가 다시 떠도 호스트의 수를 넘지 않는다. 정하기 전에 시작한
//      실행도 센다. 다른 호스트와 다른 계정은 따로 센다.
//   3. 사용 한도를 며칠 기다리는 실행은 호스트의 자리를 비워 다른 에이전트가 계속 돈다. 풀리면 새 실행보다 먼저 잇는다.
//   4. 곧 이을 실행은 자리를 쥐고 있고, 때가 됐는데 잇지 못하면 비운다.
//
// 실행: node --test test/auto-runs-turns.test.mjs (dist 필요)

import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY, HOUR, MINUTE, openLab, until } from './helpers/auto-run-lab.mjs';

test('auto runs: agents take turns and share the places of a host', async (t) => {
  const lab = await openLab(t);
  const { runs, agents, scheduler, runner } = lab;
  const limit = async (account, max) => {
    const saved = await account.http('PATCH', 'auto-runs/settings', { max_per_host: max });
    assert.deepEqual([saved.status, saved.body.settings?.max_per_host], [200, max], JSON.stringify(saved.body));
  };
  const working = async (account) => (await runs.findBy({ account_id: account.id })).filter((run) => run.project_lock);
  const places = async (account) => (await working(account)).map((run) => run.host_lock).filter(Boolean).sort();
  /** 켜진 프로젝트 `count` 개 — 앞의 것일수록 커밋이 오래돼 먼저 뽑힌다. */
  const line = async (account, name, count, hosts) => {
    const projects = [];
    for (let i = 0; i < count; i += 1) {
      const project = await lab.project(account, `${name}-${i}`, hosts.map((host) => [host, `/${name}-${i}`]), { auto_improve: true });
      lab.remotes.set(project.repo_url, { at: Date.now() - (60 - i) * DAY, sha: String(i).repeat(40) });
      projects.push(project);
    }
    return projects;
  };
  /** 도는 것이 그 프로젝트 하나뿐인 것을 보고, 커밋 없이 끝낸다 → 맡은 에이전트의 이름. */
  const only = async (account, project, host) => {
    await lab.sweep(account);
    const { run } = await lab.sent(project, host);
    assert.deepEqual((await working(account)).map((item) => item.id), [run.id], 'one at a time');
    await lab.complete(host, project, { commit: false });
    return run.agent_name;
  };
  /** 지금까지 끝난 실행을 나흘 전으로 옮긴다 — 차례는 그대로다. */
  const daysPass = async (account, hosts) => {
    const ended = (await runs.find({ where: { account_id: account.id }, order: { started_at: 'ASC' } })).filter((run) => run.finished_at);
    for (const [i, run] of ended.entries()) {
      const at = new Date(Date.now() - 4 * DAY + i * MINUTE);
      await runs.update({ id: run.id }, { created_at: at, started_at: at, finished_at: new Date(at.getTime() + 30_000) });
    }
    for (const host of hosts) for (const repo of host.repos) repo.last_session = null;
  };

  await t.test('one at a time on one host: two agents alternate, each project gets the other one next time, and the others say what they wait for', async () => {
    const account = await lab.account('turns');
    const host = await lab.host(account, 'sigma');
    const projects = await line(account, 'turn', 4, [host]);
    const claude = await lab.agent(account, host, { name: 'Opus' });
    const codex = await lab.agent(account, host, { name: 'Astra', cli: 'codex' });
    await limit(account, 1);

    await lab.sweep(account);
    const first = await lab.sent(projects[0], host);
    assert.deepEqual([first.run.agent_id, first.run.cli, first.run.model, first.run.host_lock], [claude.id, 'claude', '', `${host.id}#0`]);
    const waiting = await lab.skipOf(account, projects[1]);
    assert.deepEqual(waiting, { code: 'host_full', host: host.name, count: 1 });
    await scheduler.sweep(Date.now(), { accounts: [account.id] });
    assert.equal(host.opens.length, 1, 'the free agent on the same host waits too');
    await lab.complete(host, projects[0], { commit: false });
    assert.deepEqual(await places(account), []);
    const order = ['Opus'];
    for (const project of projects.slice(1)) order.push(await only(account, project, host));
    assert.deepEqual(order, ['Opus', 'Astra', 'Opus', 'Astra']);

    // 최소 기간이 지나 두 번째로 돈다 — 같은 프로젝트를 이번에는 다른 에이전트가 본다.
    await daysPass(account, [host]);
    const again = [];
    for (const project of projects) again.push(await only(account, project, host));
    assert.deepEqual(again, ['Astra', 'Opus', 'Astra', 'Opus']);

    // 처음 도는 프로젝트는 마지막으로 시작한 지 오래된 쪽 — 방금은 Opus 가 했다.
    const [fresh] = await line(account, 'fresh', 1, [host]);
    assert.equal(await only(account, fresh, host), 'Astra');

    // 차례인 쪽이 꺼져 있다 — 지난번에 한 쪽이라도 바로 맡는다.
    await daysPass(account, [host]);
    await account.http('PATCH', `auto-runs/agents/${claude.id}`, { enabled: false });
    assert.equal(await only(account, projects[0], host), 'Astra');
    assert.equal((await runs.findBy({ agent_id: codex.id })).length, 6);
  });

  await t.test('never above the limit: two servers and "run now" at the same moment, a restart, runs from before the limit, a changed limit', async () => {
    const account = await lab.account('crowd');
    const host = await lab.host(account, 'tau');
    const projects = await line(account, 'crowd', 6, [host]);
    const claude = await lab.agent(account, host, { name: 'Opus', max_concurrent: 3 });
    const codex = await lab.agent(account, host, { name: 'Astra', cli: 'codex', max_concurrent: 3 });
    const other = lab.secondServer();
    const both = async () => {
      await Promise.all([scheduler, other.scheduler].map((server) => server.sweep(Date.now(), { accounts: [account.id], force: true })));
      await Promise.all([runner.settled(), other.runner.settled()]);
    };
    const halt = async (run) => {
      const sent = await until(() => host.prompts.find((item) => item.turn_id === run.turn_id), 'the prompt of the run');
      await lab.halt(host, { run, prompt: sent });
    };

    await limit(account, 1);
    await Promise.all([both(), scheduler.runNow(account.id, projects[4].id), other.scheduler.runNow(account.id, projects[5].id)]);
    await both();
    assert.deepEqual(await places(account), [`${host.id}#0`]);
    assert.equal((await working(account)).length, 1);
    assert.equal(host.opens.length, 1, 'no session was opened for a lost place');
    const refused = await account.http('POST', `auto-runs/projects/${projects[3].id}/run`);
    assert.equal(refused.body.skip?.code, 'host_full', '"run now" says why it did not start');

    // 늘리면 그만큼 더 돌고, 줄이면 도는 것은 두고 그 아래로 내려갈 때까지 시작하지 않는다. 다시 뜬 서버도 같은 것을 본다.
    await limit(account, 2);
    await both();
    assert.deepEqual(await places(account), [`${host.id}#0`, `${host.id}#1`]);
    await limit(account, 1);
    const reborn = lab.secondServer();
    await reborn.scheduler.sweep(Date.now(), { accounts: [account.id], force: true });
    await halt((await working(account)).find((run) => run.host_lock.endsWith('#0')));
    await both();
    assert.deepEqual(await places(account), [`${host.id}#1`]);
    await halt((await working(account))[0]);

    // 한도 없이 셋이 도는 동안 둘로 정했다 — 번호가 없는 실행도 센다.
    await limit(account, null);
    await lab.sweep(account);
    await until(async () => (await working(account)).filter((run) => run.status === 'running').length >= 3, 'the runs without a limit');
    await runner.settled();
    const before = await working(account);
    assert.deepEqual([before.length, before.filter((run) => run.host_lock).length], [4, 0], 'every project that has not run yet');
    await limit(account, 2);
    await halt(before[0]);
    const late = await lab.project(account, 'crowd-late', [[host, '/crowd-late']], { auto_improve: true });
    await halt(before[1]);
    await both();
    assert.equal((await working(account)).length, 2);
    assert.equal((await lab.skipOf(account, late)).code, 'host_full');
    await halt(before[2]);
    await both();
    assert.deepEqual([await places(account), (await working(account)).length], [[`${host.id}#0`], 2]);
    for (const run of await working(account)) await halt(run);
    assert.equal(new Set(host.opens.map((item) => item.cwd)).size, host.opens.length, 'nothing was started twice');

    // 프로젝트도 에이전트도 다른 두 실행이 같은 순간에 시작하려 한다 — 겹치는 것은 호스트의 자리뿐이다.
    await limit(account, 1);
    await runs.update({ project_id: projects[0].id }, { agent_id: codex.id, cli: 'codex' });
    await runs.update({ project_id: projects[1].id }, { agent_id: claude.id, cli: 'claude' });
    const pair = await Promise.all([scheduler.runNow(account.id, projects[0].id), other.scheduler.runNow(account.id, projects[1].id)]);
    await Promise.all([runner.settled(), other.runner.settled()]);
    assert.deepEqual([(await working(account)).length, await places(account)], [1, [`${host.id}#0`]]);
    assert.deepEqual(pair.map((answer) => answer.skip?.code ?? 'started').sort(), ['host_full', 'started'], JSON.stringify(pair));
    await halt((await working(account))[0]);
    for (const server of [other, reborn]) server.stop();
  });

  await t.test('other hosts and other accounts have places of their own', async () => {
    const account = await lab.account('wide');
    const [host, second] = [await lab.host(account, 'upsilon'), await lab.host(account, 'phi')];
    const projects = await line(account, 'wide', 3, [host, second]);
    await lab.agent(account, host, { max_concurrent: 2 });
    await lab.agent(account, second, { max_concurrent: 2 });
    await limit(account, 1);
    const stranger = await lab.account('wide-other');
    const theirs = await lab.host(stranger, 'chi');
    const free = await line(stranger, 'free', 2, [theirs]);
    await lab.agent(stranger, theirs, { max_concurrent: 2 });
    await Promise.all([lab.sweep(account), lab.sweep(stranger)]);
    await lab.sweep(stranger);
    assert.deepEqual(await places(account), [`${host.id}#0`, `${second.id}#0`].sort());
    assert.equal((await lab.skipOf(account, projects[2])).code, 'host_full');
    assert.deepEqual([(await working(stranger)).length, await places(stranger)], [2, []], 'an account without a limit works as before');
    for (const [project, place] of [[projects[0], null], [projects[1], null], [free[0], theirs], [free[1], theirs]]) {
      const run = await lab.runOf(project.id);
      const at = place ?? (run.manager_id === host.id ? host : second);
      await lab.halt(at, await lab.sent(project, at));
    }
  });

  await t.test('waiting for a usage limit for days: the other agent goes on at once, and the waiting run goes on before anything new', async () => {
    const account = await lab.account('patience');
    const host = await lab.host(account, 'psi');
    const [held, next, third, last] = await line(account, 'patient', 4, [host]);
    const claude = await lab.agent(account, host, { name: 'Opus' });
    await lab.agent(account, host, { name: 'Astra', cli: 'codex' });
    await limit(account, 1);
    await lab.sweep(account);
    const first = await lab.sent(held, host);
    await host.startTurn(first.run.session_id, first.prompt.turn_id, { tool: true });
    await host.endTurn(first.run.session_id, first.prompt.turn_id, { error: 'Usage limit reached. Try again in 3 days.' });
    await until(async () => (await lab.runOf(held.id))?.status === 'waiting', 'the run to wait');
    await runner.settled();
    const row = await lab.runOf(held.id);
    assert.deepEqual([row.slot_lock, row.host_lock], [`${claude.id}#0`, null], 'its agent and its folder stay taken, the host does not');
    assert.ok(host.closes.some((item) => item.session_id === row.session_id), 'nothing of it is left on the host');

    // 비운 자리는 다음 점검이 바로 본다 — 모든 호스트에 다시 묻는 간격을 기다리지 않는다.
    await scheduler.sweep(Date.now(), { accounts: [account.id] });
    const second = await lab.sent(next, host);
    assert.equal(second.run.agent_name, 'Astra');
    assert.deepEqual((await account.overview()).projects.find((item) => item.project_id === held.id).running.waits_for_host, false, 'it waits for its limit');

    // 한도가 풀렸는데 다른 실행이 돈다 — 기다리고, 까닭을 보인다.
    assert.equal((await account.http('POST', `auto-runs/agents/${claude.id}/wake`)).status, 200);
    await runner.sweep(Date.now() + 1_000);
    await runner.settled();
    assert.equal((await lab.runOf(held.id)).status, 'waiting');
    const view = await account.overview();
    const shown = view.projects.find((item) => item.project_id === held.id);
    assert.deepEqual([shown.skip, shown.running.waits_for_host], [{ code: 'run_waiting', host: host.name }, true]);
    assert.deepEqual(Object.fromEntries(view.agents.map((item) => [item.name, [item.active, item.waiting]])), { Opus: [1, 1], Astra: [1, 0] }, 'only one of them works');
    assert.equal(host.prompts.length, 2);

    await lab.complete(host, next, { commit: false });
    await lab.sweep(account, Date.now() + 1_000);
    const resumed = await lab.sent(held, host, 2);
    assert.match(resumed.prompt.text, /사용 한도/);
    assert.deepEqual([resumed.run.host_lock, (await working(account)).length], [`${host.id}#0`, 1], 'before the projects that wait for their first run');
    assert.equal((await lab.skipOf(account, third)).code, 'host_full');
    await host.startTurn(resumed.run.session_id, resumed.prompt.turn_id, { tool: true });
    await lab.report(host, resumed.run, { result: 'no_change', summary: 'Nothing left to do.' });
    await host.endTurn(resumed.run.session_id, resumed.prompt.turn_id);
    await lab.ended(resumed.run.id);

    // 같은 순간에 한 서버는 기다리던 실행을 잇고 다른 서버는 새 실행을 시작하려 한다 — 하나만 자리를 잡는다.
    await lab.sweep(account);
    const again = await lab.sent(third, host);
    await host.startTurn(again.run.session_id, again.prompt.turn_id, { tool: true });
    await host.endTurn(again.run.session_id, again.prompt.turn_id, { error: 'Usage limit reached. Try again in 3 days.' });
    await until(async () => (await lab.runOf(third.id))?.status === 'waiting', 'the second run to wait');
    await runner.settled();
    await agents.update({ id: again.run.agent_id }, { rest_until: null });
    await runs.update({ id: again.run.id }, { resume_at: new Date(Date.now() - MINUTE) });
    const other = lab.secondServer();
    await Promise.all([runner.sweep(), other.runner.sweep(), other.scheduler.runNow(account.id, last.id), scheduler.runNow(account.id, last.id)]);
    await Promise.all([runner.settled(), other.runner.settled()]);
    const active = (await working(account)).filter((run) => run.status !== 'waiting');
    assert.deepEqual([active.length, active[0].host_lock], [1, `${host.id}#0`], JSON.stringify(active.map((run) => [run.project_name, run.status, run.host_lock])));
    for (const run of await working(account)) {
      if (run.status === 'waiting') await runner.stop(run.id);
      else await lab.halt(host, { run, prompt: await until(() => host.prompts.find((item) => item.turn_id === run.turn_id), 'its prompt') });
    }
    other.stop();
  });

  await t.test('a short wait keeps the place; a run that is due but cannot go on gives it back', async () => {
    const account = await lab.account('moments');
    const host = await lab.host(account, 'omega');
    const [held, next] = await line(account, 'moment', 2, [host]);
    await lab.agent(account, host, { name: 'Opus' });
    await lab.agent(account, host, { name: 'Astra', cli: 'codex' });
    await limit(account, 1);
    await lab.sweep(account);
    const first = await lab.sent(held, host);
    const session = first.run.session_id;
    await host.startTurn(session, first.prompt.turn_id, { tool: true });
    await host.endTurn(session, first.prompt.turn_id, { error: 'API Error: 529 overloaded' });
    await until(async () => (await lab.runOf(held.id))?.status === 'waiting', 'the run to wait');
    await runner.settled();
    const row = await lab.runOf(held.id);
    assert.deepEqual([row.error_code, row.host_lock], ['error', `${host.id}#0`], 'two minutes: another run would take hours');
    await lab.sweep(account);
    assert.deepEqual([(await lab.skipOf(account, next)).code, host.closes.length], ['host_full', 0]);

    // 때가 됐는데 사람이 그 세션을 쓰고 있다.
    await host.startTurn(session, 'turn-of-a-person');
    await runner.sweep(Date.now() + 3 * MINUTE);
    assert.deepEqual([(await lab.runOf(held.id)).status, await places(account)], ['waiting', []]);
    await scheduler.sweep(Date.now(), { accounts: [account.id] });
    await lab.sent(next, host);
    await host.endTurn(session, 'turn-of-a-person');
    await runner.sweep(Date.now() + 4 * MINUTE);
    assert.equal((await lab.runOf(held.id)).status, 'waiting', 'now the other one works');
    await lab.complete(host, next, { commit: false });

    // 자리는 났는데 글이 나가지 않는다 — 다시 기다리는 동안 자리를 쥐고 있지 않는다.
    const { promptOnBehalf } = lab.sessions;
    lab.sessions.promptOnBehalf = () => Promise.reject(Object.assign(new Error('The session is in use.'), { code: 'session_busy' }));
    await runner.sweep(Date.now() + 5 * MINUTE);
    lab.sessions.promptOnBehalf = promptOnBehalf;
    const kept = await lab.runOf(held.id);
    assert.deepEqual([kept.status, kept.error_code, kept.host_lock, kept.resumes], ['waiting', 'interrupted', null, 0]);
    await runner.sweep(Date.now() + 11 * MINUTE);
    const resumed = await lab.sent(held, host, 2);
    assert.deepEqual([resumed.run.host_lock, resumed.run.session_id], [`${host.id}#0`, session]);

    // 전체를 멈추면 기다리던 실행도 잇지 않는다 — 다시 시작하면 잇는다.
    await host.startTurn(session, resumed.prompt.turn_id, { tool: true });
    await host.endTurn(session, resumed.prompt.turn_id, { error: 'API Error: 529 overloaded' });
    await until(async () => (await lab.runOf(held.id))?.status === 'waiting', 'the run to wait again');
    await runner.settled();
    await account.http('PATCH', 'auto-runs/settings', { paused: true });
    await runner.sweep(Date.now() + HOUR);
    assert.deepEqual([(await lab.runOf(held.id)).status, await places(account)], ['waiting', []]);
    await account.http('PATCH', 'auto-runs/settings', { paused: false });
    await host.beat();
    await runner.sweep(Date.now() + HOUR);
    await lab.halt(host, await lab.sent(held, host, 3));
  });

  await t.test('the setting: a whole number from 1, or nothing for no limit', async () => {
    const account = await lab.account('numbers');
    for (const wrong of [0, -1, 1.5, 33, 'many', '', true]) {
      const answer = await account.http('PATCH', 'auto-runs/settings', { max_per_host: wrong });
      assert.deepEqual([answer.status, answer.body.code], [400, 'invalid_value'], JSON.stringify(wrong));
    }
    await limit(account, 32);
    await limit(account, null);
    assert.equal((await account.overview()).settings.max_per_host, null);
  });

  assert.deepEqual(lab.errors, []);
});
