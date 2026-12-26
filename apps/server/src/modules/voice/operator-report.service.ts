import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { HOST_CHECK_TURN_PREFIX } from '../../common/types/agent-sessions';
import { LogService } from '../../services/log.service';
import { AgentSessionsService } from '../agent-sessions/agent-sessions.service';
import { announcementLanguage } from './announcement-text';
import { hasUnattendedModes, sessionAutonomy, unattendedSessionMode, type SessionAutonomy } from './operator-autonomy';
import { cachedOperators, touchOperatorConversation, type OperatorEntry } from './operator-config';
import {
  MAX_REPORTS_PER_PROMPT,
  TASK_OUTCOME_KINDS,
  composeReportPrompt,
  isUrgentReport,
  mergeReport,
  reportRecipients,
  routeOperators,
  type SessionReport,
} from './operator-report';
import type { FinishedTurnAnswer } from './turn-answer';
import { loadVoiceConfig } from './voice-config';

/** operator 의 보고 턴이 이보다 오래 끝나지 않으면 포기하고 직접 알린다. */
export const REPORT_TURN_TIMEOUT_MS = 10 * 60_000;
/** operator 가 다른 일로 바쁠 때 결정이 필요한 보고를 기다리는 한도 — 요청은 15분이면 취소된다. */
export const URGENT_REPORT_WAIT_MS = 2 * 60_000;
/** 그 밖의 보고를 기다리는 한도. */
export const REPORT_WAIT_MS = 20 * 60_000;
/**
 * operator 의 호스트가 연결돼 있지 않아도 마지막 소식이 이보다 최근이면 곧 돌아온다고 보고 보고를 들고 있는다. 배포로 서버가
 * 다시 뜨거나 매니저가 업데이트되는 동안이 그렇다 — 그때는 다른 operator 들도 모두 끊겨 있어, 돌려보내면 아무에게도 닿지 않는다.
 */
export const OPERATOR_HOST_RETURN_MS = 3 * 60_000;
/** operator 작업 턴 표시의 보관 한도 — 끝남 표시를 놓쳐도 여기까지만 기억한다. */
const OPERATOR_TASK_TURN_TTL_MS = 24 * 60 * 60_000;
const SWEEP_MS = 30_000;

/** 대신 보내는 프롬프트 — 테스트가 가짜를 끼운다. */
export type OperatorPrompter = Pick<AgentSessionsService, 'promptOnBehalf'>;
/** 세션의 라이브 상태를 읽는 부분 — 테스트의 가짜 prompter 에는 없을 수 있다(그때는 "모른다"). */
type SessionStateReader = Partial<Pick<AgentSessionsService, 'liveSnapshot' | 'messageChainDepth' | 'learnLiveMode' | 'hostReachable'>>;
/** 지금 도는 operator 턴의 종류(`AgentSessionPromptProposal.origin` 과 같은 값). */
export type OperatorTurnKind = 'user' | 'report' | 'host_check' | 'task' | 'unknown';

interface QueuedReport extends SessionReport {
  /** 이미 닿지 못한 operator 들 — 다시 돌려보내지 않는다. */
  tried: string[];
}

interface InflightReport {
  turnId: string;
  reports: QueuedReport[];
  userId: string;
  sentAt: number;
}

export interface OperatorSummary {
  operator: OperatorEntry;
  userId: string;
  /** operator 가 쓴 화면용 요약. 내용은 문맥에 남고, 사용자에게는 알림음으로 알린다. */
  answer: string;
  reports: SessionReport[];
}

type SummaryListener = (summary: OperatorSummary) => void;
type UndeliverableListener = (reports: SessionReport[], reason: string) => void;
type HandedOverListener = (reports: SessionReport[]) => void;

