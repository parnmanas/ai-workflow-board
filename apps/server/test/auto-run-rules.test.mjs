// 자동 개선 · 자동 QA 의 순수 규칙 — docs/auto-runs.md.
//
// 고정하는 것:
//   1. 최소 기간은 마지막 커밋(누구의 것이든, 푸시하지 않은 것도)과 마지막 실행 가운데 늦은 쪽부터 센다. 커밋 없이 끝난
//      실행도 세므로 같은 프로젝트가 곧바로 또 뽑히지 않는다.
//   2. 어느 호스트에서든 쓰는 중이면 건너뛴다. 켜져 있는데 답하지 않는 호스트는 "안 돌고 있음" 이 아니다.
//   3. 남의 변경이 있는 폴더, 다른 브랜치, 갈라진 저장소, 다른 호스트에 푸시하지 않은 커밋, 모자란 디스크에서는 시작하지 않는다.
//      기준 브랜치가 main 도 master 도 아닌 프로젝트는 열지 않는다.
//   4. 에이전트의 자리 수를 넘지 않고, 쉬는 에이전트에는 맡기지 않는다. 오래전에 돈 프로젝트가 먼저다.
//      에이전트는 번갈아 맡는다 — 지난번에 하지 않은 쪽, 다른 모델, 마지막으로 시작한 지 오래된 쪽 순. 차례를 기다리며 쉬지는 않는다.
//      한 호스트에서 동시에 돌 수를 정하면 에이전트가 몇이든 함께 센다. 사람 없이 일할 수 없는 에이전트는 없는 셈 친다.
//      에이전트를 따로 고른 프로젝트는 고른 것만 보고, 그것이 꺼졌거나 없어졌으면 그렇다고 한다.
//   5. 사용 한도와 로그인 문제를 CLI 의 문장에서 알아보고, 풀리는 때를 지어내지 않는다.
//   6. 맡기는 글에는 완료 기본값과 하지 않을 것이 담기고, 모든 까닭과 결과에 한국어 · 영어 문장이 있다.
//
// 실행: node --test test/auto-run-rules.test.mjs (dist 필요)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DAY, HOUR, checkedRepo, checkedTree, iso } from './helpers/auto-run-lab.mjs';
import { normalizeHostResult } from '../dist/modules/agent-sessions/project-check.js';
import { autoIntervalHours, autoRunKind, integerWithin, projectAgents, projectsLeftBy } from '../dist/common/auto-run-options.js';
import {
  HOST_SILENT_MS, RECENT_USE_MS, agentSlot, decide, failuresInRow, folderProblem, freeSlot, hostPlace, hostState, inTurn, latestCommit, lowDisk, nextAfterRun,
  nobodyOn, notDueYet, remoteKey, runEnd, sessionKey, sessionWorkflow, sightHost, silentHost, uncommittedChanges, unpushedElsewhere, usedOnHosts, workBranch,
} from '../dist/modules/auto-runs/auto-run-rules.js';
import { classifyFailure, failureText, parseResetTime, resetOfWindows } from '../dist/modules/auto-runs/auto-run-limits.js';
import { AUTO_RUN_PROMPT_PREFIX, composeAutoRunOrder, composeLeftoverReminder, composeNoCommitReminder, composeReportReminder, composeResume } from '../dist/modules/auto-runs/auto-run-prompts.js';
import { digestDetail, digestHeadline, noticeHeadline, runBlock, runErrorText, skipText, unusableText } from '../dist/modules/auto-runs/auto-run-text.js';
import { PROJECT_CHECK_REPORT_CHARS } from '../dist/modules/voice/operator-report.js';

const NOW = Date.UTC(2026, 11, 28, 3, 0);
const GB = 1024 ** 3;

const project = { id: 'p1', name: 'Game', repo_url: 'https://github.com/acme/game', default_branch: 'main', interval_hours: 72 };
const tree = (path, over = {}) => checkedTree(path, { last_commit_at: iso(NOW - 10 * DAY), ...over });
const repo = (path, over = {}) => ({ ...checkedRepo(path), project_id: 'p1', project: 'Game', remote: { name: 'origin', url: 'git@github.com:acme/game.git' }, main: tree(path), ...over });
const answered = (id, repositories, over = {}) => ({
  manager_id: id, host: id.toUpperCase(), status: 'checked', error: null, agent_manager_version: 'test', last_seen_at: iso(NOW),
  ...normalizeHostResult({ version: 1, checked_at: iso(NOW), duration_ms: 1, remote_requested: false, disks: [], skipped: [], repositories, ...over }),
});
const unanswered = (id, status, lastSeen = NOW) => ({
  manager_id: id, host: id.toUpperCase(), status, error: 'no answer', agent_manager_version: null, last_seen_at: lastSeen === null ? null : iso(lastSeen),
  checked_at: null, duration_ms: null, git_version: null, remote_requested: false, truncated: false, scope: null, disks: [], repositories: [], skipped: [],
});
const agent = (over = {}) => ({
  id: 'agent-1', name: 'Night', cli: 'claude', model: 'opus', host_id: 'h1', host_name: 'H1', max_concurrent: 1, active: 0, host_active: 0, last_start: null,
  rest_until: null, rest_code: null, rest_reason: null, problem: null, folder: '/game', ...over,
});
const commit = (at, over = {}) => ({ at, sha: 'c'.repeat(40), branch: 'main', host: '', exact: true, ...over });
const input = (over = {}) => ({
  now: NOW, paused: false, minFreeGb: 30, maxPerHost: null, project, nobody: null, agent_hosts: ['H1'], agents: [agent()], activeRun: null, lastRun: null, failures: 0, commit: commit(NOW - 10 * DAY),
  remoteError: null, activity: null, hosts: [answered('h1', [repo('/game')])], folders: new Map([['h1', '/game']]), sightings: null, ownSessions: new Map(), ...over,
});
const skipped = (over) => {
  const decision = decide(input(over));
  assert.equal(decision.start, false, JSON.stringify(decision));
  return decision.skip;
};

test('an idle, clean, long untouched project starts on the agent\'s folder', () => {
  assert.deepEqual(decide(input()), { start: true, agent: agent(), base_head: 'a'.repeat(40), branch: 'main' });
  assert.deepEqual(decide(input({ hosts: null })), { start: false, skip: null, needs_hosts: true }, 'without an answer from the hosts nothing is started');
  assert.equal(decide(input({ commit: null })).start, true, 'a project without any known commit has nothing to wait for');
});

