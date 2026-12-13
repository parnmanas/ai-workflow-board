import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** Health(docs/wellness.md) — 외부 앱이 기록한 수면 한 구간. local_date 는 깬 날의 현지 날짜다. */
@Entity('wellness_sleep')
@Index('uq_wellness_sleep_source', ['connection_id', 'external_id'], { unique: true })
@Index('ix_wellness_sleep_account_date', ['account_id', 'local_date'])
export class WellnessSleep {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) connection_id: string;
  @Column({ type: 'varchar' }) provider: string;
  @Column({ type: 'varchar', default: '' }) source_app: string;
  @Column({ type: 'varchar' }) external_id: string;
  @Column({ type: 'varchar' }) start_at: string;
  @Column({ type: 'varchar' }) end_at: string;
  @Column({ type: 'varchar' }) local_date: string;
  @Column({ type: 'integer', nullable: true }) utc_offset_minutes: number | null;
  /** 잠자리에 있던 전체 시간. */
  @Column({ type: 'integer', default: 0 }) duration_seconds: number;
  @Column({ type: 'integer', nullable: true }) asleep_seconds: number | null;
  @Column({ type: 'integer', nullable: true }) awake_seconds: number | null;
  @Column({ type: 'integer', nullable: true }) light_seconds: number | null;
  @Column({ type: 'integer', nullable: true }) deep_seconds: number | null;
  @Column({ type: 'integer', nullable: true }) rem_seconds: number | null;
  @Column({ type: 'float', nullable: true }) score: number | null;
  @Column({ type: 'float', nullable: true }) avg_hr: number | null;
  @Column({ type: 'float', nullable: true }) avg_hrv: number | null;
  @Column({ type: 'boolean', default: false }) is_nap: boolean;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
