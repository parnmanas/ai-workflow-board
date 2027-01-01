import { Entity, PrimaryColumn, Column, CreateDateColumn, UpdateDateColumn } from 'typeorm';

/**
 * 자동 개선 · 자동 QA 의 계정별 설정(docs/auto-runs.md) — 전체 멈춤, 최소 기간의 기본값, 남겨 둘 디스크, 한 호스트에서 동시에 돌 수,
 * 하루 보고 시각.
 * 행이 없으면 기본값이다(`common/auto-run-options.ts`).
 */
@Entity('auto_run_settings')
export class AutoRunSetting {
  @PrimaryColumn({ type: 'varchar' })
  account_id: string;

  /** 전체 멈춤 — 새 실행을 시작하지 않는다. */
  @Column({ type: 'boolean', default: false })
  paused: boolean;

  @Column({ type: Date, nullable: true, default: null })
  paused_at: Date | null;

  /** 프로젝트가 따로 정하지 않았을 때의 최소 기간. */
  @Column({ type: 'int', default: 72 })
  min_interval_hours: number;

  /** 호스트의 빈 디스크가 이보다 적으면 시작하지 않는다. */
  @Column({ type: 'int', default: 30 })
  min_free_gb: number;

  /** 한 호스트에서 동시에 도는 자동 실행 수. 에이전트가 몇이든 함께 센다. null = 제한 없음. */
  @Column({ type: 'int', nullable: true, default: null })
  max_per_host: number | null;

  /** 하루 보고를 보내는 시각(0–23, `digest_timezone`). */
  @Column({ type: 'int', default: 9 })
  digest_hour: number;

  @Column({ type: 'varchar', default: 'Asia/Seoul' })
  digest_timezone: string;

  @Column({ type: Date, nullable: true, default: null })
  last_digest_at: Date | null;

  /** 마지막 하루 보고에 실은 막힌 프로젝트(`프로젝트 id:까닭` 을 줄마다) — 같은 것만 남아 있으면 다시 알리지 않는다. */
  @Column({ type: 'text', default: '' })
  digest_blocked: string;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
