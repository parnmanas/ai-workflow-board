/**
 * 작업 제안 · 직접 위임 · 자동 전송(docs/voice-operator.md "작업 제안") — 순수 규칙. 저장·배달은 OperatorProposalService.
 *
 * operator 가 다른 세션에 일을 보내는 길은 셋이다.
 *   - **직접 위임**: 사용자가 시작한 턴에서는 사용자가 직접 시킨 일을 승인 없이 바로 보낸다
 *     (`send_session_message`, 2026-12-10 사용자 결정).
 *   - **자동 전송**: 사용자의 말이 없는 턴(작업 보고 · 점검 · 연결 앱이나 다른 세션이 보낸 메시지)에서도, 그 operator
 *     세션이 사람에게 묻지 않는 권한 모드로 돌면 바로 보낸다(`operator-autonomy.ts`, 2026-12-12 사용자 결정).
 *   - **제안**: 그 밖의 모드에서는 그런 턴에 제안만 남기고 사용자가 승인한 뒤에 AWB 가 보낸다.
 * 어느 쪽이든 프롬프트 첫 줄에 출처를 단다 — 받는 세션이 "누가 시켰고 사람이 승인했는지 · 직접 시켰는지 · operator 가
 * 스스로 보냈는지" 를 알게, 화면이 그 행을 operator 작업으로 그리게
 * (`apps/client/src/components/sessions/sessionTranscript.logic.ts`).
 */
import type { AgentSessionPromptProposal } from '../../entities/AgentSessionPromptProposal';
import type { SessionProposalView } from '../../common/types/agent-sessions';
import type { ReportedDelegation } from './operator-report';

export type { SessionProposalView };

/** server·client 계약 — 바꾸면 화면의 전사 라벨(`OPERATOR_TASK_RE`)도 같이 바꾼다. */
export const OPERATOR_TASK_PREFIX = '[AWB 오퍼레이터 작업]';
/** 사용자가 그 프롬프트를 보고 승인했다(화면의 Send · 말로 "보내"). */
export const OPERATOR_TASK_APPROVED = '사용자 승인';
/** 사용자가 operator 에게 직접 시킨 일을 operator 가 그 턴에서 바로 보냈다 — 프롬프트 글은 사용자가 보지 않았다. */
export const OPERATOR_TASK_REQUESTED = '사용자 요청';
/** operator 가 사용자의 말이 없는 턴에서 스스로 보냈다 — 사용자는 그 프롬프트를 시키지도, 보고 승인하지도 않았다. */
export const OPERATOR_TASK_AUTO = '자동 전송';
/** `decided_via` 의 값 — 사용자가 시작한 operator 턴에서 승인 없이 바로 보낸 위임. */
export const PROPOSAL_VIA_DIRECT = 'direct';
/** `decided_via` 의 값 — 사용자의 말이 없는 턴에서 operator 가 스스로 보낸 것(사람이 정하지 않았다 — `decided_by` 는 비운다). */
export const PROPOSAL_VIA_AUTO = 'auto';

/** 보낸 작업이 어떻게 나갔나 — 승인된 제안 · 사용자가 시킨 직접 위임 · operator 의 자동 전송. */
export type OperatorTaskSource = 'approved' | 'direct' | 'auto';

/** 행의 `decided_via`(screen · voice · direct · auto) → 출처. */
export function operatorTaskSource(decidedVia: string | null | undefined): OperatorTaskSource {
  return decidedVia === PROPOSAL_VIA_DIRECT ? 'direct' : decidedVia === PROPOSAL_VIA_AUTO ? 'auto' : 'approved';
}

/** 보고에 싣는 "네가 시킨 작업" — 누가 무엇을 어떻게 보냈는지. */
export function delegationOf(
  row: Pick<AgentSessionPromptProposal, 'id' | 'operator_id' | 'operator_name' | 'text' | 'decided_via'>,
): ReportedDelegation {
  const source = operatorTaskSource(row.decided_via);
  return {
    proposal_id: row.id, operator_id: row.operator_id, operator_name: row.operator_name, task: row.text,
    ...(source === 'direct' ? { direct: true } : source === 'auto' ? { auto: true } : {}),
  };
}

const TASK_SOURCE_LABEL: Record<OperatorTaskSource, string> = {
  approved: OPERATOR_TASK_APPROVED,
  direct: OPERATOR_TASK_REQUESTED,
  auto: OPERATOR_TASK_AUTO,
};

export const PROPOSAL_TEXT_MAX_CHARS = 8_000;
export const PROPOSAL_REASON_MAX_CHARS = 1_000;

export const PROPOSAL_OPEN_STATUSES = ['pending', 'queued'] as const;
export type ProposalStatus = 'pending' | 'queued' | 'sent' | 'failed' | 'dismissed' | 'withdrawn' | 'superseded';

/** 대상 세션에 실제로 보내는 글 — 첫 줄이 출처(`<이름> — 사용자 승인 | 사용자 요청 | 자동 전송`)다. */
export function composeOperatorTaskPrompt(operatorName: string, text: string, source: OperatorTaskSource = 'approved'): string {
  return `${OPERATOR_TASK_PREFIX} ${operatorName} — ${TASK_SOURCE_LABEL[source]}\n${text}`;
}

export function proposalView(
  row: AgentSessionPromptProposal,
  names: { manager_name: string; cli_label: string; target_is_operator?: boolean },
): SessionProposalView {
  return {
    id: row.id,
    operator: { id: row.operator_id, name: row.operator_name },
    origin: row.origin,
    target: {
      manager_id: row.manager_id, manager_name: names.manager_name, cli: row.cli, cli_label: names.cli_label,
      session_id: row.session_id, title: row.target_title,
    },
    target_is_operator: names.target_is_operator ?? false,
    text: row.text,
    reason: row.reason,
    status: row.status,
    error: row.error,
    decided_via: row.decided_via,
    delivered_turn_id: row.delivered_turn_id,
    waiting_for_host: row.status === 'queued' && !!row.host_missing_since,
    created_at: new Date(row.created_at).toISOString(),
    decided_at: row.decided_at ? new Date(row.decided_at).toISOString() : null,
  };
}
