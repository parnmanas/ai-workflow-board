import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * 플레이 분석 원본 이벤트(docs/play-analytics.md). 형식 검사를 통과한 이벤트의 아는 필드만 담는다.
 * 하트비트는 여기에 없다(세션 줄만 갱신). `(app_id, event_id)` 가 유일해서 같은 이벤트는 한 번만 들어간다.
 */
@Entity('play_events')
@Index('uq_play_event', ['app_id', 'event_id'], { unique: true })
@Index('ix_play_event_session', ['app_id', 'session_id', 'ms'])
@Index('ix_play_event_install', ['app_id', 'install_id', 'type', 'event_time'])
@Index('ix_play_event_received', ['app_id', 'received_at'])
export class PlayEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) app_id: string;
  @Column({ type: 'varchar' }) event_id: string;
  @Column({ type: 'varchar' }) session_id: string;
  @Column({ type: 'varchar' }) install_id: string;
  @Column({ type: 'varchar', default: 'client' }) source: string;
  @Column({ type: 'integer', default: 0 }) seq: number;
  @Column({ type: 'varchar' }) type: string;
  /** 서버 시계로 고친 사건 시각. */
  @Column({ type: 'varchar' }) event_time: string;
  @Column({ type: 'varchar' }) received_at: string;
  @Column({ type: 'integer', default: 0 }) ms: number;
  @Column({ type: 'integer', default: 0 }) act: number;
  @Column({ type: 'varchar', nullable: true }) section_id: string | null;
  /** progress 의 step · fail 의 cause · mark 의 name. */
  @Column({ type: 'varchar', nullable: true }) name: string | null;
  @Column({ type: 'simple-json', nullable: true }) data: Record<string, unknown> | null;
}
