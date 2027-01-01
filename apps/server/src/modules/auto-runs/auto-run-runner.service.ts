import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource, IsNull, LessThanOrEqual, Not, type FindOptionsWhere } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { AutoAgent } from '../../entities/AutoAgent';
import { AutoProjectState } from '../../entities/AutoProjectState';
import { AutoRun } from '../../entities/AutoRun';
import { Project } from '../../entities/Project';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { autoRunKind, projectAgents, type AutoRunKind } from '../../common/auto-run-options';
import { cliDescriptor } from '../../common/cli-catalog';
import { normalizeProjectCompletion } from '../../common/project-completion';
import { CLAUDE_ARTIFACTS_KEY } from '../../common/session-launch-options';
import { AUTO_RUN_TURN_PREFIX, agentSessionAcceptsPrompt } from '../../common/types/agent-sessions';
import { flushSqljs } from '../../db';
import { activityEvents } from '../../services/activity.service';
import { InstanceQuiesceService } from '../../services/instance-quiesce.service';
import { LogService } from '../../services/log.service';
import { AgentSessionError, AgentSessionsService } from '../agent-sessions/agent-sessions.service';
import { sessionAccountOwner } from '../agent-sessions/session-caller';
import { isUniqueViolation } from '../tickets/ticket-intake-replay';
import { announcementLanguage, type AnnouncementLanguage } from '../voice/announcement-text';
import { TurnAnswerTracker } from '../voice/turn-answer';
import { loadVoiceConfig } from '../voice/voice-config';
import { RESTED } from './auto-agent-template';
import { classifyFailure, failureText } from './auto-run-limits';
import { AutoRunObserverService } from './auto-run-observer.service';
import {
  autoRunTitle,
  clipText,
  composeAutoRunOrder,
  composeLeftoverReminder,
  composeNoCommitReminder,
  composeReportReminder,
  composeResume,
  composeWrapUp,
  type AutoRunOrder,
  type ResumeReason,
} from './auto-run-prompts';
import { REPEATED_FAILURES, failuresInRow, folderRepository, hostPlace, runEnd, sessionWorkflow, uncommittedChanges } from './auto-run-rules';
import { autoSettings } from './auto-run-settings';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const SWEEP_MS = 30_000;
/** 전달 연결이 이만큼 이어진 호스트만 닿는 것으로 본다 — 막 붙은 호스트에 보낸 것은 사라질 수 있다. */
const HOST_SETTLE_MS = 5_000;
/** 보낸 턴이 이만큼은 돌지 않아 보여도 여는 중일 수 있다(어댑터를 띄우고 기록을 읽는다). */
const OPENING_MS = 3 * MINUTE;
/** 턴이 사라져 보여도 그 소식이 오는 중일 수 있는 동안 — 점검 두 번에 걸친다. */
const GONE_GRACE_MS = 25_000;
/** 앞 서버 프로세스가 세션을 열던 실행은 이만큼 지난 뒤에 거둔다 — 배포 때 두 프로세스가 잠깐 겹친다. */
const TAKE_OVER_MS = 2 * MINUTE;
/** 이 프로세스의 실행이 세션을 열다 멈췄을 때(여는 RPC 는 2분 안에 끝난다). */
const OPEN_LOST_MS = 15 * MINUTE;

/** 결과 없이 끝난 턴 뒤에 다시 묻는 횟수. */
const MAX_FOLLOW_UPS = 2;
/** 오류로 끊긴 실행을 이어서 시키기 전에 기다리는 시간 — 이만큼 하고도 안 되면 실패다. */
const RESUME_WAITS = [2, 10, 30, 60, 60].map((minutes) => minutes * MINUTE);
/** 한도가 언제 풀리는지 모를 때와, 풀린다는 때보다 조금 더 기다리는 시간. */
const LIMIT_UNKNOWN_MS = HOUR;
const LIMIT_MARGIN_MS = 2 * MINUTE;
/** 사람이 고쳐야 하는 문제(로그인 · 되풀이된 시작 실패 · 디스크) 뒤에 에이전트가 쉬는 시간. */
const LONG_REST_MS = 6 * HOUR;
const SHORT_REST_MS = 30 * MINUTE;
const START_FAILURES = 3;
const BUSY_WAIT_MS = 5 * MINUTE;

const WRAP_UP_MS = 8 * HOUR;
const TURN_LIMIT_MS = 9 * HOUR;
/** 호스트가 이만큼 돌아오지 않으면 그 실행은 포기한다. */
const HOST_GONE_MS = 24 * HOUR;
/** 기다리는 실행을 이보다 오래 붙들지 않는다 — 주간 한도보다 길다. */
const MAX_AGE_MS = 10 * 24 * HOUR;
/** 이보다 오래 기다리면 세션 프로세스를 내리고 호스트의 자리를 비워 둔다. 다음 글이 다시 연다. */
const CLOSE_WHILE_WAITING_MS = 10 * MINUTE;

const PAST_RUNS = 5;
const SUMMARY_CHARS = 4_000;
const ERROR_CHARS = 1_000;
const MAX_NOTES = 200;
/** 사용 한도를 알리는 답은 이보다 짧다 — 긴 답은 한도 이야기가 나와도 결과다. */
const LIMIT_ANSWER_CHARS = 400;

const MANAGER_GONE_REASONS: ReadonlySet<string> = new Set(['manager_shutdown', 'self_update_restart', 'host_offline']);

/** 도구도 쓰지 않고 이 안에 끊긴 첫 턴은 아무것도 하지 못한 것이다. */
const UNTOUCHED_MS = 3 * MINUTE;

/** 세션을 열 때 에이전트에서 쓰는 값. 호스트 · CLI · 폴더는 실행의 행에 있다. */
type SessionChoice = Pick<AutoAgent, 'credential_id' | 'model' | 'effort'>;

/**
 * 이 실행을 맡은 에이전트 — 그 뒤에 호스트나 CLI 를 옮겼으면 아니다. 실행이 만난 한도와 로그인 문제는 옮긴 뒤의 에이전트와 상관없고,
 * 옮긴 뒤에 생긴 것도 이 실행과 상관없다.
 */
