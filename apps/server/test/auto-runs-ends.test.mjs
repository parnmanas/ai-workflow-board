// 자동 실행이 끝나는 여러 길 — docs/auto-runs.md "실행이 도는 길" · "사용 한도".
//
// 고정하는 것:
//   1. 사용 한도에 걸린 에이전트는 풀릴 때까지 쉬고 까닭이 보인다. 아무것도 하지 못한 실행은 돌려주어 다른 에이전트가 맡고, 일을 시작한
//      실행은 자리를 쥔 채 기다렸다가 같은 세션에서 잇는다.
//   2. 하나만 멈추기 · 모두 멈추기. 로그인 문제는 바로 알리고, 답할 사람이 없는 요청은 거절한다.
//   3. 결과를 남기지 않았거나 변경을 남긴 채 끝나면 다시 시킨다. 이어진 실패와 사용자가 정할 것은 바로 알린다.
//   4. 커밋했다는 말은 폴더와 견준다.
//   5. 계정의 로그인을 받지 못한 세션은 시작하지 않은 것으로 거두고 다시 시도한다.
//
// 실행: node --test test/auto-runs-ends.test.mjs (dist 필요)

import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY, HOUR, MINUTE, openLab, until } from './helpers/auto-run-lab.mjs';

test('auto runs: usage limits, stopping and the end of a run', async (t) => {
  const lab = await openLab(t);
  const { runs, runner } = lab;

  await t.test('a usage limit: the agent rests with the reason; an untouched run is given back, a working one goes on in its session', async () => {
    const account = await lab.account('limits');
    const [host, spare] = [await lab.host(account, 'iota'), await lab.host(account, 'kappa')];
    const project = await lab.project(account, 'limited', [[host, '/limited'], [spare, '/limited']], { auto_improve: true });
    const waiting = await lab.project(account, 'in-line', [[host, '/in-line']], { auto_improve: true });
    lab.remotes.set(project.repo_url, { at: Date.now() - 30 * DAY, sha: '3'.repeat(40) });
    const agent = await lab.agent(account, host);
    await lab.sweep(account);
    const first = await lab.sent(project, host);
    await host.startTurn(first.run.session_id, first.prompt.turn_id);
    await host.endTurn(first.run.session_id, first.prompt.turn_id, { answer: "You've hit your session limit · resets in 3 hours" });
    await until(async () => !(await lab.runOf(project.id)), 'the untouched run to be given back');
    assert.equal(await runs.countBy({ project_id: project.id }), 0, 'nothing was done in the folder, so it is not a run');
    await lab.sweep(account);
    const skip = await lab.skipOf(account, project);
    assert.deepEqual([skip.code, skip.agent, skip.what], ['agent_resting', agent.name, 'limit']);
    const rest = (await account.overview()).agents[0].rest;
    assert.match(rest.reason, /session limit/);
    assert.ok(Math.abs(Date.parse(rest.until) - (Date.now() + 3 * HOUR + 2 * MINUTE)) < MINUTE, rest.until);
    assert.equal(host.opens.length, 1);

    // 다른 호스트의 에이전트가 그 프로젝트를 맡는다.
    const relief = await lab.agent(account, spare);
    await lab.sweep(account);
    const second = await lab.sent(project, spare);
    assert.equal(second.run.agent_id, relief.id);
    await spare.startTurn(second.run.session_id, second.prompt.turn_id, { tool: true });
    await spare.endTurn(second.run.session_id, second.prompt.turn_id, { error: 'Internal error: Usage limit reached. Try again in 2 hours.\nACP code: -32603' });
    await until(async () => (await lab.runOf(project.id))?.status === 'waiting', 'the working run to wait');
    await runner.settled();
    const held = await lab.runOf(project.id);
    assert.deepEqual([held.error_code, held.error, held.slot_lock], ['limit', 'Usage limit reached. Try again in 2 hours.', `${relief.id}#0`], 'it keeps its place: its changes are in the folder');
    await until(() => spare.closes.length === 1, 'the idle process to be closed');
    await lab.sweep(account);
    assert.equal((await lab.skipOf(account, project)).code, 'run_waiting');
    await runner.sweep(Date.now() + HOUR);
    assert.equal(spare.prompts.length, 1);
    await runner.sweep(Date.now() + 2 * HOUR + 3 * MINUTE);
    await until(() => spare.prompts.length === 2, 'the run to go on');
    await runner.settled();
    assert.equal(spare.prompts[1].session_id, second.run.session_id);
    assert.match(spare.prompts[1].text, /사용 한도/);
    assert.equal(spare.opens.length, 1);

    // 사람이 "지금 다시" 를 누르면 쉬던 에이전트가 바로 일한다.
    assert.equal((await account.http('POST', `auto-runs/agents/${agent.id}/wake`)).body.rest, null);
    await lab.sweep(account);
    const third = await lab.sent(waiting, host);
    await lab.halt(host, third);
    await lab.halt(spare, { run: second.run, prompt: spare.prompts[1] });
  });

  await t.test('stopping: one run or all of them; a login problem is told at once; a request nobody can answer is declined', async () => {
    const account = await lab.account('stops');
    const host = await lab.host(account, 'lambda');
    const a = await lab.project(account, 'stop-a', [[host, '/stop-a']], { auto_improve: true });
    const b = await lab.project(account, 'stop-b', [[host, '/stop-b']], { auto_improve: true });
    const agent = await lab.agent(account, host, { max_concurrent: 2 });
    await lab.sweep(account);
    const [one, two] = [await lab.sent(a, host), await lab.sent(b, host)];
    for (const item of [one, two]) await host.startTurn(item.run.session_id, item.prompt.turn_id, { tool: true });

    await host.relay(one.run.session_id, [{ type: 'permission_request', turn_id: one.prompt.turn_id, payload: { request_id: 'ask-1', title: 'rm -rf', options: [{ option_id: 'yes', name: 'Allow', kind: 'allow_once' }, { option_id: 'no', name: 'Reject', kind: 'reject_once' }] } }], { status: 'awaiting_permission', reason: 'permission_request' });
    await until(() => host.permissions.length === 1, 'the request to be declined');
    assert.equal(host.permissions[0].option_id, 'no');

    assert.equal((await account.http('DELETE', `auto-runs/agents/${agent.id}`)).body.code, 'agent_busy');
    const stopping = await account.http('POST', `auto-runs/runs/${one.run.id}/stop`);
    assert.deepEqual([stopping.status, stopping.body.stopping], [200, true]);
    assert.deepEqual(host.cancels.map((item) => item.session_id), [one.run.session_id]);
    await host.endTurn(one.run.session_id, one.prompt.turn_id, { cancelled: true });
    assert.equal((await lab.ended(one.run.id)).status, 'stopped');

    // 모두 멈추면 새로 시작하지도 않는다 — 비는 자리에 기다리던 프로젝트가 들어서면 멈춘 것이 아니다.
    const next = await lab.project(account, 'stop-next', [[host, '/stop-next']], { auto_improve: true });
    const all = await account.http('POST', 'auto-runs/stop-all');
    assert.deepEqual(all.body.runs.map((run) => run.id), [two.run.id]);
    await host.endTurn(two.run.session_id, two.prompt.turn_id, { cancelled: true });
    assert.equal((await lab.ended(two.run.id)).status, 'stopped');
    assert.equal((await account.overview()).settings.paused, true);
    await lab.sweep(account);
    assert.equal((await lab.skipOf(account, next)).code, 'paused');
    assert.equal(host.opens.length, 2, 'nothing new is opened');
    await account.http('PATCH', `projects/${next.id}`, { auto_improve: false });
    await account.http('PATCH', 'auto-runs/settings', { paused: false });
    await lab.sweep(account);
    assert.equal((await lab.skipOf(account, a)).code, 'recent_run', 'a stopped run is not started again at once');

    // 로그인 문제 — 에이전트가 쉬고 바로 알린다. 일을 시작하지 못했으므로 마지막 실행으로 세지 않는다.
    const c = await lab.project(account, 'stop-c', [[host, '/stop-c']], { auto_qa: true });
    await lab.sweep(account);
    const three = await lab.sent(c, host);
    await host.startTurn(three.run.session_id, three.prompt.turn_id);
    await host.endTurn(three.run.session_id, three.prompt.turn_id, { error: 'Not logged in · Please run /login' });
    const failed = await lab.ended(three.run.id);
    assert.deepEqual([failed.status, failed.error_code, failed.notice_due, failed.started_at], ['failed', 'login', true, null]);
    assert.equal((await account.overview()).agents[0].rest.code, 'login');
    // 로그인을 바꾸면 더 쉴 까닭이 없다.
    const login = await lab.ds.getRepository('Credential').save({ account_id: account.id, name: 'Second login', provider: 'claude_oauth_token', encrypted_data: '{}' });
    const renewed = await account.http('PATCH', `auto-runs/agents/${agent.id}`, { credential: login.id });
    assert.deepEqual([renewed.status, renewed.body.credential_name, renewed.body.rest], [200, 'Second login', null], JSON.stringify(renewed.body));
  });

  // docs/agent-sessions.md "로그인을 받지 못한 세션" — 로그인 없이 시작한 실행은 일을 다 하고 push 에서 막힌다.
  await t.test('a session without its logins is not started: the agent rests half an hour and the project is not charged for it', async () => {
    const account = await lab.account('no-logins');
    const host = await lab.host(account, 'sigma');
    const project = await lab.project(account, 'needs-push', [[host, '/needs-push']], { auto_improve: true });
    await lab.agent(account, host);
    const unavailable = (reason) => ({ code: 'logins_unavailable', message: `AWB could not get this account's logins for the session (${reason}), so it was not started.` });
    host.open_error = unavailable('no answer within 5s, 3 tries');
    await lab.sweep(account);
    const failed = await until(async () => (await lab.lastRun(project.id))?.finished_at && lab.lastRun(project.id), 'the run to end');
    await runner.settled();
    assert.equal(host.opens[0].require_logins, true, 'the host is told not to start without them');
    assert.deepEqual([failed.status, failed.error_code, failed.started_at, failed.notice_due], ['failed', 'start_failed', null, false]);
    assert.match(failed.error, /no answer within 5s, 3 tries/);
    const { rest } = (await account.overview()).agents[0];
    const minutes = (new Date(rest.until).getTime() - Date.now()) / 60_000;
    assert.ok(rest.code === 'start_failed' && minutes > 25 && minutes <= 30, JSON.stringify(rest));

    host.open_error = null;
    await host.beat();
    await lab.sweep(account, Date.now() + 31 * 60_000);
    const { run, prompt } = await lab.sent(project, host);
    assert.equal(prompt.require_logins, true, 'an order that has to start the process again keeps the rule');
    await lab.halt(host, { run, prompt });

    // 거절(401·403)은 기다려도 풀리지 않는다 — 로그인 문제로 오래 쉬고 바로 알린다.
    host.open_error = unavailable('HTTP 403');
    await lab.sweep(account, Date.now() + 4 * DAY);
    const refused = await until(async () => { const row = await lab.lastRun(project.id); return row.id !== run.id && row.finished_at ? row : null; }, 'the second run to end');
    await runner.settled();
    assert.deepEqual([refused.error_code, refused.notice_due], ['login', true]);
  });

  await t.test('the end of a run: a missing result and leftover changes are asked for, a repeated failure is told', async () => {
    const account = await lab.account('ends');
    const host = await lab.host(account, 'mu');
    const project = await lab.project(account, 'ending', [[host, '/ending']], { auto_improve: true });
    await lab.agent(account, host);
    await lab.sweep(account);
    const first = await lab.sent(project, host);
    await host.startTurn(first.run.session_id, first.prompt.turn_id, { tool: true });
    host.repos[0].main.unstaged = 1;
    host.repos[0].main.unstaged_files = ['half.ts'];
    await host.endTurn(first.run.session_id, first.prompt.turn_id, { answer: 'I will continue later.' });
    const second = await lab.sent(project, host, 2);
    assert.match(second.prompt.text, /아직 결과가 남지 않았습니다/);
    await host.startTurn(first.run.session_id, second.prompt.turn_id);
    await lab.report(host, first.run, { result: 'blocked', summary: 'The build is broken.', decisions: ['Which engine version?'] });
    await host.endTurn(first.run.session_id, second.prompt.turn_id);
    const third = await lab.sent(project, host, 3);
    assert.match(third.prompt.text, /half\.ts/);
    await host.startTurn(first.run.session_id, third.prompt.turn_id);
    await host.endTurn(first.run.session_id, third.prompt.turn_id);
    const done = await lab.ended(first.run.id);
    assert.deepEqual([done.status, done.outcome, done.error_code, done.error, done.notice_due, done.decisions], ['done', 'blocked', 'left_changes', 'half.ts', true, ['Which engine version?']]);
    await lab.sweep(account, Date.now() + 5 * DAY);
    assert.equal((await lab.skipOf(account, project)).code, 'recent_run');
    assert.equal(host.opens.length, 1);
    host.repos[0].main.unstaged = 0;
    host.repos[0].main.unstaged_files = [];
    await runs.update({ id: first.run.id }, { notice_due: false, decisions: [] });

    // 두 번째로 이어진 막힘 — 결정할 것이 없어도 바로 알린다.
    await lab.sweep(account, Date.now() + 25 * HOUR);
    const again = await lab.sent(project, host);
    await host.startTurn(again.run.session_id, again.prompt.turn_id, { tool: true });
    await lab.report(host, again.run, { result: 'blocked', summary: 'Still broken.' });
    await host.endTurn(again.run.session_id, again.prompt.turn_id);
    assert.equal((await lab.ended(again.run.id)).notice_due, true);

    // 커밋했다고 했지만 폴더에 새 커밋이 없다 — 다시 시키고, 그래도 없으면 커밋한 것으로 적지 않는다.
    const claim = await lab.project(account, 'claim', [[host, '/claim']], { auto_improve: true });
    await lab.sweep(account);
    let turn = await lab.sent(claim, host);
    const { run: claimed } = turn;
    for (const asked of [1, 2, 3]) {
      await host.startTurn(claimed.session_id, turn.prompt.turn_id, { tool: true });
      await lab.report(host, claimed);
      await host.endTurn(claimed.session_id, turn.prompt.turn_id);
      if (asked === 3) break;
      turn = await lab.sent(claim, host, asked + 1);
      assert.match(turn.prompt.text, /main 에는 새 커밋이 없습니다/);
    }
    const unfounded = await lab.ended(claimed.id);
    assert.deepEqual([unfounded.status, unfounded.outcome, unfounded.error_code, unfounded.notice_due], ['done', 'no_change', 'no_commit', false]);

    // 디스크가 모자란다고 세션이 알렸다 — 실행으로 세지 않고 에이전트가 쉰다.
    const full = await lab.project(account, 'full', [[host, '/full']], { auto_improve: true });
    await lab.sweep(account);
    const low = await lab.sent(full, host);
    await host.startTurn(low.run.session_id, low.prompt.turn_id, { tool: true });
    await lab.report(host, low.run, { result: 'low_disk', summary: 'Only 4 GB are free.' });
    await host.endTurn(low.run.session_id, low.prompt.turn_id);
    const row = await lab.ended(low.run.id);
    assert.deepEqual([row.status, row.error_code, row.started_at], ['failed', 'low_disk', null]);
    assert.deepEqual((await account.overview()).agents[0].rest.code, 'low_disk');
  });

  assert.deepEqual(lab.errors, []);
});