/**
 * 작업 보고의 배달(docs/voice-operator.md "작업 보고"). 보고를 operator 별로 줄 세우고, operator 가 한가할
 * 때 묶어서 한 프롬프트로 보낸 뒤(대신 보낸 프롬프트 = `promptOnBehalf`), 그 턴이 끝나면 operator 의 답을
 * 요약으로 내보낸다. 소리로 바꾸는 것은 음성 알림(VoiceAnnouncerService)의 몫이다.
 *
 * 닿지 못하면 조용히 버리지 않는다: 다음 후보 operator 로 돌리고, 아무에게도 닿지 못하거나 operator 가
 * 답하지 못하면(턴 실패·시간 초과·결정이 급한데 operator 가 계속 바쁨) **직접 알리도록** 넘긴다.
 */
@Injectable()
export class OperatorReportService implements OnModuleInit, OnModuleDestroy {
  #queues = new Map<string, QueuedReport[]>();
  #inflight = new Map<string, InflightReport>();
  #flushing = new Set<string>();
  #reportTurns = new Set<string>();
  #lastConversation = new Map<string, number>();
  /** operator → 지금 돌고 있는 턴. 말로 받은 답을 전하는 도구가 "사용자가 시작한 턴인가" 를 여기서 본다. */
  #currentTurn = new Map<string, string>();
  #hostCheckTurns = new Map<string, string>();
  /**
   * 다른 operator 가 시켜서 도는 작업 턴(승인된 제안으로 열린 턴 id → 받은 시각). 사용자와의 대화가
   * 아니라서 `userTurnInProgress` 에서 뺀다 — 이 턴에서 말로 승인·전달하면 승인 권한이 새는 길이 된다.
   */
  #operatorTaskTurns = new Map<string, number>();
  #summaryListeners: SummaryListener[] = [];
  #undeliverableListeners: UndeliverableListener[] = [];
  #handedOverListeners: HandedOverListener[] = [];
  #timer: NodeJS.Timeout | null = null;
  /** 테스트가 가짜를 끼운다. */
  prompter: OperatorPrompter;
  #sessions: SessionStateReader;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    sessions: AgentSessionsService,
    private readonly logService: LogService,
  ) {
    this.prompter = sessions;
    this.#sessions = sessions;
  }

  onModuleInit(): void {
    this.#timer = setInterval(() => { void this.sweep(); }, SWEEP_MS);
    this.#timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  onSummary(listener: SummaryListener): void {
    this.#summaryListeners.push(listener);
  }

  onUndeliverable(listener: UndeliverableListener): void {
    this.#undeliverableListeners.push(listener);
  }

  /**
   * 보고가 이 서비스의 손을 떠났다 — operator 의 턴으로 나갔거나 직접 알리도록 넘겨졌다. 줄 선 보고는 메모리에만 있으므로,
   * 서버가 다시 떠도 잃으면 안 되는 보고를 낸 쪽은 이때까지 자기 기록을 남겨 둔다(`OperatorProposalService`).
   */
  onHandedOver(listener: HandedOverListener): void {
    this.#handedOverListeners.push(listener);
  }

  /** 이 보고들은 여기서 끝났다 — 줄 세우지 않고 직접 알린 쪽도 부른다. */
  handedOver(reports: SessionReport[]): void {
    for (const listener of this.#handedOverListeners) listener(reports);
  }

  /** 이 작업이 어떻게 됐는지 알리는 보고가 아직 줄 서 있는가. */
  holdsOutcome(proposalId: string): boolean {
    return [...this.#queues.values()].some((queue) => queue.some((r) => r.delegated?.proposal_id === proposalId && TASK_OUTCOME_KINDS.has(r.kind)));
  }

  /** 이 턴은 AWB 가 보낸 보고였나(대화가 아니다). */
  isReportTurn(turnId: string): boolean {
    return this.#reportTurns.has(turnId);
  }

  /** operator 세션의 턴이 시작했다·끝났다(매니저가 중계한 `turn` 행). */
  noteOperatorTurn(operatorId: string, turnId: string, phase: 'started' | 'finished'): void {
    if (phase === 'started') this.#currentTurn.set(operatorId, turnId);
    else if (this.#currentTurn.get(operatorId) === turnId) this.#currentTurn.delete(operatorId);
    if (phase === 'finished') {
      this.#operatorTaskTurns.delete(turnId);
      if (this.#hostCheckTurns.get(operatorId) === turnId) this.#hostCheckTurns.delete(operatorId);
    }
  }

  /**
   * 승인된 operator 작업으로 열린 턴을 표시한다 — 제안 배달(`promptOnBehalf` 성공) 직후에 부른다.
   * 표시된 턴은 사용자와의 대화가 아니므로 말로 승인·전달하는 도구가 쓸 수 없다.
   */
  noteOperatorTaskTurn(turnId: string): void {
    if (!turnId) return;
    this.#operatorTaskTurns.set(turnId, Date.now());
    // Steering from an external app can change a review's instructions.
    for (const [operatorId, checkTurn] of this.#hostCheckTurns) {
      if (checkTurn === turnId) this.#hostCheckTurns.delete(operatorId);
    }
  }

  /** Only the dispatcher can authorize a new check; a replayed started event cannot. */
  noteHostCheckTurn(operatorId: string, turnId: string): void {
    if (turnId.startsWith(HOST_CHECK_TURN_PREFIX)) {
      this.#hostCheckTurns.set(operatorId, turnId);
      // Invalidate privileges of any stale preceding user turn even before the
      // manager's started event arrives. Only that event authorizes the check.
      this.#currentTurn.delete(operatorId);
    }
  }

  hostCheckTurnInProgress(operatorId: string): string | null {
    const turnId = this.#hostCheckTurns.get(operatorId);
    return turnId && this.#currentTurn.get(operatorId) === turnId ? turnId : null;
  }

  /** 승인된 operator 작업으로 열린 턴인가. */
  isOperatorTaskTurn(turnId: string): boolean {
    return !!turnId && (turnId.startsWith(HOST_CHECK_TURN_PREFIX) || this.#operatorTaskTurns.has(turnId));
  }

  /**
   * 지금 이 operator 가 **사용자가 시작한 턴**을 돌고 있으면 그 턴 id. AWB 가 보낸 보고 턴, 다른 operator 가
   * 시킨 작업 턴이거나, 턴을 모르면(서버가 턴 도중에 다시 떴다) null — 그때는 사람이 이 턴에서 무엇을 말했는지
   * AWB 가 알 수 없다.
   */
  userTurnInProgress(operatorId: string): string | null {
    const turnId = this.#currentTurn.get(operatorId);
    return turnId && !this.#reportTurns.has(turnId) && !this.isOperatorTaskTurn(turnId) ? turnId : null;
  }

  /**
   * 지금 도는 operator 턴의 종류 — 사용자가 시작한 턴인지, 아니면 무엇이 연 턴인지. 보낸 작업의 기록(`origin`)에 남긴다.
   * 턴을 모르면(서버가 턴 도중에 다시 떴다) 'unknown'.
   */
  turnKind(operatorId: string): OperatorTurnKind {
    const turnId = this.#currentTurn.get(operatorId);
    if (!turnId) return 'unknown';
    if (this.#reportTurns.has(turnId)) return 'report';
    if (turnId.startsWith(HOST_CHECK_TURN_PREFIX)) return 'host_check';
    return this.#operatorTaskTurns.has(turnId) ? 'task' : 'user';
  }

  /**
   * 이 operator 세션이 **지금** 사람에게 묻지 않는 권한 모드로 돌고 있으면 그 mode id, 아니면 null
   * (`operator-autonomy.ts` — 매니저가 보고한 라이브 값만 보고, 모르면 null). 사용자의 말이 없는 턴에서 작업 지시를
   * 바로 보낼 수 있는지가 이것으로 갈린다. 답 전하기(권한 요청 · 질문)에는 쓰지 않는다 — 그쪽은 언제나 사용자 턴이다.
   */
  unattendedMode(operator: Pick<OperatorEntry, 'manager_id' | 'cli' | 'session_id'>): string | null {
    return unattendedSessionMode(operator.cli, this.#sessions.liveSnapshot?.(operator.manager_id, operator.cli, operator.session_id));
  }

  /** 이 operator 세션이 지금 어떻게 도는가 — 묻지 않는 모드 · 묻는 모드 · 모름(매니저가 모드를 보고한 적이 없다). */
  autonomy(operator: Pick<OperatorEntry, 'manager_id' | 'cli' | 'session_id'>): SessionAutonomy {
    return sessionAutonomy(operator.cli, this.#sessions.liveSnapshot?.(operator.manager_id, operator.cli, operator.session_id));
  }

  /**
   * 권한 모드를 모르면 매니저에게 물어 본다(`AgentSessionsService.learnLiveMode`). 서버는 라이브 모드를 메모리에만
   * 두므로 다시 뜬 뒤에는 모른다 — 묻지 않으면 묻지 않는 모드의 operator 가 배포 때마다 제안으로 돌아간다.
   * `waitMs` 만큼만 답을 기다리고(0 이면 묻기만 한다), 그때까지 모르면 모르는 대로 둔다. 던지지 않는다.
   */
  async learnMode(operator: OperatorEntry, userId: string, waitMs = 0): Promise<void> {
    if (!this.#sessions.learnLiveMode || !hasUnattendedModes(operator.cli) || this.autonomy(operator) !== 'unknown') return;
    try {
      await this.#sessions.learnLiveMode(await this.accountFor(operator), userId, operator.manager_id, operator.cli, operator.session_id, waitMs);
    } catch (err: any) {
      this.logService.debug('Voice', `operator "${operator.name}" permission mode not learned: ${err?.message ?? err}`);
    }
  }

  /** 이 세션의 지금(방금 끝난) 턴이 사람의 말 없이 몇 번 이어진 전송 끝에 열렸나 — 0 이면 사람이 시작했다. */
  sessionChainDepth(session: { manager_id: string; cli: string; session_id: string }): number {
    return this.#sessions.messageChainDepth?.(session.manager_id, session.cli, session.session_id) ?? 0;
  }

  /** 지금 operator 가 AWB 의 보고 턴을 돌고 있으면 그 보고를 받는 사용자(작업 제안을 승인할 사람). */
  reportTurnUser(operatorId: string): string | null {
    const turnId = this.#currentTurn.get(operatorId);
    const inflight = this.#inflight.get(operatorId);
    return turnId && inflight && inflight.turnId === turnId ? inflight.userId : null;
  }

  /** 사용자가 이 operator 와 대화했다 — 보고 받을 operator 를 고를 때 "가장 최근" 의 근거. */
  noteConversation(operatorId: string, at = Date.now()): void {
    this.#lastConversation.set(operatorId, at);
    void touchOperatorConversation(this.dataSource, operatorId, new Date(at))
      .catch((err) => this.logService.debug('Voice', `operator conversation time not saved: ${err?.message ?? err}`));
  }

  /**
   * 보고 하나. 받을 operator 가 있으면 줄 세우고 true, 등록된 operator 가 없으면 false(호출자가 직접 알린다).
   */
  async submit(report: SessionReport): Promise<boolean> {
    return this.enqueue({ ...report, tried: [] });
  }

  /** 줄 세우지 못한 보고를 버리지 않고 직접 알리도록 넘긴다 — 세션의 소식이 아닌 보고(프로젝트 점검 · 전달 못 함)가 쓴다. */
  async submitOrAnnounce(report: SessionReport): Promise<void> {
    if (!(await this.submit(report))) this.undeliverable([report], 'no operator could take the report');
  }

  /** 아직 줄 서 있는 "전달 못 함" · "결과 못 받음" 을 뺀다 — 그 작업을 다시 보냈거나 거뒀거나 이어졌다. */
  dropTaskNotice(proposalId: string): void {
    const stale = (r: SessionReport) => (r.kind === 'undelivered' || r.kind === 'result_missed') && r.delegated?.proposal_id === proposalId;
    for (const [operatorId, queue] of this.#queues) this.#queues.set(operatorId, queue.filter((r) => !stale(r)));
  }

  private async enqueue(report: QueuedReport): Promise<boolean> {
    const host = await this.dataSource.getRepository('RuntimeHost').findOneBy({ id: report.session.manager_id });
    if (!host?.is_active || !host.account_id) return false;
    const owner = await this.dataSource.getRepository('Account').findOneBy({ id: host.account_id });
    if (!owner?.owner_user_id || (report.user_id && report.user_id !== owner.owner_user_id)) return false;
    const operators = (await cachedOperators(this.dataSource)).filter(op => op.account_id === host.account_id)
      .filter((op) => !report.tried.includes(op.id));
    const candidates = routeOperators(reportRecipients(operators), report.session.manager_id, this.#lastConversation);
    // operator 가 시킨 작업의 결과는 시킨 operator 에게 먼저(점검 전담이라도) — 닿지 못하면 평소 순서의 다음 후보로.
    // 받을 operator 가 정해진 보고(프로젝트 점검)도 같다 — 그 operator 에게 먼저, 닿지 못하면 다음 후보로.
    const operator = (report.delegated && operators.find((op) => op.id === report.delegated!.operator_id))
      || (report.operator_id && operators.find((op) => op.id === report.operator_id))
      || candidates[0];
    if (!operator) return false;
    // 그 세션의 driver 를 모르면(서버 재시작 뒤 아무도 다시 열지 않았다) operator 를 등록한 사용자에게 간다.
    const queued: QueuedReport = report.user_id ? report : { ...report, user_id: owner.owner_user_id };
    this.#queues.set(operator.id, mergeReport(this.#queues.get(operator.id) ?? [], queued) as QueuedReport[]);
    await this.flush(operator.id);
    return true;
  }

  /** operator 가 받을 수 있으면 줄 선 보고를 묶어 보낸다. 바쁘면 그 턴이 끝날 때 다시 부른다. */
  async flush(operatorId: string): Promise<void> {
    if (this.#inflight.has(operatorId) || this.#flushing.has(operatorId)) return;
    const queue = this.#queues.get(operatorId) ?? [];
    if (!queue.length) return;
    this.#flushing.add(operatorId);
    try {
      const operator = (await cachedOperators(this.dataSource)).find((op) => op.id === operatorId);
      if (!operator) {
        this.#queues.delete(operatorId);
        await this.reroute(queue, operatorId, 'operator was unregistered');
        return;
      }
      const userId = queue[0].user_id;
      const batch = queue.filter((r) => r.user_id === userId).slice(0, MAX_REPORTS_PER_PROMPT);
      const lang = announcementLanguage((await loadVoiceConfig(this.dataSource)).stt.languages);
      // 안내 한 줄은 operator 의 권한 모드를 따른다 — 묻지 않는 모드면 "바로 보내라", 묻는 모드면 "제안하라", 모르면
      // "보내 보고 거절되면 제안하라". 모를 때는 여기서 매니저에게 물어 두기만 한다(보고를 늦추지 않는다) — operator 가
      // 보낼 때쯤에는 답이 와 있다.
      void this.learnMode(operator, userId);
      const autonomy = this.autonomy(operator);
      const text = composeReportPrompt(batch, lang, { autoSend: autonomy === 'unknown' ? 'unknown' : autonomy === 'unattended' });
      // 보고하는 턴들이 사람의 말 없이 이어진 전송 끝에 열린 것이면 그 깊이를 보고 턴이 물려받는다 — 이 턴에서 operator 가
      // 다시 보내면 한 칸 더 깊어지고, 상한(3)에서 멈춘다. 그래야 "보고 → 자동 전송 → 보고 → …" 가 끝없이 돌지 않는다.
      const chainDepth = Math.max(0, ...batch.map((r) => r.chain_depth ?? 0));
      const taken = () => this.#queues.set(operatorId, (this.#queues.get(operatorId) ?? []).filter((r) => !batch.includes(r)));
      try {
        // 등록만 되고 전달 연결이 아직 없는 호스트에 보내면 보고가 그냥 사라진다.
        if (this.#sessions.hostReachable?.(operator.manager_id) === false) {
          throw Object.assign(new Error('This Runtime Host is not connected right now.'), { code: 'host_offline' });
        }
        const { turn_id } = await this.prompter.promptOnBehalf(
          await this.accountFor(operator), userId, operator.manager_id, operator.cli, operator.session_id, text,
          ...(chainDepth ? [{ messageChainDepth: chainDepth }] : []),
        );
        taken();
        this.handedOver(batch);
        this.#reportTurns.add(turn_id);
        this.#inflight.set(operatorId, { turnId: turn_id, reports: batch, userId, sentAt: Date.now() });
        // 이 경로가 실제로 돌았는지 운영에서 볼 수 있게 — 보고는 화면 밖에서 일어난다.
        this.logService.info('Voice', `reported ${batch.length} session update(s) to operator "${operator.name}"`, {
          operator_id: operator.id, turn_id, user_id: userId,
          reports: batch.map((r) => `${r.kind} ${r.session.manager_name}/${r.session.cli}/${r.session.session_id.slice(0, 8)}`),
        });
      } catch (err: any) {
        if (err?.code === 'session_busy') {
          // 사용자와 대화 중이거나 다른 일을 하는 중 — 그 턴이 끝나면 보낸다.
          this.logService.debug('Voice', `operator "${operator.name}" is busy — ${queue.length} report(s) wait`);
          return;
        }
        if (err?.code === 'host_offline' && await this.hostReturning(operator.manager_id)) {
          this.logService.info('Voice', `the host of operator "${operator.name}" is reconnecting — ${queue.length} report(s) wait`);
          return; // 다음 점검(sweep) 때 다시 보낸다
        }
        taken();
        this.logService.warn('Voice', `report to operator "${operator.name}" not delivered: ${err?.message ?? err}`);
        await this.reroute(batch, operatorId, String(err?.message || err));
      }
    } finally {
      this.#flushing.delete(operatorId);
    }
  }

  /** 지금은 끊겼지만 방금까지 소식을 보내던 호스트인가(`OPERATOR_HOST_RETURN_MS`). */
  private async hostReturning(managerId: string): Promise<boolean> {
    const host: any = await this.dataSource.getRepository('RuntimeHost').findOneBy({ id: managerId }).catch(() => null);
    const seenAt = host?.last_seen_at ? new Date(host.last_seen_at).getTime() : NaN;
    return Number.isFinite(seenAt) && Date.now() - seenAt < OPERATOR_HOST_RETURN_MS;
  }

  /** 닿지 못한 operator 를 빼고 다음 후보로. 후보가 없으면 직접 알리도록 넘긴다. */
  private async reroute(reports: QueuedReport[], failedOperatorId: string, reason: string): Promise<void> {
    const leftovers: QueuedReport[] = [];
    for (const report of reports) {
      const next = { ...report, tried: [...report.tried, failedOperatorId] };
      if (!(await this.enqueue(next))) leftovers.push(next);
    }
    if (leftovers.length) this.undeliverable(leftovers, reason);
  }

  /**
   * operator 세션의 상태가 바뀌었다. 보고 턴이 끝났으면 그 답을 요약으로 내보내고 true. 어떤 경우든 줄 선
   * 보고가 있으면 다시 보내 본다(사용자와의 대화 턴이 끝나 한가해졌을 수 있다).
   */
  async handleOperatorUpdate(operator: OperatorEntry, reason: string, finished: FinishedTurnAnswer | null): Promise<boolean> {
    const inflight = this.#inflight.get(operator.id);
    let wasReport = false;
    if (inflight && (reason === 'turn_finished' || reason === 'turn_failed') && (!finished || finished.turnId === inflight.turnId)) {
      wasReport = true;
      this.settle(operator.id, inflight);
      const answer = reason === 'turn_finished' && finished?.stopReason !== 'cancelled' ? (finished?.answer || '').trim() : '';
      if (answer) {
        const summary: OperatorSummary = { operator, userId: inflight.userId, answer, reports: inflight.reports };
        this.logService.info('Voice', `operator "${operator.name}" summarised ${inflight.reports.length} report(s)`, { operator_id: operator.id, turn_id: inflight.turnId });
        for (const listener of this.#summaryListeners) listener(summary);
      } else {
        this.undeliverable(inflight.reports, reason === 'turn_failed' ? `operator "${operator.name}" failed the report turn` : `operator "${operator.name}" gave no answer`);
      }
    } else if (inflight && (reason === 'process_exit' || reason === 'closed' || reason === 'host_offline')) {
      this.settle(operator.id, inflight);
      this.undeliverable(inflight.reports, `operator "${operator.name}" stopped (${reason})`);
    }
    await this.flush(operator.id);
    return wasReport;
  }

  private settle(operatorId: string, inflight: InflightReport): void {
    this.#inflight.delete(operatorId);
    // 턴 id 는 잠시 남긴다 — 같은 턴의 늦은 이벤트(사용량 행 등)가 대화로 잘못 세어지지 않게.
    setTimeout(() => this.#reportTurns.delete(inflight.turnId), 60_000).unref?.();
  }

  private undeliverable(reports: SessionReport[], reason: string): void {
    if (!reports.length) return;
    for (const listener of this.#undeliverableListeners) listener(reports, reason);
    this.handedOver(reports);
  }

  /**
   * 주기 점검: 끝나지 않는 보고 턴, 오래 기다린 보고를 직접 알리도록 넘긴다. 바쁨이 풀렸는데 이벤트를 놓친
   * 경우를 위해 줄 선 보고를 다시 보내 본다.
   */
  async sweep(now = Date.now()): Promise<void> {
    if (this.#operatorTaskTurns.size) {
      for (const [turnId, at] of [...this.#operatorTaskTurns]) {
        if (now - at >= OPERATOR_TASK_TURN_TTL_MS) this.#operatorTaskTurns.delete(turnId);
      }
    }
    const operators = await cachedOperators(this.dataSource).catch(() => [] as OperatorEntry[]);
    for (const [operatorId, inflight] of [...this.#inflight]) {
      if (now - inflight.sentAt < REPORT_TURN_TIMEOUT_MS) continue;
      this.settle(operatorId, inflight);
      const name = operators.find((op) => op.id === operatorId)?.name || operatorId.slice(0, 8);
      this.undeliverable(inflight.reports, `operator "${name}" did not answer within ${Math.round(REPORT_TURN_TIMEOUT_MS / 60_000)} minutes`);
    }
    for (const [operatorId, queue] of [...this.#queues]) {
      const stale = queue.filter((r) => now - r.at >= (isUrgentReport(r) ? URGENT_REPORT_WAIT_MS : REPORT_WAIT_MS));
      if (stale.length) {
        this.#queues.set(operatorId, queue.filter((r) => !stale.includes(r)));
        this.undeliverable(stale, 'the operator stayed busy');
      }
      await this.flush(operatorId);
    }
  }

  /** 서버가 대신 프롬프트를 보낼 계정 — 그 계정의 CLI 설정(credential)으로 세션이 열린다. */
  private async accountFor(operator: OperatorEntry): Promise<string> {
    if (operator.account_id) return operator.account_id;
    // 계정을 남기기 전에 등록된 operator — 그 호스트×CLI 의 설정을 마지막으로 고친 계정.
    const row: any = await this.dataSource.getRepository('AgentSessionCliSetting')
      .findOne({ where: { manager_id: operator.manager_id, cli: operator.cli }, order: { updated_at: 'DESC' } })
      .catch(() => null);
    return row?.account_id ?? '';
  }
}
