import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * 플레이 분석 수집 키(docs/play-analytics.md "키"). 값은 저장하지 않는다 — sha256 과 앞부분만 둔다.
 * client 키(`pa_c_`)는 배포 파일에 들어가는 쓰기 전용 키라 비밀이 아니고, server 키(`pa_s_`)는 게임 서버만 가진다.
 */
@Entity('play_ingest_keys')
@Index('uq_play_ingest_key_hash', ['key_hash'], { unique: true })
@Index('ix_play_ingest_key_app', ['app_id'])
export class PlayIngestKey {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) app_id: string;
  @Column({ type: 'varchar' }) kind: 'client' | 'server';
  /** 이 키로 받는 채널. dev 키가 새도 배포 데이터를 더럽히지 못한다. */
  @Column({ type: 'simple-json' }) channels: string[];
  @Column({ type: 'varchar' }) key_hash: string;
  @Column({ type: 'varchar', default: '' }) prefix: string;
  @Column({ type: 'varchar', default: '' }) label: string;
  @Column({ type: 'varchar', nullable: true }) revoked_at: string | null;
  @Column({ type: 'varchar', nullable: true }) last_used_at: string | null;
  @CreateDateColumn() created_at: Date;
}
