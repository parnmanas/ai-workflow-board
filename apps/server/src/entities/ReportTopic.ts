import { AfterLoad, BeforeInsert, BeforeUpdate, Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { parseRuntimeSpec, runtimeIdentityKey } from '../common/runtime-spec';

/**
 * ReportTopic — a person's recurring report (docs/reports.md).
 *
 * "Every Monday 09:00 (Asia/Seoul), have Rolf/claude write the weekly AI news
 * summary." The topic is owned by an Account (the creator's personal account —
 * its host runs the agent, its credentials are used) and by the user who made
 * it (`owner_user_id`). Other users see it only through ReportTopicShare rows.
 *
 * Cadence: `cron` is read as wall-clock time in `timezone` (report-schedule.ts),
 * not UTC like AutomationSchedule. `schedule_kind` remembers which form wrote it
 * (daily / weekly / monthly / cron) so the editor can show the same form back.
 *
 * Every run is a Report row (status running → succeeded / failed); the topic
 * keeps only the scheduler cursor and the latest outcome for lists and menus.
 * Id references are varchar (uuid-typed non-PK columns break pre-sync on
 * PostgreSQL once the table has rows).
 */
@Entity('report_topics')
@Index(['account_id'])
@Index(['enabled', 'next_run_at'])
export class ReportTopic {
  @AfterLoad()
  @BeforeInsert()
  @BeforeUpdate()
  refreshAgentIdentity(): void {
    const spec = parseRuntimeSpec(this.agent_runtime);
    this.agent_id = spec ? runtimeIdentityKey(spec) : '';
  }

  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Owning Account — the agent runs on its Runtime Host, with its credentials. */
  @Column({ type: 'varchar' })
  account_id: string;

  /** The login user who owns the topic: only they may delete it or change its sharing. */
  @Column({ type: 'varchar' })
  owner_user_id: string;

  @Column({ type: 'varchar' })
  name: string;

  /** What to research and how to write it — the core of every run's prompt. */
  @Column({ type: 'text', default: '' })
  instructions: string;

  @Column({ type: 'varchar', default: 'daily' })
  schedule_kind: string;

  /** 5-field cron in `timezone` wall-clock time. */
  @Column({ type: 'varchar' })
  cron: string;

  @Column({ type: 'varchar', default: 'Asia/Seoul' })
  timezone: string;

  /** The writer agent (RuntimeSpec on one of the owning account's Runtime Hosts). */
  @Column({ type: 'simple-json', nullable: true, default: null })
  agent_runtime: Record<string, any> | null;

  /** Computed runtime identity key of `agent_runtime` — not stored. */
  agent_id: string = '';

  /** Null inherits REPORT_RUN_TIMEOUT_MS at run start. */
  @Column({ type: 'integer', nullable: true, default: null })
  run_timeout_minutes: number | null;

  /** false = paused: the scheduler skips it ("run now" still works). */
  @Column({ type: 'boolean', default: true })
  enabled: boolean;

  @Column({ type: Date, nullable: true, default: null })
  next_run_at: Date | null;

  @Column({ type: Date, nullable: true, default: null })
  last_run_at: Date | null;

  @Column({ type: 'varchar', nullable: true, default: null })
  last_report_id: string | null;

  /** running | succeeded | failed | cancelled — the latest run, for menus and lists. */
  @Column({ type: 'varchar', nullable: true, default: null })
  last_status: string | null;

  @Column({ type: 'varchar', default: '' })
  created_by: string;

  @Column({ type: 'varchar', default: '' })
  updated_by: string;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
