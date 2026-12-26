import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource, In, IsNull, LessThan } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { cliDescriptor } from '../../common/cli-catalog';
import { agentSessionAcceptsPrompt } from '../../common/types/agent-sessions';
import { flushSqljs } from '../../db';
import { AgentSessionExecution } from '../../entities/AgentSessionExecution';
import { AgentSessionPromptProposal } from '../../entities/AgentSessionPromptProposal';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { activityEvents } from '../../services/activity.service';
import { LogService } from '../../services/log.service';
import { AgentSessionError, AgentSessionsService } from '../agent-sessions/agent-sessions.service';
import { InterruptedSessionsService } from './interrupted-sessions.service';
import { cachedOperators } from './operator-config';
import { OperatorDecisionService, type DecisionCaller } from './operator-decision.service';
import type { OperatorEntry } from './operator-config';
import {
  PROPOSAL_OPEN_STATUSES,
  PROPOSAL_REASON_MAX_CHARS,
  PROPOSAL_TEXT_MAX_CHARS,
  PROPOSAL_VIA_AUTO,
  PROPOSAL_VIA_DIRECT,
  composeOperatorTaskPrompt,
  delegationOf,
  operatorTaskSource,
  proposalView,
  type SessionProposalView,
} from './operator-proposal';
import { TASK_OUTCOME_KINDS } from './operator-report';
import { OperatorReportService } from './operator-report.service';

export class OperatorProposalError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'OperatorProposalError';
  }
}

const SWEEP_MS = 30_000;
const SWEEP_ROWS = 200;
/**
 * 기다리던 작업이 끊긴 호스트를 기다리는 한도. 배포 · 매니저 업데이트 · 재부팅은 몇 분이면 끝난다. 이보다 길면 장비가 꺼졌거나
 * 잠든 것이라 언제 돌아올지 알 수 없다 — 몇 시간 뒤 상황이 달라졌을 때 갑자기 실행하는 것보다, 맡긴 operator 가 알고 다시
 * 정하는 편이 낫다. 실패한 뒤에도 화면의 Retry 는 남는다.
 */
export const HOST_WAIT_MS = 30 * 60_000;
/** 서버가 뜬 뒤 이만큼은 한도가 지났어도 기다린다 — 서버가 꺼져 있던 동안은 어느 호스트도 연결될 수 없었다. */
export const BOOT_GRACE_MS = 2 * 60_000;
/**
 * 작업을 넘긴 뒤 이만큼은 그 턴이 돌지 않는다고 단정하지 않는다. 매니저는 다 연 세션만 하트비트에 싣는데, 닫혀 있던 세션을 여는
 * 데(어댑터를 띄우고 기록을 읽는다) 2분까지 걸릴 수 있다. 앞 프로세스가 넘긴 것은 넘긴 때를 모르므로 서버가 뜬 때부터 센다.
 */
export const OPENING_MS = 3 * 60_000;
/**
 * 기다리던 작업은 전달 연결이 이만큼 이어진 호스트에만 보낸다. 붙는 순간에 보낸 것은 사라질 수 있고, 다시 뜬 매니저는 붙자마자
 * 끊긴 세션을 알려 온다(그 세션이면 재개가 먼저다).
 */
const HOST_SETTLE_MS = 5_000;
/**
 * 세션 프로세스가 사라졌다는 갱신. 매니저가 통째로 내려가는 중일 수 있고(전달 연결을 먼저 닫고 세션을 정리한다) 연결이 끊긴 것을
 * 서버가 아직 모를 수 있다 — 바로 보내지 않고, 다음 점검이 연결을 보고 보낸다.
 */
const PROCESS_GONE_REASONS: ReadonlySet<string> = new Set(['process_exit', 'manager_shutdown', 'self_update_restart', 'host_offline']);
/** 매니저가 통째로 내려가며 세션을 정리했다 — 이때의 `cancelled` 는 사용자가 멈춘 것이 아니다. */
const MANAGER_GONE_REASONS: ReadonlySet<string> = new Set(['manager_shutdown', 'self_update_restart']);
/** 서버가 내려갈 때 넘기던 작업이 끝나기를 기다리는 상한. */
const STOP_WAIT_MS = 5_000;
/** 이 프로세스가 넘긴 턴을 몇 개까지 기억하나. */
const MAX_TURNS_KEPT = 500;
/**
 * 보낸 작업의 턴이 사라진 채 이만큼 소식이 없으면 결과를 잃은 것으로 본다 — 점검(30초) 두 번에 걸친다. 막 끝난 턴의 소식이
 * 오는 중이거나, 다시 뜬 매니저가 끊긴 세션을 알려 오는 중일 수 있다.
 */
export const RESULT_GRACE_MS = 25_000;
/** 이보다 오래전에 보낸 작업의 결과는 찾지 않는다 — 몇 주 만에 켜진 장비가 지난 일을 쏟아 내지 않게. */
const RESULT_TRACK_MS = 7 * 24 * 60 * 60_000;

const HOST_OFFLINE = 'This Runtime Host is not connected right now.';
const HOST_GONE = `The Runtime Host did not reconnect within ${HOST_WAIT_MS / 60_000} minutes.`;
const ARRIVAL_UNKNOWN = 'AWB stopped while handing this over and cannot tell whether the session received it. Check the session before sending it again.';

/** 화면이 보여 주는 실패 — 이 시간이 지나면 목록에서 뺀다(행은 남는다). */
const FAILED_VISIBLE_MS = 24 * 60 * 60_000;
/** operator 가 결과를 확인할 수 있는 최근 결정. */
const RECENT_DECIDED_MS = 2 * 60 * 60_000;
/** 자동 전송은 사람이 보지 않고 나간 것이라 더 오래 목록에 둔다 — 사용자가 나중에 "스스로 뭘 보냈어?" 를 물을 수 있게. */
const AUTO_SENT_VISIBLE_MS = 24 * 60 * 60_000;

interface DeliverOptions {
  first?: boolean;
  behind?: boolean;
  now?: number;
}

type SessionRef = { manager_id: string; cli: string; session_id: string };

const targetKey = (r: SessionRef) => `${r.manager_id}\0${r.cli}\0${r.session_id}`;