test('the minimum interval counts from the last commit, whoever made it, pushed or not', () => {
  assert.equal(decide(input({ commit: commit(NOW - 72 * HOUR) })).start, true, 'exactly the interval ago is due');
  const inside = skipped({ commit: commit(NOW - 72 * HOUR + 1) });
  assert.deepEqual(inside, { code: 'recent_commit', until: iso(NOW + 1), branch: 'main' });
  assert.equal(decide(input({ commit: commit(NOW - 30 * HOUR), project: { ...project, interval_hours: 24 } })).start, true, 'each project has its own interval');
  assert.equal(skipped({ commit: commit(NOW - 30 * HOUR, { host: 'H2' }) }).host, 'H2', 'an unpushed commit names its host');

  // 푸시하지 않은 커밋 — 원격의 마지막 커밋은 오래됐지만 호스트의 것이 새것이다.
  const hosts = { h2: sightHost(answered('h2', [repo('/work/game', { main: tree('/work/game', { ahead: 2, last_commit_at: iso(NOW - 5 * HOUR) }) })]), project, undefined, null, NOW) };
  const latest = latestCommit({ at: NOW - 40 * DAY, sha: 'r', branch: 'main' }, hosts);
  assert.deepEqual(latest, { at: NOW - 5 * HOUR, sha: 'a'.repeat(40), branch: 'main', host: 'H2', exact: true });
  assert.equal(notDueYet(latest, null, 0, 72, NOW).code, 'recent_commit');
  // 푸시한 커밋은 원격의 것으로 세므로 호스트의 것은 적지 않는다.
  assert.deepEqual(sightHost(answered('h2', [repo('/work/game')]), project, undefined, null, NOW).tips, []);
  // 체크아웃하지 않은 브랜치와 다른 worktree 의 커밋도 커밋이다.
  const parked = sightHost(answered('h2', [repo('/work/game', {
    branches: [{ name: 'idea', upstream: null, upstream_gone: false, unpushed_commits: 3, last_commit_at: iso(NOW - 2 * HOUR) }],
    worktrees: [tree('/work/game-wt', { branch: 'side', ahead: null, unpushed_commits: 1, last_commit_at: iso(NOW - 3 * HOUR) })],
  })]), project, undefined, null, NOW);
  assert.deepEqual(parked.tips.map((tip) => [tip.branch, tip.at]), [['idea', iso(NOW - 2 * HOUR)], ['side', iso(NOW - 3 * HOUR)]]);
});

test('a manager that does not tell commit times: the commit counts from when AWB first saw it, also after a restart', () => {
  const old = () => answered('h1', [repo('/game', { main: tree('/game', { ahead: 1, last_commit_at: null }) })]);
  const first = sightHost(old(), project, '/game', null, NOW);
  assert.deepEqual(first.tips, [{ sha: 'a'.repeat(40), branch: 'main', at: iso(NOW), exact: false }]);
  const later = sightHost(old(), project, '/game', JSON.parse(JSON.stringify(first)), NOW + 5 * DAY);
  assert.equal(later.tips[0].at, iso(NOW), 'the first sighting is kept');
  const newCommit = sightHost(answered('h1', [repo('/game', { main: tree('/game', { ahead: 2, head: 'b'.repeat(40), last_commit_at: null }) })]), project, '/game', later, NOW + 5 * DAY);
  assert.equal(newCommit.tips[0].at, iso(NOW + 5 * DAY));
  // 매니저가 갱신돼 커밋한 때를 알려 주면 그것을 쓴다. 앞날의 날짜는 지금보다 늦게 세지 않는다.
  const exact = sightHost(answered('h1', [repo('/game', { main: tree('/game', { ahead: 1, last_commit_at: iso(NOW - DAY) }) })]), project, '/game', later, NOW);
  assert.deepEqual([exact.tips[0].at, exact.tips[0].exact], [iso(NOW - DAY), true]);
  const ahead = sightHost(answered('h1', [repo('/game', { main: tree('/game', { ahead: 1, last_commit_at: iso(NOW + 900 * DAY) }) })]), project, '/game', null, NOW);
  assert.equal(ahead.tips[0].at, iso(NOW));
});

test('a run that made no commit still counts, and a failed one is tried again after a day only once', () => {
  const run = (over = {}) => ({ status: 'done', outcome: 'no_change', at: NOW - HOUR, agent_id: 'agent-1', cli: 'claude', model: 'opus', ...over });
  assert.deepEqual(skipped({ lastRun: run() }), { code: 'recent_run', until: iso(NOW + 71 * HOUR) }, 'nothing to change: the whole interval');
  assert.equal(decide(input({ lastRun: run({ at: NOW - 73 * HOUR }) })).start, true);
  const failed = run({ status: 'failed', outcome: null });
  assert.equal(nextAfterRun(failed, 1, 72 * HOUR), failed.at + DAY, 'the first failure is retried after a day');
  assert.equal(nextAfterRun(failed, 1, 6 * HOUR), failed.at + 6 * HOUR, 'but never later than the interval');
  assert.equal(nextAfterRun(failed, 2, 72 * HOUR), failed.at + 72 * HOUR, 'a repeated failure waits the whole interval');
  assert.equal(nextAfterRun(run({ status: 'stopped', outcome: null }), 0, 72 * HOUR), NOW - HOUR + 72 * HOUR, 'a run a person stopped is not retried early');
  assert.equal(failuresInRow([failed, run({ outcome: 'blocked' }), run(), failed]), 2);
  assert.equal(skipped({ commit: commit(NOW - HOUR), lastRun: run({ at: NOW - 60 * HOUR }) }).code, 'recent_commit', 'the later one is shown');
  assert.equal(decide(input({ manual: true, commit: commit(NOW - HOUR), lastRun: run() })).start, true, '"run now" passes over the interval');
});

