// Project check — docs/project-check.md. 서버가 Account 의 Runtime Host 마다 `project_check` RPC 를 보내 끝나지 않은
// git 상태를 모으고, MCP `check_host_projects` 와 operator 의 정기 점검이 그 결과를 쓴다.
//
// 고정하는 것:
//   1. Host 마다 그 Account 에 등록된 project 폴더만 실어 묻는다. 꺼진 Host · 옛 매니저 · 답 없는 Host 는 "확인 못 함"
//      으로 남고 나머지는 답한다. 다른 Account 의 Host 는 묻지도 보이지도 않는다.
//   2. 답은 그 요청을 받은 Host 의 키로만 받는다.
//   3. 정기 점검은 프로젝트 점검 전담 operator 에게 작업 보고로 간다 — 작업 중인 저장소는 빠지고, 남은 것이 없으면
//      보고하지 않으며, 주기가 지나기 전에는 다시 돌지 않는다. operator 가 요약하면 사용자에게 알림이 간다.
//
// 실행: node --test test/project-check.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createUser, runtimeHostKeyForAgent } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { openSseStream } from './helpers/sse-listener.mjs';

// 답을 Host 키로 확인하는 경로를 본다 — dev 모드는 키 검증을 건너뛴다.
process.env.AGENT_DEV_MODE = 'false';

const HOUR = 60 * 60_000;

const tree = (path, over = {}) => ({
  path, branch: 'main', detached: false, head: 'a'.repeat(40), upstream: 'origin/main', upstream_gone: false,
  ahead: 0, behind: 0, remote_checked: true, unpushed_commits: null, staged: 0, unstaged: 0, untracked: 0, conflicted: 0,
  staged_files: [], unstaged_files: [], untracked_files: [], operation: null, ...over,
});
const repo = (path, over = {}) => ({
  path, sources: ['project'], remote: { name: 'origin', url: 'git@github.com:acme/repo.git' }, remote_count: 1,
  remote_check: { attempted: true, ok: true, last_fetch_at: null }, main: tree(path), worktrees: [], worktrees_omitted: 0,
  stash_count: 0, stashes: [], branches: [], branches_omitted: 0, lfs: { tracked: false, unpushed_files: null, examples: [] },
  busy_sessions: [], last_session: null, leftovers: [], errors: [], duration_ms: 5, ...over,
});
const result = (repositories) => ({
  version: 1, checked_at: new Date().toISOString(), duration_ms: 700, git_version: '2.49.0', remote_requested: true,
  scope: { project_folders: 2, session_folders: 1, session_days: 30 }, repositories, skipped: [{ path: '/gone', project: 'Gone', reason: 'missing' }], truncated: false,
});

