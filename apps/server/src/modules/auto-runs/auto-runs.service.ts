import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, IsNull, LessThan, Not } from 'typeorm';
import { AgentTemplate } from '../../entities/AgentTemplate';
import { AutoAgent } from '../../entities/AutoAgent';
import type { AutoSkipReason } from '../../entities/AutoProjectState';
import { AutoRun } from '../../entities/AutoRun';
import { Credential } from '../../entities/Credential';
import { Project } from '../../entities/Project';
import { RuntimeHost } from '../../entities/RuntimeHost';
import {
  AUTO_INTERVAL_MAX_HOURS,
  AUTO_INTERVAL_MIN_HOURS,
  AUTO_MAX_CONCURRENT_LIMIT,
  AUTO_MAX_PER_HOST_LIMIT,
  AUTO_MIN_FREE_GB_MAX,
  AUTO_RUN_KINDS,
  autoIntervalHours,
  autoRunKind,
  integerWithin,
  type AutoRunKind,
} from '../../common/auto-run-options';
import { cliDescriptor } from '../../common/cli-catalog';
import { flushSqljs } from '../../db';
import { LogService } from '../../services/log.service';
import { isUuidShapedId } from '../../utils/agent-name';
import { AgentSessionsService, type UnattendedProblem } from '../agent-sessions/agent-sessions.service';
import { resolveSessionCaller, sessionAccountOwner } from '../agent-sessions/session-caller';
import { chooseCredential } from '../agent-sessions/session-open.service';
import type { McpAgentContext } from '../mcp/shared/session-auth';
import { isValidTimeZone } from '../reports/report-schedule';
import { isUniqueViolation } from '../tickets/ticket-intake-replay';
import { OperatorDecisionError, OperatorDecisionService } from '../voice/operator-decision.service';
import { FOLLOWED, RESTED, followedValues, holdTemplate, movedValues, sameValues } from './auto-agent-template';
import { AutoRunError } from './auto-run-error';
import { AutoRunObserverService, type AccountFacts } from './auto-run-observer.service';
import { AUTO_RUN_RESULTS, clipText, type AutoRunResult } from './auto-run-prompts';
import { unusableText } from './auto-run-text';
import { sessionPath } from './auto-run-rules';
import { AutoRunRunnerService } from './auto-run-runner.service';
import { AutoRunSchedulerService, type ManualResult } from './auto-run-scheduler.service';
import { autoSettings, updateAutoSettings, type AutoSettings } from './auto-run-settings';

const NAME_CHARS = 80;
const SUMMARY_CHARS = 4_000;
const NOTE_CHARS = 1_000;
const MAX_DECISIONS = 10;
const MAX_PROPOSALS = 20;
const RECENT_RUNS = 20;
const HISTORY_MAX = 100;
/** 적는 사이에 템플릿이 바뀌었을 때 처음부터 다시 하는 횟수. */
const SAVE_ATTEMPTS = 3;
/** 에이전트를 고치는 요청이 적을 수 있는 열. */
const WRITTEN = ['template_id', ...FOLLOWED, 'credential_id', 'max_concurrent', 'enabled', 'rest_until', 'rest_code', 'rest_reason', 'start_failures'] as const;

