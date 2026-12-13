import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** Health(docs/wellness.md) — 외부 앱이 기록한 운동 한 건. 연결 + 원본 id 로 한 번만 저장한다. */
@Entity('wellness_workouts')
@Index('uq_wellness_workout_source', ['connection_id', 'external_id'], { unique: true })
@Index('ix_wellness_workout_account_start', ['account_id', 'start_at'])
@Index('ix_wellness_workout_account_date', ['account_id', 'local_date'])
export class WellnessWorkout {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) connection_id: string;
  /** 들어온 경로(strava · health_connect …). */
  @Column({ type: 'varchar' }) provider: string;
  /** 실제로 기록한 앱(garmin_connect · samsung_health …). 경로와 같을 수 있다. */
  @Column({ type: 'varchar', default: '' }) source_app: string;
  @Column({ type: 'varchar' }) external_id: string;
  @Column({ type: 'varchar' }) activity_type: string;
  @Column({ type: 'varchar', default: '' }) raw_type: string;
  @Column({ type: 'varchar', default: '' }) title: string;
  /** UTC ISO 8601. 날짜 묶음은 기록 당시 현지 날짜(local_date)로 한다. */
  @Column({ type: 'varchar' }) start_at: string;
  @Column({ type: 'varchar' }) end_at: string;
  @Column({ type: 'varchar' }) local_date: string;
  @Column({ type: 'integer', nullable: true }) utc_offset_minutes: number | null;
  @Column({ type: 'integer', default: 0 }) duration_seconds: number;
  @Column({ type: 'integer', nullable: true }) moving_seconds: number | null;
  @Column({ type: 'float', nullable: true }) distance_m: number | null;
  @Column({ type: 'float', nullable: true }) calories_kcal: number | null;
  @Column({ type: 'float', nullable: true }) avg_hr: number | null;
  @Column({ type: 'float', nullable: true }) max_hr: number | null;
  @Column({ type: 'float', nullable: true }) elevation_gain_m: number | null;
  @Column({ type: 'float', nullable: true }) avg_speed_mps: number | null;
  @Column({ type: 'float', nullable: true }) avg_cadence: number | null;
  @Column({ type: 'float', nullable: true }) avg_power_w: number | null;
  @Column({ type: 'integer', nullable: true }) steps: number | null;
  @Column({ type: 'varchar', default: '' }) device: string;
  /** 원본 앱에서 여는 주소(허용된 공급자 호스트만). */
  @Column({ type: 'varchar', default: '' }) source_url: string;
  /** 경로 윤곽 — 줄인 encoded polyline(정밀도 5). 지도 타일 없이 선으로만 그린다. */
  @Column({ type: 'text', default: '' }) route: string;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
