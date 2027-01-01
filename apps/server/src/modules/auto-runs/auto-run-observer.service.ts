import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, IsNull, MoreThan, Not } from 'typeorm';
import { AutoAgent } from '../../entities/AutoAgent';
import { AutoProjectState, type AutoSkipReason } from '../../entities/AutoProjectState';
import { AutoRun } from '../../entities/AutoRun';
import { Credential } from '../../entities/Credential';
import { Project } from '../../entities/Project';
import { ProjectHostFolder } from '../../entities/ProjectHostFolder';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { autoRunKind, projectAgents } from '../../common/auto-run-options';
import { LogService } from '../../services/log.service';
import { AgentSessionsService } from '../agent-sessions/agent-sessions.service';
import { inFolder } from '../agent-sessions/folder-path';
import { sessionInRepository, type HostProjectCheck } from '../agent-sessions/project-check';
import { ProjectCheckService } from '../agent-sessions/project-check.service';
import { resolveGitCredential } from '../mcp/shared/git-branches';
import { newestRemoteCommit, remoteTipsDigest, type RemoteCommit, type RemoteTipsInput } from '../mcp/shared/git-remote-tips';
import { workInProgress } from './auto-run-activity';
import {
  RECENT_USE_MS,
  decide,
  examined,
  failuresInRow,
  latestCommit,
  nobodyOn,
  remoteKey,
  repositoryOf,
  runsOnHost,
  sessionKey,
  sessionPath,
  sightHost,
  type Decision,
  type RuleAgent,
  type RuleCommit,
  type RuleProject,
  type RuleRun,
} from './auto-run-rules';
import { autoSettings, type AutoSettings } from './auto-run-settings';

/** 연속 실패를 세고 지난 결과를 알려 주는 데 충분한 실행 수. */
const HISTORY_RUNS = 5;
const REMOTE_READS_AT_ONCE = 3;
/** 호스트의 답에서 나온 까닭을 화면에 보이는 동안 — 막혀 있으면 이보다 자주 다시 묻는다(AutoRunSchedulerService). */
const HOST_ANSWER_MS = 3 * 60 * 60_000;
/** 자동 실행이 쓰던 세션을 기억하는 동안 — 이보다 오래된 세션은 누구의 것이든 막지 않는다. */
const OWN_SESSION_KEEP_MS = 2 * RECENT_USE_MS;

/** 원격을 읽는 일 — 테스트가 가짜를 끼운다. */
export interface RemoteReader {
  digest(input: RemoteTipsInput): Promise<string>;
  newest(input: RemoteTipsInput): Promise<RemoteCommit | null>;
}

/** 한 계정에서 판단에 쓰는 사실 — 부를 때마다 DB 에서 새로 읽는다. */
export interface AccountFacts {
  account_id: string;
  settings: AutoSettings;
  agents: AutoAgent[];
  /** 이 계정의 모든 프로젝트. */
  projects: Project[];
  /** 활성 Host id → 이름. */
  hosts: Map<string, string>;
  /** 모든 프로젝트 id → host id → 폴더. */
  folders: Map<string, Map<string, string>>;
  states: Map<string, AutoProjectState>;
  /** 지금 도는 실행. */
  active: AutoRun[];
  /** 프로젝트 id → 끝난 실행(일을 시작한 것만, 새것부터). */
  history: Map<string, AutoRun[]>;
  /** 프로젝트 id → 마지막으로 골랐던 때. 시작하지 못한 것도 세어, 열리지 않는 프로젝트가 늘 맨 앞에 서지 않게 한다. */
  attempts: Map<string, number>;
  /** 에이전트 id → 마지막으로 일을 시작한 때. */
  starts: Map<string, number>;
  /** 자동 실행이 쓰던 세션 → 그 실행이 끝난 때. */
  own_sessions: Map<string, number>;
  /** 프로젝트 id → 진행 중인 일. */
  activity: Map<string, AutoSkipReason>;
}