export interface AutoRunView {
  id: string;
  project_id: string;
  project_name: string;
  agent_id: string;
  agent_name: string;
  host_id: string;
  host_name: string;
  cli: string;
  /** '' = CLI 의 기본값, null = 모델을 적기 전의 기록. */
  model: string | null;
  kind: string;
  trigger: string;
  status: string;
  outcome: string | null;
  summary: string;
  decisions: string[];
  proposals: string[];
  error_code: string | null;
  error: string | null;
  /** 이 실행의 세션 화면(`/sessions/…`). */
  session_path: string | null;
  /** 기다리는 실행이 이어지는 때. */
  resume_at: Date | null;
  /** 이어질 때가 됐지만, 그 호스트에서 다른 자동 실행이 끝나기를 기다린다. 프로젝트의 `running` 에만 있다. */
  waits_for_host?: boolean;
  /** 멈추라고 했지만 아직 멈추지 않았다. */
  stopping: boolean;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

export interface AutoAgentView {
  id: string;
  /** 따르는 Agent 템플릿 — 이름 · 호스트 · CLI · 모델 · effort 는 그 템플릿의 것이다. null = 직접 설정했다. */
  template_id: string | null;
  name: string;
  host_id: string;
  /** 지금은 없는 호스트면 ''. */
  host_name: string;
  host_online: boolean;
  cli: string;
  model: string;
  effort: string;
  credential_id: string | null;
  /** 지워진 로그인이면 null. */
  credential_name: string | null;
  max_concurrent: number;
  enabled: boolean;
  active: number;
  /** 그 가운데 사용 한도나 호스트의 자리를 기다리는 실행 수. */
  waiting: number;
  rest: { until: Date; code: string; reason: string } | null;
  /** 지금 이 호스트와 CLI 로는 일을 맡길 수 없는 까닭. */
  problem: UnattendedProblem | null;
}

/** 에이전트로 고를 수 있는 Agent 템플릿. */
export interface AutoTemplateView {
  id: string;
  name: string;
  host_id: string;
  host_name: string;
  host_online: boolean;
  cli: string;
  model: string;
  effort: string;
  /** 고를 수 없는 까닭. */
  problem: UnattendedProblem | null;
  /** 이 템플릿을 따르는 에이전트. */
  agent_id: string | null;
}

export interface AutoProjectView {
  project_id: string;
  name: string;
  auto_improve: boolean;
  auto_qa: boolean;
  /** 이 프로젝트에 지금 적용되는 최소 기간. */
  min_interval_hours: number;
  /** 프로젝트가 따로 정한 값(null = 계정의 기본값). */
  own_interval_hours: number | null;
  last_commit: { at: Date; sha: string; branch: string; host: string; exact: boolean } | null;
  /** 끝난 마지막 실행. */
  last_run: AutoRunView | null;
  running: AutoRunView | null;
  skip: AutoSkipReason | null;
  checked_at: Date | null;
  /** 방금 누른 "지금 실행" 의 결과. */
  manual: { checking: boolean; run_id: string | null; skip: AutoSkipReason | null; error: string | null; at: Date } | null;
}

export interface AutoOverview {
  settings: Omit<AutoSettings, 'last_digest_at' | 'digest_blocked'>;
  /** 지금 호스트에 묻고 있다. */
  checking: boolean;
  agents: AutoAgentView[];
  /** 이 계정의 호스트에 등록된 모든 Agent 템플릿. */
  templates: AutoTemplateView[];
  projects: AutoProjectView[];
  runs: AutoRunView[];
}

export interface AutoAgentInput {
  /** 따를 Agent 템플릿의 id 나 이름. null · '' = 따르지 않고 지금 값을 직접 설정한 것으로 둔다. */
  template?: unknown;
  name?: unknown;
  host_id?: unknown;
  cli?: unknown;
  model?: unknown;
  effort?: unknown;
  /** 로그인의 id 나 이름, null · '' = 그 호스트의 CLI 설정. */
  credential?: unknown;
  max_concurrent?: unknown;
  enabled?: unknown;
}

export interface FinishInput {
  run_id: string;
  result: AutoRunResult;
  summary: string;
  decisions?: string[];
  proposals?: string[];
}

export function runView(run: AutoRun): AutoRunView {
  return {
    id: run.id, project_id: run.project_id, project_name: run.project_name, agent_id: run.agent_id, agent_name: run.agent_name,
    host_id: run.manager_id, host_name: run.host_name, cli: run.cli, model: run.model, kind: run.kind, trigger: run.trigger, status: run.status, outcome: run.outcome,
    summary: run.summary, decisions: run.decisions ?? [], proposals: run.proposals ?? [], error_code: run.error_code, error: run.error,
    session_path: run.session_id ? sessionPath(run.manager_id, run.cli, run.session_id) : null,
    resume_at: run.status === 'waiting' ? run.resume_at : null, stopping: !!run.stop_requested_at && !run.finished_at,
    created_at: run.created_at, started_at: run.started_at, finished_at: run.finished_at,
  };
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const invalid = (message: string) => new AutoRunError(400, 'invalid_value', message);
const noAgent = () => new AutoRunError(404, 'agent_not_found', 'Auto-run agent not found');

/**
 * 자동 개선 · 자동 QA 를 화면과 MCP 가 다루는 곳(docs/auto-runs.md) — 상태 보기, 에이전트와 설정, 멈춤, 지금 실행, 세션이 남기는 결과.
 * 부르는 쪽(컨트롤러 · MCP 도구)이 계정을 확인하고, 여기서는 그 계정의 것만 만진다.
 */
@Injectable()
export class AutoRunsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly sessions: AgentSessionsService,
    private readonly observer: AutoRunObserverService,
    private readonly scheduler: AutoRunSchedulerService,
    private readonly runner: AutoRunRunnerService,
    private readonly decisions: OperatorDecisionService,
    private readonly logService: LogService,
  ) {}