/**
 * 작업 제안(docs/voice-operator.md "작업 제안") — operator 가 다른 세션에 시킬 일을 **제안**하고, 사용자가 승인하면
 * AWB 가 그 세션에 보낸다.
 *
 * 왜 바로 보내지 않나: operator 는 보고(다른 세션이 쓴 글, 믿을 수 없는 입력)를 보고 다음 일을 떠올린다. 그 글만으로
 * 다른 세션을 움직이게 두면 한 세션의 문장이 다른 세션에 대한 명령이 된다. 그래서 제안은 어느 턴에서든 남길 수
 * 있지만, 보내는 것은 사람이 정한다:
 *   - 화면: 로그인한 사용자가 제안 카드의 Send 를 누른다(REST).
 *   - 음성: 사용자가 operator 에게 "보내" 라고 말한 턴 — 말로 답하기와 같은 문(등록된 operator 연결 · 사용자가
 *     시작한 턴 · 같은 사용자, OperatorDecisionService)을 지난다.
 * 승인 없이 바로 가는 길은 둘이다(`sendDirect`): 사용자가 시작한 턴에서 사용자가 시킨 일(직접 위임), 그리고 operator
 * 세션이 사람에게 묻지 않는 권한 모드로 돌 때 사용자의 말이 없는 턴에서 operator 가 스스로 보내는 일(자동 전송 —
 * 그 세션은 이미 확인 없이 행동하므로 Send 만 기다리게 하는 것은 막는 것이 없다, 2026-12-12 사용자 결정).
 * 대상이 턴 중이면 승인된 채 기다렸다가(queued) 그 턴이 끝나면 보낸다. 대상이 operator 세션이어도 된다 —
 * 그때 열린 턴은 작업 턴으로 표시돼 그 operator 의 "사용자 턴" 으로 세어지지 않으므로, 승인된 글로 승인 권한을
 * 얻는 길은 생기지 않는다. 답은 `delegated` 로 시킨 operator 에게 돌아간다.
 *
 * 기다리는 작업은 조용히 사라지지 않는다. 기다리는 동안 호스트가 끊기면(배포로 서버가 다시 뜨면 모든 호스트가 잠시
 * 끊긴다) `queued` 로 두고 다시 연결되면 보낸다. 끝내 보내지 못하면 맡긴 operator 에게 "전달 못 함" 으로 보고한다.
 * 두 번 보내지 않으려고, 요청을 내보내기 전에 그 턴 id 를 행에 적는다.
 *
 * 보낸 작업의 결과도 마찬가지다. 결과나 끊김 보고가 operator 에게 넘어갈 때까지 행에 표시(`result_due`)를 남기고, 표시가 남은
 * 채 그 턴이 더는 돌지 않으면 "결과 못 받음" 으로 보고한다 — 맡긴 일은 어떤 식으로든 맡긴 operator 에게 돌아온다.
 */