test('in use anywhere: a turn on any host, a clone known only by its remote, a session used a moment ago', () => {
  const busy = { cli: 'claude', session_id: 's-1', title: 'Fixing the camera', cwd: '/elsewhere/game', last_used_at: null };
  const other = answered('h2', [repo('/elsewhere/game', { project_id: null, project: null, sources: ['session'], busy_sessions: [busy] })]);
  assert.deepEqual(skipped({ hosts: [answered('h1', [repo('/game')]), other] }), {
    code: 'in_use', what: 'session', host: 'H2', title: 'Fixing the camera', path: '/sessions/h2/claude/s-1',
  });
  assert.equal(skipped({ hosts: [answered('h1', [repo('/game')]), other], manual: true }).code, 'in_use', '"run now" does not start beside a running turn');

  const recent = (at) => answered('h1', [repo('/game', { last_session: { cli: 'codex', session_id: 's-2', title: 'Terminal', cwd: '/game', last_used_at: iso(at) } })]);
  const used = skipped({ hosts: [recent(NOW - 10 * 60_000)] });
  assert.deepEqual([used.what, used.until], ['recent_session', iso(NOW - 10 * 60_000 + RECENT_USE_MS)], 'a session opened in a terminal has no turn state; its record is what there is');
  assert.equal(decide(input({ hosts: [recent(NOW - RECENT_USE_MS)] })).start, true);
  assert.equal(decide(input({ hosts: [recent(NOW - 10 * 60_000)], manual: true })).start, true);
  const own = new Map([[sessionKey('h1', 'codex', 's-2'), NOW - 10 * 60_000]]);
  assert.equal(usedOnHosts([recent(NOW - 10 * 60_000)], project, new Map([['h1', '/game']]), own, NOW), null, 'the run that just ended is not somebody else');
  assert.equal(usedOnHosts([recent(NOW)], project, new Map([['h1', '/game']]), own, NOW)?.what, 'recent_session', 'unless a person went on in it');

  const ticket = { code: 'in_use', what: 'ticket', title: 'Fix it', path: '/tickets?ticket=t1' };
  assert.deepEqual(skipped({ activity: ticket }), ticket);
  assert.equal(skipped({ activeRun: { status: 'running', until: null, host: null } }).code, 'running');
  assert.deepEqual(skipped({ activeRun: { status: 'waiting', until: NOW + HOUR, host: null } }), { code: 'run_waiting', until: iso(NOW + HOUR) });
  assert.deepEqual(skipped({ activeRun: { status: 'waiting', until: NOW - HOUR, host: 'H1' } }), { code: 'run_waiting', host: 'H1' }, 'it could go on, but another run works on its host');
});

test('a host that is on but does not answer is not "nothing runs there"', () => {
  assert.equal(hostState(unanswered('h2', 'timeout'), NOW), 'silent');
  assert.equal(hostState(unanswered('h2', 'unsupported'), NOW), 'silent', 'an old manager that cannot answer');
  assert.equal(hostState(unanswered('h2', 'offline', NOW - HOST_SILENT_MS + 1), NOW), 'silent', 'just disconnected: it may be restarting');
  assert.equal(hostState(unanswered('h2', 'offline', NOW - HOST_SILENT_MS), NOW), 'off');
  assert.equal(hostState(unanswered('h2', 'offline', null), NOW), 'off');

  const hosts = (second) => [answered('h1', [repo('/game')]), second];
  const both = new Map([['h1', '/game'], ['h2', '/other/game']]);
  assert.deepEqual(skipped({ hosts: hosts(unanswered('h2', 'timeout')), folders: both }), { code: 'host_silent', host: 'H2', detail: 'no answer' });
  assert.equal(decide(input({ hosts: hosts(unanswered('h2', 'offline', NOW - DAY)), folders: both })).start, true, 'a switched-off host runs nothing');
  assert.equal(skipped({ hosts: hosts(unanswered('h2', 'timeout')) }).code, 'host_silent', 'never looked at it: unknown');
  // 이 프로젝트가 없다고 확인한 호스트가 잠시 답하지 않는다고 모두 세우지 않는다.
  const absent = { h2: { host: 'H2', checked_at: iso(NOW - DAY), present: false, path: '', branch: '', head: '', unpushed: 0, tips: [] } };
  assert.equal(decide(input({ hosts: hosts(unanswered('h2', 'timeout')), sightings: absent })).start, true);
  assert.equal(silentHost(hosts(unanswered('h2', 'timeout')), new Map(), { h2: { ...absent.h2, checked_at: iso(NOW - 8 * DAY) } }, NOW)?.code, 'host_silent', 'that is trusted for a week');
  assert.equal(silentHost(hosts(unanswered('h2', 'timeout')), new Map(), { h2: { ...absent.h2, present: true } }, NOW)?.code, 'host_silent');
  const cut = answered('h1', [], { skipped: [{ path: '/game', reason: 'time_budget' }] });
  assert.deepEqual(skipped({ hosts: [cut] }), { code: 'host_silent', host: 'H1', detail: 'time_budget' }, 'a folder the manager had no time for was not examined');
});

test('work of others in the folder, another branch or an unfinished state: skipped with the reason', () => {
  const at = (over, repoOver = {}) => skipped({ hosts: [answered('h1', [repo('/game', { main: tree('/game', over), ...repoOver })])] });
  assert.deepEqual(at({ unstaged: 2, untracked: 2, unstaged_files: ['a.ts', 'b.ts'], untracked_files: ['.awb/x', 'c.ts'] }), { code: 'dirty', host: 'H1', count: 3, files: ['a.ts', 'b.ts', 'c.ts'] });
  assert.deepEqual(uncommittedChanges(normalizeHostResult({ repositories: [repo('/g', { main: tree('/g', { untracked: 1, untracked_files: ['.awb/'] }) })] }).repositories[0].main), { count: 0, files: [] }, 'AWB\'s own folder is not work');
  assert.deepEqual(at({ branch: 'feature' }), { code: 'repo_state', host: 'H1', detail: 'other_branch', branch: 'feature' });
  assert.equal(at({ branch: null, detached: true }).detail, 'detached');
  assert.equal(at({ operation: 'rebase' }).detail, 'operation');
  assert.equal(at({ ahead: 1, behind: 1 }).detail, 'diverged');
  assert.equal(at({ error: 'timeout' }).detail, 'unreadable');
  assert.equal(skipped({ hosts: [answered('h1', [])] }).detail, 'missing');
  assert.equal(skipped({ hosts: [answered('h1', [], { skipped: [{ path: '/game', reason: 'not_git' }] })] }).detail, 'not_git');
  assert.equal(folderProblem(answered('h1', [repo('/game', { main: tree('/game', { behind: 4 }) })]), project, '/game'), null, 'only behind: the session pulls');
  assert.equal(workBranch({ default_branch: '' }, 'master'), 'master', 'no default branch set: main or master');
  assert.equal(workBranch({ default_branch: 'trunk' }, 'main'), null);

  const elsewhere = { h2: { host: 'H2', checked_at: iso(NOW - 40 * DAY), present: true, path: '/g', branch: 'main', head: 'x', unpushed: 2, tips: [] } };
  assert.deepEqual(skipped({ sightings: elsewhere }), { code: 'unpushed_elsewhere', host: 'H2', count: 2 }, 'also when that host is switched off now');
  assert.equal(unpushedElsewhere({ ...project, repo_url: '' }, 'h1', elsewhere), null, 'without a shared remote nothing can diverge');
});

