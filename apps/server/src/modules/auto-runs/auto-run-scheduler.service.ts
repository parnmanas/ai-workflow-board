import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import type { AutoAgent } from '../../entities/AutoAgent';
import type { AutoSkipReason } from '../../entities/AutoProjectState';
import { AutoRun } from '../../entities/AutoRun';
import { Project } from '../../entities/Project';
import { autoRunKind, projectAgents, type AutoRunKind } from '../../common/auto-run-options';
import { flushSqljs } from '../../db';
import { InstanceQuiesceService } from '../../services/instance-quiesce.service';
import { LogService } from '../../services/log.service';
import { AgentSessionError } from '../agent-sessions/agent-sessions.service';
import type { HostProjectCheck } from '../agent-sessions/project-check';
import { sessionAccountOwner } from '../agent-sessions/session-caller';
import { isUniqueViolation } from '../tickets/ticket-intake-replay';
import { onFollowerChange } from './auto-agent-template';
import { AutoRunError } from './auto-run-error';
import { AutoRunObserverService, needsHosts, ruleCommit, type AccountFacts } from './auto-run-observer.service';
import { agentSlot, hostPlace, inTurn, type Decision, type RuleAgent } from './auto-run-rules';
import { AutoRunRunnerService } from './auto-run-runner.service';

const MINUTE = 60_000;
const DEFAULT_TICK_MS = MINUTE;
const MIN_TICK_MS = 5_000;
const MAX_TICK_MS = 60 * MINUTE;
/** 서버가 뜬 뒤 호스트들이 다시 붙어 자기 세션을 알릴 때까지 — 그 전에는 모든 호스트가 꺼져 보인다. */
const BOOT_WAIT_MS = 3 * MINUTE;
/** 막혀 있는 프로젝트 때문에 모든 호스트에 다시 묻는 간격 — 오래 막혀 있을수록 뜸하게 묻는다. */
const RECHECK_MS = 20 * MINUTE;
const RECHECK_MAX_MS = 2 * 60 * MINUTE;
/** 시작할 것이 없어도 커밋을 놓치지 않게 이만큼마다 한 번은 본다. */
const LOOK_AGAIN_MS = 6 * 60 * MINUTE;
/** 켜진 프로젝트의 원격을 다시 읽는 간격과, 시작하려는 프로젝트의 원격을 믿는 시간. */
const REMOTE_EVERY_MS = 60 * MINUTE;
const REMOTE_FRESH_MS = 5 * MINUTE;
/** "지금 실행" 을 누른 사람이 답을 기다리는 상한 — 그 뒤에는 화면이 상태를 다시 묻는다. */
const MANUAL_WAIT_MS = 45_000;
/** 시작하지 못한 "지금 실행" 의 까닭을 보여 주는 시간. */
const MANUAL_RESULT_MS = 10 * MINUTE;

function clampEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(raw) && raw > 0 ? Math.min(max, Math.max(min, raw)) : fallback;
}

export interface ManualResult {
  at: number;
  /** 아직 호스트에 묻는 중이다. */
  checking: boolean;
  run: AutoRun | null;
  skip: AutoSkipReason | null;
  error: string | null;
}

/**
 * 자동 개선 · 자동 QA 의 일정(docs/auto-runs.md) — 켜진 프로젝트를 차례대로 보고, 빈자리가 있는 에이전트에 맡긴다.
 *
 * 1분마다 싼 것(DB · 메모리 · 원격 브랜치 끝)부터 본다. 시작해도 될 것 같은 프로젝트가 있을 때만 모든 호스트에 묻고, 그 답으로
 * 다시 정한다. 시작은 `auto_runs` 에 행을 넣는 것이고, 유일 인덱스(`project_lock` · `slot_lock` · `host_lock`)가 같은 순간에 두 번
 * 돈 점검과 다시 뜬 서버를 막는다. 세션을 열고 따라가는 일은 AutoRunRunnerService 다.
 */
