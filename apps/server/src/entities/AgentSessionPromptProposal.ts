import { Entity, PrimaryGeneratedColumn, Column, Index, CreateDateColumn, UpdateDateColumn } from 'typeorm';

/**
 * operator 가 다른 Agent Session 에 시키자고 **제안한** 프롬프트(docs/voice-operator.md "작업 제안").
 *
 * operator 는 보고(다른 세션이 쓴 글)를 보고 다음 일을 떠올리지만, 그 글만으로 다른 세션을 움직이면 한 세션의
 * 문장이 다른 세션에 대한 명령이 된다. 그래서 operator 는 제안만 남기고, **사용자가 승인해야** 서버가 대상 세션에
 * 보낸다(화면의 Send, 또는 사용자가 시작한 operator 턴에서의 확인). 서버 재시작(배포마다)에도 사라지지 않게
 * 메모리가 아니라 여기 둔다.
 *
 * 사용자가 직접 시킨 일(`decided_via: 'direct'`)과, 묻지 않는 권한 모드로 도는 operator 가 스스로 보낸 일(`'auto'`)은
 * 승인을 기다리지 않고 `queued` 로 만들어져 같은 배달 경로를 탄다 — 무엇을 어떻게 보냈는지의 기록이 이 행이다.
 *
 * status: pending(승인 대기) → queued(승인됨, 대상의 턴이 끝나거나 호스트가 다시 연결되면 보낸다) → sent | failed,
 *         또는 dismissed(사용자가 거절) · withdrawn(operator 가 거둠) · superseded(같은 대상에 새 제안).
 */
@Entity('agent_session_prompt_proposals')
@Index('idx_session_prompt_proposals_user_status', ['user_id', 'status'])
@Index('idx_session_prompt_proposals_target', ['manager_id', 'cli', 'session_id', 'status'])
export class AgentSessionPromptProposal {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  /** 대상 세션의 소유 계정 — 보낼 때 그 세션의 실행 snapshot 으로 연다. */
  @Column({ type: 'varchar' })
  account_id: string;
  /** 승인할 사람 — operator 가 그때 일하던 사용자(보고 턴이면 그 보고의 사용자). */
  @Column({ type: 'varchar' })
  user_id: string;
  @Column({ type: 'varchar' })
  operator_id: string;
  @Column({ type: 'varchar' })
  operator_name: string;
  /**
   * 제안·전송이 나온 operator 턴의 종류 — 'report'(AWB 보고 턴) | 'user'(사용자가 시작한 턴) | 'host_check'(정기 점검 턴) |
   * 'task'(연결 앱 · 다른 세션 · 다른 operator 가 보낸 메시지로 도는 턴) | 'unknown'.
   */
  @Column({ type: 'varchar', default: 'unknown' })
  origin: string;
  @Column({ type: 'varchar' })
  manager_id: string;
  @Column({ type: 'varchar' })
  cli: string;
  @Column({ type: 'varchar' })
  session_id: string;
  /** 제안할 때의 대상 세션 제목 — 화면·음성에 어느 세션인지 보여 준다. */
  @Column({ type: 'varchar', default: '' })
  target_title: string;
  @Column({ type: 'text' })
  text: string;
  @Column({ type: 'text', default: '' })
  reason: string;
  @Column({ type: 'varchar', default: 'pending' })
  status: string;
  @Column({ type: 'varchar', nullable: true, default: null })
  decided_by: string | null;
  /**
   * 누가 어떻게 정했나 — 'screen' · 'voice'(사용자 승인) | 'direct'(사용자가 시킨 일을 operator 가 그 턴에서 바로 보냄) |
   * 'auto'(사용자의 말이 없는 턴에서 operator 가 스스로 보냄 — 묻지 않는 권한 모드, `decided_by` 는 비어 있다) |
   * 'operator'(거둠).
   */
  @Column({ type: 'varchar', nullable: true, default: null })
  decided_via: string | null;
  /**
   * 보낸 턴. 요청을 내보내기 **전에** 적는다 — `queued` 인데 이 값이 있으면 지금 넘기는 중이거나, 넘기던 중에 서버가 멈춘
   * 것이다. 뒤의 것은 받았는지 알 수 없으므로 다시 보내지 않는다(`OperatorProposalService`).
   */
  @Column({ type: 'varchar', nullable: true, default: null })
  delivered_turn_id: string | null;
  /**
   * 기다리던(`queued`) 작업을 호스트 연결이 없어 보내지 못한 첫 시각 — 다시 연결되면 비운다. 얼마나 기다릴지를 여기서부터
   * 세므로, 배포로 서버가 여러 번 다시 떠도 기다림이 처음부터 다시 시작되지 않게 행에 둔다.
   */
  @Column({ type: Date, nullable: true, default: null })
  host_missing_since: Date | null;
  /**
   * 기다리던 작업이 끝내 나가지 못했고, 맡긴 operator 에게 아직 알리지 못했다. 알린 뒤에 지운다 — 그 사이에 서버가 다시
   * 떠도 소식이 사라지지 않게 행에 둔다.
   */
  @Column({ type: 'boolean', default: false })
  notice_due: boolean;
  /**
   * 보낸 작업이 어떻게 끝났는지 맡긴 operator 가 아직 듣지 못했다. 넘길 때 켜고, 결과나 끊김 보고가 operator 에게 넘어가면
   * 지운다. 턴의 끝은 매니저가 한 번만 알리고 보고의 줄은 메모리에만 있다 — 그 사이에 서버가 다시 떠서 결과를 잃어도 이
   * 표시가 남아 다시 알린다.
   */
  @Column({ type: 'boolean', default: false })
  result_due: boolean;
  /**
   * 사람의 말 없이 이어진 자동 전송의 깊이 — 받는 세션의 턴에 그대로 실린다(`messageChainDepth`). 사용자가 승인했거나
   * 직접 시킨 것은 0, 자동 전송은 보낸 operator 턴의 깊이 + 1(상한 3, `SessionMessagesService`). 대상이 턴 중이라
   * 나중에 배달될 때도, 서버가 다시 뜬 뒤에도 깊이가 남도록 행에 둔다.
   */
  @Column({ type: 'int', default: 0 })
  chain_depth: number;
  @Column({ type: 'text', nullable: true, default: null })
  error: string | null;
  @Column({ type: Date, nullable: true, default: null })
  decided_at: Date | null;
  @CreateDateColumn()
  created_at: Date;
  @UpdateDateColumn()
  updated_at: Date;
}
