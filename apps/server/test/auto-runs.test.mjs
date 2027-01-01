// 자동 개선 · 자동 QA — docs/auto-runs.md. 실제 앱에 가짜 Runtime Host 를 붙여 처음부터 끝까지 돌린다.
//
// 고정하는 것:
//   1. 처음에는 모두 꺼져 있다. 켜진 프로젝트를 차례로 골라 그 폴더에 세션을 열고, 끝나면 자리를 비워 다음 것을 시작한다.
//      두 옵션을 모두 켜면 한 실행이 둘 다 한다. 커밋 없이 끝나도 최소 기간을 다시 기다린다.
//   2. 최소 기간 안의 커밋(푸시하지 않은 것, 다른 호스트의 것 포함), 다른 호스트에서 도는 일, 답하지 않는 호스트, 남의 변경, 모자란
//      디스크에서는 건너뛰고 까닭을 보인다.
//      main 이나 master 에서만 시작하고, pull request 로 올리는 프로젝트는 세션마다 worktree 를 쓴다.
//   3. 도는 중에 옵션을 꺼도 그 실행은 끝까지 가고 새로 시작하지 않는다. 여는 중이면 거둔다.
//   4. "지금 실행" 은 최소 기간만 넘어간다.
//   5. 다른 계정의 프로젝트 · 에이전트 · 실행은 보이지도 바꿀 수도 없다.
//
// 실행: node --test test/auto-runs.test.mjs (dist 필요)

import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY, HOUR, iso, openLab, until } from './helpers/auto-run-lab.mjs';

