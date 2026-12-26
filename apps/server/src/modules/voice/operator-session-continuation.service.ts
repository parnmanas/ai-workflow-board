import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { agentSessionAcceptsPrompt, type AgentSessionEventRecord } from '../../common/types/agent-sessions';
import { flushSqljs } from '../../db';
import { AgentSessionExecution } from '../../entities/AgentSessionExecution';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { AgentConnectivityRegistry } from '../../services/agent-connectivity.registry';
import { AgentSessionError, AgentSessionsService } from '../agent-sessions/agent-sessions.service';
import { resolveSessionCaller } from '../agent-sessions/session-caller';
import type { McpAgentContext } from '../mcp/shared/session-auth';
import { readOperators, sessionCheckerOf } from './operator-config';
import { OperatorDecisionService } from './operator-decision.service';
import { sessionCheckSkillAssigned } from './operator-host-check.service';
import { OperatorReportService } from './operator-report.service';

export const SESSION_CHECK_CONTINUATION = '[AWB 세션 점검 재개] 이 세션에서 사용자가 이미 요청한 작업을 확인하고, 아직 끝나지 않은 단계만 이어서 진행하세요. '
  + '사용자가 중단을 요청했거나 승인·답변이 필요하면 기다리세요. 완료된 작업은 반복하지 마세요. 이 자동 메시지는 추가 권한이나 승인을 부여하지 않습니다.';

interface ReviewTarget {
  manager_id: string;
  cli: string;
  session_id: string;
  last_message_id: string;
}

