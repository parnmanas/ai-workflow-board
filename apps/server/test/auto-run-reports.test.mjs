// 자동 실행의 알림 — docs/auto-runs.md "알림".
//
// 고정하는 것:
//   1. 실행이 보낸 턴은 끝나도, 오류가 나도, 매니저가 다시 떠도 따로 알리지 않는다. 사람이 그 세션에 직접 쓴 턴은 평소처럼 알린다.
//   2. 끝난 실행은 하루 한 번 묶어 operator 에게 간다. 같은 것을 두 번 보내지 않고, 전할 것이 없으면 보내지 않는다.
//   3. 사용자가 정할 것이 있는 실행은 바로 간다. operator 가 없으면 그 한 줄을 직접 알린다.
//   4. 아직 operator 에게 가지 못한 보고는 서버가 다시 떠도 남아 있다가 다시 간다.
//   5. 하루 넘게 막혀 있는 프로젝트와, 고른 에이전트가 없어졌거나 꺼진 프로젝트도 하루 보고에 들어간다. 같은 것은 한 번만 알린다.
//
// 실행: node --test test/auto-run-reports.test.mjs (dist 필요)

import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY, HOUR, MINUTE, iso, openLab, until } from './helpers/auto-run-lab.mjs';

test('auto run reports', async (t) => {
  const lab = await openLab(t);
  const { runs, runner, reports } = lab;
  const { AutoRunReportsService } = await import('../dist/modules/auto-runs/auto-run-reports.service.js');
  const heard = [];
  const onAnnounce = (announcement) => heard.push(announcement);
  lab.activityEvents.on('voice_announcement', onAnnounce);
  t.after(() => lab.activityEvents.removeListener('voice_announcement', onAnnounce));
  const heardBy = (account) => heard.filter((item) => item.user_id === account.user.id);
  const operator = async (account, host, sessionId) => {
    const registered = await account.http('POST', 'voice/operators', { name: `Jarvis ${sessionId}`, manager_id: host.id, cli: 'claude', session_id: sessionId, title: 'Jarvis' });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const told = () => host.prompts.filter((item) => item.session_id === sessionId);
    return {
      told,
      /** 받은 보고를 요약해 답한다 — 그래야 다음 보고를 받는다. */
      answer: async (prompt, text) => {
        await host.startTurn(sessionId, prompt.turn_id);
        await host.endTurn(sessionId, prompt.turn_id, { answer: text });
        await host.beat();
      },
    };
  };

  await t.test('no news from the turns of a run; a turn a person starts in the same session is told as always', async () => {
    const account = await lab.account('quiet');
    const host = await lab.host(account, 'pi');
    const jarvis = await operator(account, host, 'op-quiet');
    const project = await lab.project(account, 'silent', [[host, '/silent']], { auto_improve: true });
    await lab.agent(account, host);
    await lab.sweep(account);
    const { run, prompt } = await lab.sent(project, host);
    await host.startTurn(run.session_id, prompt.turn_id, { tool: true });
    // 매니저가 다시 떠서 턴이 끊겼다 — 같은 때 끊긴 사람의 세션만 "중단됨" 으로 보고된다.
    await lab.ds.getRepository('AgentSessionExecution').save({ manager_id: host.id, cli: 'claude', session_id: 'by-hand', account_id: account.id, config_defaults: '{}' });
    const cut = (session_id) => ({ cli: 'claude', session_id, cwd: '/silent', title: session_id, state: 'turn', turn_started_at: iso(Date.now() - 5 * MINUTE) });
    const resumed = await fetch(`${lab.base}/api/agent-manager/restart-resume`, {
      method: 'POST', headers: { 'X-Agent-Key': host.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ host_id: host.id, version: 1, reason: 'self_update_restart', from_version: '1', to_version: '2', saved_at: iso(Date.now()), sessions: [cut(run.session_id), cut('by-hand')], tickets: [] }),
    });
    assert.equal(resumed.status, 200, await resumed.text());
    await until(() => jarvis.told().length === 1, 'the report of the session of a person');
    assert.ok(jarvis.told()[0].text.includes('by-hand'));
    assert.ok(!jarvis.told()[0].text.includes(run.session_id), 'the auto run goes on by itself');
    await jarvis.answer(jarvis.told()[0], '한 세션이 끊겼어요.');
    await until(() => heardBy(account).length === 1, 'the summary');

    await host.endTurn(run.session_id, prompt.turn_id, { error: 'The connection was reset.' });
    await until(async () => (await lab.runOf(project.id))?.status === 'waiting', 'the run to wait');
    await runner.settled();
    await reports.sweep();
    assert.equal(jarvis.told().length, 1, 'an error inside a run is not told');

    const typed = await account.http('POST', `agent-sessions/hosts/${host.id}/claude/sessions/${run.session_id}/prompt`, { text: '어디까지 했어?' });
    assert.equal(typed.status, 202, JSON.stringify(typed.body));
    await host.startTurn(run.session_id, typed.body.turn_id);
    await host.endTurn(run.session_id, typed.body.turn_id, { error: 'The connection was reset.' });
    await until(() => jarvis.told().length === 2, 'the report of the turn of a person');
    assert.ok(jarvis.told()[1].text.includes(run.session_id));
    await jarvis.answer(jarvis.told()[1], '오류가 났어요.');
    await runner.stop(run.id);
    await lab.ended(run.id);
  });

  await t.test('once a day: one report with every run since the last one and what a person has to unblock, never the same twice', async () => {
    const account = await lab.account('daily');
    const host = await lab.host(account, 'rho');
    const jarvis = await operator(account, host, 'op-daily');
    const committed = await lab.project(account, 'first-game', [[host, '/first']], { auto_improve: true });
    const nothing = await lab.project(account, 'second-game', [[host, '/second']], { auto_qa: true });
    await lab.agent(account, host, { max_concurrent: 2 });
    const start = Date.now();
    await reports.sweep(start);
    await lab.sweep(account);
    const [one, two] = [
      await lab.complete(host, committed, { report: { proposals: ['Add a second save slot'] } }),
      await lab.complete(host, nothing, { commit: false }),
    ];
    await reports.sweep(start + MINUTE);
    assert.deepEqual([jarvis.told().length, heardBy(account).length], [0, 0], 'nothing is told when a run ends');
    assert.deepEqual([one.notice_due, two.notice_due, one.digest_at], [false, false, null]);

    // 아침 9시(서울)가 하루 안에 온다.
    await reports.sweep(start + DAY + MINUTE);
    await until(() => jarvis.told().length === 1, 'the daily report');
    const { text } = jarvis.told()[0];
    assert.match(text, /^\[AWB 작업 보고\]/);
    assert.match(text, /자동 실행 하루 보고: 2건 \(커밋함 1건, 고칠 것 없음 1건\)/);
    for (const part of ['first-game', 'The game starts faster.', 'Add a second save slot', 'second-game', 'Nothing worth changing.', `/sessions/${host.id}/claude/${one.session_id}`]) assert.ok(text.includes(part), part);
    await until(async () => (await runs.findBy({ account_id: account.id })).every((run) => run.digest_at), 'the runs to be marked');
    await jarvis.answer(jarvis.told()[0], '두 건이 끝났어요.');
    await until(() => heardBy(account).length === 1, 'the summary');
    assert.equal(heardBy(account)[0].kind, 'operator_report');
    await reports.sweep(start + DAY + 2 * MINUTE);
    await reports.sweep(start + 2 * DAY + 2 * MINUTE);
    assert.equal(jarvis.told().length, 1, 'nothing new, no report');

    // 하루 넘게 막혀 있는 프로젝트는 한 번 알린다.
    const stuck = start + 5 * DAY;
    host.repos.find((repo) => repo.project_id === nothing.id).main.untracked = 3;
    await lab.projects.update({ id: committed.id }, { auto_improve: false });
    await lab.sweep(account, stuck);
    await reports.sweep(stuck + MINUTE);
    assert.equal(jarvis.told().length, 1, 'blocked since a moment ago');
    await lab.sweep(account, stuck + 25 * HOUR);
    await reports.sweep(stuck + 25 * HOUR + MINUTE);
    await until(() => jarvis.told().length === 2, 'the report about the blocked project');
    assert.match(jarvis.told()[1].text, /막혀 있는 프로젝트 1곳/);
    assert.match(jarvis.told()[1].text, /second-game: .*커밋하지 않은 변경이 3개/);
    await jarvis.answer(jarvis.told()[1], '한 곳이 막혔어요.');
    await until(async () => (await lab.ds.getRepository('AutoRunSetting').findOneBy({ account_id: account.id })).digest_blocked, 'the report to be marked');
    await lab.sweep(account, stuck + 50 * HOUR);
    await reports.sweep(stuck + 50 * HOUR + MINUTE);
    assert.equal(jarvis.told().length, 2, 'the same blocked project is not told every day');

    // 까닭이 달라지면 다시 알린다 — 에이전트를 사람 없이 일할 수 없는 CLI 로 바꿨다.
    await lab.agents.update({ account_id: account.id }, { cli: 'opencode' });
    await lab.sweep(account, stuck + 60 * HOUR);
    await lab.sweep(account, stuck + 85 * HOUR);
    await reports.sweep(stuck + 85 * HOUR + MINUTE);
    await until(() => jarvis.told().length === 3, 'the report about the agent');
    assert.match(jarvis.told()[2].text, /second-game: .*에이전트에 맡길 수 없습니다 — 이 CLI 에는 묻지 않고 일하는 모드가 없어/);
    await jarvis.answer(jarvis.told()[2], '에이전트를 바꿔야 해요.');
    const reported = async (what) => until(async () => (await lab.ds.getRepository('AutoRunSetting').findOneBy({ account_id: account.id })).digest_blocked?.endsWith(`:${what}`), `${what} to be marked`);
    await reported('agent_unusable');

    // 프로젝트가 고른 에이전트를 껐거나 지웠다 — 공통 에이전트가 대신 맡지 않으므로, 다른 프로젝트가 잘 도는 동안에도 혼자 서 있는 것을 알린다.
    await lab.agents.update({ account_id: account.id }, { cli: 'claude' });
    const own = await lab.agent(account, host, { name: 'Only here', common: false, enabled: false });
    await lab.projects.update({ id: nothing.id }, { auto_agent_ids: [own.id] });
    await reports.sweep(stuck + 110 * HOUR);
    await until(() => jarvis.told().length === 4, 'the report about the agent that is off');
    assert.match(jarvis.told()[3].text, /second-game: 이 프로젝트가 고른 에이전트가 꺼져 있습니다: Only here/);
    await jarvis.answer(jarvis.told()[3], '에이전트가 꺼져 있어요.');
    await reported('chosen_off');
    await lab.agents.delete({ id: own.id });
    await reports.sweep(stuck + 135 * HOUR);
    await until(() => jarvis.told().length === 5, 'the report about the deleted agent');
    assert.match(jarvis.told()[4].text, /second-game: 이 프로젝트가 고른 에이전트가 모두 삭제됐습니다/);
  });

  await t.test('a decision for the user is told at once, only once, and survives a restart of the server', async () => {
    const account = await lab.account('decides');
    const host = await lab.host(account, 'sigma');
    const project = await lab.project(account, 'asking', [[host, '/asking']], { auto_improve: true });
    await lab.agent(account, host);
    await lab.sweep(account);
    const run = await lab.complete(host, project, { report: { decisions: ['Which name should the new level get?'] } });
    assert.equal(run.notice_due, true);

    // 앞 서버는 보고를 줄에만 세워 두고 내려갔다 — 새 서버가 다시 보낸다.
    const restarted = () => {
      const sent = [];
      const queue = { onHandedOver() {}, submitOrAnnounce: async (report) => { sent.push(report); } };
      const service = new AutoRunReportsService(lab.ds, lab.observer, queue, { isQuiesced: async () => false }, { info() {}, warn() {}, debug() {}, error() {} });
      service.onModuleInit();
      t.after(() => service.onModuleDestroy());
      return { service, mine: () => sent.filter((report) => report.auto_runs.notice === run.id) };
    };
    const before = restarted();
    await before.service.sweep();
    await before.service.sweep();
    assert.equal(before.mine().length, 1, 'one report while it waits in line');
    assert.equal((await runs.findOneBy({ id: run.id })).notice_due, true);
    const after = restarted();
    await after.service.sweep();
    assert.equal(after.mine().length, 1, 'the report the last server never delivered');

    // operator 가 없는 계정 — 한 줄을 직접 알리고, 누르면 그 세션으로 간다.
    await reports.sweep();
    await until(() => heardBy(account).length === 1, 'the notice');
    const [notice] = heardBy(account);
    assert.deepEqual([notice.kind, notice.text, notice.target], ['auto_runs', "'asking' 프로젝트의 자동 개선에서 정해 주실 것이 1건 있습니다.", { type: 'session', manager_id: host.id, cli: 'claude', session_id: run.session_id }]);
    await until(async () => !(await runs.findOneBy({ id: run.id })).notice_due, 'the notice to be marked');
    await reports.sweep();
    await reports.sweep(Date.now() + 26 * HOUR);
    await reports.sweep(Date.now() + 51 * HOUR);
    assert.equal(heardBy(account).length, 1, 'neither told again nor repeated in the daily report');
  });

  assert.deepEqual(lab.errors, []);
});