export interface DecideOptions {
  now: number;
  /** 방금 모은 모든 호스트의 답. 없으면 싼 것만 본다. */
  hosts?: readonly HostProjectCheck[] | null;
  manual?: boolean;
}

const ms = (value: Date | string | null | undefined): number | null => {
  const at = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(at) ? at : null;
};

/** 호스트에 물어야 정할 수 있다. */
export const needsHosts = (decision: Decision): boolean => !decision.start && !!decision.needs_hosts;

export function ruleProject(project: Project, settings: AutoSettings): RuleProject {
  return {
    id: project.id,
    name: project.name,
    repo_url: project.repo_url,
    default_branch: project.default_branch,
    interval_hours: project.auto_min_interval_hours ?? settings.min_interval_hours,
  };
}

/** 끝난 실행 → 규칙이 보는 모양. */
export function ruleRun(run: AutoRun): RuleRun {
  return {
    status: run.status, outcome: run.outcome, at: ms(run.finished_at) ?? ms(run.started_at) ?? ms(run.created_at) ?? 0,
    agent_id: run.agent_id, cli: run.cli, model: run.model,
  };
}

export function ruleCommit(state: AutoProjectState | undefined): RuleCommit | null {
  const at = ms(state?.last_commit_at);
  return state && at !== null
    ? { at, sha: state.last_commit_sha, branch: state.last_commit_branch, host: state.last_commit_host, exact: state.last_commit_exact }
    : null;
}

/**
 * 자동 실행을 정하는 데 쓰는 사실을 모은다(docs/auto-runs.md) — DB, 원격의 마지막 커밋, 모든 호스트의 저장소와 세션.
 * 판단은 `auto-run-rules.ts` 의 순수 규칙이 하고, 여기서는 읽고 `auto_project_states` 에 적기만 한다.
 */