test('the branch: a session can only be opened on main or master, and a pull request gets its own worktree', () => {
  const on = (branch) => ({ project: { ...project, default_branch: branch }, hosts: [answered('h1', [repo('/game', { main: tree('/game', { branch }) })])] });
  assert.deepEqual(skipped(on('big-rewrite')), { code: 'base_branch', branch: 'big-rewrite' });
  assert.deepEqual(skipped({ ...on('big-rewrite'), hosts: null, manual: true }), { code: 'base_branch', branch: 'big-rewrite' }, 'known without asking a host, and "run now" does not pass over it');
  assert.equal(decide(input(on('master'))).branch, 'master');
  const workflow = (use_pr, completion_default) => sessionWorkflow({ use_pr, completion_default });
  assert.deepEqual([workflow(true, 'push'), workflow(true, 'deploy'), workflow(true, 'commit'), workflow(false, 'push')], ['pr', 'pr', 'main', 'main'], 'nothing is pushed: there is no pull request either');
});

test('not enough disk: the tightest disk of the folder or the home counts, and unknown is not full', () => {
  const disk = (over) => ({ path: '/', home: false, folders: [], free_bytes: 500 * GB, total_bytes: 1000 * GB, ...over });
  const withDisks = (...disks) => ({ hosts: [answered('h1', [repo('/game')], { disks })] });
  assert.deepEqual(skipped(withDisks(disk({ home: true, free_bytes: 12.7 * GB }), disk({ path: '/data', folders: ['/game'] }))), { code: 'low_disk', host: 'H1', count: 12 });
  assert.equal(skipped(withDisks(disk({ home: true }), disk({ path: '/data', folders: ['/game'], free_bytes: 29 * GB }))).code, 'low_disk');
  assert.equal(decide(input(withDisks(disk({ home: true }), disk({ path: '/other', folders: ['/x'], free_bytes: GB })))).start, true, 'another disk does not matter');
  assert.equal(lowDisk(answered('h1', []), '/game', 30), null, 'a manager that does not tell: the session looks for itself');
  assert.equal(decide(input({ ...withDisks(disk({ home: true, free_bytes: 5 * GB })), minFreeGb: 0 })).start, true);
});

test('a project that chose its own agents says what became of them, and never leaves it to the common ones', () => {
  const [on, off] = [{ name: 'On', enabled: true }, { name: 'Off', enabled: false }];
  for (const own of [false, true]) assert.equal(nobodyOn([off, on], own), null);
  assert.deepEqual(nobodyOn([off], false), { code: 'no_agent' });
  assert.deepEqual(nobodyOn([off, { name: 'Away', enabled: false }], true), { code: 'chosen_off', agent: 'Off, Away' });
  assert.deepEqual(nobodyOn([], true), { code: 'chosen_gone' });
  assert.deepEqual(skipped({ nobody: nobodyOn([], true), agents: [] }), { code: 'chosen_gone' });

  const agents = [{ id: 'a', common: true }, { id: 'b', common: false }, { id: 'c', common: true }];
  const taken = (auto_agent_ids) => projectAgents(agents, { auto_agent_ids }).map((item) => item.id);
  assert.deepEqual([taken(null), taken(undefined), taken(['b']), taken(['c', 'b']), taken(['gone']), taken([])], [['a', 'c'], ['a', 'c'], ['b'], ['c', 'b'], [], []], 'its own in the order they were chosen');
  const projects = [{ name: 'common', auto_agent_ids: null }, { name: 'only b', auto_agent_ids: ['b', 'gone'] }, { name: 'b and c', auto_agent_ids: ['b', 'c'] }];
  assert.deepEqual(['a', 'b', 'c'].map((id) => projectsLeftBy(id, agents, projects).map((item) => item.name)), [[], ['only b'], []]);
});

test('agents: folder, rest and slots', () => {
  assert.equal(skipped({ paused: true }).code, 'paused');
  assert.deepEqual(skipped({ nobody: nobodyOn([], false), agents: [] }), { code: 'no_agent' });
  assert.deepEqual(skipped({ agents: [] }), { code: 'no_folder', host: 'H1' });
  assert.deepEqual(skipped({ agents: [], agent_hosts: ['H1', 'H2', 'H1', ''] }), { code: 'no_folder', host: 'H1, H2' });
  assert.deepEqual(skipped({ agents: [], agent_hosts: [''] }), { code: 'no_folder' }, 'the host of the only agent was removed');
  assert.equal(skipped({ agents: [agent({ active: 1 })] }).code, 'no_slot');
  assert.deepEqual(skipped({ agents: [agent({ rest_until: NOW + HOUR, rest_code: 'limit', rest_reason: 'resets 9am' })] }),
    { code: 'agent_resting', agent: 'Night', until: iso(NOW + HOUR), what: 'limit', detail: 'resets 9am' });
  assert.equal(decide(input({ agents: [agent({ rest_until: NOW })] })).start, true, 'the rest is over');
  const second = agent({ id: 'agent-2', name: 'Second', host_id: 'h2', host_name: 'H2', folder: '/g2' });
  const two = { hosts: [answered('h1', [repo('/game')]), answered('h2', [repo('/g2')])], folders: new Map([['h1', '/game'], ['h2', '/g2']]) };
  assert.equal(decide(input({ ...two, agents: [agent({ rest_until: NOW + HOUR }), second] })).agent.id, 'agent-2', 'another agent takes over while one rests');
  const unusable = agent({ problem: 'cli_not_unattended' });
  assert.deepEqual(skipped({ agents: [unusable] }), { code: 'agent_unusable', agent: 'Night', host: 'H1', what: 'cli_not_unattended' });
  assert.equal(skipped({ agents: [unusable], commit: commit(NOW - HOUR), hosts: null }).code, 'agent_unusable', 'said at once, not after the interval');
  assert.equal(decide(input({ ...two, agents: [unusable, second] })).agent.id, 'agent-2', 'another agent takes its place');
  assert.equal(skipped({ ...two, agents: [unusable, { ...second, active: 1 }] }).code, 'no_slot', 'what the others wait for is the reason');
  const off = { ...two, hosts: [unanswered('h1', 'offline', null), answered('h2', [repo('/g2')])] };
  assert.equal(decide(input({ ...off, agents: [agent(), second] })).agent.id, 'agent-2');
  assert.deepEqual(skipped({ ...off, agents: [agent()] }), { code: 'host_offline', host: 'H1' });
  assert.deepEqual(skipped({ remoteError: 'HTTP 404' }), { code: 'remote_unreadable', detail: 'HTTP 404' });

  assert.equal(freeSlot([], 2), 0);
  assert.equal(freeSlot([1], 2), 0, 'the lowest free one');
  assert.equal(freeSlot([0, 1], 2), null);
  assert.equal(freeSlot([5], 1), null, 'a lowered limit starts nothing until the runs above it end');
  assert.deepEqual(inTurn([
    { name: 'b', last_run_at: NOW, last_commit_at: 1 }, { name: 'a', last_run_at: NOW - DAY, last_commit_at: 9 },
    { name: 'new-later', last_run_at: null, last_commit_at: 5 }, { name: 'new', last_run_at: null, last_commit_at: 2 },
  ]).map((item) => item.name), ['new', 'new-later', 'a', 'b']);
});