test('project check collects unfinished git state per Host and reports it to the project-check operator', async (t) => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const { getDataSourceToken, activityEvents } = modules;
  const { AgentSessionsService } = await import('../dist/modules/agent-sessions/agent-sessions.service.js');
  const { ProjectCheckService } = await import('../dist/modules/agent-sessions/project-check.service.js');
  const { OperatorProjectCheckService, PROJECT_CHECK_STAMP_PREFIX } = await import('../dist/modules/voice/operator-project-check.service.js');
  const { OperatorReportService } = await import('../dist/modules/voice/operator-report.service.js');
  const { LogService } = await import('../dist/services/log.service.js');
  const { EVENT_TYPES } = await import('../dist/modules/events/event-registry.js');
  const { createOperatorEntry, writeOperators } = await import('../dist/modules/voice/operator-config.js');
  const { invalidateVoiceConfig } = await import('../dist/modules/voice/voice-config.js');
  const { PROJECT_CHECK_RETRY_MS, parseProjectCheckStamp } = await import('../dist/modules/voice/operator-project-check.js');
  const ds = app.get(getDataSourceToken());
  const sessions = app.get(AgentSessionsService);
  const base = `http://localhost:${port}`;

  const owner = await createUser(app, getDataSourceToken, { name: 'pc-owner', role: 'admin' });
  const other = await createUser(app, getDataSourceToken, { name: 'pc-other', role: 'admin' });
  const account = await createAccount(app, getDataSourceToken, 'project-check', { ownerUserId: owner.id });
  const foreign = await createAccount(app, getDataSourceToken, 'project-check-foreign', { ownerUserId: other.id });
  const hosts = new Map();
  async function host(accountId, name, clis, connected = true) {
    const row = await createAgent(app, getDataSourceToken, accountId, { name, type: 'manager' });
    const key = runtimeHostKeyForAgent(row.id);
    hosts.set(row.id, { ...row, key });
    if (connected) {
      const response = await fetch(`${base}/api/agent/instance-heartbeat`, {
        method: 'POST', headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ instance_id: `inst-${row.id}`, agent_id: row.id, host_id: row.id, mode: 'manager',
          hostname: `${name}.local`, plugin_version: 'test', cli: clis[0], cli_adapters: clis, acp_session_clis: clis,
          pid: 4242, started_at: new Date().toISOString() }),
      });
      assert.ok(response.ok, await response.text());
      const stream = await openSseStream(port, key);
      t.after(() => stream.close());
    }
    return { ...row, key };
  }
  const alpha = await host(account.id, 'alpha', ['claude', 'codex']);
  const beta = await host(account.id, 'beta', ['codex']);
  const gamma = await host(account.id, 'gamma', ['codex'], false);
  const outsider = await host(foreign.id, 'outsider', ['codex']);

  const projects = ds.getRepository('Project');
  const repoProject = await projects.save({ account_id: account.id, name: 'Repo' });
  const gameProject = await projects.save({ account_id: account.id, name: 'Game' });
  const foreignProject = await projects.save({ account_id: foreign.id, name: 'Foreign' });
  await ds.getRepository('ProjectHostFolder').save([
    { project_id: repoProject.id, host_id: alpha.id, path: '/repo' },
    { project_id: gameProject.id, host_id: alpha.id, path: '/game' },
    { project_id: gameProject.id, host_id: beta.id, path: 'E:\\Game' },
    { project_id: foreignProject.id, host_id: alpha.id, path: '/foreign' },
    { project_id: foreignProject.id, host_id: outsider.id, path: '/theirs' },
  ]);

  // alpha 의 저장소들 — 테스트가 바꿔 가며 답한다.
  const busy = repo('/repo', {
    project: 'Repo', project_id: repoProject.id, leftovers: ['uncommitted'], main: tree('/repo', { unstaged: 44, unstaged_files: ['apps/server/x.ts'] }),
    busy_sessions: [{ cli: 'claude', session_id: 'working', title: 'Mid-turn', cwd: '/repo', last_used_at: null }],
  });
  const unpushed = repo('/game', {
    project: 'Game', project_id: gameProject.id, leftovers: ['unpushed'], main: tree('/game', { ahead: 6 }),
    last_session: { cli: 'codex', session_id: 'cx-port', title: 'UE 5.9 port', cwd: '/game', last_used_at: new Date(Date.now() - 2 * 24 * HOUR).toISOString() },
  });
  const behind = repo('/behind', { sources: ['session'], leftovers: ['behind'], main: tree('/behind', { behind: 25 }) });
  const clean = repo('/clean', { sources: ['session'] });
  const state = { alpha: [busy, unpushed, behind, clean], alphaAnswers: true };

  const requests = [];
  const prompts = [];
  const rpcErrors = [];
  const reply = (p, key, body) => fetch(`${base}/api/agent/sessions/rpc/${p.request_id}`, {
    method: 'POST', headers: { 'X-Agent-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ manager_id: p.manager_id, ...body }),
  });
  // 매니저가 SSE 로 실제로 받는 모양으로 본다 — 이벤트 맵이 싣지 않는 필드(예: `project_check`)는 매니저에 닿지 않는다.
  const onWire = EVENT_TYPES.find((d) => d.eventType === 'agent_session_request');
  const respond = (event) => {
    const p = onWire.map(event).payload;
    if (p.op === 'prompt') { prompts.push(p); return; }
    if (p.op !== 'project_check' || !hosts.has(p.manager_id) || !p.request_id) return;
    requests.push(p);
    let body;
    if (p.manager_id === alpha.id) {
      if (!state.alphaAnswers) return;
      body = { ok: true, result: result(state.alpha) };
    } else if (p.manager_id === beta.id) {
      // 이 op 를 모르는 옛 매니저.
      body = { ok: false, code: 'bad_request', error: 'Unknown RPC op project_check' };
    } else {
      body = { ok: true, result: result([repo('/theirs', { leftovers: ['stash'], stash_count: 1 })]) };
    }
    void (async () => {
      if (p.manager_id === alpha.id) {
        // 다른 Host 의 키로는 답할 수 없다 — 저장소 경로와 파일 이름이 실리는 답이다.
        const wrong = await reply(p, beta.key, { ok: true, result: result([repo('/forged', { leftovers: ['stash'], stash_count: 9 })]) });
        assert.equal(wrong.ok, false, 'another Host cannot answer this Host\'s project check');
      }
      const response = await reply(p, hosts.get(p.manager_id).key, body);
      if (!response.ok) throw new Error(await response.text());
    })().catch((e) => rpcErrors.push(e));
  };
  activityEvents.on('agent_session_request', respond);
  t.after(() => activityEvents.removeListener('agent_session_request', respond));

  function mcp(h, session = 'op-session') {
    const client = new McpClient({ baseUrl: base, apiKey: h.key, clientInfo: { name: 'claude-agent-acp', version: 'test' },
      extraHeaders: { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': session } });
    t.after(() => client.close());
    return client;
  }
  const client = mcp(alpha);

  await t.test('check_host_projects asks every Host of the account and marks the ones it could not check', async () => {
    const checked = await client.callTool('check_host_projects', {});
    assert.ok(!checked.isError, JSON.stringify(checked));
    assert.deepEqual(checked.hosts.map((h) => `${h.host.split('-')[0]}:${h.status}`), ['alpha:checked', 'beta:unsupported', 'gamma:offline'],
      'checked Hosts first; the other account\'s Host is absent');
    const asked = requests.filter((r) => r.manager_id === alpha.id).at(-1);
    assert.deepEqual(asked.project_check.folders, [
      { project_id: gameProject.id, project: 'Game', path: '/game' },
      { project_id: repoProject.id, project: 'Repo', path: '/repo' },
    ], 'only this account\'s project folders for that Host are sent');
    assert.equal(asked.project_check.remote, true);
    assert.equal(asked.account_id, account.id);
    assert.equal(asked.driver_user_id, owner.id);
    assert.ok(!requests.some((r) => r.manager_id === outsider.id), 'a Host of another account is never asked');
    assert.ok(!requests.some((r) => r.manager_id === gamma.id), 'an offline Host is not asked');

    const [a, b, g] = checked.hosts;
    assert.equal(a.repositories_checked, 4);
    assert.equal(a.repositories_clean, 1);
    assert.equal(a.repositories_unfinished, 2);
    assert.equal(a.repositories_in_use, 1);
    assert.deepEqual(a.repositories.map((r) => r.path), ['/repo', '/game', '/behind'], 'clean repositories are only counted');
    assert.equal(a.repositories[0].in_use, true);
    assert.deepEqual(a.repositories[0].busy_sessions.map((s) => s.session_id), ['working']);
    assert.equal(a.repositories[1].main.ahead, 6);
    assert.equal(a.repositories[1].last_session.session_id, 'cx-port');
    assert.deepEqual(a.repositories[2].leftovers, ['behind']);
    assert.equal(a.repositories[2].unfinished, undefined, 'a clone that only needs a pull is not unfinished');
    assert.deepEqual(a.skipped, [{ path: '/gone', project: 'Gone', reason: 'missing' }]);
    assert.ok(!JSON.stringify(checked).includes('/forged'), 'the reply sent with another Host\'s key was dropped');
    assert.match(b.error, /update it/);
    assert.deepEqual(b.repositories, []);
    assert.deepEqual(g.repositories, []);
    assert.deepEqual(rpcErrors, []);
  });

  await t.test('one Host, local comparison only, clean repositories on request — and nothing across accounts', async () => {
    const before = requests.length;
    const one = await client.callTool('check_host_projects', { manager_id: alpha.id, remote: false, include_clean: true });
    assert.deepEqual(one.hosts.map((h) => h.manager_id), [alpha.id]);
    assert.equal(one.hosts[0].repositories.length, 4);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1).project_check.remote, false);

    const denied = await client.callTool('check_host_projects', { manager_id: outsider.id });
    assert.equal(denied.isError, true);
    assert.equal(denied.error?.code, 'account_access_denied');

    const theirs = await mcp(outsider, 'their-session').callTool('check_host_projects', {});
    assert.deepEqual(theirs.hosts.map((h) => h.manager_id), [outsider.id]);
    assert.deepEqual(theirs.hosts[0].repositories.map((r) => r.path), ['/theirs']);
    assert.equal(requests.at(-1).project_check.folders.length, 1);
    assert.equal(requests.at(-1).project_check.folders[0].path, '/theirs');
  });

  await t.test('the scheduled check reports to the project-check operator, and only what nobody is working on', async () => {
    await ds.getRepository('SystemSetting').save({ key: 'voice.stt.languages', value: 'ko,en' });
    invalidateVoiceConfig();
    const scheduler = app.get(OperatorProjectCheckService);
    scheduler.onModuleDestroy();
    const operator = (name, over = {}) => createOperatorEntry({ name, session_id: `op-${name}`, manager_id: alpha.id, account_id: account.id, cli: 'claude', ...over }, owner.id, []);
    const regular = operator('regular');
    const checker = operator('checker', { project_checker: true, project_check_interval_hours: 24 });
    const heard = [];
    const onAnnounce = (p) => heard.push(p);
    activityEvents.on('voice_announcement', onAnnounce);
    t.after(() => activityEvents.removeListener('voice_announcement', onAnnounce));
    const stamp = async () => parseProjectCheckStamp((await ds.getRepository('SystemSetting').findOneBy({ key: `${PROJECT_CHECK_STAMP_PREFIX}${account.id}` }))?.value);
    const answer = (p, text) => sessions.relayEvents(alpha.id, 'claude', p.session_id, [
      { type: 'turn', turn_id: p.turn_id, payload: { phase: 'started' } },
      ...(text ? [{ type: 'text', turn_id: p.turn_id, payload: { text } }] : []),
      { type: 'turn', turn_id: p.turn_id, payload: { phase: 'finished', stop_reason: 'end_turn' } },
    ], { status: 'ready', reason: 'turn_finished' });
    const settle = () => new Promise((r) => setTimeout(r, 80));
    const start = Date.now();

    await writeOperators(ds, [regular]);
    let asked = requests.length;
    await scheduler.sweep(start);
    assert.equal(requests.length, asked, 'without a project-check operator nothing is checked');

    await writeOperators(ds, [regular, checker]);
    await scheduler.sweep(start);
    assert.equal(requests.length, asked + 2, 'enabling the option checks every connected Host right away');
    assert.equal(prompts.length, 1);
    const first = prompts[0];
    assert.equal(first.session_id, 'op-checker', 'the report goes to the project-check operator, not the regular one');
    assert.equal(first.manager_id, alpha.id);
    assert.equal(first.driver_user_id, owner.id);
    assert.match(first.text, /^\[AWB 작업 보고\]/);
    assert.match(first.text, /1\. 프로젝트 점검: 정리 안 된 저장소 1곳 \(alpha\S* 1곳\)/);
    assert.match(first.text, /\[alpha\S*\] \/game — Game · main · 새로 발견/);
    assert.match(first.text, /- 푸시 안 된 커밋 6개/);
    assert.match(first.text, new RegExp(`마지막 세션: codex 'UE 5\\.9 port' · 2일 전 — manager_id="${alpha.id}", cli="codex", session_id="cx-port"`));
    assert.doesNotMatch(first.text, /\/repo —/, 'a repository with a session mid-turn is left out');
    assert.match(first.text, /세션이 작업 중이라 뺀 저장소: 1곳/);
    assert.match(first.text, /pull 만 하면 되는 저장소: alpha\S* 1곳/);
    assert.match(first.text, /확인 못 한 호스트: beta\S*\(Agent Manager 업데이트 필요\), gamma\S*\(꺼져 있음\)/);
    assert.equal((await stamp()).last_run_at, start);

    // operator 가 요약하면 그 글이 알림으로 간다 — 누르면 operator 의 대화로.
    answer(first, '알파에 푸시 안 된 저장소가 한 곳 있어요.\n\n- /game: 커밋 6개');
    await settle();
    assert.equal(heard.length, 1);
    assert.equal(heard[0].kind, 'operator_report');
    assert.equal(heard[0].user_id, owner.id);
    assert.equal(heard[0].text, '알파에 푸시 안 된 저장소가 한 곳 있어요.');
    assert.deepEqual(heard[0].target, { type: 'session', manager_id: alpha.id, cli: 'claude', session_id: 'op-checker' });

    asked = requests.length;
    await scheduler.sweep(start + 23 * HOUR);
    assert.equal(requests.length, asked, 'no check before the interval has passed');

    // 하루 뒤 — 작업하던 세션이 끝났고, 다른 저장소는 그대로다.
    state.alpha = [{ ...busy, busy_sessions: [] }, unpushed, behind, clean];
    await scheduler.sweep(start + 24 * HOUR);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1].text, /프로젝트 점검: 정리 안 된 저장소 2곳/);
    assert.match(prompts[1].text, /\/repo — Repo · main · 새로 발견/);
    assert.match(prompts[1].text, /\/game — Game · main · 지난 점검과 같음/);
    assert.match(prompts[1].text, /- 커밋 안 된 변경 44개\(수정 44; 예: apps\/server\/x\.ts\)/);

    // operator 가 아무 말 없이 턴을 끝내면 한 줄 요약이 그대로 알림으로 나간다.
    answer(prompts[1], '');
    await settle();
    assert.equal(heard.length, 2);
    assert.equal(heard[1].kind, 'project_check');
    assert.match(heard[1].text, /^프로젝트 점검: 정리 안 된 저장소 2곳 \(alpha\S* 2곳\)$/);
    assert.deepEqual(heard[1].target, { type: 'session', manager_id: alpha.id, cli: 'claude', session_id: 'op-checker' });

    // 남은 것이 없으면 조용하다 — 점검은 했고, 다음 주기까지 다시 돌지 않는다.
    state.alpha = [behind, clean];
    asked = requests.length;
    await scheduler.sweep(start + 48 * HOUR);
    assert.equal(requests.length, asked + 2);
    assert.equal(prompts.length, 2, 'nothing unfinished — no report');
    assert.equal((await stamp()).last_run_at, start + 48 * HOUR);
    assert.deepEqual((await stamp()).reported, {});

    // 주기를 줄이면 마지막 점검부터 그 주기로 센다.
    await writeOperators(ds, [regular, { ...checker, project_check_interval_hours: 6 }]);
    state.alpha = [unpushed];
    await scheduler.sweep(start + 48 * HOUR + 5 * HOUR);
    assert.equal(prompts.length, 2);
    await scheduler.sweep(start + 48 * HOUR + 6 * HOUR);
    assert.equal(prompts.length, 3);
    assert.match(prompts[2].text, /\/game — Game · main · 새로 발견/, 'a repository that was clean in between is new again');
    answer(prompts[2], '확인했어요.');
    await settle();

    // 확인할 수 있는 호스트가 하나도 없으면 마친 것으로 세지 않고 30분 뒤에 다시 해 본다.
    state.alphaAnswers = false;
    const late = start + 60 * HOUR;
    await ds.getRepository('RuntimeHost').update(alpha.id, { is_active: 0 });
    await ds.getRepository('RuntimeHost').update(beta.id, { is_active: 0 });
    asked = requests.length;
    await scheduler.sweep(late);
    assert.equal((await stamp()).last_attempt_at, late);
    assert.equal((await stamp()).last_run_at, start + 54 * HOUR, 'an attempt that reached no Host is not a finished check');
    await scheduler.sweep(late + 60_000);
    await ds.getRepository('RuntimeHost').update(alpha.id, { is_active: 1 });
    state.alphaAnswers = true;
    await scheduler.sweep(late + PROJECT_CHECK_RETRY_MS - 1);
    assert.equal(requests.length, asked, 'no retry before the back-off has passed');
    await scheduler.sweep(late + PROJECT_CHECK_RETRY_MS);
    assert.equal(requests.length, asked + 1);
    assert.equal((await stamp()).last_run_at, late + PROJECT_CHECK_RETRY_MS);
    assert.equal(prompts.length, 4);
    assert.match(prompts[3].text, /\/game — Game · main · 지난 점검과 같음/);
    assert.deepEqual(rpcErrors, []);

    // 두 sweep 이 겹쳐도 한 번만 돈다.
    answer(prompts[3], '확인했어요.');
    await settle();
    const log = app.get(LogService);
    const twin = new OperatorProjectCheckService(ds, app.get(ProjectCheckService), app.get(OperatorReportService), log);
    const next = late + PROJECT_CHECK_RETRY_MS + 6 * HOUR;
    asked = requests.length;
    await Promise.all([scheduler.sweep(next), twin.sweep(next)]);
    assert.equal(requests.length, asked + 1);
    assert.equal(prompts.length, 5);
  });
});