  private get runs() {
    return this.dataSource.getRepository(AutoRun);
  }

  private get agents() {
    return this.dataSource.getRepository(AutoAgent);
  }

  // ─── 보기 ─────────────────────────────────────────────────────────────

  async overview(accountId: string, now = Date.now()): Promise<AutoOverview> {
    const [facts, recent] = await Promise.all([
      this.observer.facts(accountId, now),
      this.runs.find({ where: { account_id: accountId, project_lock: IsNull() }, order: { created_at: 'DESC' }, take: RECENT_RUNS }),
    ]);
    const [agents, templates] = await Promise.all([this.agentViews(facts, now), this.templatesOn([...facts.hosts.keys()])]);
    return {
      settings: this.settingsView(facts),
      checking: this.scheduler.isChecking(accountId),
      agents,
      templates: templates.map((template) => this.templateView(facts, template)),
      projects: facts.projects.map((project) => this.projectView(facts, project, now)),
      runs: recent.map(runView),
    };
  }

  /** 프로젝트 화면의 자동 실행 탭 — 옵션이 꺼져 있어도 지난 실행과 커밋을 보인다. */
  async project(accountId: string, projectId: string, now = Date.now()): Promise<{ settings: AutoOverview['settings']; agents: number; project: AutoProjectView; runs: AutoRunView[] }> {
    const facts = await this.observer.facts(accountId, now, [projectId]);
    const project = facts.projects.find((item) => item.id === projectId);
    if (!project) throw new AutoRunError(404, 'project_not_found', 'Project not found');
    const { runs } = await this.history(accountId, { project_id: projectId, limit: 10 });
    return { settings: this.settingsView(facts), agents: facts.agents.filter((agent) => agent.enabled).length, project: this.projectView(facts, project, now), runs };
  }

  async history(accountId: string, { project_id, limit, before }: { project_id?: string; limit?: number; before?: string } = {}): Promise<{ runs: AutoRunView[]; next_before: string | null }> {
    const take = Math.min(HISTORY_MAX, Math.max(1, Math.trunc(limit || RECENT_RUNS)));
    const until = before ? new Date(before) : null;
    if (until && !Number.isFinite(until.getTime())) throw invalid('before must be a time (ISO 8601)');
    const rows = await this.runs.find({
      where: { account_id: accountId, ...(project_id ? { project_id } : {}), ...(until ? { created_at: LessThan(until) } : {}) },
      order: { created_at: 'DESC' }, take: take + 1,
    });
    const page = rows.slice(0, take);
    return { runs: page.map(runView), next_before: rows.length > take ? new Date(page[page.length - 1].created_at).toISOString() : null };
  }

  private settingsView({ settings }: AccountFacts): AutoOverview['settings'] {
    const { last_digest_at: _sent, digest_blocked: _blocked, ...view } = settings;
    return view;
  }

  private async agentViews(facts: AccountFacts, now: number): Promise<AutoAgentView[]> {
    const ids = [...new Set(facts.agents.map((agent) => agent.credential_id).filter((id): id is string => !!id))];
    const names = new Map((ids.length ? await this.dataSource.getRepository(Credential).find({ where: { id: In(ids) }, select: ['id', 'name'] }) : []).map((item) => [item.id, item.name]));
    const activeOf = (agent: AutoAgent) => facts.active.filter((run) => run.agent_id === agent.id);
    return facts.agents.map((agent) => ({
      id: agent.id, template_id: agent.template_id, name: agent.name, ...this.placeView(facts, agent), model: agent.model, effort: agent.effort, credential_id: agent.credential_id,
      credential_name: agent.credential_id ? names.get(agent.credential_id) ?? null : null,
      max_concurrent: agent.max_concurrent, enabled: agent.enabled,
      active: activeOf(agent).length, waiting: activeOf(agent).filter((run) => run.status === 'waiting').length,
      rest: agent.rest_until && new Date(agent.rest_until).getTime() > now
        ? { until: agent.rest_until, code: agent.rest_code ?? 'limit', reason: agent.rest_reason ?? '' } : null,
    }));
  }