test('agents take turns: not the one of last time, then another model, then the one that started longest ago', () => {
  const opus = (over = {}) => agent({ id: 'opus', name: 'Opus', last_start: NOW - HOUR, ...over });
  const astra = (over = {}) => agent({ id: 'astra', name: 'Astra', cli: 'codex', model: 'astra', last_start: NOW - 5 * HOUR, ...over });
  const ranBy = ({ id, cli, model }, over = {}) => ({ status: 'done', outcome: 'committed', at: NOW - 30 * DAY, agent_id: id, cli, model, ...over });
  const picked = (agents, over = {}) => decide(input({ agents, ...over })).agent?.id;

  // 처음 도는 프로젝트 — 마지막으로 시작한 지 가장 오래된 쪽. 아직 일한 적이 없으면 그쪽이 먼저다.
  assert.equal(picked([opus(), astra()]), 'astra');
  assert.equal(picked([opus({ last_start: NOW - DAY }), astra()]), 'opus');
  assert.equal(picked([opus(), astra({ last_start: null })]), 'astra');
  assert.equal(picked([opus({ last_start: null }), astra({ last_start: null })]), 'opus', 'nobody worked yet: the order they were added in');
  // 지난번에 한 쪽이 아닌 쪽 — 누가 더 오래 쉬었든.
  assert.equal(picked([opus(), astra()], { lastRun: ranBy(astra()) }), 'opus');
  assert.equal(picked([opus({ last_start: NOW - DAY }), astra()], { lastRun: ranBy(opus()) }), 'astra');

  // 셋 — 다른 호스트의 같은 모델은 지난번과 같은 눈이다.
  const places = { hosts: [answered('h1', [repo('/game')]), answered('h2', [repo('/g2')])], folders: new Map([['h1', '/game'], ['h2', '/g2']]) };
  const second = (over = {}) => agent({ id: 'opus-2', name: 'Opus 2', host_id: 'h2', host_name: 'H2', folder: '/g2', last_start: NOW - DAY, ...over });
  const three = (over = {}, lastRun = ranBy(opus())) => picked([opus(), second(), astra(over)], { ...places, lastRun });
  assert.equal(three(), 'astra', 'another model, although the other Opus has waited longer');
  assert.equal(three({ active: 1 }), 'opus-2', 'no other model is free: at least another agent');
  assert.equal(picked([opus(), second()], { ...places, lastRun: ranBy(astra()) }), 'opus-2', 'both are another model: the one that started longest ago');
  assert.equal(three({}, ranBy({ id: 'gone', cli: 'codex', model: 'astra' })), 'opus-2', 'the agent of last time no longer exists, its model still counts');
  assert.equal(three({}, ranBy({ id: 'gone', cli: 'claude', model: null })), 'astra', 'an old record without a model: the CLI decides');
  assert.equal(picked([opus(), second({ model: 'sonnet', last_start: NOW })], { ...places, lastRun: ranBy({ id: 'gone', cli: 'claude', model: 'opus' }) }), 'opus-2', 'the same CLI with another model is another model');

  // 차례인 쪽이 맡을 수 없으면 기다리지 않는다 — 지난번에 한 쪽이라도 맡는다.
  const turn = { lastRun: ranBy(opus()) };
  for (const [why, over] of Object.entries({ resting: { rest_until: NOW + 3 * DAY, rest_code: 'limit' }, busy: { active: 1 }, 'not at home': { host_id: 'h2', host_name: 'H2' } })) {
    assert.equal(picked([opus(), astra(over)], { ...turn, hosts: [answered('h1', [repo('/game')]), unanswered('h2', 'offline', null)] }), 'opus', why);
  }
  assert.equal(picked([opus(), astra({ host_id: 'h2', folder: '/g2' })], { ...turn, ...places, hosts: [places.hosts[0], answered('h2', [repo('/g2', { main: tree('/g2', { staged: 1 }) })])] }), 'opus', 'changes of others in its folder');
  const dirty = [answered('h1', [repo('/game', { main: tree('/game', { staged: 1 }) })])];
  assert.equal(skipped({ agents: [opus(), astra()], ...turn, hosts: dirty }).code, 'dirty', 'nobody can: the reason, whoever has the turn');
});

