import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 플레이 분석 구간 방문(docs/play-analytics.md "투영"). 들어감과 나감을 세션 안의 `visit` 으로 맞춘 한 줄이다.
 * 나감이 없이 세션이 끝났으면 서버가 `interrupted` 로 닫고(`closed_by = server`) 세션의 마지막 활동 시간으로 길이를 잰다.
 */
@Entity('play_section_visits')
@Index('uq_play_visit', ['app_id', 'session_id', 'visit'], { unique: true })
@Index('ix_play_visit_section', ['app_id', 'section_id', 'entered_at'])
@Index('ix_play_visit_install', ['app_id', 'install_id'])
export class PlaySectionVisit {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) app_id: string;
  @Column({ type: 'varchar' }) session_id: string;
  @Column({ type: 'varchar' }) install_id: string;
  @Column({ type: 'varchar' }) visit: string;
  @Column({ type: 'varchar' }) section_id: string;
  @Column({ type: 'varchar', default: '' }) lane: string;
  @Column({ type: 'varchar', default: '' }) via: string;
  /** client · server — 누가 이 방문을 알렸는지. */
  @Column({ type: 'varchar', default: 'client' }) source: string;
  @Column({ type: 'varchar', default: '' }) local_day: string;
  @Column({ type: 'varchar', default: '' }) entered_at: string;
  @Column({ type: 'varchar', nullable: true }) exited_at: string | null;
  /** 세션 시작부터의 ms. 세션 안에서 방문을 줄 세우는 데 쓴다. */
  @Column({ type: 'integer', default: 0 }) enter_ms: number;
  @Column({ type: 'integer', nullable: true }) exit_ms: number | null;
  @Column({ type: 'integer', default: 0 }) active_ms: number;
  @Column({ type: 'integer', default: 0 }) dur_ms: number;
  /** '' = 아직 열림. completed · failed · abandoned · left · interrupted */
  @Column({ type: 'varchar', default: '' }) outcome: string;
  /** client(게임이 나감을 보냄) · server(세션이 끝나 서버가 닫음) · ''(열림) */
  @Column({ type: 'varchar', default: '' }) closed_by: string;
  @Column({ type: 'boolean', default: false }) synthetic: boolean;
  @Column({ type: 'integer', default: 0 }) fails: number;
  @Column({ type: 'integer', nullable: true }) enter_act: number | null;
  @Column({ type: 'integer', nullable: true }) gap_ms: number | null;
  @Column({ type: 'varchar', nullable: true }) last_step: string | null;
  /** Comma-separated cause ids (ids cannot contain commas). */
  @Column({ type: 'text', nullable: true }) fail_causes: string | null;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
