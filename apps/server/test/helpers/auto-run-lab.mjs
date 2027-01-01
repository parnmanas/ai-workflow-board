// 자동 실행(docs/auto-runs.md) 테스트의 실험실 — 실제 앱에 가짜 Runtime Host 를 붙인다. 가짜 Host 는 매니저처럼 project_check · open 에
// 답하고, 받은 prompt · cancel · close 를 적어 둔다. 원격 저장소는 읽지 않고 `remotes` 에 적은 커밋을 돌려준다.
//
// 점검은 테스트가 직접 돌린다(`scheduler.sweep(now)` · `runner.sweep(now)`) — 기다릴 일을 시각을 옮겨 본다.

import { bootApp, closeTestApp } from './boot.mjs';
import { createAccount, createAgent, createUser, runtimeHostKeyForAgent } from './fixtures.mjs';
import { McpClient } from './mcp-client.mjs';
import { openSseStream } from './sse-listener.mjs';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const iso = (ms) => new Date(ms).toISOString();

/** 매니저가 답하는 worktree 하나 — 깨끗하고, 푸시돼 있고, 커밋한 지 열흘. */
export const checkedTree = (path, over = {}) => ({
  path, branch: 'main', detached: false, head: 'a'.repeat(40), last_commit_at: iso(Date.now() - 10 * DAY), upstream: 'origin/main', upstream_gone: false,
  ahead: 0, behind: 0, remote_checked: false, unpushed_commits: null, staged: 0, unstaged: 0, untracked: 0, conflicted: 0,
  staged_files: [], unstaged_files: [], untracked_files: [], operation: null, ...over,
});

export const checkedRepo = (path, { main, ...over } = {}) => ({
  path, sources: ['project'], remote: { name: 'origin', url: `https://github.com/acme${path}.git` }, remote_count: 1,
  remote_check: { attempted: false, ok: null, last_fetch_at: null }, main: checkedTree(path, main), worktrees: [], worktrees_omitted: 0, stash_count: 0, stashes: [],
  branches: [], branches_omitted: 0, lfs: { tracked: false, unpushed_files: null, examples: [] }, busy_sessions: [], last_session: null, leftovers: [], errors: [], duration_ms: 1, ...over,
});

/** 매니저가 하트비트로 알리는 새 세션의 선택지(agent-manager `session-launch-options.ts`). */
const LAUNCH_OPTIONS = (cli) => [
  { config_id: '__permission_mode', name: 'Permissions', type: 'select', options: ['default', cli === 'codex' ? 'agent-full-access' : 'bypassPermissions'].map((value) => ({ value, name: value })) },
  { config_id: '__git_workflow', name: 'Git workflow', type: 'select', options: ['main', 'worktree', 'pr'].map((value) => ({ value, name: value })) },
  ...(cli === 'claude' ? [{ config_id: '__claude_artifacts', name: 'Claude artifacts', type: 'select', current_value: 'on', options: ['on', 'off'].map((value) => ({ value, name: value })) }] : []),
];

/** 세션이 내놓는 모델 · effort 의 선택지 — `{ model: ['opus'], effort: ['max'] }`. */
const sessionChoices = (choices = {}) => [['model', 'model'], ['effort', 'thought_level']].filter(([id]) => choices[id]).map(([id, category]) => (
  { config_id: id, name: id, category, type: 'select', current_value: choices[id][0], options: choices[id].map((value) => ({ value, name: value })) }));

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check, label, timeoutMs = 8_000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await pause(10);
  }
}