test('a limit for one host counts the runs of all its agents', () => {
  const pair = (host_active, over = {}) => [agent({ active: 1, host_active }), agent({ id: 'agent-2', name: 'Day', host_active, ...over })];
  assert.equal(decide(input({ agents: pair(1) })).agent.id, 'agent-2', 'no limit: each agent has its own slots');
  assert.deepEqual(skipped({ agents: pair(1), maxPerHost: 1 }), { code: 'host_full', host: 'H1', count: 1 });
  assert.deepEqual(skipped({ agents: pair(1), maxPerHost: 1, hosts: null }), { code: 'host_full', host: 'H1', count: 1 }, 'known without asking a host');
  assert.equal(skipped({ agents: pair(1), maxPerHost: 1, manual: true }).code, 'host_full', '"run now" does not pass over it');
  assert.equal(decide(input({ agents: pair(1), maxPerHost: 2 })).agent.id, 'agent-2');
  assert.equal(skipped({ agents: pair(2, { active: 1 }), maxPerHost: 1 }).code, 'no_slot', 'every agent works: that is the nearer reason');
  const elsewhere = { hosts: [answered('h1', [repo('/game')]), answered('h2', [repo('/g2')])], folders: new Map([['h1', '/game'], ['h2', '/g2']]) };
  assert.equal(decide(input({ agents: [...pair(1), agent({ id: 'agent-3', host_id: 'h2', host_name: 'H2', folder: '/g2' })], maxPerHost: 1, ...elsewhere })).agent.id, 'agent-3', 'each host has its own places');

  const run = (host_lock, over = {}) => ({ manager_id: 'h1', status: 'running', host_lock, ...over });
  const place = (active, max) => hostPlace(active, 'h1', max)?.host_lock;
  assert.deepEqual([place([], 1), place([run('h1#0')], 1), place([run('h1#0')], 2), place([run('h1#1')], 2)], ['h1#0', undefined, 'h1#1', 'h1#0']);
  assert.equal(place([run('h1#0'), run(null)], null), null, 'no limit: nothing to hold');
  assert.equal(place([run('h2#0', { manager_id: 'h2' })], 1), 'h1#0');
  assert.equal(place([run(null, { status: 'waiting' })], 1), 'h1#0', 'a run that waits for days has left its place');
  assert.equal(place([run('h1#0', { status: 'waiting' })], 1), undefined, 'one that goes on in a moment has not');
  // 한도를 정하기 전에 시작한 실행은 번호가 없다 — 그래도 센다.
  assert.deepEqual([place([run(null)], 1), place([run(null)], 2), place([run(null), run('h1#0')], 2), place([run(null), run('h1#0')], 3)], [undefined, 'h1#0', undefined, 'h1#1']);
  assert.equal(place([run('h1#3')], 1), undefined, 'a lowered limit starts nothing until the runs above it end');
  assert.deepEqual(agentSlot([{ agent_id: 'a', slot_lock: 'a#0' }, { agent_id: 'b', slot_lock: 'b#1' }], 'a', 2), { slot_lock: 'a#1' });
});

test('the same repository under different addresses, and other repositories', () => {
  for (const url of ['git@github.com:Acme/Game.git', 'https://github.com/acme/game/', 'ssh://git@github.com:22/acme/game.git', 'https://***@github.com/acme/game.git']) {
    assert.equal(remoteKey(url), 'github.com/acme/game', url);
  }
  assert.notEqual(remoteKey('https://github.com/acme/game-tools'), remoteKey('https://github.com/acme/game'));
  assert.equal(remoteKey('E:/repos/game'), 'e:/repos/game');
});

test('options: both on is one run that does both, and values outside the range are refused', () => {
  assert.equal(autoRunKind({ auto_improve: true, auto_qa: true }), 'both');
  assert.equal(autoRunKind({ auto_improve: true }), 'improve');
  assert.equal(autoRunKind({ auto_qa: 1 }), 'qa');
  assert.equal(autoRunKind({ auto_improve: 0, auto_qa: false }), null);
  assert.deepEqual([72, '24', 0, 1.5, 'soon', null, 8760, 8761].map(autoIntervalHours), [72, 24, null, null, null, null, 8760, null]);
  assert.equal(integerWithin(true, 0, 5), null);
});

test('the result of a run: whether it committed is read from the folder, not from what the session says', () => {
  const run = { base_head: 'a', started_at: NOW - HOUR, workflow: 'main' };
  const end = (reported, folder, over = {}) => { const result = runEnd(reported, folder, { ...run, ...over }); return result.unfounded ? 'claimed' : result.outcome; };
  const same = { head: 'a', last_commit_at: iso(NOW - 5 * DAY) };
  const fresh = { head: 'b', last_commit_at: iso(NOW) };
  const pulled = { head: 'b', last_commit_at: iso(NOW - 2 * DAY) };
  const undated = { head: 'b', last_commit_at: null };
  assert.deepEqual(['committed', 'no_change', null].map((reported) => end(reported, fresh)), ['committed', 'committed', 'committed'], 'a commit made during the run');
  assert.deepEqual(['committed', 'no_change', null].map((reported) => end(reported, same)), ['claimed', 'no_change', 'no_change'], 'no commit');
  assert.deepEqual(['committed', 'no_change', null].map((reported) => end(reported, pulled)), ['claimed', 'no_change', 'no_change'], 'only brought up to date with the remote');
  assert.deepEqual(runEnd('committed', same, run), { outcome: 'no_change', unfounded: true });
  assert.deepEqual(['committed', 'no_change', null].map((reported) => end(reported, undated)), ['committed', 'no_change', 'committed'], 'an older manager gives no commit time: the session is believed');
  assert.deepEqual([null, { ...same, head: '' }].map((folder) => end('committed', folder)), ['committed', 'committed'], 'the folder could not be looked at');
  assert.equal(end('committed', same, { workflow: 'pr' }), 'committed', 'a pull request is made in a worktree of its own');
  assert.equal(end('committed', same, { base_head: '' }), 'committed');
  assert.equal(end('blocked', fresh), 'blocked', 'committed something, but could not finish');
  assert.equal(end('committed', { head: 'b', last_commit_at: iso(NOW - HOUR - 20 * 60_000) }), 'committed', 'the clock of the host may be a little behind');
});