@Injectable()
export class OperatorProposalService implements OnModuleInit, OnModuleDestroy {
  #delivering = new Map<string, Promise<SessionProposalView>>();
  /** 승인된 채 기다리는 제안이 있는 세션 — 세션 갱신마다 DB 를 묻지 않게. 부팅 뒤 첫 점검이 채운다. */
  #queuedTargets = new Set<string>();
  /**
   * 이 프로세스가 행에 적은 턴 → 어디까지 갔나. `claimed`: 적기만 했다 · `sent`: 매니저로 내보냈다 · `started`: 그 턴이
   * 시작됐다. 행에는 턴 id 가 있는데 여기 없으면 앞 프로세스가 넘기던 것이다.
   */
  #handovers = new Map<string, { step: 'claimed' | 'sent' | 'started'; at: number }>();
  /** "전달 못 함" · "결과 못 받음" 을 보고에 넘긴 행 — `line`: operator 를 기다리는 중 · `told`: 결과까지 알렸다. */
  #notices = new Map<string, 'line' | 'told'>();
  /**
   * 방금 `cancelled` 나 오류로 턴이 끝난 세션. `stopped` 는 사용자가 멈춘 것으로 보이는 턴이다. 내려가는 매니저도 도는 턴을 이렇게
   * 끝내므로, 잠시 뒤 연결이 그대로인지 보고 정한다(`settleCut`) — 그때까지 이 세션에는 다음 작업을 보내지 않는다.
   */
  #cuts = new Map<string, { stopped: string | null }>();
  /** 진행이 없어 매니저가 멈춘 턴 — 사용자가 멈춘 것과 똑같이 `cancelled` 로 끝난다. */
  #stalled = new Set<string>();
  /** 결과 소식 없이 턴이 사라진 작업 → 처음 그렇게 본 시각(`RESULT_GRACE_MS`). */
  #overSince = new Map<string, number>();
  #timer: NodeJS.Timeout | null = null;
  #listeners: Array<[string, (e: any) => void]> = [];
  #stopping = false;
  #startedAt = Date.now();
  /** 테스트가 줄인다. */
  hostSettleMs = HOST_SETTLE_MS;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly sessions: AgentSessionsService,
    private readonly decisions: OperatorDecisionService,
    private readonly reports: OperatorReportService,
    private readonly interrupted: InterruptedSessionsService,
    private readonly logService: LogService,
  ) {}

  onModuleInit(): void {
    this.#startedAt = Date.now();
    this.listen('agent_session_update', (e: any) => {
      const s = e?.session;
      if (!s) return;
      if (e.reason === 'prompt_failed' && e.turn_id) {
        this.background('prompt failure not recorded', this.promptFailed(s, e.turn_id));
      }
      const cut = this.#cuts.get(targetKey(s));
      if (cut && MANAGER_GONE_REASONS.has(e.reason)) cut.stopped = null;
      // 대상 세션이 한가해지면(턴 종료 · 오류 · 닫힘) 승인된 채 기다리던 제안을 보낸다.
      if (!agentSessionAcceptsPrompt(s.status) || PROCESS_GONE_REASONS.has(e.reason) || !this.#queuedTargets.has(targetKey(s))) return;
      this.background('queued proposal delivery failed', this.deliverQueuedFor(s.manager_id, s.cli, s.session_id));
    });
    this.listen('agent_session_event', (e: any) => {
      const ev = e?.event;
      if (!ev?.turn_id) return;
      if (ev.type === 'system' && ev.payload?.code === 'turn_stalled') this.#stalled.add(ev.turn_id);
      if (ev.type !== 'turn') return;
      const handover = this.#handovers.get(ev.turn_id);
      if (handover && ev.payload?.phase === 'started') handover.step = 'started';
      if (ev.payload?.phase !== 'finished') return;
      const stalled = this.#stalled.delete(ev.turn_id);
      const cancelled = ev.payload.stop_reason === 'cancelled';
      if (cancelled || ev.payload.stop_reason === 'error') this.noteCut(e, cancelled && !stalled ? ev.turn_id : null);
    });
    this.reports.onHandedOver((reports) => {
      for (const report of reports) {
        if (report.delegated && TASK_OUTCOME_KINDS.has(report.kind)) this.background('notice not cleared', this.noticeGiven(report.delegated.proposal_id));
      }
    });
    this.interrupted.onTaskResumed((id, turnId) => this.background('continued task not linked', this.continueAs(id, turnId)));
    // 끊겼던 호스트가 돌아왔거나, 이벤트를 놓쳤거나, 대상에 라이브 프로세스가 없을 때를 위한 주기 점검.
    this.#timer = setInterval(() => this.background('proposal sweep failed', this.sweep()), SWEEP_MS);
    this.#timer.unref?.();
    this.background('proposal sweep failed', this.sweep());
  }

  /** 넘기던 작업은 끝까지 적고 내려간다 — 적지 못하면 다시 뜬 서버가 그 작업이 나갔는지 알 수 없다. */
  async onModuleDestroy(): Promise<void> {
    this.#stopping = true;
    for (const [name, fn] of this.#listeners) activityEvents.removeListener(name, fn);
    this.#listeners = [];
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (!this.#delivering.size) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.#delivering.values()]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_WAIT_MS); }),
    ]);
    clearTimeout(timer);
  }

  private listen(name: string, fn: (e: any) => void): void {
    activityEvents.on(name, fn);
    this.#listeners.push([name, fn]);
  }

  private background(what: string, work: Promise<unknown>): void {
    work.catch((err) => this.logService.warn('Voice', `${what}: ${err?.message ?? err}`));
  }

  private get repo() {
    return this.dataSource.getRepository(AgentSessionPromptProposal);
  }

  // ─── operator(MCP) ─────────────────────────────────────────────────────

  /** 제안을 남긴다 — 어느 operator 턴에서든. 같은 operator 가 같은 세션에 남긴 미결 제안은 새것으로 바뀐다. */
  async propose(
    caller: DecisionCaller | undefined,
    input: { manager_id: string; cli: string; session_id: string; text: string; reason?: string },
  ): Promise<SessionProposalView> {
    const operator = await this.decisions.operatorFor(caller);
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!text) throw new OperatorProposalError(400, 'text_required', 'Write the prompt you want the session to receive.');
    if (text.length > PROPOSAL_TEXT_MAX_CHARS) {
      throw new OperatorProposalError(413, 'text_too_long', `Keep the prompt under ${PROPOSAL_TEXT_MAX_CHARS} characters.`);
    }
    if (reason.length > PROPOSAL_REASON_MAX_CHARS) {
      throw new OperatorProposalError(413, 'reason_too_long', `Keep the reason under ${PROPOSAL_REASON_MAX_CHARS} characters.`);
    }
    const { manager_id: managerId, cli, session_id: sessionId } = input;
    if (!managerId || !cli || !sessionId) throw new OperatorProposalError(400, 'target_required', 'manager_id, cli and session_id are required.');
    // 대상이 operator 세션이어도 된다(같은 호스트든 다른 호스트든) — 배달 때 그 턴을 작업 턴으로 표시해
    // "사용자 턴" 으로 세어지지 않게 한다. 답은 시킨 operator 에게 돌아간다.
    const live = this.sessions.liveSnapshot(managerId, cli, sessionId);
    const execution = await this.dataSource.getRepository(AgentSessionExecution).findOne({ where: { manager_id: managerId, cli, session_id: sessionId } });
    if (!live && !execution) {
      throw new OperatorProposalError(404, 'session_unknown',
        'AWB does not know that session — use the manager_id / cli / session_id from a work report.');
    }

    // 승인할 사람: 보고 턴이면 그 보고의 사용자, 사용자 턴이면 지금 대화하는 사람, 모르면 그 operator 의 사용자.
    const reportUser = this.reports.reportTurnUser(operator.id);
    const userTurn = reportUser ? null : this.reports.userTurnInProgress(operator.id);
    const origin = reportUser ? 'report' : userTurn ? 'user' : 'unknown';
    const userId = reportUser
      ?? this.sessions.liveSnapshot(operator.manager_id, operator.cli, operator.session_id)?.driver_user_id
      ?? operator.created_by;
    if (!userId) throw new OperatorProposalError(409, 'user_unknown', 'AWB does not know which user to ask — ask the user to talk to you once.');
    if (live?.driver_user_id && live.driver_user_id !== userId) {
      throw new OperatorProposalError(403, 'not_this_user', 'That session is driven by someone other than the user you work for — AWB does not propose work there.');
    }

    // 같은 operator 가 같은 세션에 남긴 미결 제안 — 마지막 생각만 남긴다(승인된 것은 그대로 보낸다).
    const superseded = await this.repo.find({ where: { operator_id: operator.id, manager_id: managerId, cli, session_id: sessionId, status: 'pending' } });
    for (const old of superseded) {
      old.status = 'superseded';
      old.decided_via = 'operator';
      old.decided_at = new Date();
      await this.repo.save(old);
      await this.emit(old, 'superseded');
    }
    const row = await this.repo.save(this.repo.create({
      account_id: execution?.account_id || operator.account_id || '',
      user_id: userId,
      operator_id: operator.id,
      operator_name: operator.name,
      origin,
      manager_id: managerId,
      cli,
      session_id: sessionId,
      target_title: (live?.title || '').slice(0, 300),
      text,
      reason,
      status: 'pending',
    }));
    this.logService.info('Voice', `operator "${operator.name}" proposed work for a session`, {
      proposal_id: row.id, operator_id: operator.id, user_id: userId, origin,
      manager_id: managerId, cli, session_id: sessionId, chars: text.length,
    });
    return this.emit(row, 'proposed');
  }

  /**
   * 승인 없이 바로 보낸다(MCP `send_session_message`). 길은 둘이고, 호출자 `SessionMessagesService` 가 이미 그 문을
   * 확인하고 부른다 — 여기서 한 번 더 본다.
   *   - **직접 위임**(`auto` 없음, 2026-12-10 사용자 결정): 사용자가 operator 에게 직접 시킨 일. **사용자가 시작한
   *     operator 턴에서만**.
   *   - **자동 전송**(`auto`, 2026-12-12 사용자 결정): 사용자의 말이 없는 턴(작업 보고 · 점검 · 연결 앱이나 다른 세션이
   *     보낸 메시지)에서 operator 가 스스로 보낸다. **그 operator 세션이 지금 사람에게 묻지 않는 권한 모드로 돌 때만**
   *     (`OperatorReportService.unattendedMode`). 사람이 정한 것이 아니므로 `decided_by` 는 비우고 `decided_via: 'auto'`
   *     로 남긴다. `chain_depth` 는 사람의 말 없이 이어진 전송의 깊이로, 받는 턴에 그대로 실린다(상한은 호출자가 본다).
   *
   * 승인된 제안과 **같은 배달 경로**를 탄다: 대상이 한가하면 바로, 턴 중이면 그 턴이 끝날 때 보낸다(`queued`).
   * 그래서 배달 규칙이 그대로다 — 받는 세션이 operator 면 그 턴은 작업 턴으로 표시돼 승인 권한이 새지 않고, 보낸
   * 턴(`delivered_turn_id`)이 끝나면 결과가 `delegated` 로 **맡긴 operator 에게** 돌아간다.
   */
  async sendDirect(
    operator: OperatorEntry,
    userId: string,
    input: { manager_id: string; cli: string; session_id: string; text: string; account_id: string; auto?: { chain_depth: number } },
  ): Promise<SessionProposalView> {
    const turnId = input.auto ? null : this.decisions.requireUserTurn(operator);
    const autoMode = input.auto ? this.reports.unattendedMode(operator) : null;
    if (input.auto && !autoMode) {
      throw new OperatorProposalError(403, 'operator_requires_proposal',
        'This turn was not started by the user and AWB does not see your session in a no-approval permission mode — use propose_session_prompt and let the user approve.');
    }
    const via = input.auto ? PROPOSAL_VIA_AUTO : PROPOSAL_VIA_DIRECT;
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) throw new OperatorProposalError(400, 'text_required', 'Write the prompt you want the session to receive.');
    const { manager_id: managerId, cli, session_id: sessionId } = input;
    if (!managerId || !cli || !sessionId) throw new OperatorProposalError(400, 'target_required', 'manager_id, cli and session_id are required.');
    const live = this.sessions.liveSnapshot(managerId, cli, sessionId);
    if (live?.driver_user_id && live.driver_user_id !== userId) {
      throw new OperatorProposalError(403, 'not_this_user', 'That session is driven by someone other than the user you work for — AWB does not send work there.');
    }
    const execution = await this.dataSource.getRepository(AgentSessionExecution).findOne({ where: { manager_id: managerId, cli, session_id: sessionId } });
    const now = new Date();
    const origin = input.auto ? this.reports.turnKind(operator.id) : 'user';
    const chainDepth = input.auto ? Math.max(1, Math.trunc(input.auto.chain_depth) || 1) : 0;
    const row = await this.repo.save(this.repo.create({
      account_id: execution?.account_id || input.account_id || operator.account_id || '',
      user_id: userId,
      operator_id: operator.id,
      operator_name: operator.name,
      origin,
      manager_id: managerId,
      cli,
      session_id: sessionId,
      target_title: (live?.title || '').slice(0, 300),
      text,
      reason: '',
      status: 'queued',
      decided_by: input.auto ? null : userId, // 자동 전송은 사람이 정한 것이 아니다
      decided_via: via,
      decided_at: now,
      chain_depth: chainDepth,
    }));
    this.logService.info('Voice', input.auto
      ? `operator "${operator.name}" sent work to a session on its own — no user turn, its session runs in a no-approval permission mode`
      : `operator "${operator.name}" sent work straight to a session in a user-started turn`, {
      proposal_id: row.id, operator_id: operator.id, user_id: userId,
      ...(input.auto ? { via, origin, operator_mode: autoMode, chain_depth: chainDepth } : { operator_turn_id: turnId }),
      manager_id: managerId, cli, session_id: sessionId, chars: text.length,
    });
    this.#queuedTargets.add(targetKey(row));
    const delivered = await this.deliverFirst(row);
    if (delivered.status === 'failed') {
      // 바로 보내려다 실패했다 — 사유를 operator 에게 돌려주고 행은 거둔다. 실패로 남기면 화면의 Retry 와
      // operator 의 재시도가 같은 일을 두 번 보낼 수 있다.
      await this.repo.update({ id: row.id, status: 'failed' }, { status: 'withdrawn', decided_via: via, notice_due: false });
      this.dropNotice(row.id);
      const closed = await this.repo.findOne({ where: { id: row.id } });
      if (closed) await this.emit(closed, 'withdrawn');
      throw new OperatorProposalError(502, 'delivery_failed', delivered.error || 'The session did not take the prompt.');
    }
    // 대상이 턴 중이라 기다리게 됐으면 화면에 대기 카드를 띄운다(사용자가 Cancel 할 수 있다). 바로 간 것은
    // `deliver` 가 이미 sent 를 알렸다.
    return delivered.status === 'queued' ? this.emit(row, 'approved') : delivered;
  }

  /** 사용자가 말로 승인했다 — 그 사용자가 시작한 operator 턴에서만. */
  async sendByVoice(caller: DecisionCaller | undefined, proposalId: string): Promise<SessionProposalView> {
    const operator = await this.decisions.operatorFor(caller);
    const turnId = this.decisions.requireUserTurn(operator);
    const userId = this.decisions.userOf(operator);
    const row = await this.requireOwn(userId, proposalId);
    this.logService.info('Voice', `operator "${operator.name}" passed on the user's approval of a proposal`, {
      proposal_id: row.id, operator_id: operator.id, user_id: userId, operator_turn_id: turnId,
    });
    return this.approve(row, userId, 'voice');
  }

  /** operator 가 자기 제안을 거둔다 — 거두는 것은 언제나 안전하다. */
  async withdraw(caller: DecisionCaller | undefined, proposalId: string): Promise<SessionProposalView> {
    const operator = await this.decisions.operatorFor(caller);
    const row = await this.repo.findOne({ where: { id: proposalId } });
    if (!row || row.operator_id !== operator.id) throw new OperatorProposalError(404, 'proposal_unknown', 'No such proposal of yours.');
    return this.close(row, 'withdrawn', null, 'operator'); // 사람이 정한 것이 아니다 — decided_by 는 비운다
  }

  /** 이 operator 의 열린 제안과 최근 결과 — 사용자가 화면에서 보냈는지·거절했는지 알 수 있게. */
  async listForOperator(caller: DecisionCaller | undefined): Promise<SessionProposalView[]> {
    const operator = await this.decisions.operatorFor(caller);
    const rows = await this.repo.find({ where: { operator_id: operator.id }, order: { created_at: 'DESC' }, take: 50 });
    const now = Date.now();
    // 실패는 화면과 같은 동안 보인다 — 오래 기다리다 실패한 것은 정한 때(`decided_at`)로 세면 실패하자마자 사라진다.
    const visible = rows.filter((r) => (PROPOSAL_OPEN_STATUSES as readonly string[]).includes(r.status)
      || (r.status === 'failed' && now - new Date(r.updated_at).getTime() < FAILED_VISIBLE_MS)
      || (r.decided_at && now - new Date(r.decided_at).getTime() < (r.decided_via === PROPOSAL_VIA_AUTO ? AUTO_SENT_VISIBLE_MS : RECENT_DECIDED_MS)));
    return Promise.all(visible.slice(0, 20).map((r) => this.view(r)));
  }

  // ─── 사용자(REST) ─────────────────────────────────────────────────────

  /** 이 사용자가 정할 제안 — 승인 대기 · 보낼 차례를 기다리는 것 · 최근 실패. */
  async listForUser(userId: string): Promise<SessionProposalView[]> {
    const rows = await this.repo.find({
      where: { user_id: userId, status: In([...PROPOSAL_OPEN_STATUSES, 'failed']) },
      order: { created_at: 'ASC' },
      take: 100,
    });
    const now = Date.now();
    const visible = rows.filter((r) => r.status !== 'failed' || now - new Date(r.updated_at).getTime() < FAILED_VISIBLE_MS);
    return Promise.all(visible.map((r) => this.view(r)));
  }

  async sendByUser(userId: string, proposalId: string): Promise<SessionProposalView> {
    return this.approve(await this.requireOwn(userId, proposalId), userId, 'screen');
  }

  async dismiss(userId: string, proposalId: string): Promise<SessionProposalView> {
    return this.close(await this.requireOwn(userId, proposalId), 'dismissed', userId, 'screen');
  }

  // ─── 승인 · 배달 ──────────────────────────────────────────────────────

  private async requireOwn(userId: string, proposalId: string): Promise<AgentSessionPromptProposal> {
    const row = typeof proposalId === 'string' && proposalId ? await this.repo.findOne({ where: { id: proposalId } }) : null;
    if (!row) throw new OperatorProposalError(404, 'proposal_unknown', 'No such proposal.');
    if (row.user_id !== userId) throw new OperatorProposalError(403, 'not_your_proposal', 'This proposal is waiting for another user.');
    return row;
  }

  private async approve(row: AgentSessionPromptProposal, userId: string, via: 'screen' | 'voice'): Promise<SessionProposalView> {
    // 실패한 것은 다시 보낼 수 있다(대상 호스트가 꺼져 있었다 등). 그 밖에 이미 정해진 것은 되돌리지 않는다.
    if (row.status !== 'pending' && row.status !== 'failed') {
      throw new OperatorProposalError(409, 'proposal_closed', `This proposal is already ${row.status}.`);
    }
    const claimed = await this.repo.update(
      { id: row.id, status: row.status },
      {
        status: 'queued', decided_by: userId, decided_via: via, decided_at: new Date(), error: null,
        delivered_turn_id: null, host_missing_since: null, notice_due: false,
      },
    );
    if (claimed.affected !== 1) throw new OperatorProposalError(409, 'proposal_closed', 'This proposal was decided meanwhile — reload.');
    this.dropNotice(row.id);
    const queued = (await this.repo.findOne({ where: { id: row.id } }))!;
    this.#queuedTargets.add(targetKey(queued));
    await this.emit(queued, 'approved');
    return this.deliverFirst(queued);
  }

  private async close(row: AgentSessionPromptProposal, status: 'dismissed' | 'withdrawn', userId: string | null, via: string): Promise<SessionProposalView> {
    if (!['pending', 'queued', 'failed'].includes(row.status)) {
      throw new OperatorProposalError(409, 'proposal_closed', `This proposal is already ${row.status}.`);
    }
    const updated = await this.repo.update(
      // 넘기는 중인 것(`queued` 인데 턴 id 가 있다)은 거둘 수 없다 — 이미 나갔을 수 있다.
      { id: row.id, status: row.status, ...(row.status === 'queued' ? { delivered_turn_id: IsNull() } : {}) },
      { status, decided_by: userId, decided_via: via, decided_at: new Date(), host_missing_since: null, notice_due: false },
    );
    if (updated.affected !== 1) throw new OperatorProposalError(409, 'proposal_closed', 'This proposal was sent or decided meanwhile — reload.');
    this.dropNotice(row.id);
    return this.emit((await this.repo.findOne({ where: { id: row.id } }))!, status);
  }

  /**
   * 승인된 작업을 보낸다. 지금 보낼 수 없으면 `queued` 로 두고 대상 세션의 갱신이나 주기 점검이 다시 부른다.
   *
   * `first` — 사용자나 operator 가 방금 보낸 첫 시도다. 호스트가 없으면 기다리지 않고 바로 실패로 답한다: 보낸 쪽이 그
   * 자리에서 보고 다시 정한다. 그 뒤의 시도는 아무도 보고 있지 않으므로, 끊긴 호스트를 기다리고 끝내 못 보내면 알린다.
   * `behind` — 같은 세션에 먼저 갈 작업이 있다. 보내지 않고 호스트를 기다린 시간만 맞춘다.
   */
  private deliver(row: AgentSessionPromptProposal, options: DeliverOptions = {}): Promise<SessionProposalView> {
    if (this.#stopping || this.#delivering.has(row.id)) return this.view(row);
    const attempt = this.attempt(row, options).finally(() => this.#delivering.delete(row.id));
    this.#delivering.set(row.id, attempt);
    return attempt;
  }

  /**
   * 첫 시도. 뜻밖의 오류(DB 연결이 잠시 끊겼다)로 멈춰도 행은 남아 다음 점검이 이어서 보낸다 — 오류로 답하면 보낸 쪽이 같은 일을
   * 새로 보내 두 번 가므로, 지금 행의 상태로 답한다.
   */
  private deliverFirst(row: AgentSessionPromptProposal): Promise<SessionProposalView> {
    return this.deliver(row, { first: true }).catch((err) => {
      this.logService.warn('Voice', `operator task not sent yet: ${err?.message ?? err}`, { proposal_id: row.id });
      return this.current(row).catch(() => this.view(row));
    });
  }

  private async attempt(row: AgentSessionPromptProposal, { first = false, behind = false, now = Date.now() }: DeliverOptions): Promise<SessionProposalView> {
    let fresh = await this.repo.findOne({ where: { id: row.id } });
    if (!fresh || fresh.status !== 'queued') return this.view(fresh ?? row);
    if (fresh.delivered_turn_id) {
      const step = this.#handovers.get(fresh.delivered_turn_id)?.step;
      if (step === 'sent' || step === 'started') return this.markSent(fresh, fresh.delivered_turn_id);
      if (!step) return this.settleUnknown(fresh, fresh.delivered_turn_id, now);
      await this.release(fresh, fresh.delivered_turn_id); // 적기만 하고 내보내지 못했다
    }

    const { manager_id: managerId, cli, session_id: sessionId } = fresh;
    if (!this.sessions.hostReachable(managerId)) {
      return first ? this.fail(fresh, HOST_OFFLINE, false) : this.waitForHost(fresh, now);
    }
    if (!first && !this.sessions.hostReachable(managerId, this.hostSettleMs)) return this.view(fresh); // 방금 붙었다 — 다음 점검이 보낸다
    if (fresh.host_missing_since) {
      const back = await this.patchQueued(fresh, { host_missing_since: null });
      if (!back) return this.current(fresh);
      await this.emit(back, 'host_back');
      fresh = back;
    }
    if (behind || (first && await this.olderWaiting(fresh))) return this.view(fresh); // 먼저 맡긴 것이 먼저 간다
    const status = (this.sessions.liveSnapshot(managerId, cli, sessionId) ?? this.sessions.reportedSession(managerId, cli, sessionId))?.status;
    if (!agentSessionAcceptsPrompt(status)) return this.view(fresh); // 그 턴이 끝나면 보낸다
    // 매니저가 내려가며 끊은 턴이면 그 턴이 먼저 이어진다.
    if (!first && (this.#cuts.has(targetKey(fresh)) || this.interrupted.awaitingResume(managerId, cli, sessionId, now))) return this.view(fresh);
    return this.handOver(fresh, first, now);
  }

  /** 같은 세션에 먼저 정해진 작업이 아직 기다리는가 — 재개나 연결을 기다리는 동안 새 작업이 앞지르지 않게. */
  private olderWaiting(row: AgentSessionPromptProposal): Promise<boolean> {
    return this.repo.exists({
      where: { manager_id: row.manager_id, cli: row.cli, session_id: row.session_id, status: 'queued', decided_at: LessThan(row.decided_at ?? new Date()) },
    });
  }

  private async handOver(row: AgentSessionPromptProposal, first: boolean, now: number): Promise<SessionProposalView> {
    // 요청은 답을 받지 않는다 — 내보낸 뒤에 서버가 멈추면 갔는지 알 길이 없다. 그래서 턴 id 를 먼저 적는다: 다시 뜬
    // 서버는 이 표시가 있는 작업을 다시 보내지 않는다(`settleUnknown`).
    const turnId = randomUUID();
    const claimed = await this.repo.update({ id: row.id, status: 'queued', delivered_turn_id: IsNull() }, { delivered_turn_id: turnId, result_due: true });
    if (claimed.affected !== 1) return this.current(row); // 그 사이에 거뒀다
    this.noteHandover(turnId, 'claimed');
    try {
      await flushSqljs(this.dataSource, true);
      // 대상이 operator 세션이면 이 턴을 작업 턴으로 표시 — 그 operator 의 "사용자 턴" 으로 세어져 말로
      // 승인·전달하거나 바로 보내는 힘이 새지 않게 한다. 요청이 매니저로 나가기 **전에** 표시한다: 턴 시작
      // 이벤트가 먼저 돌아와도 대화로 세어지지 않게(표시는 그 턴 id 에만 걸리므로 배달이 실패해도 무해하다).
      const targetIsOperator = (await cachedOperators(this.dataSource).catch(() => []))
        .some((op) => op.manager_id === row.manager_id && op.cli === row.cli && op.session_id === row.session_id);
      await this.sessions.promptOnBehalf(
        row.account_id, row.user_id, row.manager_id, row.cli, row.session_id,
        composeOperatorTaskPrompt(row.operator_name, row.text, operatorTaskSource(row.decided_via)),
        {
          turnId,
          beforeDispatch: () => {
            // 준비하는 사이에 호스트가 끊겼거나 서버가 내려가기 시작했다 — 여기서 멈추면 아무것도 나가지 않는다.
            if (this.#stopping || !this.sessions.hostReachable(row.manager_id)) throw new AgentSessionError(404, 'host_offline', HOST_OFFLINE);
            this.noteHandover(turnId, 'sent');
            if (targetIsOperator) this.reports.noteOperatorTaskTurn(turnId);
          },
          // 자동 전송은 사람의 말 없이 이어진 깊이를 받는 턴에 싣는다(사람이 승인했거나 직접 시킨 것은 0 — 새 고리다).
          ...(row.chain_depth > 0 ? { messageChainDepth: row.chain_depth } : {}),
        },
      );
    } catch (err: any) {
      if (this.#handovers.get(turnId)?.step !== 'claimed') return this.fail(row, ARRIVAL_UNKNOWN, !first); // 내보내는 중에 난 오류
      await this.release(row, turnId);
      if (err?.code === 'session_busy') return this.view(row); // 그 사이에 턴이 시작됐다 — 끝나면 보낸다
      if (err?.code === 'host_offline' && !first) return this.waitForHost(row, now);
      return this.fail(row, String(err?.message || err), !first);
    }
    return this.markSent(row, turnId).catch((err) => {
      // 나갔는데 적지 못했다(DB 연결이 잠시 끊겼다). 오류로 답하면 보낸 쪽이 같은 일을 다시 보낸다 — 다음 점검이 다시 적는다.
      this.logService.warn('Voice', `operator task sent but not recorded yet: ${err?.message ?? err}`, { proposal_id: row.id, turn_id: turnId });
      return this.view({ ...row, status: 'sent', delivered_turn_id: turnId });
    });
  }

  /** 아직 기다리는 작업의 행을 고친다 — 그 사이에 거뒀거나 정해졌으면 두고 null. */
  private async patchQueued(row: AgentSessionPromptProposal, patch: QueryDeepPartialEntity<AgentSessionPromptProposal>): Promise<AgentSessionPromptProposal | null> {
    const updated = await this.repo.update({ id: row.id, status: 'queued' }, patch);
    return updated.affected === 1 ? this.repo.findOne({ where: { id: row.id } }) : null;
  }

  private async current(row: AgentSessionPromptProposal): Promise<SessionProposalView> {
    return this.view((await this.repo.findOne({ where: { id: row.id } })) ?? row);
  }

  private noteHandover(turnId: string, step: 'claimed' | 'sent'): void {
    this.#handovers.set(turnId, { step, at: Date.now() });
    if (this.#handovers.size > MAX_TURNS_KEPT) this.#handovers.delete(this.#handovers.keys().next().value!);
  }

  private noteCut(session: SessionRef, stopped: string | null): void {
    const cut = { stopped };
    this.#cuts.set(targetKey(session), cut);
    setTimeout(() => this.background('ended turn not settled', this.settleCut(session, cut)), this.hostSettleMs).unref?.();
  }

  /** 끊긴 턴 뒤로 잠시 지났다. 매니저가 그대로 이어져 있으면 내려간 것이 아니다 — 기다리던 작업을 보낸다. */
  private async settleCut(session: SessionRef, cut: { stopped: string | null }): Promise<void> {
    const { manager_id, cli, session_id } = session;
    const key = targetKey(session);
    if (this.#cuts.get(key) === cut) this.#cuts.delete(key);
    if (this.#stopping || !this.sessions.hostReachable(manager_id, this.hostSettleMs)) return;
    // 사용자가 멈춘 턴이다 — 멈춘 사람이 이미 알므로 결과를 찾지 않는다.
    if (cut.stopped) await this.repo.update({ manager_id, cli, session_id, delivered_turn_id: cut.stopped, status: 'sent' }, { result_due: false });
    if (this.#queuedTargets.has(key)) await this.deliverQueuedFor(manager_id, cli, session_id);
  }

  /** 적어 둔 턴을 지운다 — 요청을 내보내지 않았을 때만. */
  private async release(row: AgentSessionPromptProposal, turnId: string): Promise<void> {
    await this.repo.update({ id: row.id, status: 'queued', delivered_turn_id: turnId }, { delivered_turn_id: null, result_due: false });
    this.#handovers.delete(turnId);
    row.delivered_turn_id = null;
  }

  private async markSent(row: AgentSessionPromptProposal, turnId: string): Promise<SessionProposalView> {
    const sent = await this.patchQueued(row, { status: 'sent', host_missing_since: null });
    if (!sent) return this.current(row); // 세션이 열리지 않았다는 답이 먼저 왔다(`promptFailed`)
    this.logService.info('Voice', `sent an operator task to its session`, {
      proposal_id: row.id, operator: row.operator_name, turn_id: turnId, via: row.decided_via,
      manager_id: row.manager_id, cli: row.cli, session_id: row.session_id,
    });
    return this.emit(sent, 'sent');
  }

  /** 앞 프로세스가 넘기던 작업 — 갔는지 알 수 없으므로 다시 보내지 않는다. 그 턴이 지금 돌고 있으면 간 것이다. */
  private async settleUnknown(row: AgentSessionPromptProposal, turnId: string, now: number): Promise<SessionProposalView> {
    if (!this.sessions.hostReachable(row.manager_id)) return this.waitForHost(row, now);
    const running = this.sessions.reportedSession(row.manager_id, row.cli, row.session_id)?.turn_id === turnId
      || this.sessions.currentTurnId(row.manager_id, row.cli, row.session_id) === turnId;
    if (running) return this.markSent(row, turnId);
    return now - this.#startedAt < OPENING_MS ? this.view(row) : this.fail(row, ARRIVAL_UNKNOWN, true);
  }

  /** 호스트가 없다 — 돌아오기를 기다린다. 한도를 넘기면 포기하고 맡긴 operator 에게 알린다. */
  private async waitForHost(row: AgentSessionPromptProposal, now: number): Promise<SessionProposalView> {
    if (row.host_missing_since) {
      const waited = now - new Date(row.host_missing_since).getTime();
      if (waited < HOST_WAIT_MS || now - this.#startedAt < BOOT_GRACE_MS) return this.view(row);
      return this.fail(row, row.delivered_turn_id ? ARRIVAL_UNKNOWN : HOST_GONE, true);
    }
    const waiting = await this.patchQueued(row, { host_missing_since: new Date(now) });
    if (!waiting) return this.current(row);
    this.logService.info('Voice', 'an operator task waits for its Runtime Host to reconnect', {
      proposal_id: row.id, manager_id: row.manager_id, cli: row.cli, session_id: row.session_id,
    });
    return this.emit(waiting, 'waiting_host');
  }

  /** 보내지 못했다. `notify` — 기다리던 작업이라 아무도 이 실패를 보고 있지 않다: 맡긴 operator 에게 알린다. */
  private async fail(row: AgentSessionPromptProposal, reason: string, notify: boolean): Promise<SessionProposalView> {
    const error = reason.slice(0, 1000);
    const failed = await this.patchQueued(row, { status: 'failed', error, host_missing_since: null, notice_due: notify, result_due: false });
    if (!failed) return this.current(row);
    this.logService.warn('Voice', `approved operator proposal not delivered: ${error}`, { proposal_id: row.id });
    const view = await this.emit(failed, 'failed');
    if (notify) await this.notify(failed, 'undelivered');
    return view;
  }

  /** 매니저가 프롬프트를 받았지만 세션을 열지 못했다(폴더나 기록이 없다 · 로그인 실패) — 그 작업의 턴은 시작되지 않았다. */
  private async promptFailed(session: { manager_id: string; cli: string; session_id: string; last_error?: string | null }, turnId: string): Promise<void> {
    if (this.#handovers.get(turnId)?.step === 'started') return; // 그 턴은 돌았다 — 뒤처리에서 난 오류이고 결과는 따로 보고된다
    const where = { manager_id: session.manager_id, cli: session.cli, session_id: session.session_id, delivered_turn_id: turnId, status: In(['queued', 'sent']) };
    const row = await this.repo.findOne({ where });
    if (!row) return;
    const error = (session.last_error || 'The Runtime Host could not open the session.').slice(0, 1000);
    const updated = await this.repo.update({ ...where, id: row.id }, { status: 'failed', error, host_missing_since: null, notice_due: true, result_due: false });
    if (updated.affected !== 1) return;
    this.logService.warn('Voice', `operator task did not start: ${error}`, { proposal_id: row.id, turn_id: turnId });
    const failed = (await this.repo.findOne({ where: { id: row.id } }))!;
    await this.emit(failed, 'failed');
    await this.notify(failed, 'undelivered');
  }

  /** 이 세션에 승인된 채 기다리는 제안 중 가장 먼저 승인된 것 하나 — 보내면 세션이 다시 바빠진다. */
  async deliverQueuedFor(managerId: string, cli: string, sessionId: string): Promise<void> {
    const next = await this.repo.findOne({
      where: { manager_id: managerId, cli, session_id: sessionId, status: 'queued' },
      order: { decided_at: 'ASC' },
    });
    if (!next) {
      this.#queuedTargets.delete(targetKey({ manager_id: managerId, cli, session_id: sessionId }));
      return;
    }
    await this.deliver(next);
  }

  async sweep(now = Date.now()): Promise<void> {
    const queued = await this.repo.find({ where: { status: 'queued' }, order: { decided_at: 'ASC' }, take: SWEEP_ROWS });
    for (const row of queued) this.#queuedTargets.add(targetKey(row));
    const seen = new Set<string>();
    for (const row of queued) {
      // 세션마다 맨 앞의 것 하나만 보낸다 — 보내면 세션이 다시 바빠진다. 뒤의 것도 끊긴 호스트를 기다린 시간은 함께 센다:
      // 그러지 않으면 앞의 것이 한도에서 실패한 뒤에야 뒤의 것이 처음부터 다시 기다린다.
      const behind = seen.has(targetKey(row));
      seen.add(targetKey(row));
      if (behind && !row.host_missing_since && this.sessions.hostReachable(row.manager_id)) continue;
      await this.deliver(row, { behind, now }).catch((err) => this.logService.warn('Voice', `proposal sweep: ${err?.message ?? err}`));
    }
    // 알리기 전에 서버가 다시 떴거나 알리다 실패한 것.
    for (const row of await this.repo.find({ where: { status: 'failed', notice_due: true }, take: SWEEP_ROWS })) {
      if (this.#notices.get(row.id) === 'told') await this.noticeGiven(row.id);
      else await this.notify(row, 'undelivered');
    }
    await this.findLostResults(now);
  }

  /**
   * 보낸 작업 중 결과를 잃은 것. 결과는 평소 턴이 끝날 때 보고된다(`VoiceAnnouncerService`). 여기까지 남은 것은 그 소식이 오지
   * 않았거나(서버가 꺼져 있는 동안 끝났다 · 매니저가 죽었다) 보고를 기다리다 서버가 다시 뜬 것이다.
   */
  private async findLostResults(now: number): Promise<void> {
    const due = await this.repo.find({ where: { status: 'sent', result_due: true }, order: { updated_at: 'DESC' }, take: SWEEP_ROWS });
    const over = new Map<string, number>();
    for (const row of due) {
      if (this.#notices.get(row.id) === 'told') { await this.noticeGiven(row.id); continue; }
      if (now - new Date(row.updated_at).getTime() > RESULT_TRACK_MS || this.reports.holdsOutcome(row.id) || !this.turnOver(row, now)) continue;
      if (this.interrupted.awaitingResume(row.manager_id, row.cli, row.session_id, now)) continue; // 그 호스트의 operator 가 이을 차례다
      const since = this.#overSince.get(row.id) ?? now;
      over.set(row.id, since);
      if (now - since >= RESULT_GRACE_MS) await this.notify(row, 'result_missed');
    }
    this.#overSince = over;
  }

  /** 이 작업의 턴이 더는 돌지 않는 것이 확실한가 — 그 세션이 한가하거나 이미 다른 턴을 돌고 있다. */
  private turnOver({ manager_id: managerId, cli, session_id: sessionId, delivered_turn_id: turnId }: AgentSessionPromptProposal, now: number): boolean {
    if (!turnId || !this.sessions.hostReachable(managerId, this.hostSettleMs)) return false;
    const handover = this.#handovers.get(turnId);
    const started = handover?.step === 'started';
    if (!started && now - (handover?.at ?? this.#startedAt) < OPENING_MS) return false; // 아직 여는 중일 수 있다
    if (this.sessions.sessionAtRest(managerId, cli, sessionId)) return true;
    if (handover && !started) return false; // 이 서버가 보냈는데 시작 소식이 없다 — 지금 도는 턴 뒤에 서 있는 것일 수 있다
    const running = this.sessions.currentTurnId(managerId, cli, sessionId) ?? this.sessions.reportedSession(managerId, cli, sessionId)?.turn_id;
    return !!running && running !== turnId;
  }

  // ─── 맡긴 operator 에게 알림 ────────────────────────────────────────────

  /** 맡긴 작업의 소식을 작업 보고로 보낸다 — operator 가 바쁘면 줄 서고, 아무 operator 에게도 닿지 못하면 사용자에게 직접 알린다. */
  private async notify(row: AgentSessionPromptProposal, kind: 'undelivered' | 'result_missed'): Promise<void> {
    if (this.#stopping || this.#notices.has(row.id)) return;
    this.#notices.set(row.id, 'line');
    try {
      const { target } = await this.view(row);
      const live = this.sessions.liveSnapshot(row.manager_id, row.cli, row.session_id);
      await this.reports.submitOrAnnounce({
        kind,
        user_id: row.user_id,
        session: { ...target, title: live?.title || target.title, cwd: live?.cwd || '' },
        delegated: delegationOf(row),
        ...(row.chain_depth > 0 ? { chain_depth: row.chain_depth } : {}),
        detail: row.error || '',
        duration_ms: null,
        at: Date.now(),
      });
      if (kind === 'result_missed') {
        this.logService.warn('Voice', 'the result of an operator task never arrived — telling its operator', {
          proposal_id: row.id, turn_id: row.delivered_turn_id, manager_id: row.manager_id, cli: row.cli, session_id: row.session_id,
        });
      }
    } catch (err: any) {
      this.#notices.delete(row.id); // 다음 점검이 다시 알린다
      this.logService.warn('Voice', `operator not told about its task (${kind}): ${err?.message ?? err}`, { proposal_id: row.id });
    }
  }

  private async noticeGiven(proposalId: string): Promise<void> {
    this.#notices.set(proposalId, 'told');
    await this.repo.update({ id: proposalId }, { notice_due: false, result_due: false });
  }

  /** 끊긴 작업이 새 턴으로 이어졌다 — 그 턴의 결과가 이 작업의 결과다. */
  private async continueAs(proposalId: string, turnId: string): Promise<void> {
    this.dropNotice(proposalId);
    this.noteHandover(turnId, 'sent');
    await this.repo.update({ id: proposalId, status: 'sent' }, { delivered_turn_id: turnId, result_due: true });
  }

  /** 다시 보냈거나 거뒀거나 이어졌다 — 아직 줄 서 있던 알림은 이제 사실이 아니다. */
  private dropNotice(proposalId: string): void {
    this.#notices.delete(proposalId);
    this.reports.dropTaskNotice(proposalId);
  }

  // ─── 보기 · 알림 ──────────────────────────────────────────────────────

  private async view(row: AgentSessionPromptProposal): Promise<SessionProposalView> {
    const live = this.sessions.liveSnapshot(row.manager_id, row.cli, row.session_id);
    let managerName = live?.manager_name || '';
    if (!managerName) {
      const host = await this.dataSource.getRepository(RuntimeHost).findOne({ where: { id: row.manager_id } }).catch(() => null);
      managerName = host?.name || row.manager_id.slice(0, 8);
    }
    const targetIsOperator = (await cachedOperators(this.dataSource).catch(() => []))
      .some((op) => op.manager_id === row.manager_id && op.cli === row.cli && op.session_id === row.session_id);
    return proposalView(row, { manager_name: managerName, cli_label: cliDescriptor(row.cli)?.label || row.cli, target_is_operator: targetIsOperator });
  }

  /** 화면에 알린다(SSE `agent_session_proposal`, 승인할 사용자에게만). */
  private async emit(row: AgentSessionPromptProposal, reason: string): Promise<SessionProposalView> {
    const proposal = await this.view(row);
    activityEvents.emit('agent_session_proposal', { proposal, user_id: row.user_id, reason, timestamp: new Date().toISOString() });
    return proposal;
  }
}