const agentOf = (run: AutoRun): FindOptionsWhere<AutoAgent> => ({ id: run.agent_id, host_id: run.manager_id, cli: run.cli });

/** 시작하지 않고 거둔 까닭 — 문장은 화면이 만든다. */
type ReleaseCode = 'agent_gone' | 'agent_off' | 'agent_changed' | 'option_off' | 'paused' | 'folder_busy' | 'host_offline' | 'server_restarted' | 'limit';

/** 이 프로세스가 보거나 보낸 턴. */
interface TurnNote {
  /** seen: 이벤트로만 안다 · claimed: 행에 적기만 했다 · sent: 매니저로 내보냈다 · started: 그 턴이 시작됐다. */
  step: 'seen' | 'claimed' | 'sent' | 'started';
  worked: boolean;
  stalled: boolean;
  manager_gone: boolean;
  error: string;
  windows: unknown;
}

interface FinishResult {
  status: 'done' | 'failed' | 'stopped';
  outcome?: string | null;
  summary?: string;
  error_code?: string | null;
  error?: string | null;
  end_head?: string;
  /** 바로 알려야 한다(결정 · 되풀이된 실패는 여기서 스스로 안다). */
  notice?: boolean;
  /** 일을 시작하지 못한 실행 — 마지막 실행으로 세지 않는다. */
  not_started?: boolean;
}

interface HoldOptions {
  /** 기다리는 동안에도 바로 알려야 한다. */
  notice?: boolean;
  /** 짧게 기다려도 호스트의 자리를 비운다. */
  leave?: boolean;
  /** 되돌릴 값. */
  back?: QueryDeepPartialEntity<AutoRun>;
}

/** 실행이 끝난 뒤 폴더의 모습. */
interface FolderLook {
  head: string;
  last_commit_at: string | null;
  branch: string | null;
  left: { count: number; files: string[] };
}

/**
 * 자동 실행 하나를 끝까지 따라간다(docs/auto-runs.md "실행이 도는 길") — 세션을 열고, 지시를 보내고, 결과를 받고, 자리를 비운다.
 *
 * 어디까지 왔는지는 모두 `auto_runs` 행에 있다. 턴 id 는 내보내기 **전에** 적으므로, 서버가 언제 다시 떠도 새 프로세스가 같은
 * 턴을 이어서 기다린다. 메모리(`#notes`)에는 이 프로세스가 본 것만 있고, 없어도 점검(`sweep`)이 호스트의 상태로 판단한다.
 */