test('usage limits and login problems are read from what the CLI says; an unreadable reset time stays unknown', () => {
  const at = (text) => parseResetTime(text, NOW, 'Asia/Seoul');
  // NOW = 2026-12-28 12:00 KST (월요일).
  assert.equal(at("You've hit your session limit · resets 3pm (Asia/Seoul)"), NOW + 3 * HOUR);
  assert.equal(at("You've hit your weekly limit · resets Dec 30, 9am (Asia/Seoul)"), Date.UTC(2026, 11, 30, 0, 0));
  assert.equal(at('Usage limit reached. Try again in 2 days 3 hours.'), NOW + 51 * HOUR);
  assert.equal(at('resets at 1:30 PM'), NOW + 1.5 * HOUR, 'the account\'s zone when none is named');
  assert.equal(at('resets 11am'), NOW + 23 * HOUR, 'already past today: tomorrow');
  assert.equal(at('limit reached, try again later'), null);
  assert.equal(at('resets Mar 3, 9am'), null, 'further away than any limit lasts');
  assert.deepEqual(classifyFailure('You have hit your usage limit.', NOW, 'UTC'), { kind: 'limit', resets_at: null });
  const windows = { windows: [{ used_percent: 100, resets_at: (NOW + 5 * HOUR) / 1000 }, { used_percent: 100, resets_at: iso(NOW + 3 * DAY) }, { used_percent: 40, resets_at: iso(NOW + 6 * DAY) }] };
  assert.equal(resetOfWindows(windows, NOW), NOW + 3 * DAY, 'every used-up window has to reset');
  assert.deepEqual(classifyFailure('usage limit reached', NOW, 'UTC', windows), { kind: 'limit', resets_at: NOW + 3 * DAY });
  for (const text of ['Not logged in · Please run /login', 'Invalid API key', 'OAuth token has expired', 'API Error: 401 Unauthorized']) assert.equal(classifyFailure(text, NOW, 'UTC').kind, 'login', text);
  for (const text of ['Internal error', 'API Error: 529 overloaded', 'The build failed with 3 errors']) assert.equal(classifyFailure(text, NOW, 'UTC').kind, 'error', text);
  // 실제 매니저가 실패한 턴에 싣는 글. 사람에게는 CLI 의 문장만 보인다.
  const raw = "Internal error: You've hit your 5-hour limit · resets 2:22pm (Asia/Seoul)\nACP code: -32603";
  assert.deepEqual(classifyFailure(raw, NOW, 'UTC'), { kind: 'limit', resets_at: NOW + 2 * HOUR + 22 * 60_000 });
  assert.equal(failureText(raw), "You've hit your 5-hour limit · resets 2:22pm (Asia/Seoul)");
  assert.equal(failureText('Overloaded\nHTTP 529 · ACP code: -32603\nThe provider reported a server error.'), 'Overloaded\nHTTP 529\nThe provider reported a server error.');
  assert.equal(failureText('ACP code: -32603'), 'ACP code: -32603', 'nothing else to show');
});

const order = (over = {}) => ({
  run_id: 'run-1', kind: 'both', project: 'Game', cwd: '/game', branch: 'main', completion: 'commit', workflow: 'main', instructions: 'Use Korean texts.', min_free_gb: 30, past: [], ...over,
});

test('the order: what to do, how far to go, what never to do, and no waiting for an answer', () => {
  const both = composeAutoRunOrder(order({ past: [{ at: new Date(NOW - 4 * DAY), kind: 'improve', status: 'done', outcome: 'committed', summary: 'Faster start.', proposals: ['Rebalance level 3'], decisions: [] }] }), 'ko');
  assert.ok(both.startsWith(`${AUTO_RUN_PROMPT_PREFIX} 자동 QA·개선 · Game`));
  assert.ok(both.indexOf('자동 QA: ') < both.indexOf('자동 개선: '), 'QA first, then the improvement, in one session');
  for (const part of ['질문이나 승인을 기다리며 멈추지 말고', 'finish_auto_run(run_id="run-1")', '30GB', '아트 컨셉', '스토어 공개', '운영 데이터', '권한이나 키', 'Use Korean texts.', '2026-12-24 자동 개선: 커밋함 — Faster start.', '남긴 제안: Rebalance level 3', '큰 사본']) {
    assert.ok(both.includes(part), part);
  }
  assert.match(both, /확인한 뒤 커밋합니다\. push 하지 않습니다\./);
  const text = (over, lang = 'ko') => composeAutoRunOrder(order(over), lang);
  assert.match(text({ completion: 'push' }), /커밋하고 push 합니다\./);
  assert.doesNotMatch(text({ completion: 'push' }), /배포하고/);
  assert.match(text({ completion: 'deploy' }), /배포된 것을 확인합니다/);
  for (const lang of ['ko', 'en']) {
    const [folder, worktree] = [text({ completion: 'push' }, lang), text({ completion: 'push', workflow: 'pr' }, lang)];
    assert.ok(folder.includes('/game') && folder.includes('git pull --ff-only') && !folder.includes('pull request'), lang);
    assert.ok(worktree.includes('pull request') && worktree.includes('git merge --ff-only origin/main') && !worktree.includes('/game') && !worktree.includes('git pull'), `${lang}: that session does not work in the project folder`);
  }
  assert.ok(!text({ kind: 'qa' }).includes('개선을 하나 고릅니다'));
  assert.ok(!text({ kind: 'improve' }).includes('list_qa_scenarios'));
  const en = text({ completion: 'deploy' }, 'en');
  assert.match(en, /do not stop to wait for an answer/);
  assert.doesNotMatch(en.replace(AUTO_RUN_PROMPT_PREFIX, ''), /[가-힣]/, 'the English order is English');
  assert.ok(composeResume('limit', order(), 'ko').endsWith(composeAutoRunOrder(order(), 'ko')), 'a continued run gets the order again; the first one may never have arrived');
  assert.match(composeReportReminder('run-1', 'en'), /finish_auto_run\(run_id="run-1"\)/);
  assert.match(composeLeftoverReminder('run-1', { count: 5, files: ['a', 'b'] }, 'ko'), /5개 남아 있습니다 \(a, b, …\)/);
  assert.match(composeNoCommitReminder('run-1', 'master', 'ko'), /master 에는 새 커밋이 없습니다.*finish_auto_run\(run_id="run-1"\)/s);
  assert.match(composeNoCommitReminder('run-1', 'master', 'en'), /master in this folder has no new one.*finish_auto_run\(run_id="run-1"\)/s);
});

const finishedRun = (over = {}) => ({
  id: 'run-1', project_id: 'p1', project_name: 'Game', agent_id: 'agent-1', agent_name: 'Night', manager_id: 'h1', host_name: 'H1', cli: 'claude', session_id: 's-9',
  kind: 'improve', trigger: 'auto', status: 'done', outcome: 'committed', summary: 'Faster start.', decisions: [], proposals: [], error_code: null, error: null,
  started_at: new Date(NOW - 42 * 60_000), finished_at: new Date(NOW), created_at: new Date(NOW - HOUR), ...over,
});

