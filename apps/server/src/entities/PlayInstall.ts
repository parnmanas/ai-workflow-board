import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { PLAY_BIGINT } from './PlayApp';

/**
 * 플레이 분석 설치(docs/play-analytics.md). 게임이 처음 실행될 때 만든 무작위 번호 하나다 — 사람도 기기도 아니다.
 * 이름 · 계정 · 기기 고유값 · IP 는 없다. `secret_hash` 는 그 설치만 아는 삭제용 비밀값의 해시다.
 */
@Entity('play_installs')
@Index('uq_play_install', ['app_id', 'install_id'], { unique: true })
@Index('ix_play_install_first_day', ['app_id', 'first_local_day'])
@Index('ix_play_install_last_seen', ['app_id', 'last_seen_at'])
export class PlayInstall {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) app_id: string;
  @Column({ type: 'varchar' }) install_id: string;
  @Column({ type: 'varchar', default: '' }) secret_hash: string;
  @Column({ type: 'varchar', default: '' }) first_seen_at: string;
  /** The session the first-day values came from, so a later correction of that session can be followed. */
  @Column({ type: 'varchar', length: 36, default: '' }) first_session_id: string;
  @Column({ type: 'varchar', default: '' }) first_local_day: string;
  @Column({ type: 'varchar', default: '' }) first_version: string;
  @Column({ type: 'varchar', default: '' }) first_channel: string;
  @Column({ type: 'varchar', default: '' }) last_seen_at: string;
  @Column({ type: 'varchar', default: '' }) os: string;
  @Column({ type: 'varchar', default: '' }) arch: string;
  @Column({ type: 'varchar', default: '' }) device: string;
  @Column({ type: 'varchar', default: '' }) gpu_vendor: string;
  /** 두 글자 국가 코드. 전송 경로가 붙여 준 값만 쓰고 IP 는 저장하지 않는다. */
  @Column({ type: 'varchar', default: '' }) country: string;
  @Column({ type: 'varchar', default: '' }) actor_kind: string;
  @Column({ type: 'boolean', default: false }) internal: boolean;
  /** An explicit owner decision applies to past and future sessions. null follows each session's SDK flag. */
  @Column({ type: 'boolean', nullable: true }) internal_override: boolean | null;
  @Column({ type: 'integer', default: 0 }) sessions: number;
  @Column({ type: 'bigint', default: 0, transformer: PLAY_BIGINT }) active_ms_total: number;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