export async function openLab(t) {
  process.env.AGENT_DEV_MODE = 'false';
  process.env.AUTO_RUN_SCHEDULER_ENABLED = 'false';
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const { getDataSourceToken, activityEvents, AuthService } = modules;
  const load = (path) => import(`../../dist/${path}.js`);
  const [{ AgentSessionsService }, { ProjectCheckService }, observerModule, runnerModule, schedulerModule, { AutoRunsService }, { AutoRunReportsService }, { InstanceQuiesceService }, { LogService }] = await Promise.all([
    load('modules/agent-sessions/agent-sessions.service'), load('modules/agent-sessions/project-check.service'), load('modules/auto-runs/auto-run-observer.service'),
    load('modules/auto-runs/auto-run-runner.service'), load('modules/auto-runs/auto-run-scheduler.service'), load('modules/auto-runs/auto-runs.service'),
    load('modules/auto-runs/auto-run-reports.service'), load('services/instance-quiesce.service'), load('services/log.service'),
  ]);
  const ds = app.get(getDataSourceToken());
  const lab = {
    app, port, ds, base: `http://localhost:${port}`, activityEvents,
    sessions: app.get(AgentSessionsService), observer: app.get(observerModule.AutoRunObserverService), runner: app.get(runnerModule.AutoRunRunnerService),
    scheduler: app.get(schedulerModule.AutoRunSchedulerService), service: app.get(AutoRunsService), reports: app.get(AutoRunReportsService),
    runs: ds.getRepository('AutoRun'), agents: ds.getRepository('AutoAgent'), states: ds.getRepository('AutoProjectState'), projects: ds.getRepository('Project'),
    /** 저장소 주소 → { at, sha } · Error. 적지 않은 주소는 열흘 전 커밋 하나다. */
    remotes: new Map(),
    errors: [],
  };
  lab.runner.hostSettleMs = 0;
  lab.observer.remote = {
    digest: async ({ url }) => {
      const remote = lab.remotes.get(url);
      if (remote instanceof Error) throw remote;
      return `digest-${remote?.sha ?? 'first'}`;
    },
    newest: async ({ url }) => ({ at: new Date(lab.remotes.get(url)?.at ?? Date.now() - 10 * DAY), sha: lab.remotes.get(url)?.sha ?? 'f'.repeat(40), branch: 'main' }),
  };

  /**
   * 다시 뜬 서버 — 같은 DB 와 연결을 쓰는 새 점검과 새 실행 관리자. 메모리에 있던 것은 없다. 떠 있는 동안에는 모든 실행의 소식을 함께
   * 듣고 먼저 잡은 쪽이 처리하므로, 다음 시험이 혼자 돌아야 하면 `stop()` 한다.
   */
  lab.secondServer = () => {
    const [checks, quiesce, log] = [app.get(ProjectCheckService), app.get(InstanceQuiesceService), app.get(LogService)];
    const observer = new observerModule.AutoRunObserverService(ds, lab.sessions, checks, log);
    observer.remote = lab.observer.remote;
    const runner = new runnerModule.AutoRunRunnerService(ds, lab.sessions, observer, quiesce, log);
    runner.hostSettleMs = 0;
    const scheduler = new schedulerModule.AutoRunSchedulerService(ds, observer, runner, quiesce, log);
    runner.onModuleInit();
    scheduler.onModuleInit();
    const stop = () => { runner.onModuleDestroy(); scheduler.onModuleDestroy(); };
    t.after(stop);
    return { observer, runner, scheduler, stop };
  };

  // ─── 계정 · 화면 ──────────────────────────────────────────────────────
  lab.account = async (name) => {
    const user = await createUser(app, getDataSourceToken, { name: `${name}-owner`, role: 'admin' });
    const account = await createAccount(app, getDataSourceToken, name, { ownerUserId: user.id });
    const headers = { Authorization: `Bearer ${app.get(AuthService).createSession(user.id)}`, 'X-Account-Id': account.id, 'Content-Type': 'application/json' };
    const http = async (method, path, body) => {
      const response = await fetch(`${lab.base}/api/${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };
    return { ...account, user, headers, http, overview: async () => (await http('GET', 'auto-runs')).body };
  };

  // ─── 가짜 Runtime Host ────────────────────────────────────────────────
  const hosts = new Map();
  const post = async (host, path, body, method = 'POST') => {
    const response = await fetch(`${lab.base}/api/${path}`, { method, headers: { 'X-Agent-Key': host.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ manager_id: host.id, ...body }) });
    if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
    return response;
  };
  lab.host = async (account, name, { clis = ['claude', 'codex'], connected = true } = {}) => {
    const row = await createAgent(app, getDataSourceToken, account.id, { name, type: 'manager' });
    const host = {
      id: row.id, name: row.name, key: runtimeHostKeyForAgent(row.id), clis, repos: [], disks: [], skipped: [],
      /** false 면 이 요청을 모르는 옛 매니저처럼 답한다 — 켜져 있지만 상태를 알 수 없다. */
      answers: true,
      /** 여는 요청에 돌려줄 오류. */
      open_error: null,
      /** CLI → 세션이 내놓는 모델 · effort. 적지 않은 CLI 의 세션은 고를 것이 없다. */
      choices: {},
      /** 세션 id → 고른 { model, effort }. */
      picked: {},
      /** 세션 id → { status, turn_id } — 살아 있는 프로세스. */
      live: new Map(), opens: [], prompts: [], cancels: [], closes: [], checks: 0, permissions: [],
    };
    hosts.set(host.id, host);
    host.beat = () => post(host, 'agent/instance-heartbeat', {
      instance_id: `inst-${host.id}`, agent_id: host.id, host_id: host.id, mode: 'manager', hostname: `${name}.test`, plugin_version: 'test', cli: clis[0],
      cli_adapters: clis, acp_session_clis: clis, pid: 4242, started_at: iso(Date.now()),
      session_launch_options: host.old_manager ? {} : Object.fromEntries(clis.map((cli) => [cli, LAUNCH_OPTIONS(cli)])),
      agent_sessions: [...host.live].map(([session_id, state]) => ({ cli: state.cli, session_id, status: state.status, ...(state.turn_id ? { turn_id: state.turn_id } : {}) })),
    });
    host.connect = async () => {
      await host.beat();
      host.stream = await openSseStream(port, host.key);
      t.after(() => host.stream.close());
    };
    host.relay = (sessionId, events, state) => post(host, `agent/sessions/${host.id}/${host.live.get(sessionId)?.cli ?? 'claude'}/${sessionId}/events`, {
      events: events.map((event, i) => ({ id: `${sessionId}:${Date.now()}:${i}:${Math.random()}`, created_at: iso(Date.now()), ...event })), ...(state ? { state } : {}),
    });
    const setLive = (sessionId, patch) => { host.live.set(sessionId, { cli: 'claude', status: 'ready', ...host.live.get(sessionId), ...patch }); };
    /** 받은 글의 턴이 돌기 시작했다. `tool` 이면 도구를 하나 썼다. 턴은 30초보다 길어 하트비트에도 실린다 — 끝난 소식은 다음 하트비트보다 먼저 온다. */
    host.startTurn = async (sessionId, turnId, { tool = false } = {}) => {
      setLive(sessionId, { status: 'busy', turn_id: turnId });
      await host.relay(sessionId, [{ type: 'turn', turn_id: turnId, payload: { phase: 'started' } },
        ...(tool ? [{ type: 'tool_call', turn_id: turnId, payload: { tool_call_id: `tool-${turnId}`, title: 'Bash', status: 'completed' } }] : [])], { status: 'busy', reason: 'turn_started', turn_id: turnId });
      await host.beat();
    };
    host.endTurn = async (sessionId, turnId, { answer = '', error = null, cancelled = false } = {}) => {
      setLive(sessionId, { status: 'ready', turn_id: undefined });
      await host.relay(sessionId, [
        ...(answer ? [{ type: 'text', turn_id: turnId, payload: { text: answer } }] : []),
        ...(error ? [{ type: 'error', turn_id: turnId, payload: { message: error } }] : []),
        { type: 'turn', turn_id: turnId, payload: { phase: 'finished', stop_reason: error ? 'error' : cancelled ? 'cancelled' : 'end_turn' } },
      ], { status: 'ready', reason: error ? 'turn_failed' : 'turn_finished', turn_id: turnId, ...(error ? { last_error: error } : {}) });
    };
    host.mcp = (sessionId) => {
      const client = new McpClient({ baseUrl: lab.base, apiKey: host.key, clientInfo: { name: 'claude-agent-acp', version: 'test' },
        extraHeaders: sessionId ? { 'X-AWB-Client-Type': 'agent-session', 'X-AWB-Session-Id': sessionId } : {} });
      t.after(() => client.close());
      return client;
    };
    if (connected) await host.connect();
    return host;
  };

  const answer = (p) => {
    const host = hosts.get(p.manager_id);
    if (!host) return;
    const reply = (body) => void post(host, `agent/sessions/rpc/${p.request_id}`, body).catch((error) => lab.errors.push(error));
    if (p.op === 'project_check') {
      host.checks += 1;
      reply(host.answers ? { ok: true, result: { version: 1, checked_at: iso(Date.now()), duration_ms: 1, remote_requested: false,
        scope: { project_folders: 1, session_folders: 0, session_days: 30 }, disks: host.disks, repositories: host.repos, skipped: host.skipped, truncated: false } }
        : { ok: false, code: 'bad_request', error: 'Unknown RPC op project_check' });
    } else if (p.op === 'open') {
      host.opens.push(p);
      if (host.on_open) host.on_open(p, reply);
      else if (host.open_error) reply({ ok: false, code: host.open_error.code, error: host.open_error.message });
      else host.opened(p, reply);
    } else if (p.op === 'prompt') {
      host.prompts.push(p);
      // 실제 매니저의 점검은 폴더를 마지막으로 쓴 세션을 싣는다 — 자동 실행의 세션도 그 가운데 하나다.
      const { cli, cwd, title } = host.live.get(p.session_id) ?? {};
      const repo = host.repos.find((item) => item.path === cwd);
      if (repo) repo.last_session = { cli, session_id: p.session_id, title: title ?? '', cwd, last_used_at: iso(Date.now()) };
    }
    else if (p.op === 'cancel') host.cancels.push(p);
    else if (p.op === 'permission') host.permissions.push(p);
    else if (p.op === 'set_config_option') (host.picked[p.session_id] ??= {})[p.config_id] = p.config_value;
    else if (p.op === 'close') {
      host.closes.push(p);
      host.live.delete(p.session_id);
      void host.beat().catch((error) => lab.errors.push(error));
    }
  };
  let opened = 0;
  lab.reply = (host) => (p, reply) => {
    const sessionId = p.session_id || `run-session-${opened += 1}`;
    host.live.set(sessionId, { cli: p.cli, status: 'ready', cwd: p.cwd, title: p.title });
    reply({ ok: true, result: { session_id: sessionId, cwd: p.cwd, title: p.title, status: 'ready', config_options: sessionChoices(host.choices[p.cli]) } });
  };
  const addHost = lab.host;
  lab.host = async (...args) => {
    const host = await addHost(...args);
    host.opened = lab.reply(host);
    return host;
  };
  activityEvents.on('agent_session_request', answer);
  t.after(() => activityEvents.removeListener('agent_session_request', answer));

  // ─── 프로젝트 · 에이전트 ──────────────────────────────────────────────
  /** `folders`: [[host, path], …] — 그 호스트의 답에도 깨끗한 저장소로 넣는다. */
  lab.project = async (account, name, folders, over = {}) => {
    const project = await lab.projects.save(lab.projects.create({ account_id: account.id, name, repo_url: `https://github.com/acme/${name}.git`, default_branch: 'main', ...over }));
    for (const [host, path] of folders) {
      await ds.getRepository('ProjectHostFolder').save({ project_id: project.id, host_id: host.id, path });
      host.repos.push(checkedRepo(path, { project_id: project.id, project: name, remote: { name: 'origin', url: project.repo_url } }));
    }
    return project;
  };
  lab.agent = (account, host, over = {}) => lab.agents.save(lab.agents.create({ account_id: account.id, name: `agent-${host.name}`, host_id: host.id, cli: 'claude', ...over }));
  /** 화면에서 등록하는 길로 만든 Agent 템플릿. */
  lab.template = async (account, host, over = {}) => {
    const { status, body } = await account.http('POST', 'agent-templates', { name: `template-${host.name}`, host_id: host.id, cli: 'claude', model: 'opus', effort: 'max', runtime_config: { strategy: 'single', permission_mode: 'trusted' }, ...over });
    if (status !== 201) throw new Error(JSON.stringify(body));
    return body;
  };
  lab.runOf = (projectId) => lab.runs.findOneBy({ project_lock: projectId });
  lab.lastRun = (projectId) => lab.runs.findOne({ where: { project_id: projectId }, order: { created_at: 'DESC' } });
  /** 그 프로젝트의 실행이 글을 보냈다 — { run, prompt }. */
  lab.sent = (project, host, count = 1) => until(async () => {
    const run = await lab.runOf(project.id);
    const prompt = run && host.prompts.filter((item) => item.session_id === run.session_id)[count - 1];
    return prompt && run.turn_id === prompt.turn_id ? { run, prompt } : null;
  }, `prompt ${count} for ${project.name}`);
  lab.skipOf = async (account, project) => (await account.overview()).projects.find((item) => item.project_id === project.id)?.skip ?? null;

  // ─── 흔한 흐름 ────────────────────────────────────────────────────────
  /** 이 계정만 모든 호스트에 물어 점검한다. */
  lab.sweep = (account, now = Date.now(), scheduler = lab.scheduler) => scheduler.sweep(now, { accounts: [account.id], force: true });
  /** 그 실행의 세션이 결과를 남긴다. */
  lab.report = async (host, run, over = {}) => {
    const result = await host.mcp(run.session_id).callTool('finish_auto_run', { run_id: run.id, result: 'committed', summary: 'The game starts faster.', ...over });
    if (result.isError) throw new Error(JSON.stringify(result));
    return result;
  };
  lab.ended = async (id, runner = lab.runner) => {
    const run = await until(async () => { const row = await lab.runs.findOneBy({ id }); return row?.finished_at ? row : null; }, `the end of run ${id}`);
    await runner.settled();
    return run;
  };
  /** 도구를 쓰고, 커밋하고, 결과를 남기고 끝난 실행. */
  lab.complete = async (host, project, { commit = true, report = {} } = {}) => {
    const { run, prompt } = await lab.sent(project, host);
    await host.startTurn(run.session_id, prompt.turn_id, { tool: true });
    if (commit) Object.assign(host.repos.find((repo) => repo.project_id === project.id).main, { head: 'b'.repeat(40), last_commit_at: iso(Date.now()), ahead: 1 });
    await lab.report(host, run, { ...(commit ? {} : { result: 'no_change', summary: 'Nothing worth changing.' }), ...report });
    await host.endTurn(run.session_id, prompt.turn_id, { answer: 'Done.' });
    return lab.ended(run.id);
  };
  /** 도는 실행을 멈춘다 — 매니저가 그 턴을 끊었다고 알린다. */
  lab.halt = async (host, { run, prompt }, runner = lab.runner) => {
    await runner.stop(run.id);
    await host.endTurn(run.session_id, prompt.turn_id, { cancelled: true });
    return lab.ended(run.id, runner);
  };
  return lab;
}