test('every reason, rest, repository state and run error the code can produce has a Korean and an English sentence', () => {
  const source = (file) => readFileSync(new URL(`../src/modules/auto-runs/${file}`, import.meta.url), 'utf8');
  const all = ['auto-run-rules.ts', 'auto-run-observer.service.ts', 'auto-run-activity.ts', 'auto-run-scheduler.service.ts'].map(source).join('\n');
  const codes = new Set([...all.matchAll(/code: '([a-z_]+)'/g)].map((match) => match[1]).concat(['running', 'run_waiting']));
  assert.ok(codes.size >= 15, [...codes].join(', '));
  const sample = { host: 'H1', agent: 'Night', what: 'limit', until: iso(NOW), count: 3, detail: 'missing', title: 'T', branch: 'dev' };
  const runner = source('auto-run-runner.service.ts');
  const errors = new Set([...runner.matchAll(/error_code: (?:run\.error_code \?\? )?'([a-z_]+)'/g), ...runner.matchAll(/release\(\w+, '([a-z_]+)'/g), ...runner.matchAll(/release: '([a-z_]+)'/g), ...runner.matchAll(/hold\(\w+, '([a-z_]+)'/g)].map((match) => match[1]).concat(['left_changes', 'no_report']));
  assert.ok(errors.size >= 18, [...errors].join(', '));
  const union = readFileSync(new URL('../src/modules/agent-sessions/agent-sessions.service.ts', import.meta.url), 'utf8').match(/type UnattendedProblem = ([^;]+);/)[1];
  const problems = [...union.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
  assert.equal(problems.length, 3, union);
  for (const lang of ['ko', 'en']) {
    for (const code of codes) {
      const sentence = skipText({ code, ...sample }, lang, 'Asia/Seoul');
      assert.notEqual(sentence, code, `${lang}: ${code}`);
      assert.doesNotMatch(sentence, /undefined|null|\[object/, `${lang}: ${code}`);
      assert.equal(/[가-힣]/.test(sentence), lang === 'ko', `${lang}: ${sentence}`);
    }
    const states = [...all.matchAll(/detail: '([a-z_]+)'/g)].map((match) => match[1]).filter((detail) => detail !== 'time_budget').concat(['not_git', 'bare']);
    for (const detail of states) assert.notEqual(skipText({ code: 'repo_state', host: 'H1', detail }, lang, 'UTC'), `H1${lang === 'ko' ? ' —' : ':'} ${detail}`, `${lang}: ${detail}`);
    for (const what of [...all.matchAll(/what: '([a-z_]+)'/g), ...all.matchAll(/note\([^)]*?, '([a-z_]+)',/g)].map((match) => match[1])) {
      assert.doesNotMatch(skipText({ code: 'in_use', what, host: 'H1' }, lang, 'UTC'), /undefined/, what);
    }
    for (const code of errors) assert.notEqual(runErrorText(code, lang), code, `${lang}: ${code}`);
    for (const code of problems) {
      assert.notEqual(unusableText(code, 'H1', lang), code, `${lang}: ${code}`);
      assert.ok(skipText({ code: 'agent_unusable', agent: 'Night', host: 'H1', what: code }, lang, 'UTC').includes(unusableText(code, 'H1', lang)));
    }
  }
  assert.equal(skipText({ code: 'recent_commit', until: iso(NOW), host: 'H2' }, 'en', 'Asia/Seoul').includes('unpushed commit on H2'), true);
});

test('report texts: what the user has to decide comes first, a day is one line plus the runs', () => {
  const block = runBlock(finishedRun({ decisions: ['Which login?'], proposals: ['a', 'b', 'c', 'd', 'e', 'f'] }), 'ko');
  assert.match(block, /^Game · 자동 개선 · 커밋함 · Night \(H1\) · 42분\nFaster start\./);
  assert.match(block, /사용자가 정할 것:\n- Which login\?/);
  assert.match(block, /- 그 밖에 1건/);
  assert.match(block, /세션: \/sessions\/h1\/claude\/s-9/);
  assert.match(noticeHeadline(finishedRun({ decisions: ['x', 'y'] }), 'ko'), /정해 주실 것이 2건/);
  assert.match(noticeHeadline(finishedRun({ status: 'failed', outcome: null }), 'ko'), /이어서 실패했습니다/);
  assert.match(noticeHeadline(finishedRun({ error_code: 'login' }), 'en'), /login problem/);
  const runs = [finishedRun(), finishedRun({ outcome: 'no_change' }), finishedRun({ status: 'failed', outcome: null, error_code: 'host_gone' })];
  const blocked = [{ name: 'Site', skip: { code: 'dirty', host: 'H1', count: 2, files: ['a.ts'] } }];
  assert.equal(digestHeadline(runs, blocked, 'ko'), '자동 실행 하루 보고: 3건 (커밋함 1건, 고칠 것 없음 1건, 실패 1건), 막혀 있는 프로젝트 1곳.');
  assert.match(digestDetail(runs, blocked, 'ko', 'Asia/Seoul'), /^사람이 풀어야 시작할 수 있는 프로젝트:\n- Site: H1 의 폴더에 커밋하지 않은 변경이 2개 있습니다: a\.ts\n\nGame · /);
});

test('the daily report never loses a run: the more there are, the shorter each one is', () => {
  const long = (n, over = {}) => finishedRun({
    project_name: `Game ${n}`, summary: `Run ${n}. ${'What changed and how it was checked. '.repeat(40)}`, proposals: Array.from({ length: 8 }, (_, i) => `Proposal ${i} ${'in detail '.repeat(60)}`), ...over,
  });
  const day = (count) => Array.from({ length: count }, (_, n) => long(n, n % 3 ? {} : { status: 'failed', outcome: null, error_code: 'turn_failed', error: 'The model did not answer. '.repeat(30) }));
  const blocked = Array.from({ length: 12 }, (_, n) => ({ name: `Site ${n}`, skip: { code: 'dirty', host: 'H1', count: 3, files: ['src/a-rather-long-file-name.ts', 'src/another-long-file-name.ts', 'README.md'] } }));
  for (const lang of ['ko', 'en']) {
    for (const count of [1, 3, 8, 30]) {
      const text = digestDetail(day(count), blocked, lang, 'Asia/Seoul');
      assert.ok(text.length <= PROJECT_CHECK_REPORT_CHARS, `${lang}, ${count} runs: ${text.length} characters`);
      for (let n = 0; n < count; n += 1) assert.match(text, new RegExp(`^Game ${n} · `, 'm'), `${lang}: run ${n} of ${count}`);
      for (const item of blocked) assert.ok(text.includes(`- ${item.name}: `), item.name);
    }
    assert.match(digestDetail(day(1), [], lang, 'Asia/Seoul'), /Proposal 4 in detail/, 'a single run keeps its proposals');
    assert.match(digestDetail(day(10), [], lang, 'Asia/Seoul'), lang === 'ko' ? /제안 8건/ : /Proposals: 8/, 'what is left out is at least counted');
  }
});