@Injectable()
export class AutoRunObserverService {
  /** 테스트가 바꿔 끼운다. */
  remote: RemoteReader = { digest: remoteTipsDigest, newest: newestRemoteCommit };

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly sessions: AgentSessionsService,
    private readonly checks: ProjectCheckService,
    private readonly logService: LogService,
  ) {}

  private get states() {
    return this.dataSource.getRepository(AutoProjectState);
  }

  /** `also` — 옵션이 꺼져 있어도 함께 볼 프로젝트("지금 실행" · 프로젝트 화면). */
  async facts(accountId: string, now = Date.now(), also: readonly string[] = []): Promise<AccountFacts> {
    const [settings, agents, projects, hostRows, active] = await Promise.all([
      autoSettings(this.dataSource, accountId),
      this.dataSource.getRepository(AutoAgent).find({ where: { account_id: accountId }, order: { created_at: 'ASC' } }),
      this.dataSource.getRepository(Project).find({ where: { account_id: accountId }, order: { name: 'ASC' } }),
      this.dataSource.getRepository(RuntimeHost).find({ where: { account_id: accountId, is_active: 1 } }),
      this.dataSource.getRepository(AutoRun).find({ where: { account_id: accountId, project_lock: Not(IsNull()) }, order: { created_at: 'ASC' } }),
    ]);
    const hosts = new Map(hostRows.map((host) => [host.id, host.name || host.hostname || host.id.slice(0, 8)]));
    const watched = projects.filter((project) => autoRunKind(project) || also.includes(project.id));
    const ids = watched.map((project) => project.id);
    const facts: AccountFacts = {
      account_id: accountId, settings, agents, projects, hosts,
      folders: new Map(projects.map((project) => [project.id, new Map<string, string>()])), states: new Map(), active, history: new Map(), attempts: new Map(), starts: new Map(),
      own_sessions: new Map(), activity: new Map(),
    };
    const folders = projects.length ? await this.dataSource.getRepository(ProjectHostFolder).find({ where: { project_id: In([...facts.folders.keys()]) } }) : [];
    for (const row of folders) if (hosts.has(row.host_id)) facts.folders.get(row.project_id)!.set(row.host_id, row.path);
    if (!ids.length) return facts;

    const [states, histories, attempts, starts, own] = await Promise.all([
      this.states.find({ where: { project_id: In(ids) } }),
      Promise.all(ids.map((id) => this.dataSource.getRepository(AutoRun).find({
        where: { project_id: id, project_lock: IsNull(), started_at: Not(IsNull()) }, order: { created_at: 'DESC' }, take: HISTORY_RUNS,
      }))),
      Promise.all(ids.map((id) => this.dataSource.getRepository(AutoRun).findOne({
        where: { project_id: id }, order: { created_at: 'DESC' }, select: ['id', 'created_at'],
      }))),
      Promise.all(agents.map((agent) => this.dataSource.getRepository(AutoRun).findOne({
        where: { agent_id: agent.id, started_at: Not(IsNull()) }, order: { started_at: 'DESC' }, select: ['id', 'started_at'],
      }))),
      this.dataSource.getRepository(AutoRun).find({
        where: { account_id: accountId, session_id: Not(IsNull()), finished_at: MoreThan(new Date(now - OWN_SESSION_KEEP_MS)) },
        select: ['id', 'manager_id', 'cli', 'session_id', 'finished_at'],
      }),
    ]);
    for (const row of states) {
      facts.states.set(row.project_id, row);
      for (const [key, at] of Object.entries(row.released_sessions ?? {})) facts.own_sessions.set(key, at);
    }
    ids.forEach((id, index) => {
      facts.history.set(id, histories[index]);
      const attempt = ms(attempts[index]?.created_at);
      if (attempt !== null) facts.attempts.set(id, attempt);
    });
    agents.forEach((agent, index) => {
      const start = ms(starts[index]?.started_at);
      if (start !== null) facts.starts.set(agent.id, start);
    });
    for (const run of own) facts.own_sessions.set(sessionKey(run.manager_id, run.cli, run.session_id!), ms(run.finished_at) ?? now);

    facts.activity = await workInProgress(this.dataSource, accountId, watched, now);
    this.addLiveSessions(facts, watched);
    return facts;
  }

  /** 서버가 이미 아는, 프로젝트 폴더에서 쓰이는 세션 — 호스트에 묻지 않고도 건너뛸 수 있다. */
  private addLiveSessions(facts: AccountFacts, projects: readonly Project[]): void {
    for (const [hostId, hostName] of facts.hosts) {
      const used = this.sessions.sessionsInUse(hostId);
      if (!used.length) continue;
      for (const project of projects) {
        const folder = facts.folders.get(project.id)?.get(hostId);
        const session = folder ? used.find((item) => inFolder(item.cwd, folder)) : undefined;
        if (session) facts.activity.set(project.id, sessionInUse(hostId, hostName, session));
      }
    }
  }

  /** 지금 이 순간 그 폴더에서 쓰이는 세션이 있는가 — 세션을 열기 바로 전에 다시 본다. */
  liveSessionIn(managerId: string, folder: string, except?: string | null): boolean {
    return this.sessions.sessionsInUse(managerId).some((item) => item.session_id !== except && inFolder(item.cwd, folder));
  }

  /** 켜진 프로젝트(와 `also`)의 원격을 읽는다. 브랜치 끝이 그대로면 커밋 시각은 다시 받지 않는다. */
  async refreshRemotes(facts: AccountFacts, projects: readonly Project[], maxAgeMs: number, now = Date.now()): Promise<void> {
    const due = projects.filter((project) => project.repo_url && now - (ms(facts.states.get(project.id)?.remote_checked_at) ?? 0) >= maxAgeMs);
    const queue = [...due];
    await Promise.all(Array.from({ length: Math.min(REMOTE_READS_AT_ONCE, queue.length) }, async () => {
      for (let project = queue.shift(); project; project = queue.shift()) await this.refreshRemote(facts, project, now);
    }));
  }

  private async refreshRemote(facts: AccountFacts, project: Project, now: number): Promise<void> {
    const state = this.stateOf(facts, project.id);
    const checked = { remote_checked_at: new Date(now), remote_error: null };
    try {
      const credential = await resolveGitCredential(this.dataSource.getRepository(Credential), project.credential_id, facts.account_id);
      const source: RemoteTipsInput = { url: project.repo_url, credential };
      const digest = await this.remote.digest(source);
      if (digest === state.remote_digest && (state.remote_commit_at || !digest)) {
        await this.save(state, checked);
        return;
      }
      const newest = digest ? await this.remote.newest(source) : null;
      await this.save(state, {
        ...checked,
        remote_digest: digest,
        // 앞날의 날짜로 만든 커밋이 프로젝트를 막지 않게 지금보다 늦게 세지 않는다.
        remote_commit_at: newest ? new Date(Math.min(newest.at.getTime(), now)) : null,
        remote_commit_sha: newest?.sha ?? '',
        remote_commit_branch: newest?.branch ?? '',
      });
    } catch (error: any) {
      const message = String(error?.message || error).slice(0, 300);
      if (state.remote_error !== message) this.logService.warn('AutoRun', `cannot read the remote of "${project.name}": ${message}`);
      await this.save(state, { remote_checked_at: new Date(now), remote_error: message });
    }
  }

  /** 호스트에 저장소와 세션의 상태를 묻는다. `managerId` 를 주면 그 호스트만. */
  async askHosts(accountId: string, userId: string, managerId?: string): Promise<HostProjectCheck[]> {
    const check = await this.checks.check(accountId, userId, { remote: false, ...(managerId ? { manager_id: managerId } : {}) });
    return check.hosts;
  }

  /** 호스트의 답을 프로젝트마다 적는다. 답하지 않은 호스트는 마지막으로 본 모습을 그대로 둔다. */
  async noteHosts(facts: AccountFacts, projects: readonly Project[], hosts: readonly HostProjectCheck[], now = Date.now(), complete = true): Promise<void> {
    for (const project of projects) {
      const state = this.stateOf(facts, project.id);
      const folders = facts.folders.get(project.id) ?? new Map<string, string>();
      const rule = ruleProject(project, facts.settings);
      const next = Object.fromEntries(Object.entries(state.hosts ?? {}).filter(([id]) => facts.hosts.has(id)));
      for (const host of hosts) {
        const folder = folders.get(host.manager_id);
        if (host.status === 'checked' && examined(host, folder)) next[host.manager_id] = sightHost(host, rule, folder, next[host.manager_id], now);
      }
      await this.save(state, { hosts: next, ...(complete ? { checked_at: new Date(now) } : {}) });
    }
  }

  /** 호스트의 답 때문에 건너뛴 까닭을 적는다. 같은 까닭이 이어지면 처음 때를 이어 쓴다. */
  async noteSkip(facts: AccountFacts, projectId: string, skip: AutoSkipReason | null, now = Date.now()): Promise<void> {
    const state = this.stateOf(facts, projectId);
    const before = state.skip;
    const same = !!skip && before?.code === skip.code && before.host === skip.host && before.detail === skip.detail;
    await this.save(state, { skip: skip && { ...skip, since: (same && before?.since) || new Date(now).toISOString() } });
  }

  /** 꺼져 있어 건너뛴 호스트가 돌아왔나 — 다음 점검을 기다리지 않는다. */
  hostIsBack(facts: AccountFacts, skip: AutoSkipReason | null | undefined): boolean {
    return skip?.code === 'host_offline' && [...facts.hosts].some(([id, name]) => name === skip.host && this.sessions.hostReachable(id));
  }

  /** 시작하지 않은 것으로 거두는 실행의 세션을 적어 둔다 — 행을 지운 뒤에도 자동 실행의 세션인 것을 안다. */
  async keepReleased(run: AutoRun, now = Date.now()): Promise<void> {
    if (!run.session_id) return;
    const row = await this.states.findOneBy({ project_id: run.project_id });
    if (!row) await this.insertState(run.project_id, run.account_id);
    const recent = Object.entries(row?.released_sessions ?? {}).filter(([, at]) => now - at < OWN_SESSION_KEEP_MS);
    await this.states.update({ project_id: run.project_id }, { released_sessions: { ...Object.fromEntries(recent), [sessionKey(run.manager_id, run.cli, run.session_id)]: now } });
  }

  /** 두 점검이 같은 프로젝트를 처음 볼 수 있다 — 먼저 넣은 행을 함께 쓴다. */
  private async insertState(projectId: string, accountId: string): Promise<void> {
    await this.states.createQueryBuilder().insert().values({ project_id: projectId, account_id: accountId }).orIgnore().execute();
  }

  private stateOf(facts: AccountFacts, projectId: string): AutoProjectState {
    let state = facts.states.get(projectId);
    if (!state) {
      state = this.states.create({ project_id: projectId, account_id: facts.account_id });
      facts.states.set(projectId, state);
    }
    return state;
  }

  /** 달라진 것이 있을 때만 적는다. */
  private async save(state: AutoProjectState, patch: Partial<AutoProjectState>): Promise<void> {
    const next = { ...state, ...patch };
    const remoteAt = ms(next.remote_commit_at);
    const latest = latestCommit(remoteAt === null ? null : { at: remoteAt, sha: next.remote_commit_sha, branch: next.remote_commit_branch }, next.hosts);
    const full: Partial<AutoProjectState> = {
      ...patch,
      last_commit_at: latest ? new Date(latest.at) : null,
      last_commit_sha: latest?.sha ?? '',
      last_commit_branch: latest?.branch ?? '',
      last_commit_host: latest?.host ?? '',
      last_commit_exact: latest?.exact ?? true,
    };
    const changed = Object.entries(full).filter(([key, value]) => JSON.stringify(value ?? null) !== JSON.stringify((state as any)[key] ?? null));
    const unseen = !state.created_at;
    if (!changed.length && !unseen) return;
    if (unseen) {
      await this.insertState(state.project_id, state.account_id);
      state.created_at = new Date();
    }
    Object.assign(state, full);
    if (changed.length) await this.states.update({ project_id: state.project_id }, Object.fromEntries(changed));
  }

  // ─── 판단 ─────────────────────────────────────────────────────────────

  decide(facts: AccountFacts, project: Project, { now, hosts = null, manual = false }: DecideOptions): Decision {
    const folders = facts.folders.get(project.id) ?? new Map<string, string>();
    const state = facts.states.get(project.id);
    const history = facts.history.get(project.id) ?? [];
    const running = facts.active.find((run) => run.project_id === project.id);
    const agents = projectAgents(facts.agents, project);
    const enabled = agents.filter((agent) => agent.enabled);
    return decide({
      now,
      paused: facts.settings.paused,
      minFreeGb: facts.settings.min_free_gb,
      maxPerHost: facts.settings.max_per_host,
      project: ruleProject(project, facts.settings),
      nobody: nobodyOn(agents, !!project.auto_agent_ids),
      agent_hosts: enabled.map((agent) => facts.hosts.get(agent.host_id) ?? ''),
      agents: enabled.filter((agent) => folders.has(agent.host_id)).map((agent): RuleAgent => {
        const own = facts.active.filter((run) => run.agent_id === agent.id);
        return {
          id: agent.id,
          name: agent.name,
          cli: agent.cli,
          model: agent.model,
          host_id: agent.host_id,
          host_name: facts.hosts.get(agent.host_id) ?? '',
          max_concurrent: agent.max_concurrent,
          active: own.length,
          host_active: runsOnHost(facts.active, agent.host_id).length,
          // 방금 자리를 잡은 실행은 아직 글을 보내지 않아 시작한 때가 없다 — 같은 점검이 다음 프로젝트를 맡길 때 이것도 세어야 한다.
          last_start: own.some((run) => run.status === 'starting') ? now : facts.starts.get(agent.id) ?? null,
          rest_until: ms(agent.rest_until),
          rest_code: agent.rest_code,
          rest_reason: agent.rest_reason,
          problem: this.sessions.unattendedProblem(agent.host_id, agent.cli),
          folder: folders.get(agent.host_id)!,
        };
      }),
      activeRun: running ? {
        status: running.status,
        until: running.status === 'waiting' ? ms(running.resume_at) : null,
        host: this.waitsForHost(facts, running, now) ? facts.hosts.get(running.manager_id) ?? running.host_name : null,
      } : null,
      lastRun: history.length ? ruleRun(history[0]) : null,
      failures: failuresInRow(history),
      commit: ruleCommit(state),
      remoteError: project.repo_url ? state?.remote_error ?? null : null,
      activity: this.sameRepositoryRun(facts, project) ?? facts.activity.get(project.id) ?? (hosts ? this.liveInRepository(facts, project, hosts) : null),
      hosts,
      folders,
      sightings: state?.hosts ?? null,
      ownSessions: facts.own_sessions,
      manual,
    });
  }

  /** 이어서 할 때가 됐는데, 그 호스트에서 다른 자동 실행이 도는 동안 기다리는 실행인가. */
  waitsForHost(facts: AccountFacts, run: AutoRun, now: number): boolean {
    const { max_per_host: max, paused } = facts.settings;
    if (max === null || paused || run.status !== 'waiting' || run.host_lock || (ms(run.resume_at) ?? 0) > now) return false;
    const agent = facts.agents.find((item) => item.id === run.agent_id && item.host_id === run.manager_id && item.cli === run.cli);
    return (ms(agent?.rest_until) ?? 0) <= now && runsOnHost(facts.active, run.manager_id).length >= max;
  }

  /**
   * 화면에 보일 까닭. 서버가 스스로 아는 것은 지금 다시 정하고, 호스트에 물어야 아는 것은 마지막으로 물었을 때의 답을 쓴다 — 그 답이
   * 오래됐으면 `checking` 이다. 건너뛰지 않으면 null.
   */
  shownSkip(facts: AccountFacts, project: Project, now: number): AutoSkipReason | null {
    const decision = this.decide(facts, project, { now });
    if (decision.start || !needsHosts(decision)) return decision.start ? null : decision.skip;
    const state = facts.states.get(project.id);
    const asked = state?.skip ?? null;
    const fresh = now - (ms(state?.checked_at) ?? 0) < HOST_ANSWER_MS || (ms(asked?.until) ?? 0) > now;
    return asked && fresh ? asked : { code: 'checking' };
  }

  /** 같은 저장소를 쓰는 다른 프로젝트의 자동 실행. */
  private sameRepositoryRun(facts: AccountFacts, project: Project): AutoSkipReason | null {
    if (!project.repo_url) return null;
    const key = remoteKey(project.repo_url);
    for (const run of facts.active) {
      const other = facts.projects.find((item) => item.id === run.project_id);
      if (!other || other.id === project.id || !other.repo_url || remoteKey(other.repo_url) !== key) continue;
      return { code: 'in_use', what: 'auto_run', title: other.name, ...(run.session_id ? { path: sessionPath(run.manager_id, run.cli, run.session_id) } : {}) };
    }
    return null;
  }

  /** 다른 worktree 나 등록하지 않은 클론에서, 턴은 끝났지만 답을 기다리는 세션 — 호스트의 답에는 턴 중인 것만 있다. */
  private liveInRepository(facts: AccountFacts, project: Project, hosts: readonly HostProjectCheck[]): AutoSkipReason | null {
    for (const host of hosts) {
      if (host.status !== 'checked') continue;
      const used = this.sessions.sessionsInUse(host.manager_id);
      if (!used.length) continue;
      for (const repo of host.repositories) {
        if (!repositoryOf(repo, project, facts.folders.get(project.id)?.get(host.manager_id))) continue;
        const session = used.find((item) => sessionInRepository(item.cwd, repo));
        if (session) return sessionInUse(host.manager_id, host.host, session);
      }
    }
    return null;
  }
}

function sessionInUse(hostId: string, hostName: string, session: { cli: string; session_id: string; title: string }): AutoSkipReason {
  return {
    code: 'in_use', what: 'session', host: hostName, ...(session.title ? { title: session.title.slice(0, 200) } : {}),
    path: sessionPath(hostId, session.cli, session.session_id),
  };
}