@Injectable()
export class AutoRunSchedulerService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private offFollowers: (() => void) | null = null;
  private sweeping: Promise<void> | null = null;
  private startedAt = Date.now();
  /** 자리가 비었거나 설정이 바뀐 계정 — 간격을 기다리지 않고 호스트에 묻는다. */
  readonly #eager = new Set<string>();
  readonly #manual = new Map<string, ManualResult>();
  /** 호스트에 묻고 있는 계정. */
  readonly #checking = new Set<string>();
  private readonly tickMs = clampEnv('AUTO_RUN_TICK_MS', DEFAULT_TICK_MS, MIN_TICK_MS, MAX_TICK_MS);
  private readonly enabled = (process.env.AUTO_RUN_SCHEDULER_ENABLED || 'true').toLowerCase() !== 'false';
  /** 테스트가 줄인다. */
  bootWaitMs = clampEnv('AUTO_RUN_BOOT_WAIT_MS', BOOT_WAIT_MS, 1_000, MAX_TICK_MS);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly observer: AutoRunObserverService,
    private readonly runner: AutoRunRunnerService,
    private readonly quiesce: InstanceQuiesceService,
    private readonly logService: LogService,
  ) {}

  onModuleInit(): void {
    this.startedAt = Date.now();
    this.runner.onRoom((run) => this.nudge(run.account_id));
    this.offFollowers = onFollowerChange(({ account_id, agent_id, name, what }) => {
      this.logService.info('AutoRun', `agent "${name}" ${what} with its Agent template`, { agent_id });
      this.nudge(account_id);
    });
    if (!this.enabled) {
      this.logService.info('AutoRun', 'scheduler disabled via AUTO_RUN_SCHEDULER_ENABLED=false');
      return;
    }
    this.timer = setInterval(() => {
      if (Date.now() - this.startedAt < this.bootWaitMs) return;
      void this.sweep().catch((error) => this.logService.error('AutoRun', `sweep failed: ${error?.message ?? error}`));
    }, this.tickMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.offFollowers?.();
    this.offFollowers = null;
  }

  /** 이 계정을 다음 점검에서 바로 본다 — 자리가 비었거나, 옵션 · 에이전트 · 설정이 바뀌었다. */
  nudge(accountId: string): void {
    this.#eager.add(accountId);
  }

  /** 사람이 "지금 확인" 을 눌렀다 — 다음 점검을 기다리지 않고 모든 호스트에 묻는다. */
  checkNow(accountId: string): void {
    void this.sweep(Date.now(), { accounts: [accountId], force: true }).catch((error) => this.logService.warn('AutoRun', `check failed: ${error?.message ?? error}`));
  }

  /** 지금 이 계정을 점검하고 있나. */
  isChecking(accountId: string): boolean {
    return this.#checking.has(accountId);
  }

  /** 마지막 "지금 실행" 의 결과. */
  manualResult(projectId: string, now = Date.now()): ManualResult | null {
    const result = this.#manual.get(projectId);
    if (!result) return null;
    if (result.checking || now - result.at < MANUAL_RESULT_MS) return result;
    this.#manual.delete(projectId);
    return null;
  }

  // ─── 점검 ─────────────────────────────────────────────────────────────

  /** 켜진 프로젝트가 있는 계정을 모두 본다. 도는 점검이 있으면 건너뛰고, `force` 면 그것이 끝난 뒤에 돈다. */
  async sweep(now = Date.now(), { accounts, force = false }: { accounts?: readonly string[]; force?: boolean } = {}): Promise<void> {
    if (this.sweeping && !force) return;
    while (this.sweeping) await this.sweeping.catch(() => undefined);
    this.sweeping = this.sweepAccounts(now, accounts, force);
    try {
      await this.sweeping;
    } finally {
      this.sweeping = null;
    }
  }

  private async sweepAccounts(now: number, accounts: readonly string[] | undefined, force: boolean): Promise<void> {
    if (await this.quiesce.isQuiesced()) return;
    await Promise.all((accounts ?? await this.accountsInUse()).map((accountId) => this.sweepAccount(accountId, now, force).catch((error) => {
      this.logService.warn('AutoRun', `sweep of account ${accountId.slice(0, 8)} failed: ${error?.message ?? error}`);
    })));
  }

  private async accountsInUse(): Promise<string[]> {
    const rows = await this.dataSource.getRepository(Project).createQueryBuilder('p')
      .select('DISTINCT p.account_id', 'account_id')
      .where('p.auto_improve = :on OR p.auto_qa = :on', { on: true })
      .getRawMany<{ account_id: string }>();
    return rows.map((row) => row.account_id);
  }

  private async sweepAccount(accountId: string, now: number, force: boolean): Promise<void> {
    const begun = Date.now();
    let facts = await this.observer.facts(accountId, now);
    let projects = enabledInTurn(facts);
    if (!projects.length) return;
    await this.observer.refreshRemotes(facts, projects, force ? REMOTE_FRESH_MS : REMOTE_EVERY_MS, now);

    const eager = this.#eager.delete(accountId);
    const waiting = projects.filter((project) => needsHosts(this.observer.decide(facts, project, { now })));
    // 멈춰 두었거나 맡을 에이전트가 없으면 호스트를 깨우지 않는다.
    const useful = !facts.settings.paused && projects.some((project) => projectAgents(facts.agents, project).some((agent) => agent.enabled));
    const due = waiting.some((project) => eager || now >= nextLook(facts, project) || this.observer.hostIsBack(facts, facts.states.get(project.id)?.skip))
      || projects.some((project) => now - lastLook(facts, project) >= LOOK_AGAIN_MS);
    if (!force && !(useful && due)) return;

    const userId = await this.owner(accountId);
    if (!userId) return;
    this.#checking.add(accountId);
    try {
      await this.observer.refreshRemotes(facts, waiting, REMOTE_FRESH_MS, now);
      const hosts = await this.observer.askHosts(accountId, userId);
      // 묻는 동안(최대 몇 분) 옵션을 끄거나 다른 일이 시작됐을 수 있다 — 처음부터 다시 읽고 정한다.
      const later = now + (Date.now() - begun);
      // 기다리던 실행이 새 실행보다 먼저 호스트의 자리를 잡는다 — 하던 변경이 폴더에 있다.
      await this.runner.resumeWaiting(accountId, later);
      facts = await this.observer.facts(accountId, later);
      projects = enabledInTurn(facts);
      await this.observer.noteHosts(facts, projects, hosts, later);
      await this.startAll(facts, projects, hosts, later, userId);
    } finally {
      this.#checking.delete(accountId);
    }
  }

  /**
   * 차례대로 정하고, 시작해도 되는 것은 바로 자리를 잡는다 — 앞의 것이 잡은 자리와 저장소를 뒤의 것이 본다. 호스트의 답 때문에
   * 건너뛴 까닭만 적어 둔다. 나머지 까닭은 화면이 볼 때마다 새로 정한다(`shownSkip`).
   */
  private async startAll(facts: AccountFacts, projects: readonly Project[], hosts: readonly HostProjectCheck[], now: number, userId: string): Promise<void> {
    for (const project of projects) {
      const cheap = this.observer.decide(facts, project, { now });
      const decision = needsHosts(cheap) ? this.observer.decide(facts, project, { now, hosts }) : cheap;
      if (decision.start) {
        const run = await this.claim(facts, project, decision, autoRunKind(project)!, 'auto', now);
        if (run) {
          facts.active.push(run);
          this.runner.start(run, userId, agentOf(facts, run));
        }
      }
      await this.observer.noteSkip(facts, project.id, needsHosts(cheap) && !decision.start ? decision.skip : null, now);
    }
  }

  private async owner(accountId: string): Promise<string | null> {
    try {
      return (await sessionAccountOwner(this.dataSource, accountId)).id;
    } catch (error) {
      if (error instanceof AgentSessionError && error.status === 403) return null;
      throw error;
    }
  }

  // ─── 자리 잡기 ────────────────────────────────────────────────────────

  /** 프로젝트와 에이전트 · 호스트의 빈자리를 함께 잡는다. 다른 점검이 먼저 잡았으면 null — 유일 인덱스가 정한다. */
  private async claim(facts: AccountFacts, project: Project, { agent, base_head }: { agent: RuleAgent; base_head: string }, kind: AutoRunKind, trigger: 'auto' | 'manual', now: number): Promise<AutoRun | null> {
    const slot = agentSlot(facts.active, agent.id, agent.max_concurrent);
    const place = hostPlace(facts.active, agent.host_id, facts.settings.max_per_host);
    if (!slot || !place) return null;
    const runs = this.dataSource.getRepository(AutoRun);
    const id = randomUUID();
    try {
      await runs.insert({
        id,
        account_id: facts.account_id,
        project_id: project.id,
        project_name: project.name,
        agent_id: agent.id,
        agent_name: agent.name,
        manager_id: agent.host_id,
        host_name: agent.host_name,
        cli: agent.cli,
        model: agent.model,
        cwd: agent.folder,
        kind,
        trigger,
        status: 'starting',
        summary: '',
        base_head,
        project_lock: project.id,
        ...slot,
        ...place,
        boot_id: this.runner.bootId,
      });
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
    await flushSqljs(this.dataSource, true);
    const run = await runs.findOneByOrFail({ id });
    const commit = ruleCommit(facts.states.get(project.id));
    this.logService.info('AutoRun', `starting ${kind} for "${project.name}" with "${agent.name}" on ${agent.host_name}`, {
      run_id: id, trigger, ...slot, ...place, last_commit_at: commit ? new Date(commit.at).toISOString() : null, now: new Date(now).toISOString(),
    });
    return run;
  }

  /**
   * "지금 실행" — 최소 기간만 넘어가고 나머지 조건은 그대로 본다. 모든 호스트에 묻느라 오래 걸릴 수 있어, 답이 늦으면
   * `checking` 으로 답하고 화면이 상태를 다시 묻는다.
   */
  async runNow(accountId: string, projectId: string, kindInput?: AutoRunKind): Promise<ManualResult> {
    const current = this.#manual.get(projectId);
    if (current?.checking) return current;
    const project = await this.dataSource.getRepository(Project).findOne({ where: { id: projectId, account_id: accountId } });
    if (!project) throw new AutoRunError(404, 'project_not_found', 'Project not found');
    const kind = kindInput ?? autoRunKind(project);
    if (!kind) throw new AutoRunError(400, 'kind_required', 'Both options are off for this project. Say which to run: improve, qa or both.');
    if (await this.quiesce.isQuiesced()) throw new AutoRunError(409, 'quiesced', 'This AWB instance is paused for a migration.');
    const result: ManualResult = { at: Date.now(), checking: true, run: null, skip: null, error: null };
    this.#manual.set(projectId, result);
    const work = this.startNow(accountId, projectId, kind).then(
      (done) => Object.assign(result, done),
      (error) => Object.assign(result, { error: String(error?.message || error).slice(0, 300) }),
    ).then(() => Object.assign(result, { at: Date.now(), checking: false }));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, MANUAL_WAIT_MS); })]);
    clearTimeout(timer);
    return result;
  }

  private async startNow(accountId: string, projectId: string, kind: AutoRunKind): Promise<Pick<ManualResult, 'run' | 'skip'>> {
    const look = async (hosts: readonly HostProjectCheck[] | null) => {
      const facts = await this.observer.facts(accountId, Date.now(), [projectId]);
      const project = facts.projects.find((item) => item.id === projectId);
      if (!project) throw new AutoRunError(404, 'project_not_found', 'Project not found');
      if (hosts) await this.observer.noteHosts(facts, [project], hosts);
      else await this.observer.refreshRemotes(facts, [project], REMOTE_FRESH_MS);
      return { facts, project, decision: this.observer.decide(facts, project, { now: Date.now(), hosts, manual: true }) };
    };
    const before = (await look(null)).decision;
    if (!needsHosts(before)) return { run: null, skip: before.start ? null : before.skip };
    const userId = await this.owner(accountId);
    if (!userId) throw new AutoRunError(403, 'session_permission_required', 'The account owner needs agent_sessions.use permission.');
    const hosts = await this.observer.askHosts(accountId, userId);
    // 같은 순간에 돈 점검이 자리를 먼저 잡았으면 한 번 더 본다 — 다른 자리가 있거나, 까닭이 분명해진다.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { facts, project, decision } = await look(hosts);
      if (!decision.start) return { run: null, skip: decision.skip };
      const run = await this.claim(facts, project, decision, kind, 'manual', Date.now());
      if (!run) continue;
      this.runner.start(run, userId, agentOf(facts, run));
      return { run, skip: null };
    }
    return { run: null, skip: { code: 'no_slot' } };
  }
}