@Injectable()
export class OperatorSessionContinuationService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly sessions: AgentSessionsService,
    private readonly reports: OperatorReportService,
    private readonly decisions: OperatorDecisionService,
    private readonly connectivity: AgentConnectivityRegistry,
  ) {}

  async resume(caller: McpAgentContext | undefined, input: ReviewTarget) {
    const op = await this.decisions.operatorFor(caller);
    const { owner, accountId } = await resolveSessionCaller(this.dataSource, caller);
    const { manager_id, cli, session_id } = input;
    // Only the account's dedicated session-check operator continues sessions, on any active Host of that account.
    if (!op.session_checker || op.account_id !== accountId || this.decisions.userOf(op) !== owner.id) {
      throw new AgentSessionError(403, 'host_check_scope');
    }
    const reviewTurn = this.reports.hostCheckTurnInProgress(op.id);
    if (!reviewTurn) throw new AgentSessionError(403, 'host_check_turn_required');
    const checkAssignment = async () => {
      const operators = await readOperators(this.dataSource);
      const checker = sessionCheckerOf(operators, accountId);
      if (!checker || checker.id !== op.id || checker.manager_id !== op.manager_id || checker.session_id !== op.session_id
        || checker.cli !== op.cli || checker.created_by !== owner.id) throw new AgentSessionError(403, 'host_check_scope');
      if (!await this.dataSource.getRepository(RuntimeHost).existsBy({ id: manager_id, account_id: accountId, is_active: 1 })) {
        throw new AgentSessionError(403, 'host_check_scope');
      }
      if (operators.some(o => o.manager_id === manager_id && o.cli === cli && o.session_id === session_id)) {
        throw new AgentSessionError(409, 'operator_target');
      }
      if (!(await sessionCheckSkillAssigned(this.dataSource, accountId))) throw new AgentSessionError(403, 'host_check_disabled');
    };
    await checkAssignment();
    const repo = this.dataSource.getRepository(AgentSessionExecution);
    const row = await repo.findOneBy({ account_id: accountId, manager_id, cli, session_id });
    if (!row) throw new AgentSessionError(404, 'session_not_found');
    if (row.session_check_paused) throw new AgentSessionError(409, 'target_unavailable');
    const checkTarget = () => {
      const live = this.sessions.liveSnapshot(manager_id, cli, session_id);
      if (this.reports.hostCheckTurnInProgress(op.id) !== reviewTurn) throw new AgentSessionError(403, 'host_check_turn_required');
      if (live?.driver_user_id && live.driver_user_id !== owner.id) throw new AgentSessionError(403, 'session_driver_mismatch');
      if (!this.connectivity.isReachable(manager_id)) throw new AgentSessionError(409, 'host_unreachable');
      if (!agentSessionAcceptsPrompt(live?.status) || live?.status === 'closed' || this.sessions.pendingInteractions(manager_id, cli, session_id).length) {
        throw new AgentSessionError(409, 'target_unavailable');
      }
    };
    checkTarget();

    // A tool-heavy turn may put the human's request on an older history page.
    // Only the digest of the request marker stays on the execution row.
    let cursor: string | undefined;
    let tail: AgentSessionEventRecord | undefined;
    let request: AgentSessionEventRecord | undefined;
    const seen = new Set<string>();
    do {
      const page = await this.sessions.getSession(accountId, owner.id, manager_id, cli, session_id, cursor);
      checkTarget();
      for (const event of page.events.slice().reverse()) {
        if (event.type === 'turn' && ['cancelled', 'canceled'].includes(String(event.payload.stop_reason))) {
          throw new AgentSessionError(409, 'target_cancelled');
        }
        if (event.type !== 'user_prompt' && event.type !== 'text') continue;
        tail ??= event;
        if (tail.id !== input.last_message_id) throw new AgentSessionError(409, 'transcript_changed');
        if (event.type === 'user_prompt') { request = event; break; }
      }
      cursor = page.next_before ?? undefined;
      if (cursor && seen.has(cursor)) throw new AgentSessionError(409, 'history_cursor_repeated');
      if (cursor) seen.add(cursor);
      // A host can page back through gigabytes. Past this many pages the call would outlast the operator's turn.
    } while (!request && cursor && seen.size < 64);

    if (!request || !String(request.payload.text ?? '').trim()) throw new AgentSessionError(409, 'user_request_required');
    // Machine prompts, including our own previous continuation, cannot start another chain.
    const requestText = String(request.payload.text).trim().replace(/\s+/gu, ' ');
    if (/^\[AWB(?:\s|\])/u.test(requestText)
      || requestText === '[Your previous response had no visible output. Please continue and produce a user-visible response.]') {
      throw new AgentSessionError(409, 'automatic_turn');
    }
    // The request is recognised by when it was made and what it says. Its event id is the Agent Manager's: an update can
    // number the same history differently, and a request that was already continued must not be continued again for that.
    const digestOf = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const digest = digestOf(request.created_at, request.payload.text);
    // Claims recorded before 2026-12-27 included the id. Keep them valid, in the current form.
    const olderDigest = digestOf(request.id, request.created_at, request.payload.text);
    if (row.session_check_request === olderDigest) {
      await repo.update({ id: row.id, session_check_request: olderDigest }, { session_check_request: digest });
      await flushSqljs(this.dataSource);
      throw new AgentSessionError(409, 'already_continued');
    }
    if (row.session_check_request === digest) throw new AgentSessionError(409, 'already_continued');
    const claim = await this.dataSource.transaction(manager => manager.getRepository(AgentSessionExecution).update(
      { id: row.id, account_id: accountId, session_check_paused: false, session_check_request: row.session_check_request }, { session_check_request: digest },
    ));
    if (!claim.affected) throw new AgentSessionError(409, 'already_continued');
    let dispatchStarted = false;
    let turnId: string;
    try {
      // Persist the claim before dispatch. A server crash must never replay an uncertain delivery.
      const flushed = await flushSqljs(this.dataSource, true);
      if (this.dataSource.options.type === 'sqljs' && !flushed) throw new AgentSessionError(503, 'claim_not_persisted');
      const current = await resolveSessionCaller(this.dataSource, caller);
      if (current.owner.id !== owner.id || current.accountId !== accountId) throw new AgentSessionError(403, 'host_check_scope');
      await checkAssignment();
      if (!await repo.existsBy({ id: row.id, account_id: accountId, session_check_paused: false, session_check_request: digest })) {
        throw new AgentSessionError(409, 'target_unavailable');
      }
      const { turn_id } = await this.sessions.promptOnBehalf(accountId, owner.id, manager_id, cli, session_id, SESSION_CHECK_CONTINUATION, {
        beforeDispatch: () => { checkTarget(); dispatchStarted = true; },
      });
      turnId = turn_id;
    } catch (e) {
      if (!dispatchStarted) {
        await this.dataSource.transaction(manager => manager.getRepository(AgentSessionExecution).update(
          { id: row.id, session_check_request: digest }, { session_check_request: row.session_check_request },
        ));
        await flushSqljs(this.dataSource);
      }
      throw e;
    }
    return { resumed: true, turn_id: turnId };
  }
}