test('auto runs against fake Runtime Hosts: turns, skips and options', async (t) => {
  const lab = await openLab(t);
  const { runs, scheduler, runner } = lab;

  await t.test('screen: options start off, agents and settings are checked, other accounts see nothing', async () => {
    const mine = await lab.account('screen');
    const theirs = await lab.account('screen-other');
    const host = await lab.host(mine, 'alpha', { clis: ['claude', 'codex', 'opencode'] });
    const foreign = await lab.host(theirs, 'beta');
    const project = (await mine.http('POST', 'projects', { name: 'Fresh', repo_url: 'https://github.com/acme/fresh' })).body;
    assert.deepEqual([project.auto_improve, project.auto_qa, project.auto_min_interval_hours], [false, false, null], 'a new project has both options off');
    const empty = await mine.overview();
    assert.deepEqual(empty.settings, { paused: false, paused_at: null, min_interval_hours: 72, min_free_gb: 30, max_per_host: null, digest_hour: 9, digest_timezone: 'Asia/Seoul' });
    assert.deepEqual([empty.agents, empty.runs, empty.projects.map((item) => item.name)], [[], [], ['Fresh']]);

    const add = (body) => mine.http('POST', 'auto-runs/agents', body);
    assert.equal((await add({ host_id: foreign.id, cli: 'claude' })).body.code, 'host_not_found', 'a host of another account cannot be used');
    assert.equal((await add({ host_id: 'nonsense', cli: 'claude' })).body.code, 'host_not_found');
    assert.equal((await add({ host_id: host.id, cli: 'opencode' })).body.code, 'cli_not_unattended', 'a CLI that would stop to ask is refused');
    assert.equal((await add({ host_id: host.id, cli: 'claude', max_concurrent: 9 })).status, 400);
    const first = await add({ host_id: host.id, cli: 'claude', max_concurrent: 2 });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.deepEqual([first.body.name, first.body.max_concurrent, first.body.enabled, first.body.host_online, first.body.rest], [`Claude Code · ${host.name}`, 2, true, true, null]);
    assert.equal((await add({ host_id: host.id, cli: 'claude' })).body.name, `Claude Code · ${host.name} 2`);
    assert.equal((await add({ host_id: host.id, cli: 'claude', name: first.body.name.toUpperCase() })).body.code, 'agent_name_taken');
    const changed = await mine.http('PATCH', `auto-runs/agents/${first.body.id}`, { max_concurrent: 3, enabled: false });
    assert.deepEqual([changed.body.max_concurrent, changed.body.enabled, changed.body.cli], [3, false, 'claude'], 'only what was given changes');

    assert.equal((await mine.http('PATCH', 'auto-runs/settings', { min_interval_hours: 0 })).status, 400);
    assert.equal((await mine.http('PATCH', 'auto-runs/settings', { digest_timezone: 'Mars/Base' })).status, 400);
    const saved = (await mine.http('PATCH', 'auto-runs/settings', { min_interval_hours: 48, digest_hour: 7 })).body.settings;
    assert.deepEqual([saved.min_interval_hours, saved.digest_hour, saved.min_free_gb], [48, 7, 30]);
    assert.equal((await mine.http('PATCH', `projects/${project.id}`, { auto_min_interval_hours: 0 })).status, 400);
    const option = (await mine.http('PATCH', `projects/${project.id}`, { auto_improve: true, auto_min_interval_hours: 24 })).body;
    assert.deepEqual([option.auto_improve, option.auto_qa, option.auto_min_interval_hours], [true, false, 24]);

    for (const [method, path] of [['PATCH', `auto-runs/agents/${first.body.id}`], ['DELETE', `auto-runs/agents/${first.body.id}`], ['GET', `auto-runs/projects/${project.id}`], ['POST', `auto-runs/projects/${project.id}/run`]]) {
      assert.ok([403, 404].includes((await theirs.http(method, path, method === 'GET' ? undefined : {})).status), `${method} ${path} from another account`);
    }
    assert.deepEqual((await theirs.overview()).projects, []);
    assert.equal((await mine.http('DELETE', `auto-runs/agents/${first.body.id}`)).status, 200);
    assert.deepEqual([(await mine.http('PATCH', 'auto-runs/agents/not-a-uuid', {})).status, (await mine.http('POST', 'auto-runs/runs/not-a-uuid/stop')).status], [404, 404]);
  });

  await t.test('one slot, two projects: one after the other, and a run without a commit is not repeated', async () => {
    const account = await lab.account('turns');
    const host = await lab.host(account, 'gamma');
    const older = await lab.project(account, 'older', [[host, '/older']], { auto_improve: true, auto_qa: true });
    const newer = await lab.project(account, 'newer', [[host, '/newer']], { auto_qa: true });
    const off = await lab.project(account, 'untouched', [[host, '/untouched']]);
    lab.remotes.set(older.repo_url, { at: Date.now() - 30 * DAY, sha: '1'.repeat(40) });

    await scheduler.sweep(Date.now(), { accounts: [account.id] });
    assert.equal((await lab.skipOf(account, older)).code, 'no_agent');
    assert.equal(host.checks, 0, 'without an agent no host is asked');
    const agent = await lab.agent(account, host, { max_concurrent: 1 });

    await lab.sweep(account);
    const { run, prompt } = await lab.sent(older, host);
    assert.equal(run.kind, 'both', 'both options on: one run that does both');
    assert.deepEqual([host.opens.length, host.opens[0].cwd, host.opens[0].config_defaults.__permission_mode, host.opens[0].config_defaults.__git_workflow], [1, '/older', 'bypassPermissions', 'main']);
    assert.equal(host.opens[0].config_defaults.__claude_artifacts, 'off', 'nobody watches it: no claude.ai pages');
    assert.equal(host.opens[0].driver_user_id, account.user.id);
    assert.match(prompt.text, /^\[AWB 자동 실행\]/);
    assert.ok(prompt.text.includes(run.id));
    const pinned = await lab.ds.getRepository('AgentSessionExecution').findOneBy({ manager_id: host.id, session_id: run.session_id });
    assert.equal(pinned.session_check_paused, true, 'the session check does not send its own prompt into it');
    assert.equal((await lab.skipOf(account, newer)).code, 'no_slot');
    assert.equal((await lab.skipOf(account, older)).code, 'running');

    await host.startTurn(run.session_id, prompt.turn_id, { tool: true });
    for (let i = 0; i < 3; i += 1) await lab.sweep(account);
    await runner.sweep(Date.now());
    assert.deepEqual([host.opens.length, host.prompts.length], [1, 1], 'nothing more while the only slot is taken');

    const shown = (await account.overview());
    assert.equal(shown.agents.find((item) => item.id === agent.id).active, 1);
    assert.equal(shown.projects.find((item) => item.project_id === older.id).running.session_path, `/sessions/${host.id}/claude/${run.session_id}`);

    const done = await lab.complete(host, older);
    assert.deepEqual([done.status, done.outcome, done.summary, done.project_lock, done.slot_lock, done.error_code, done.end_head], ['done', 'committed', 'The game starts faster.', null, null, null, 'b'.repeat(40)]);
    assert.ok(host.closes.some((item) => item.session_id === run.session_id), 'the session process is closed');

    await lab.sweep(account);
    const second = await lab.sent(newer, host);
    assert.equal(second.run.kind, 'qa');
    assert.equal((await lab.skipOf(account, older)).code, 'recent_run');
    assert.equal((await account.overview()).projects.find((item) => item.project_id === older.id).last_commit.host, host.name, 'its own unpushed commit is the last commit now');

    // 고칠 것이 없던 실행 — 커밋 시각은 그대로지만 최소 기간을 다시 기다린다.
    const nothing = await lab.complete(host, newer, { commit: false });
    assert.deepEqual([nothing.status, nothing.outcome], ['done', 'no_change']);
    await lab.sweep(account);
    const waits = await lab.skipOf(account, newer);
    assert.equal(waits.code, 'recent_run');
    assert.ok(Math.abs(Date.parse(waits.until) - (nothing.finished_at.getTime() + 72 * HOUR)) < 1000);
    await lab.sweep(account, Date.now() + 71 * HOUR);
    assert.equal(await lab.runOf(newer.id), null);
    const last = (await account.overview()).projects.find((item) => item.project_id === newer.id).last_run;
    assert.deepEqual([last.outcome, last.summary], ['no_change', 'Nothing worth changing.']);
    await account.http('PATCH', `projects/${older.id}`, { auto_improve: false, auto_qa: false });
    await lab.sweep(account, Date.now() + 73 * HOUR);
    const again = await lab.sent(newer, host);
    assert.ok(again.prompt.text.includes('Nothing worth changing.'), 'the next run is told what the last one found');
    assert.ok(!again.prompt.text.includes('The game starts faster.'), 'and nothing about other projects');
    await lab.halt(host, again);
    assert.equal(await runs.countBy({ project_id: off.id }), 0, 'a project with both options off is never touched');
    assert.equal(host.opens.length, 3);
  });

  await t.test('skipped with the reason: an unpushed commit elsewhere, work on another host, a silent host, changes of others', async () => {
    const account = await lab.account('skips');
    const host = await lab.host(account, 'zeta');
    const other = await lab.host(account, 'eta');
    const project = await lab.project(account, 'busy-place', [[host, '/place'], [other, '/work/place']], { auto_improve: true });
    await lab.agent(account, host);
    const [here, there] = [host.repos[0], other.repos[0]];
    const reason = async () => {
      await lab.sweep(account);
      assert.equal(await lab.runOf(project.id), null);
      return lab.skipOf(account, project);
    };
    // 다른 호스트에서 어제 커밋하고 푸시하지 않았다 — 원격의 마지막 커밋은 열흘 전이다.
    Object.assign(there.main, { ahead: 1, head: '9'.repeat(40), last_commit_at: iso(Date.now() - DAY) });
    const recent = await reason();
    assert.deepEqual([recent.code, recent.host], ['recent_commit', other.name]);
    assert.equal((await account.overview()).projects[0].last_commit.host, other.name);
    // 기간이 지나도 그 커밋이 푸시되지 않았으면 여기서 시작할 때 갈라진다.
    there.main.last_commit_at = iso(Date.now() - 5 * DAY);
    there.main.head = '8'.repeat(40);
    const elsewhere = await reason();
    assert.deepEqual([elsewhere.code, elsewhere.host, elsewhere.count], ['unpushed_elsewhere', other.name, 1]);
    Object.assign(there.main, { ahead: 0 });

    there.worktrees = [{ ...there.main, path: '/work/place/.awb/wt/x', branch: 'side' }];
    there.busy_sessions = [{ cli: 'codex', session_id: 'person', title: 'Level design', cwd: '/work/place/.awb/wt/x', last_used_at: null }];
    const busy = await reason();
    assert.deepEqual([busy.code, busy.host, busy.title, busy.path], ['in_use', other.name, 'Level design', `/sessions/${other.id}/codex/person`]);
    there.busy_sessions = [];

    other.answers = false;
    const silent = await reason();
    assert.deepEqual([silent.code, silent.host], ['host_silent', other.name]);
    other.answers = true;

    Object.assign(here.main, { unstaged: 1, untracked: 1, unstaged_files: ['Player.cpp'], untracked_files: ['notes.txt'] });
    const dirty = await reason();
    assert.deepEqual([dirty.code, dirty.count, dirty.files], ['dirty', 2, ['Player.cpp', 'notes.txt']]);
    assert.equal(host.opens.length, 0, 'nothing was started in that folder');
    Object.assign(here.main, { unstaged: 0, untracked: 0, unstaged_files: [], untracked_files: [] });

    const ticket = await lab.ds.getRepository('Ticket').save({ account_id: account.id, title: 'By hand', status: 'in_progress', project_id: project.id });
    assert.deepEqual(await reason().then(({ code, what, title }) => [code, what, title]), ['in_use', 'ticket', 'By hand']);
    await lab.ds.getRepository('Ticket').update({ id: ticket.id }, { status: 'done' });

    lab.remotes.set(project.repo_url, new Error('HTTP 404'));
    await scheduler.sweep(Date.now() + 2 * HOUR, { accounts: [account.id], force: true });
    assert.deepEqual(await lab.skipOf(account, project).then(({ code, detail }) => [code, detail]), ['remote_unreadable', 'HTTP 404']);
    lab.remotes.delete(project.repo_url);

    host.disks = [{ path: '/', home: true, folders: ['/place'], free_bytes: 12 * 1024 ** 3, total_bytes: 900 * 1024 ** 3 }];
    await scheduler.sweep(Date.now() + 3 * HOUR, { accounts: [account.id], force: true });
    assert.deepEqual(await lab.skipOf(account, project).then(({ code, count }) => [code, count]), ['low_disk', 12]);
    host.disks = [];

    // 막던 것이 모두 풀리면 시작한다.
    await scheduler.sweep(Date.now() + 4 * HOUR, { accounts: [account.id], force: true });
    const { run, prompt } = await lab.sent(project, host);
    await lab.complete(host, project);
    assert.equal((await runs.findOneBy({ id: run.id })).turn_id, prompt.turn_id);
  });

  await t.test('the branch: the project folder on main or master, a worktree for a pull request, never a project kept on another branch', async () => {
    const account = await lab.account('branches');
    const host = await lab.host(account, 'iota');
    await lab.agent(account, host, { max_concurrent: 3 });
    const old = await lab.project(account, 'old-style', [[host, '/old-style']], { auto_improve: true, default_branch: '' });
    const reviewed = await lab.project(account, 'reviewed', [[host, '/reviewed']], { auto_improve: true, use_pr: true, completion_default: 'push' });
    const topic = await lab.project(account, 'topic', [[host, '/topic']], { auto_improve: true, default_branch: 'big-rewrite' });
    host.repos[0].main.branch = 'master';
    host.repos[2].main.branch = 'big-rewrite';
    await lab.sweep(account);
    const [first, second] = [await lab.sent(old, host), await lab.sent(reviewed, host)];
    const workflow = ({ run }) => host.opens.find((item) => item.cwd === run.cwd).config_defaults.__git_workflow;
    assert.deepEqual([workflow(first), workflow(second)], ['main', 'pr']);
    assert.ok(first.prompt.text.includes('폴더: /old-style · 브랜치: master'), first.prompt.text.slice(0, 400));
    assert.ok(second.prompt.text.includes('기준 브랜치: main'), second.prompt.text.slice(0, 400));
    const { code, branch } = await lab.skipOf(account, topic);
    assert.deepEqual([code, branch], ['base_branch', 'big-rewrite']);
    assert.equal(host.opens.length, 2, 'opening a session there would switch the branch a person left checked out, or fail');
    await lab.halt(host, first);
    await lab.halt(host, second);
  });

  await t.test('an option turned off: the run that works finishes, the one that is opening is taken back, and nothing new starts', async () => {
    const account = await lab.account('switch');
    const host = await lab.host(account, 'theta');
    const project = await lab.project(account, 'switched', [[host, '/switched']], { auto_improve: true });
    await lab.agent(account, host);
    await lab.sweep(account);
    const { run, prompt } = await lab.sent(project, host);
    await host.startTurn(run.session_id, prompt.turn_id, { tool: true });
    assert.equal((await account.http('PATCH', `projects/${project.id}`, { auto_improve: false })).status, 200);
    await lab.sweep(account);
    await runner.sweep(Date.now());
    assert.equal((await runs.findOneBy({ id: run.id })).status, 'running');
    assert.equal(host.cancels.length, 0);
    assert.equal((await account.http('DELETE', `projects/${project.id}?force=true`)).body.code, 'auto_run_active', 'a project is not deleted under a working run');
    assert.equal((await lab.complete(host, project)).outcome, 'committed');
    await lab.sweep(account, Date.now() + 30 * DAY);
    assert.equal(host.opens.length, 1);

    // 여는 동안 껐다 — 글을 보내지 않는다.
    const opening = await lab.project(account, 'opening', [[host, '/opening']], { auto_improve: true });
    let answerOpen;
    host.on_open = (p, reply) => { answerOpen = () => host.opened(p, reply); };
    await lab.sweep(account);
    await until(() => answerOpen, 'the session to be opened');
    await account.http('PATCH', `projects/${opening.id}`, { auto_improve: false });
    answerOpen();
    host.on_open = null;
    await until(async () => !(await lab.runOf(opening.id)), 'the claim to be released');
    await runner.settled();
    assert.equal(host.prompts.length, 1, 'no order was sent');
    assert.equal(await runs.countBy({ project_id: opening.id }), 0, 'it does not count as a run');

    // 전체 멈춤 — 켜져 있어도 시작하지 않는다.
    await account.http('PATCH', `projects/${opening.id}`, { auto_improve: true });
    await account.http('PATCH', 'auto-runs/settings', { paused: true });
    await lab.sweep(account);
    assert.equal((await lab.skipOf(account, opening)).code, 'paused');
    assert.equal((await account.http('POST', `auto-runs/projects/${opening.id}/run`)).body.skip.code, 'paused', '"run now" does not pass over the pause');
    assert.equal(host.opens.length, 2);
  });

  await t.test('"run now" passes over the interval only, and asks which work when both options are off', async () => {
    const account = await lab.account('manual');
    const host = await lab.host(account, 'nu');
    const project = await lab.project(account, 'by-hand', [[host, '/by-hand']]);
    const run = (body) => account.http('POST', `auto-runs/projects/${project.id}/run`, body);
    assert.equal((await run({ kind: 'improve' })).body.skip.code, 'no_agent');
    await lab.agent(account, host);
    lab.remotes.set(project.repo_url, { at: Date.now() - HOUR, sha: '4'.repeat(40) });
    assert.equal((await run({})).body.code, 'kind_required');
    assert.equal((await run({ kind: 'everything' })).status, 400);
    host.repos[0].main.staged = 1;
    assert.equal((await run({ kind: 'qa' })).body.skip.code, 'dirty');
    host.repos[0].main.staged = 0;
    const started = await run({ kind: 'qa' });
    assert.ok(started.body.run_id, JSON.stringify(started.body));
    const sent = await lab.sent(project, host);
    assert.deepEqual([sent.run.trigger, sent.run.kind, sent.run.id], ['manual', 'qa', started.body.run_id]);
    assert.equal((await run({ kind: 'qa' })).body.skip.code, 'running');
    const tab = (await account.http('GET', `auto-runs/projects/${project.id}`)).body;
    assert.deepEqual([tab.project.running.id, tab.project.auto_qa, tab.agents.map((item) => [item.id, item.enabled])], [sent.run.id, false, [[sent.run.agent_id, true]]], 'the project tab shows it although both options are off');
    await lab.complete(host, project);
    assert.equal((await account.http('GET', `auto-runs/runs?project_id=${project.id}`)).body.runs.length, 1);
  });

  assert.deepEqual(lab.errors, []);
});