  /** 에이전트와 템플릿이 일하는 곳. */
  private placeView(facts: AccountFacts, { host_id, cli }: Pick<AutoAgent, 'host_id' | 'cli'>) {
    return {
      host_id, host_name: facts.hosts.get(host_id) ?? '', host_online: facts.hosts.has(host_id) && this.sessions.hostReachable(host_id), cli,
      problem: this.sessions.unattendedProblem(host_id, cli),
    };
  }

  private templateView(facts: AccountFacts, template: AgentTemplate): AutoTemplateView {
    const { name, model, effort } = followedValues(template);
    return { id: template.id, name, ...this.placeView(facts, template), model, effort, agent_id: facts.agents.find((agent) => agent.template_id === template.id)?.id ?? null };
  }

  private projectView(facts: AccountFacts, project: Project, now: number): AutoProjectView {
    const state = facts.states.get(project.id);
    const last = facts.history.get(project.id)?.[0];
    const running = facts.active.find((run) => run.project_id === project.id);
    const manual = this.scheduler.manualResult(project.id, now);
    return {
      project_id: project.id, name: project.name, auto_improve: !!project.auto_improve, auto_qa: !!project.auto_qa,
      min_interval_hours: project.auto_min_interval_hours ?? facts.settings.min_interval_hours, own_interval_hours: project.auto_min_interval_hours ?? null,
      last_commit: state?.last_commit_at
        ? { at: state.last_commit_at, sha: state.last_commit_sha, branch: state.last_commit_branch, host: state.last_commit_host, exact: state.last_commit_exact } : null,
      last_run: last ? runView(last) : null,
      running: running ? { ...runView(running), waits_for_host: this.observer.waitsForHost(facts, running, now) } : null,
      skip: autoRunKind(project) ? this.observer.shownSkip(facts, project, now) : null,
      checked_at: state?.checked_at ?? null,
      manual: manual && { checking: manual.checking, run_id: manual.run?.id ?? null, skip: manual.skip, error: manual.error, at: new Date(manual.at) },
    };
  }

  // ─── 설정과 에이전트 ──────────────────────────────────────────────────

  async saveSettings(accountId: string, body: Record<string, unknown>): Promise<void> {
    const patch: Partial<AutoSettings> = {};
    if (body.paused !== undefined) {
      if (typeof body.paused !== 'boolean') throw invalid('paused must be true or false');
      patch.paused = body.paused;
      patch.paused_at = body.paused ? new Date() : null;
    }
    if (body.min_interval_hours !== undefined) {
      const hours = autoIntervalHours(body.min_interval_hours);
      if (hours === null) throw invalid(`min_interval_hours must be a whole number from ${AUTO_INTERVAL_MIN_HOURS} to ${AUTO_INTERVAL_MAX_HOURS}`);
      patch.min_interval_hours = hours;
    }
    if (body.min_free_gb !== undefined) {
      const size = integerWithin(body.min_free_gb, 0, AUTO_MIN_FREE_GB_MAX);
      if (size === null) throw invalid(`min_free_gb must be a whole number from 0 to ${AUTO_MIN_FREE_GB_MAX}`);
      patch.min_free_gb = size;
    }
    if (body.max_per_host !== undefined) {
      const max = body.max_per_host === null ? null : integerWithin(body.max_per_host, 1, AUTO_MAX_PER_HOST_LIMIT);
      if (max === null && body.max_per_host !== null) throw invalid(`max_per_host must be a whole number from 1 to ${AUTO_MAX_PER_HOST_LIMIT}, or null for no limit`);
      patch.max_per_host = max;
    }
    if (body.digest_hour !== undefined) {
      const hour = integerWithin(body.digest_hour, 0, 23);
      if (hour === null) throw invalid('digest_hour must be a whole number from 0 to 23');
      patch.digest_hour = hour;
    }
    if (body.digest_timezone !== undefined) {
      if (!isValidTimeZone(body.digest_timezone)) throw invalid('digest_timezone must be an IANA time zone such as Asia/Seoul');
      patch.digest_timezone = body.digest_timezone;
    }
    if (!Object.keys(patch).length) throw invalid('Nothing to change was given');
    await updateAutoSettings(this.dataSource, accountId, patch);
    this.logService.info('AutoRun', `settings of account ${accountId.slice(0, 8)} changed: ${Object.keys(patch).join(', ')}`);
    this.scheduler.nudge(accountId);
  }

