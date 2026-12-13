import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * Health(docs/wellness.md) — 하루 합계(grain=day: 걸음·거리·칼로리·안정시 심박 …)와 측정 한 건
 * (grain=point: 체중·체지방·혈압 …). 단위는 지표마다 하나로 고정한다(wellness.types.ts).
 * 초 단위 심박 원본은 저장하지 않는다 — 하루 요약만 둔다.
 */
@Entity('wellness_metrics')
@Index('uq_wellness_metric_source', ['connection_id', 'external_id'], { unique: true })
@Index('ix_wellness_metric_account_metric_date', ['account_id', 'metric', 'local_date'])
export class WellnessMetric {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) connection_id: string;
  @Column({ type: 'varchar' }) provider: string;
  @Column({ type: 'varchar', default: '' }) source_app: string;
  @Column({ type: 'varchar' }) external_id: string;
  @Column({ type: 'varchar' }) metric: string;
  @Column({ type: 'varchar', default: 'day' }) grain: 'day' | 'point';
  @Column({ type: 'varchar' }) local_date: string;
  /** 측정 시각(UTC ISO). 하루 합계는 null. */
  @Column({ type: 'varchar', nullable: true }) at: string | null;
  @Column({ type: 'float' }) value: number;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
