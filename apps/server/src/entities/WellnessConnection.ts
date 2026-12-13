import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * Health(docs/wellness.md) — 외부 건강·운동 앱 하나와의 연결. 공급자 키 · 토큰 · 수집 위치는
 * `encrypted_data` 에만 있고, 기기 · 자동화 수신 토큰은 해시만 저장한다.
 */
@Entity('wellness_connections')
@Index('ix_wellness_connection_account', ['account_id', 'provider'])
@Index('ix_wellness_connection_due', ['auto_sync', 'next_sync_at'])
@Index('uq_wellness_connection_ingest_token', ['ingest_token_hash'], { unique: true })
export class WellnessConnection {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  /** 데이터가 들어오는 경로: garmin · health_connect · apple_health · file (wellness.catalog.ts). */
  @Column({ type: 'varchar' }) provider: string;
  /** 사람이 구분하는 이름: 서비스 계정 이름 또는 기기 이름. */
  @Column({ type: 'varchar', default: '' }) label: string;
  /** 연결된 서비스 계정 이름 또는 기기 설치 id. 같은 기기를 다시 연결하면 같은 행을 쓴다. */
  @Column({ type: 'varchar', default: '' }) external_account: string;
  @Column({ type: 'text' }) encrypted_data: string;
  @Column({ type: 'varchar', nullable: true }) ingest_token_hash: string | null;
  @Column({ type: 'varchar', default: 'pending' }) status: 'pending' | 'connected' | 'error' | 'disconnected';
  @Column({ type: 'boolean', default: true }) auto_sync: boolean;
  @Column({ type: 'integer', default: 60 }) interval_minutes: number;
  /** 에이전트(MCP 읽기 도구)에게 이 연결의 기록을 보여 줄지. 소유자만 바꾼다. */
  @Column({ type: 'boolean', default: true }) agent_access: boolean;
  @Column({ type: 'varchar', nullable: true }) next_sync_at: string | null;
  @Column({ type: 'varchar', nullable: true }) synced_at: string | null;
  /** 사람이 고칠 수 있는 고정 문구의 코드. 공급자 응답 원문이나 수치는 넣지 않는다. */
  @Column({ type: 'varchar', default: '' }) last_error: string;
  @Column({ type: 'integer', default: 0 }) failures: number;
  /** 마지막 수집에서 받은 건수 — 수치 자체가 아니라 개수만. */
  @Column({ type: 'simple-json', nullable: true }) last_result: { workouts: number; sleep: number; metrics: number; skipped: number } | null;
  @Column({ type: 'varchar', default: '' }) lease_token: string;
  @Column({ type: 'varchar', default: '' }) lease_until: string;
  @Column({ type: 'integer', default: 0 }) revision: number;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