  /**
   * 에이전트를 만들거나(`agentId` 없음) 고친다. `template` 을 주면 그 Agent 템플릿을 따르게 한다 — 이미 따르는 에이전트가 있으면 새로
   * 만들지 않고 그것을 켠다. 도는 실행은 시작할 때의 값으로 끝까지 가므로 언제든 고칠 수 있다.
   */
  async saveAgent(accountId: string, input: AutoAgentInput, agentId?: string): Promise<AutoAgentView> {
    for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
      const id = await this.trySaveAgent(accountId, input, agentId);
      if (id) return this.agentView(accountId, id);
    }
    throw new AutoRunError(409, 'template_changed', 'This Agent template is being changed right now. Try again.');
  }

  /** 적는 사이에 템플릿이 바뀌었거나 다른 요청이 그 템플릿을 먼저 골랐으면 null — 처음부터 다시 본다. */
  private async trySaveAgent(accountId: string, input: AutoAgentInput, agentId?: string): Promise<string | null> {
    const template = text(input.template) ? await this.templateOf(accountId, text(input.template)) : null;
    const follower = template && await this.agents.findOneBy({ template_id: template.id, account_id: accountId });
    const existing = agentId ? await this.agentOf(accountId, agentId) : follower;
    if (follower && follower.id !== existing?.id) {
      throw new AutoRunError(409, 'template_taken', `The agent ${follower.id} already follows the Agent template "${follower.name}". Change that one instead.`);
    }

    const next = this.agents.create({ account_id: accountId, template_id: null, name: '', host_id: '', cli: '', model: '', effort: '', credential_id: null, max_concurrent: 1, enabled: true, ...existing });
    if (input.template !== undefined) next.template_id = template?.id ?? null;
    if (next.template_id) {
      if (template) Object.assign(next, followedValues(template));
      const other = FOLLOWED.find((key) => input[key] !== undefined && text(input[key]) !== next[key]);
      if (other) throw new AutoRunError(409, 'follows_template', `This agent follows the Agent template "${next.name}", which sets its ${other}. Change the template, or stop following it with template="".`);
    } else {
      if (input.host_id !== undefined) next.host_id = text(input.host_id);
      if (input.cli !== undefined) next.cli = text(input.cli);
    }
    if (input.max_concurrent !== undefined) {
      const max = integerWithin(input.max_concurrent, 1, AUTO_MAX_CONCURRENT_LIMIT);
      if (max === null) throw invalid(`max_concurrent must be a whole number from 1 to ${AUTO_MAX_CONCURRENT_LIMIT}`);
      next.max_concurrent = max;
    }
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw invalid('enabled must be true or false');
      next.enabled = input.enabled;
    } else if (template && !agentId) next.enabled = true;

    const moved = !existing || existing.host_id !== next.host_id || existing.cli !== next.cli;
    const host = isUuidShapedId(next.host_id) ? await this.dataSource.getRepository(RuntimeHost).findOneBy({ id: next.host_id, account_id: accountId, is_active: 1 }) : null;
    // 끄거나 다른 값만 고치는 것은 그 호스트와 CLI 를 지금 쓸 수 없어도 된다.
    if (moved || (next.enabled && !existing.enabled)) this.requireUsable(host, next.cli);

    if (existing) Object.assign(next, movedValues(existing, next));
    if (input.credential !== undefined) {
      const wanted = text(input.credential);
      next.credential_id = wanted ? chooseCredential(await this.sessions.sessionCredentialChoices(accountId, next.cli), wanted).id : null;
    }
    // 로그인을 바꿨으면 예전 것 때문에 쉬던 것은 끝난다.
    if (existing && existing.credential_id !== next.credential_id) Object.assign(next, RESTED);

    if (template) {
      // 사람이 없을 때 여는 세션이 그제야 거절되지 않게 확인만 한다. 적는 것은 템플릿의 값 그대로다.
      await this.sessions.newSessionSettings(accountId, next.host_id, next.cli, next);
    } else if (!next.template_id && (input.model !== undefined || input.effort !== undefined || moved)) {
      const kept = moved ? { model: '', effort: '' } : next;
      Object.assign(next, await this.sessions.newSessionSettings(accountId, next.host_id, next.cli, {
        model: input.model === undefined ? kept.model : text(input.model),
        effort: input.effort === undefined ? kept.effort : text(input.effort),
      }));
    }

    // 템플릿의 이름은 겹칠 수 있고 더 길 수도 있다 — 따르지 않게 된 에이전트는 그 이름에서 새로 짓는다.
    const freed = existing?.template_id && !next.template_id ? existing.name : null;
    if (!next.template_id && (!existing || freed || input.name !== undefined)) {
      next.name = await this.agentName(accountId, text(input.name), freed ?? [cliDescriptor(next.cli)?.label ?? next.cli, host?.name].filter(Boolean).join(' · '), existing?.id);
    }

    const id = await this.writeAgent(next, existing, template);
    if (!id) return null;
    await flushSqljs(this.dataSource, true);
    const { name, template_id, host_id, cli, max_concurrent, enabled } = next;
    this.logService.info('AutoRun', `agent "${name}" ${existing ? 'changed' : 'added'}`, { agent_id: id, template_id, host_id, cli, max_concurrent, enabled });
    this.scheduler.nudge(accountId);
    return id;
  }

  /** 그 호스트와 CLI 로 사람 없이 일할 수 없으면 까닭을 던진다. */
  private requireUsable(host: RuntimeHost | null, cli: string): void {
    if (!host) throw new AutoRunError(400, 'host_not_found', 'host_id must be a Runtime Host of this account (list_session_hosts).');
    const problem = this.sessions.unattendedProblem(host.id, cli);
    if (problem) throw new AutoRunError(400, problem, `${unusableText(problem, host.name, 'en')}.`);
  }

  /**
   * 달라진 값만 적는다 — 그 사이에 템플릿을 고친 요청이 옮겨 둔 값을 되돌리지 않는다. 템플릿을 고른 것이면 템플릿을 잡은 채, 확인한 값
   * 그대로일 때만 적는다.
   */
  private async writeAgent(next: AutoAgent, existing: AutoAgent | null, template: AgentTemplate | null): Promise<string | null> {
    try {
      return await this.dataSource.transaction(async (tx) => {
        const held = template && await holdTemplate(tx, template.id);
        if (template && !(held && sameValues(followedValues(held), followedValues(template)))) return null;
        if (!existing) return (await tx.save(next)).id;
        const changed = Object.fromEntries(WRITTEN.filter((key) => next[key] !== existing[key]).map((key) => [key, next[key]]));
        if (Object.keys(changed).length) await tx.update(AutoAgent, { id: existing.id }, changed);
        return existing.id;
      });
    } catch (error) {
      if (template && isUniqueViolation(error)) return null;
      throw error;
    }
  }

  /** 이 계정의 호스트에 등록된 Agent 템플릿. */
  private templatesOn(hostIds: readonly string[]): Promise<AgentTemplate[]> {
    return this.dataSource.getRepository(AgentTemplate).find({ where: { host_id: In(hostIds) }, order: { name: 'ASC', id: 'ASC' } });
  }

  private async templateOf(accountId: string, wanted: string): Promise<AgentTemplate> {
    const hosts = await this.dataSource.getRepository(RuntimeHost).find({ where: { account_id: accountId, is_active: 1 }, select: ['id'] });
    const templates = await this.templatesOn(hosts.map((host) => host.id));
    const named = templates.filter((item) => item.name === wanted);
    const found = templates.find((item) => item.id === wanted.toLowerCase()) ?? (named.length === 1 ? named[0] : null);
    if (found) return found;
    const choices = (named.length ? named : templates).map((item) => `${item.name} (${item.id})`).join(', ');
    throw named.length
      ? new AutoRunError(400, 'template_ambiguous', `Several Agent templates have that name. Use an ID: ${choices}.`)
      : new AutoRunError(404, 'template_not_found', `No Agent template of this account has that ID or exact name.${choices ? ` Choose one of: ${choices}.` : ' Register one under Hosts, Agent templates.'}`);
  }

  /** 이름은 계정 안에서 하나뿐이다. 적지 않으면 CLI 와 호스트로 짓는다. */
  private async agentName(accountId: string, wanted: string, fallback: string, ownId?: string): Promise<string> {
    const taken = new Set((await this.agents.find({ where: { account_id: accountId }, select: ['id', 'name'] })).filter((agent) => agent.id !== ownId).map((agent) => agent.name.toLowerCase()));
    if (wanted) {
      if (wanted.length > NAME_CHARS) throw invalid(`name must be at most ${NAME_CHARS} characters`);
      if (taken.has(wanted.toLowerCase())) throw new AutoRunError(409, 'agent_name_taken', `Another agent is already named "${wanted}".`);
      return wanted;
    }
    const base = fallback.slice(0, NAME_CHARS - 4);
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${base} ${n}`;
    return name;
  }

  private async agentOf(accountId: string, agentId: string): Promise<AutoAgent> {
    const agent = isUuidShapedId(agentId) ? await this.agents.findOneBy({ id: agentId, account_id: accountId }) : null;
    if (!agent) throw noAgent();
    return agent;
  }

  private async agentView(accountId: string, agentId: string): Promise<AutoAgentView> {
    const now = Date.now();
    const facts = await this.observer.facts(accountId, now);
    const [view] = await this.agentViews({ ...facts, agents: facts.agents.filter((agent) => agent.id === agentId) }, now);
    // 그 사이에 지웠다 — 템플릿을 지우면 따르는 에이전트도 함께 없어진다.
    if (!view) throw noAgent();
    return view;
  }

  async deleteAgent(accountId: string, agentId: string): Promise<void> {
    const agent = await this.agentOf(accountId, agentId);
    if (await this.runs.existsBy({ agent_id: agent.id, project_lock: Not(IsNull()) })) {
      throw new AutoRunError(409, 'agent_busy', 'This agent is working. Stop its runs first, or turn it off and delete it later.');
    }
    await this.agents.delete({ id: agent.id });
    await flushSqljs(this.dataSource, true);
    this.logService.info('AutoRun', `agent "${agent.name}" deleted`, { agent_id: agent.id });
  }

  /** 쉬는 에이전트를 지금 다시 일하게 한다. */
  async wakeAgent(accountId: string, agentId: string): Promise<AutoAgentView> {
    await this.runner.wake(await this.agentOf(accountId, agentId));
    this.scheduler.nudge(accountId);
    return this.agentView(accountId, agentId);
  }

  // ─── 멈춤 · 지금 실행 ─────────────────────────────────────────────────

  async stopRun(accountId: string, runId: string): Promise<AutoRunView> {
    if (!isUuidShapedId(runId) || !await this.runs.existsBy({ id: runId, account_id: accountId })) throw new AutoRunError(404, 'run_not_found', 'Auto run not found');
    return runView((await this.runner.stop(runId))!);
  }

  /** 모두 멈춘다 — `paused` 를 먼저 켠다. 그러지 않으면 멈춘 실행의 자리에 다음 프로젝트가 들어선다. */
  async stopAll(accountId: string): Promise<AutoRunView[]> {
    if (!(await autoSettings(this.dataSource, accountId)).paused) await this.saveSettings(accountId, { paused: true });
    const active = await this.runs.find({ where: { account_id: accountId, project_lock: Not(IsNull()) }, select: ['id'] });
    const stopped = await Promise.all(active.map((run) => this.runner.stop(run.id)));
    return stopped.filter((run): run is AutoRun => !!run).map(runView);
  }

  async runNow(accountId: string, projectId: string, kindInput?: unknown): Promise<AutoProjectView['manual']> {
    const kind = kindInput === undefined || kindInput === null || kindInput === '' ? undefined : AUTO_RUN_KINDS.find((item) => item === kindInput);
    if (kindInput && !kind) throw invalid(`kind must be one of: ${AUTO_RUN_KINDS.join(', ')}`);
    if (!isUuidShapedId(projectId)) throw new AutoRunError(404, 'project_not_found', 'Project not found');
    const { checking, run, skip, error, at }: ManualResult = await this.scheduler.runNow(accountId, projectId, kind as AutoRunKind | undefined);
    return { checking, run_id: run?.id ?? null, skip, error, at: new Date(at) };
  }

  checkNow(accountId: string): void {
    this.scheduler.checkNow(accountId);
  }

  // ─── MCP 를 부른 쪽 ───────────────────────────────────────────────────

  /** 부른 네이티브 세션의 id. 매니저가 아직 알려 주지 않은 새 세션이면 null. */
  private callingSession(caller: McpAgentContext | undefined): string | null {
    if (!caller?.agentId || !caller.agentSessionId || caller.source === 'oauth') return null;
    const id = this.sessions.resolveMcpSessionRef(caller.agentId, caller.agentSessionId) ?? caller.agentSessionId;
    return id === 'new' || id.startsWith('pending-') ? null : id;
  }

  /**
   * 자동 실행의 설정을 바꿔도 되는 호출인가. 자동 실행의 세션은 자기를 돌리는 설정을 바꾸지 못한다. operator 는 `more`(켜기 · 에이전트
   * 지정 · 간격 바꾸기 · 지금 실행)를 사용자가 시작한 턴에서만 할 수 있고, 끄기와 멈춤은 언제든 할 수 있다.
   */
  async guardChange(caller: McpAgentContext | undefined, userId: string, more: boolean): Promise<void> {
    const session = this.callingSession(caller);
    if (session && await this.runs.existsBy({ manager_id: caller!.agentId, session_id: session, project_lock: Not(IsNull()) })) {
      throw new AutoRunError(403, 'auto_run_session', 'An auto run cannot change auto-run settings. Write it in the decisions of finish_auto_run instead.');
    }
    if (!more) return;
    try {
      await this.decisions.requireUserTurnIfOperator(caller, userId, 'An operator can turn auto runs on, change them or start one only in a turn started by the user. Turning off and stopping work in any turn.');
    } catch (error) {
      if (error instanceof OperatorDecisionError) throw new AutoRunError(403, error.code, error.message);
      throw error;
    }
  }

  /** `save_project` 가 자동 실행 옵션을 바꾸려 한다 — 끄는 것은 언제든, 켜거나 간격을 바꾸는 것은 `more` 다. */
  async guardProjectOptions(caller: McpAgentContext | undefined, accountId: string, next: Record<string, unknown>, current: Project | null): Promise<void> {
    const turned = (['auto_improve', 'auto_qa'] as const).filter((key) => next[key] !== undefined && next[key] !== !!current?.[key]);
    const interval = next.auto_min_interval_hours !== undefined && next.auto_min_interval_hours !== (current?.auto_min_interval_hours ?? null);
    if (!turned.length && !interval) return;
    const more = interval || turned.some((key) => next[key] === true);
    await this.guardChange(caller, more ? (await sessionAccountOwner(this.dataSource, accountId)).id : '', more);
  }

  /** 자동 실행의 세션이 결과를 남긴다. 턴이 끝날 때까지는 다시 불러 고칠 수 있다. */
  async finish(caller: McpAgentContext | undefined, input: FinishInput): Promise<AutoRunView> {
    const { accountId, hostId } = await resolveSessionCaller(this.dataSource, caller);
    const run = isUuidShapedId(input.run_id) ? await this.runs.findOneBy({ id: input.run_id, account_id: accountId }) : null;
    const session = this.callingSession(caller);
    if (!run || run.manager_id !== hostId || (session && run.session_id && session !== run.session_id)) {
      throw new AutoRunError(404, 'run_not_found', 'This session has no auto run with that run_id. Use the run_id from the order.');
    }
    if (!AUTO_RUN_RESULTS.includes(input.result)) throw invalid(`result must be one of: ${AUTO_RUN_RESULTS.join(', ')}`);
    const summary = text(input.summary);
    if (!summary) throw invalid('summary is required');
    const notes = (items: string[] | undefined, max: number) => (items ?? []).map((item) => clipText(text(item), NOTE_CHARS)).filter(Boolean).slice(0, max);
    const low = input.result === 'low_disk';
    const written = await this.runs.update({ id: run.id, project_lock: run.project_id }, {
      reported_at: new Date(), outcome: low ? 'blocked' : input.result, error_code: low ? 'low_disk' : null, summary: clipText(summary, SUMMARY_CHARS),
      decisions: notes(input.decisions, MAX_DECISIONS), proposals: notes(input.proposals, MAX_PROPOSALS),
    });
    if (written.affected !== 1) throw new AutoRunError(409, 'run_finished', 'This auto run is already finished.');
    await flushSqljs(this.dataSource, true);
    return runView(await this.runs.findOneByOrFail({ id: run.id }));
  }
}