@Injectable()
export class AutoRunRunnerService implements OnModuleInit, OnModuleDestroy {
  /** 이 서버 프로세스 — `starting` 인 행이 누구의 것인지 가른다. */
  readonly bootId = randomUUID();
  readonly #notes = new Map<string, TurnNote>();
  readonly #answers = new TurnAnswerTracker();
  /** 실행마다 한 번에 하나씩 — 이벤트와 점검이 같은 행을 동시에 옮기지 않게. */
  readonly #queues = new Map<string, Promise<void>>();
  readonly #goneSince = new Map<string, number>();
  readonly #listeners: Array<[string, (e: any) => void]> = [];
  readonly #onRoom: Array<(run: AutoRun) => void> = [];
  #timer: NodeJS.Timeout | null = null;
  #stopping = false;
  /** 테스트가 줄인다. */
  hostSettleMs = HOST_SETTLE_MS;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly sessions: AgentSessionsService,
    private readonly observer: AutoRunObserverService,
    private readonly quiesce: InstanceQuiesceService,
    private readonly logService: LogService,
  ) {}

  private get runs() {
    return this.dataSource.getRepository(AutoRun);
  }

  private get agents() {
    return this.dataSource.getRepository(AutoAgent);
  }

  onModuleInit(): void {
    this.listen('agent_session_event', (e) => this.onEvent(e));
    this.listen('agent_session_update', (e) => this.onUpdate(e));
    this.#timer = setInterval(() => this.background('run sweep', this.sweep()), SWEEP_MS);
    this.#timer.unref?.();
  }

  onModuleDestroy(): void {
    this.#stopping = true;
    for (const [name, fn] of this.#listeners) activityEvents.removeListener(name, fn);
    this.#listeners.length = 0;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** 자리가 비었다 — 실행이 끝났거나, 오래 기다리느라 호스트의 자리를 내놓았다. */
  onRoom(listener: (run: AutoRun) => void): void {
    this.#onRoom.push(listener);
  }

  private listen(name: string, fn: (e: any) => void): void {
    activityEvents.on(name, fn);
    this.#listeners.push([name, fn]);
  }

  private background(what: string, work: Promise<unknown>): void {
    work.catch((error) => this.logService.warn('AutoRun', `${what} failed: ${error?.message ?? error}`));
  }

  private exclusive(runId: string, work: () => Promise<void>): Promise<void> {
    const before = this.#queues.get(runId) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(() => (this.#stopping ? undefined : work()));
    this.#queues.set(runId, mine);
    return mine.finally(() => {
      if (this.#queues.get(runId) === mine) this.#queues.delete(runId);
    });
  }

  /** 하던 일이 모두 끝날 때까지 — 테스트가 쓴다. */
  async settled(): Promise<void> {
    while (this.#queues.size) await Promise.allSettled([...this.#queues.values()]);
  }

  private note(turnId: string): TurnNote {
    let note = this.#notes.get(turnId);
    if (!note) {
      note = { step: 'seen', worked: false, stalled: false, manager_gone: false, error: '', windows: null };
      this.#notes.set(turnId, note);
      if (this.#notes.size > MAX_NOTES) this.#notes.delete(this.#notes.keys().next().value!);
    }
    return note;
  }

  // ─── 세션의 소식 ──────────────────────────────────────────────────────

  private onEvent(e: any): void {
    const ev = e?.event;
    if (typeof ev?.turn_id !== 'string' || !ev.turn_id.startsWith(AUTO_RUN_TURN_PREFIX)) return;
    const note = this.note(ev.turn_id);
    const payload = ev.payload ?? {};
    if (ev.type === 'turn' && payload.phase === 'started') note.step = 'started';
    else if (ev.type === 'tool_call' && !note.worked) {
      note.worked = true;
      this.background('run progress', this.runs.update({ turn_id: ev.turn_id, worked: false }, { worked: true }));
    }
    else if (ev.type === 'usage_limits') note.windows = payload;
    else if (ev.type === 'error') {
      note.error = String(payload.message ?? '') || note.error;
      if (payload.code === 'turn_stalled') note.stalled = true;
    } else if (ev.type === 'system' && payload.code === 'turn_stalled') note.stalled = true;
    else if (ev.type === 'permission_request' || ev.type === 'elicitation_request') this.background('unattended answer', this.decline(e));
    const finished = this.#answers.push(ev);
    if (finished) this.background('turn end', this.turnEnded(finished.turnId, finished.stopReason, finished.answer));
  }

  private onUpdate(e: any): void {
    const session = e?.session;
    if (!session) return;
    const turnId = typeof e.turn_id === 'string' && e.turn_id.startsWith(AUTO_RUN_TURN_PREFIX) ? e.turn_id : null;
    if (turnId && MANAGER_GONE_REASONS.has(e.reason)) this.note(turnId).manager_gone = true;
    // 매니저가 글은 받았지만 세션을 열지 못했다 — 그 턴은 시작되지 않는다.
    if (turnId && e.reason === 'prompt_failed') {
      const note = this.note(turnId);
      if (note.step !== 'started') this.background('prompt failure', this.turnEnded(turnId, 'error', session.last_error || ''));
    }
  }

  /** 답해 줄 사람이 없다 — 기다리다 시간이 다 가지 않게 바로 거절한다. 세션은 묻지 말고 진행하라는 지시를 이미 받았다. */
  private async decline(e: any): Promise<void> {
    const { event: ev, manager_id: managerId, cli, session_id: sessionId } = e;
    const run = await this.runs.findOne({ where: { turn_id: ev.turn_id, project_lock: Not(IsNull()) } });
    if (!run) return;
    const userId = (await sessionAccountOwner(this.dataSource, run.account_id)).id;
    const payload = ev.payload ?? {};
    if (ev.type === 'permission_request') {
      const reject = (Array.isArray(payload.options) ? payload.options : []).find((option: any) => String(option?.kind ?? '').startsWith('reject'));
      await this.sessions.decidePermission(run.account_id, userId, managerId, cli, sessionId, payload.request_id, reject?.option_id ?? null);
    } else {
      await this.sessions.answerElicitation(run.account_id, userId, managerId, cli, sessionId, payload.elicitation_id, 'decline', undefined);
    }
    this.logService.info('AutoRun', `declined a request nobody is there to answer in "${run.project_name}"`, { run_id: run.id, type: ev.type });
  }

  private async turnEnded(turnId: string, stopReason: string, answer: string): Promise<void> {
    const found = await this.runs.findOne({ where: { turn_id: turnId, status: 'running' }, select: ['id'] });
    if (!found) return;
    await this.exclusive(found.id, async () => {
      const run = await this.runs.findOne({ where: { id: found.id, turn_id: turnId, status: 'running' } });
      if (!run) return;
      if (run.stop_requested_at) return this.stopped(run);
      if (stopReason === 'cancelled') return this.turnCancelled(run);
      if (stopReason === 'error') return this.turnFailed(run, this.note(turnId).error || answer);
      return this.turnDone(run, answer);
    });
  }

  /** 멈춘 턴 — 사람이 멈췄거나, 진행이 없어 매니저가 멈췄거나, 매니저가 내려가며 정리했다. */
  private async turnCancelled(run: AutoRun): Promise<void> {
    const note = this.note(run.turn_id!);
    if (note.stalled) return this.turnFailed(run, note.error || 'The turn made no progress and was stopped.');
    await new Promise((resolve) => setTimeout(resolve, this.hostSettleMs).unref?.());
    // 내려간 매니저가 돌아오면 점검이 이어서 시킨다.
    if (this.#stopping || note.manager_gone || !this.sessions.hostReachable(run.manager_id, this.hostSettleMs)) return;
    await this.finish(run, { status: 'stopped', error_code: 'cancelled_in_session' });
  }

  private async turnDone(run: AutoRun, answer: string): Promise<void> {
    if (!run.reported_at && !run.worked && !this.note(run.turn_id!).worked && answer.length < LIMIT_ANSWER_CHARS) {
      // 한도에 걸린 것을 오류가 아니라 답으로 알리는 CLI 도 있다.
      const failure = classifyFailure(answer, Date.now(), 'UTC');
      if (failure.kind !== 'error') return this.turnFailed(run, answer);
    }
    await this.conclude(run, answer);
  }

  /** 턴이 제대로 끝났다 — 결과와 폴더를 보고, 모자라면 한 번 더 시키고, 아니면 끝낸다. */
  private async conclude(run: AutoRun, answer: string): Promise<void> {
    await this.agents.update({ ...agentOf(run), start_failures: Not(0) }, { start_failures: 0 });
    const lang = await this.language();
    if (!run.reported_at && run.follow_ups < MAX_FOLLOW_UPS) {
      return this.send(run, composeReportReminder(run.id, lang), { follow_ups: run.follow_ups + 1 });
    }
    // 디스크가 모자라 시작하지 않았다고 했다 — 폴더에 남은 것을 정리하라고 다시 시켜도 할 수 있는 것이 없다.
    if (run.error_code === 'low_disk') {
      await this.rest(run, 'low_disk', Date.now() + LONG_REST_MS, run.summary);
      return this.finish(run, { status: 'failed', outcome: 'blocked', error_code: 'low_disk', not_started: true });
    }
    const look = await this.look(run);
    const end = runEnd(run.outcome, look, {
      base_head: run.base_head, started_at: new Date(run.started_at ?? run.created_at).getTime(), workflow: sessionWorkflow(await this.projectOf(run) ?? {}),
    });
    if (look && run.follow_ups < MAX_FOLLOW_UPS) {
      const reminder = look.left.count ? composeLeftoverReminder(run.id, look.left, lang) : end.unfounded ? composeNoCommitReminder(run.id, look.branch, lang) : null;
      if (reminder) return this.send(run, reminder, { follow_ups: run.follow_ups + 1 });
    }
    await this.finish(run, {
      status: 'done',
      outcome: end.outcome,
      summary: run.summary || clipText(answer, SUMMARY_CHARS),
      error_code: look?.left.count ? 'left_changes' : end.unfounded ? 'no_commit' : run.reported_at ? null : 'no_report',
      error: look?.left.count ? look.left.files.join(', ') : null,
      ...(look ? { end_head: look.head } : {}),
    });
  }

  private async turnFailed(run: AutoRun, text: string): Promise<void> {
    const note = this.note(run.turn_id!);
    // 첫 턴이 도구 하나 쓰지 못하고 곧 끊겼다 — 폴더에서 한 일이 없으니 시작하지 않은 것으로 돌린다.
    const untouched = !run.worked && !note.worked && !run.follow_ups && !run.resumes
      && Date.now() - new Date(run.turn_at ?? run.created_at).getTime() < UNTOUCHED_MS;
    await this.failed(run, text || 'The turn failed.', untouched, note.windows);
  }

  /** 한도와 로그인 문제는 에이전트가 쉬었다가 같은 세션에서 잇고, 그 밖의 오류는 조금씩 더 기다렸다가 이어 본다. */
  private async failed(run: AutoRun, text: string, untouched: boolean, windows: unknown = null): Promise<void> {
    const now = Date.now();
    const { digest_timezone: zone } = await autoSettings(this.dataSource, run.account_id);
    const failure = classifyFailure(text, now, zone, windows);
    const error = clipText(failureText(text), ERROR_CHARS);
    if (failure.kind === 'limit') {
      const until = failure.resets_at !== null ? failure.resets_at + LIMIT_MARGIN_MS : now + LIMIT_UNKNOWN_MS;
      await this.rest(run, 'limit', until, error);
      return untouched ? this.release(run, 'limit') : this.hold(run, 'limit', until, error);
    }
    if (failure.kind === 'login') {
      const until = now + LONG_REST_MS;
      await this.rest(run, 'login', until, error);
      return untouched
        ? this.finish(run, { status: 'failed', error_code: 'login', error, notice: true, not_started: true })
        : this.hold(run, 'login', until, error, { notice: true });
    }
    if (untouched) return this.notStarted(run, error);
    if (run.resumes >= RESUME_WAITS.length) return this.finish(run, { status: 'failed', error_code: 'turn_failed', error });
    await this.hold(run, 'error', now + RESUME_WAITS[run.resumes], error);
  }

  // ─── 시작 ─────────────────────────────────────────────────────────────

  /**
   * 자리를 잡은 실행의 세션을 연다. 기다리지 않는다 — 여는 데 2분까지 걸린다. `agent` 는 자리를 잡을 때의 값이다 — 여는 사이에 에이전트나
   * 그 템플릿을 고쳐도 이 실행은 그대로 간다.
   */
  start(run: AutoRun, userId: string, agent: SessionChoice): void {
    this.background(`start of "${run.project_name}"`, this.exclusive(run.id, () => this.open(run, userId, agent)));
  }

  private async open(run: AutoRun, userId: string, agent: SessionChoice): Promise<void> {
    const [exists, project] = await Promise.all([this.agents.existsBy({ id: run.agent_id }), this.projectOf(run)]);
    if (!exists || !project) return this.release(run, 'agent_gone');
    const mode = cliDescriptor(run.cli)?.sessions.unattended_modes[0];
    if (!mode) return this.notStarted(run, `${run.cli} has no permission mode that runs without asking.`);
    try {
      const live = await this.sessions.openSession(run.account_id, userId, run.manager_id, run.cli, {
        cwd: run.cwd,
        title: autoRunTitle(run.kind, run.project_name, await this.language()),
        // 로그인 없이 시작한 실행은 일을 다 해 놓고 push 에서 막힌다. 알려 줄 사람도 없으니 시작하지 않고 30분 뒤에 다시 한다.
        require_logins: true,
        ...(agent.credential_id ? { credential_id: agent.credential_id } : {}),
        config_overrides: {
          __permission_mode: mode, __git_workflow: sessionWorkflow(project),
          // 볼 사람이 없는 실행은 claude.ai 에 게시할 일도 없다 — 도구 설명만큼의 토큰을 아낀다.
          ...(this.sessions.offersLaunchOption(run.manager_id, run.cli, CLAUDE_ARTIFACTS_KEY, 'off') ? { [CLAUDE_ARTIFACTS_KEY]: 'off' } : {}),
        },
      });
      run.session_id = live.session_id;
      await this.sessions.leaveOutOfSessionChecks(run.account_id, run.manager_id, run.cli, live.session_id);
      if (agent.model || agent.effort) {
        await this.sessions.setSessionSettings(run.account_id, userId, run.manager_id, run.cli, live.session_id, { model: agent.model, effort: agent.effort });
      }
    } catch (error: any) {
      if (error?.code === 'host_offline') return this.release(run, 'host_offline');
      return this.failed(run, String(error?.message || error), true);
    }
    // 여는 동안 옵션을 껐거나, 전체를 멈췄거나, 이 프로젝트의 에이전트를 바꿨거나, 누가 그 폴더에서 일을 시작했을 수 있다.
    const fresh = await this.runs.findOneBy({ id: run.id, boot_id: this.bootId, status: 'starting' });
    if (!fresh) return this.closeSession(run);
    fresh.session_id = run.session_id;
    if (fresh.stop_requested_at) return this.finish(fresh, { status: 'stopped', not_started: true });
    const wanted = await this.stillWanted(fresh);
    if ('release' in wanted) return this.release(fresh, wanted.release);
    fresh.kind = wanted.kind;
    const order = await this.order(fresh, project);
    await this.send(fresh, composeAutoRunOrder(order, await this.language()), { session_id: fresh.session_id, kind: fresh.kind, started_at: new Date() });
  }

  /** 지금도 시작해야 하면 할 일, 아니면 거두는 까닭. */
  private async stillWanted(run: AutoRun): Promise<{ kind: AutoRunKind } | { release: ReleaseCode }> {
    const [settings, project, agent] = await Promise.all([autoSettings(this.dataSource, run.account_id), this.projectOf(run), this.agents.findOneBy({ id: run.agent_id })]);
    if (settings.paused) return { release: 'paused' };
    if (!agent) return { release: 'agent_gone' };
    if (!agent.enabled) return { release: 'agent_off' };
    if (project && !projectAgents([agent], project).length) return { release: 'agent_changed' };
    const kind = run.trigger === 'manual' ? run.kind as AutoRunKind : project && autoRunKind(project);
    if (!kind) return { release: 'option_off' };
    return this.observer.liveSessionIn(run.manager_id, run.cwd, run.session_id) ? { release: 'folder_busy' } : { kind };
  }

  private async order(run: AutoRun, project: Project): Promise<AutoRunOrder> {
    const past = await this.runs.find({ where: { project_id: run.project_id, project_lock: IsNull(), started_at: Not(IsNull()) }, order: { created_at: 'DESC' }, take: PAST_RUNS });
    const settings = await autoSettings(this.dataSource, run.account_id);
    const seen = project.default_branch ? null : await this.dataSource.getRepository(AutoProjectState).findOneBy({ project_id: run.project_id });
    return {
      run_id: run.id,
      kind: run.kind as AutoRunKind,
      project: project.name,
      cwd: run.cwd,
      branch: project.default_branch || seen?.hosts?.[run.manager_id]?.branch || 'main',
      completion: normalizeProjectCompletion(project.completion_default),
      workflow: sessionWorkflow(project),
      instructions: project.instructions || '',
      min_free_gb: settings.min_free_gb,
      past: past.map((item) => ({
        at: new Date(item.finished_at ?? item.created_at), kind: item.kind, status: item.status, outcome: item.outcome,
        summary: item.summary || item.error || '', proposals: item.proposals ?? [], decisions: item.decisions ?? [],
      })),
    };
  }

  private async projectOf(run: AutoRun): Promise<Project | null> {
    return this.dataSource.getRepository(Project).findOneBy({ id: run.project_id, account_id: run.account_id });
  }

  private async language(): Promise<AnnouncementLanguage> {
    return announcementLanguage((await loadVoiceConfig(this.dataSource)).stt.languages);
  }

  // ─── 보내기 ───────────────────────────────────────────────────────────

  /**
   * 세션에 글을 보낸다. 턴 id 를 먼저 적고 내보낸다 — 그 사이에 서버가 멈춰도 다시 뜬 서버가 그 턴을 찾고, 없으면 이어서 시킨다.
   * 내보내지 못한 것이 확실하면 되돌린다.
   */
  private async send(run: AutoRun, text: string, patch: QueryDeepPartialEntity<AutoRun>): Promise<void> {
    const turnId = AUTO_RUN_TURN_PREFIX + randomUUID();
    const first = run.status === 'starting';
    const claimed = await this.move(
      { id: run.id, status: run.status, turn_id: run.turn_id ?? IsNull(), project_lock: run.project_id },
      { ...patch, turn_id: turnId, turn_at: new Date(), status: 'running', resume_at: null, error_code: null, error: null },
    );
    if (!claimed) return; // 그 사이에 멈췄거나, 다른 프로세스가 가져갔거나, 다른 실행이 호스트의 자리를 먼저 잡았다
    const note = this.note(turnId);
    note.step = 'claimed';
    try {
      await flushSqljs(this.dataSource, true);
      const userId = (await sessionAccountOwner(this.dataSource, run.account_id)).id;
      await this.sessions.promptOnBehalf(run.account_id, userId, run.manager_id, run.cli, run.session_id!, text, {
        turnId,
        requireLogins: true,
        beforeDispatch: () => {
          if (this.#stopping || !this.sessions.hostReachable(run.manager_id)) throw new AgentSessionError(404, 'host_offline', 'This Runtime Host is not connected right now.');
          note.step = 'sent';
        },
      });
    } catch (error: any) {
      const message = String(error?.message || error);
      if (note.step !== 'claimed') {
        // 나갔을 수 있다 — 점검이 그 턴을 찾는다.
        this.logService.warn('AutoRun', `prompt for "${run.project_name}" may not have arrived: ${message}`, { run_id: run.id, turn_id: turnId });
        return;
      }
      this.#notes.delete(turnId);
      if (this.#stopping) return;
      const mine = { ...run, status: 'running', turn_id: turnId } as AutoRun;
      if (first) {
        if (error?.code === 'host_offline') return this.release(mine, 'host_offline');
        return this.notStarted(mine, message);
      }
      // 사람이 그 세션을 쓰는 중이거나 호스트가 끊겼다 — 세던 것을 되돌리고 조금 뒤에 다시 보낸다. 기다리다가 다시 보낸 글까지 못 나갔으면
      // 언제 될지 모르니 호스트의 자리는 비운다.
      await this.hold(mine, 'interrupted', Date.now() + (error?.code === 'session_busy' ? BUSY_WAIT_MS : MINUTE), null, {
        leave: run.status === 'waiting', back: { follow_ups: run.follow_ups, resumes: run.resumes },
      });
      return;
    }
    this.logService.info('AutoRun', `${first ? 'started' : 'continued'} "${run.project_name}"`, { run_id: run.id, turn_id: turnId, session_id: run.session_id });
  }

  /** 조건이 맞는 행 하나를 옮긴다. 그 사이에 바뀌었거나, 다른 실행이 호스트의 같은 자리를 먼저 잡았으면 false. */
  private async move(where: FindOptionsWhere<AutoRun>, patch: QueryDeepPartialEntity<AutoRun>): Promise<boolean> {
    try {
      return (await this.runs.update(where, patch)).affected === 1;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  /**
   * 잠시 멈춰 두고 같은 세션에서 이어서 한다. 프로젝트와 에이전트의 자리는 쥔 채다 — 하던 변경이 폴더에 있다.
   *
   * 호스트의 자리는 세션 프로세스와 함께 간다. 곧 이을 실행은 쥐고 있고, 오래 기다릴 실행은 프로세스를 내리며 비운다 — 그 호스트에서 하는
   * 일이 없는데, 며칠 뒤에 풀리는 사용 한도를 기다리며 쥐고 있으면 다른 에이전트까지 그동안 멈춘다.
   */
  private async hold(run: AutoRun, code: ResumeReason, until: number, error: string | null, { notice = false, leave = false, back = {} }: HoldOptions = {}): Promise<void> {
    const long = until - Date.now() > CLOSE_WHILE_WAITING_MS;
    const held = await this.runs.update({ id: run.id, status: 'running', turn_id: run.turn_id ?? IsNull() }, {
      ...back, status: 'waiting', resume_at: new Date(until), error_code: code, error, ...(notice ? { notice_due: true } : {}), ...(long || leave ? { host_lock: null } : {}),
    });
    if (held.affected !== 1) return;
    await flushSqljs(this.dataSource, true);
    this.logService.info('AutoRun', `"${run.project_name}" waits until ${new Date(until).toISOString()} (${code})`, { run_id: run.id, error });
    if (long) await this.closeSession(run);
    if (run.host_lock && (long || leave)) this.announceRoom(run);
  }

  /** 이어서 할 때가 됐는데 이을 수 없다. 언제까지일지 모르니 쥐고 있던 호스트의 자리를 다른 실행에 내준다. */
  private async leaveHost(run: AutoRun): Promise<void> {
    if (!run.host_lock) return;
    const left = await this.runs.update({ id: run.id, status: 'waiting', host_lock: run.host_lock }, { host_lock: null });
    if (left.affected !== 1) return;
    await flushSqljs(this.dataSource, true);
    this.announceRoom(run);
  }

  // ─── 끝내기 ───────────────────────────────────────────────────────────

  /** 이 호스트의 폴더를 다시 본다 — 커밋이 생겼는지, 남은 변경이 있는지. 보지 못하면 null. */
  private async look(run: AutoRun): Promise<FolderLook | null> {
    try {
      const userId = (await sessionAccountOwner(this.dataSource, run.account_id)).id;
      const hosts = await this.observer.askHosts(run.account_id, userId, run.manager_id);
      const host = hosts.find((item) => item.manager_id === run.manager_id);
      const repo = host?.status === 'checked' ? folderRepository(host, run.cwd) : null;
      if (!repo || repo.main.error) return null;
      const project = await this.projectOf(run);
      if (project) {
        const facts = await this.observer.facts(run.account_id, Date.now(), [run.project_id]);
        await this.observer.noteHosts(facts, [project], hosts, Date.now(), false);
        await this.observer.refreshRemotes(facts, [project], 0);
      }
      return { head: repo.main.head, last_commit_at: repo.main.last_commit_at, branch: repo.main.branch, left: uncommittedChanges(repo.main) };
    } catch (error: any) {
      this.logService.warn('AutoRun', `could not look at the folder of "${run.project_name}" after its run: ${error?.message ?? error}`, { run_id: run.id });
      return null;
    }
  }

  private async finish(run: AutoRun, result: FinishResult): Promise<void> {
    const outcome = result.outcome ?? (result.status === 'done' ? run.outcome : null);
    const history = await this.runs.find({ where: { project_id: run.project_id, project_lock: IsNull(), started_at: Not(IsNull()) }, order: { created_at: 'DESC' }, take: PAST_RUNS });
    const repeated = !result.not_started && failuresInRow([{ status: result.status, outcome }, ...history]) >= REPEATED_FAILURES;
    const done = await this.runs.update({ id: run.id, project_lock: run.project_id }, {
      status: result.status,
      outcome,
      summary: result.summary ?? run.summary ?? '',
      error_code: result.error_code ?? null,
      error: result.error ?? null,
      ...(result.end_head ? { end_head: result.end_head } : {}),
      ...(run.session_id ? { session_id: run.session_id } : {}),
      ...(result.not_started ? { started_at: null } : {}),
      notice_due: !!result.notice || repeated || (!result.not_started && !!run.decisions?.length),
      finished_at: new Date(),
      resume_at: null,
      project_lock: null,
      slot_lock: null,
      host_lock: null,
    });
    if (done.affected !== 1) return;
    await flushSqljs(this.dataSource, true);
    this.#goneSince.delete(run.id);
    this.logService.info('AutoRun', `finished "${run.project_name}": ${result.status}${outcome ? ` (${outcome})` : ''}`, { run_id: run.id, error_code: result.error_code ?? null, error: result.error ?? null });
    await this.closeSession(run);
    this.announceRoom(run);
  }

  /**
   * 시작하지 않은 것으로 거둔다 — 폴더에서 한 일이 없으니 기록도 남기지 않고, 다음 점검이 다시 고른다. 사람이 "지금 실행" 을 누른
   * 것만 까닭과 함께 남긴다.
   */
  private async release(run: AutoRun, code: ReleaseCode): Promise<void> {
    this.logService.info('AutoRun', `"${run.project_name}" not started: ${code}`, { run_id: run.id });
    if (run.trigger === 'manual') return this.finish(run, { status: 'failed', error_code: code, not_started: true });
    await this.observer.keepReleased(run);
    const gone = await this.runs.delete({ id: run.id, project_lock: run.project_id });
    if (!gone.affected) return;
    await flushSqljs(this.dataSource, true);
    await this.closeSession(run);
    this.announceRoom(run);
  }

  private async stopped(run: AutoRun): Promise<void> {
    const tooLong = !!run.wrap_up_at && Date.now() - new Date(run.turn_at ?? run.created_at).getTime() >= TURN_LIMIT_MS;
    await this.finish(run, { status: 'stopped', ...(tooLong ? { error_code: 'too_long' } : {}) });
  }

  /** 세션이 제대로 시작되지 않았다 — 에이전트의 문제이므로 프로젝트의 실행으로 세지 않고 에이전트를 쉬게 한다. */
  private async notStarted(run: AutoRun, error: string): Promise<void> {
    await this.agents.increment(agentOf(run), 'start_failures', 1);
    const failures = (await this.agents.findOneBy(agentOf(run)))?.start_failures ?? 1;
    const stuck = failures >= START_FAILURES;
    const reason = clipText(error, ERROR_CHARS);
    await this.rest(run, 'start_failed', Date.now() + (stuck ? LONG_REST_MS : SHORT_REST_MS), reason);
    await this.finish(run, { status: 'failed', error_code: 'start_failed', error: reason, notice: failures === START_FAILURES, not_started: true });
  }

  /** 이미 더 오래 쉬기로 했으면 그대로 둔다 — 함께 돌던 다른 실행이 먼저 그 까닭을 만났다. */
  private async rest(run: AutoRun, code: string, until: number, reason: string): Promise<void> {
    const agent = await this.agents.findOneBy(agentOf(run));
    if (!agent || (agent.rest_until && new Date(agent.rest_until).getTime() >= until)) return;
    await this.agents.update(agentOf(run), { rest_until: new Date(until), rest_code: code, rest_reason: clipText(reason, ERROR_CHARS) });
    this.logService.info('AutoRun', `agent rests until ${new Date(until).toISOString()} (${code})`, { agent_id: agent.id, reason });
  }

  private announceRoom(run: AutoRun): void {
    for (const listener of this.#onRoom) listener(run);
  }

  /**
   * 세션 프로세스를 내린다. 사람이 이어서 쓰고 있으면 그대로 둔다. 하트비트는 30초마다 오므로 방금 끝난 턴을 아직 도는 것으로 적고
   * 있을 수 있다 — 세션이 스스로 알려 온 상태가 있으면 그것으로 정한다.
   */
  private async closeSession(run: AutoRun): Promise<void> {
    const { manager_id: managerId, cli, session_id: sessionId } = run;
    if (!sessionId) return;
    const state = this.sessions.liveSnapshot(managerId, cli, sessionId) ?? this.sessions.reportedSession(managerId, cli, sessionId);
    if (!state || state.status === 'closed' || !agentSessionAcceptsPrompt(state.status)) return;
    try {
      const userId = (await sessionAccountOwner(this.dataSource, run.account_id)).id;
      await this.sessions.close(run.account_id, userId, managerId, cli, sessionId);
    } catch (error: any) {
      this.logService.debug('AutoRun', `session of "${run.project_name}" not closed: ${error?.message ?? error}`);
    }
  }

  // ─── 멈추기 ───────────────────────────────────────────────────────────

  /** 도는 실행을 멈춘다. 세션이 바로 멈추지 않으면(호스트가 끊겼다) 점검이 이어서 멈춘다. */
  async stop(runId: string): Promise<AutoRun | null> {
    const asked = await this.runs.update({ id: runId, project_lock: Not(IsNull()), stop_requested_at: IsNull() }, { stop_requested_at: new Date() });
    const run = await this.runs.findOneBy({ id: runId });
    if (!run?.project_lock) return run;
    if (asked.affected) await flushSqljs(this.dataSource, true);
    if (run.status === 'running') await this.cancelTurn(run);
    else if (run.status === 'waiting') {
      await this.exclusive(run.id, async () => {
        const fresh = await this.runs.findOneBy({ id: runId, status: 'waiting' });
        if (fresh) await this.stopped(fresh);
      });
    }
    return this.runs.findOneBy({ id: runId });
  }

  private async cancelTurn(run: AutoRun): Promise<void> {
    try {
      const userId = (await sessionAccountOwner(this.dataSource, run.account_id)).id;
      await this.sessions.cancel(run.account_id, userId, run.manager_id, run.cli, run.session_id!);
    } catch (error: any) {
      this.logService.debug('AutoRun', `turn of "${run.project_name}" not cancelled yet: ${error?.message ?? error}`);
    }
  }

  /** 에이전트가 다시 일할 수 있다고 사람이 정했다 — 그 때문에 기다리던 실행도 바로 잇는다. */
  async wake({ id, host_id, cli }: AutoAgent): Promise<void> {
    await this.agents.update({ id }, RESTED);
    await this.runs.update({ agent_id: id, manager_id: host_id, cli, status: 'waiting' }, { resume_at: new Date() });
    await flushSqljs(this.dataSource, true);
    this.background('run sweep', this.sweep());
  }

  // ─── 점검 ─────────────────────────────────────────────────────────────

  /** 도는 실행을 모두 본다 — 서버가 다시 떴거나 이벤트를 놓쳤어도 여기서 이어진다. */
  async sweep(now = Date.now()): Promise<void> {
    if (await this.quiesce.isQuiesced()) return;
    const active = await this.runs.find({ where: { project_lock: Not(IsNull()) }, select: ['id'] });
    await Promise.all(active.filter((run) => !this.#queues.has(run.id)).map((run) => this.follow(run.id, now)));
  }

  /** 이어서 할 때가 된 이 계정의 실행을 지금 잇는다. 새 실행이 호스트의 자리를 잡기 전에 일정이 부른다. */
  async resumeWaiting(accountId: string, now = Date.now()): Promise<void> {
    const due = await this.runs.find({ where: { account_id: accountId, status: 'waiting', resume_at: LessThanOrEqual(new Date(now)) }, select: ['id'] });
    await Promise.all(due.map((run) => this.follow(run.id, now)));
  }

  private async follow(runId: string, now: number): Promise<void> {
    try {
      await this.exclusive(runId, async () => {
        const run = await this.runs.findOneBy({ id: runId, project_lock: Not(IsNull()) });
        if (run) await this.check(run, now);
      });
    } catch (error: any) {
      this.logService.warn('AutoRun', `check of run ${runId.slice(0, 8)} failed: ${error?.message ?? error}`);
    }
  }

  private async check(run: AutoRun, now: number): Promise<void> {
    const age = now - new Date(run.created_at).getTime();
    if (run.status === 'starting') {
      // 글은 아직 나가지 않았다(나갔으면 running 이다) — 거두면 다음 점검이 다시 고른다.
      if (age >= (run.boot_id === this.bootId ? OPEN_LOST_MS : TAKE_OVER_MS)) await this.release(run, 'server_restarted');
      return;
    }
    if (run.status === 'waiting') return this.checkWaiting(run, now, age);
    if (this.turnOver(run, now)) {
      const since = this.#goneSince.get(run.id) ?? now;
      this.#goneSince.set(run.id, since);
      if (now - since < GONE_GRACE_MS) return;
      this.#goneSince.delete(run.id);
      return this.turnVanished(run);
    }
    this.#goneSince.delete(run.id);
    const turnFor = now - new Date(run.turn_at ?? run.created_at).getTime();
    if (!this.sessions.hostReachable(run.manager_id)) {
      if (turnFor >= HOST_GONE_MS && await this.hostGone(run.manager_id, now)) await this.finish(run, { status: 'failed', error_code: 'host_gone' });
      return;
    }
    if (run.stop_requested_at || turnFor >= TURN_LIMIT_MS) {
      if (!run.stop_requested_at) await this.runs.update({ id: run.id, stop_requested_at: IsNull() }, { stop_requested_at: new Date(now) });
      return this.cancelTurn(run);
    }
    if (turnFor >= WRAP_UP_MS && !run.wrap_up_at) await this.askToWrapUp(run, now);
  }

  private async checkWaiting(run: AutoRun, now: number, age: number): Promise<void> {
    if (run.stop_requested_at) return this.stopped(run);
    if (age >= MAX_AGE_MS) return this.finish(run, { status: 'failed', error_code: run.error_code ?? 'gave_up', error: run.error });
    if (run.resume_at && new Date(run.resume_at).getTime() > now) return;
    const { paused, max_per_host: max } = await autoSettings(this.dataSource, run.account_id);
    if (paused) return this.leaveHost(run);
    const agent = await this.agents.findOneBy(agentOf(run));
    if (agent?.rest_until && new Date(agent.rest_until).getTime() > now) return this.leaveHost(run);
    if (!this.sessions.hostReachable(run.manager_id, this.hostSettleMs)) {
      if (await this.hostGone(run.manager_id, now)) return this.finish(run, { status: 'failed', error_code: 'host_gone' });
      return this.leaveHost(run);
    }
    if (!this.sessions.sessionAtRest(run.manager_id, run.cli, run.session_id!)) return this.leaveHost(run); // 사람이 그 세션을 쓰는 중이다
    const place = run.host_lock || max === null ? {} : hostPlace(await this.runs.findBy({ manager_id: run.manager_id, project_lock: Not(IsNull()) }), run.manager_id, max);
    if (!place) return; // 그 호스트에서 다른 실행이 돈다 — 자리가 나면 잇는다
    if (run.reported_at) {
      if (await this.move({ id: run.id, status: 'waiting' }, { status: 'running', ...place })) await this.conclude({ ...run, ...place, status: 'running' } as AutoRun, '');
      return;
    }
    const reason = (['limit', 'login', 'error', 'interrupted'] as const).find((code) => code === run.error_code) ?? 'interrupted';
    await this.resume(run, reason, reason === 'error' ? run.resumes + 1 : run.resumes, place);
  }

  private async resume(run: AutoRun, reason: ResumeReason, resumes: number, place: { host_lock?: string | null } = {}): Promise<void> {
    const project = await this.projectOf(run);
    if (!project) return this.finish(run, { status: 'failed', error_code: 'project_gone' });
    const order = await this.order(run, project);
    await this.send(run, composeResume(reason, order, await this.language()), { resumes, ...place });
  }

  /**
   * 이 실행의 턴이 더는 돌지 않는 것이 확실한가 — 호스트가 이어져 있고, 그 세션이 한가하거나 이미 다른 턴을 돌고 있다. 방금 보낸 턴은
   * 아직 여는 중일 수 있어 기다린다.
   */
  private turnOver(run: AutoRun, now: number): boolean {
    const { manager_id: managerId, cli, session_id: sessionId, turn_id: turnId } = run;
    if (!turnId || !sessionId || !this.sessions.hostReachable(managerId, this.hostSettleMs)) return false;
    const step = this.#notes.get(turnId)?.step;
    if (step !== 'started' && now - new Date(run.turn_at ?? run.created_at).getTime() < OPENING_MS) return false;
    if (this.sessions.sessionAtRest(managerId, cli, sessionId)) return true;
    const running = this.sessions.currentTurnId(managerId, cli, sessionId) ?? this.sessions.reportedSession(managerId, cli, sessionId)?.turn_id;
    return !!running && running !== turnId;
  }

  /** 턴이 끝난 소식을 받지 못했다(서버나 매니저가 다시 떴다) — 결과가 있으면 마무리하고, 없으면 이어서 시킨다. */
  private async turnVanished(run: AutoRun): Promise<void> {
    if (run.stop_requested_at) return this.stopped(run);
    if (run.reported_at) return this.conclude(run, '');
    if (run.resumes >= RESUME_WAITS.length) return this.finish(run, { status: 'failed', error_code: 'interrupted' });
    await this.resume(run, 'interrupted', run.resumes + 1);
  }

  private async askToWrapUp(run: AutoRun, now: number): Promise<void> {
    const marked = await this.runs.update({ id: run.id, wrap_up_at: IsNull() }, { wrap_up_at: new Date(now) });
    if (marked.affected !== 1) return;
    try {
      const userId = (await sessionAccountOwner(this.dataSource, run.account_id)).id;
      const text = composeWrapUp(run.id, WRAP_UP_MS / HOUR, (TURN_LIMIT_MS - WRAP_UP_MS) / MINUTE, await this.language());
      await this.sessions.promptOnBehalf(run.account_id, userId, run.manager_id, run.cli, run.session_id!, text, { duringTurn: true, turnId: AUTO_RUN_TURN_PREFIX + randomUUID() });
    } catch (error: any) {
      this.logService.warn('AutoRun', `could not ask "${run.project_name}" to wrap up: ${error?.message ?? error}`, { run_id: run.id });
    }
  }

  private async hostGone(managerId: string, now: number): Promise<boolean> {
    const host = await this.dataSource.getRepository(RuntimeHost).findOneBy({ id: managerId });
    const seen = host?.last_seen_at ? new Date(host.last_seen_at).getTime() : 0;
    return !host || now - seen >= HOST_GONE_MS;
  }
}