/** 그 실행을 맡기로 정할 때 본 에이전트. */
const agentOf = (facts: AccountFacts, run: AutoRun): AutoAgent => facts.agents.find((agent) => agent.id === run.agent_id)!;

const lastLook = (facts: AccountFacts, project: Project): number => new Date(facts.states.get(project.id)?.checked_at ?? 0).getTime();

/** 이 프로젝트 때문에 호스트에 다시 물을 때 — 막 쓴 세션 때문에 막혔으면 그 시간이 지난 뒤다. */
function nextLook(facts: AccountFacts, project: Project): number {
  const last = lastLook(facts, project);
  const skip = facts.states.get(project.id)?.skip;
  const until = skip?.code === 'in_use' && skip.until ? Date.parse(skip.until) : 0;
  const blockedFor = skip?.since ? last - Date.parse(skip.since) : 0;
  return Math.max(last + Math.min(RECHECK_MAX_MS, Math.max(RECHECK_MS, blockedFor / 4)), until || 0);
}

/** 켜진 프로젝트를 차례대로. */
function enabledInTurn(facts: AccountFacts): Project[] {
  return inTurn(facts.projects.filter((project) => autoRunKind(project)).map((project) => {
    return { project, name: project.name, last_run_at: facts.attempts.get(project.id) ?? null, last_commit_at: ruleCommit(facts.states.get(project.id))?.at ?? null };
  })).map((item) => item.project);
}
