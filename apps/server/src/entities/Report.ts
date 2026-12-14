import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * Report — one run of a ReportTopic and, when it succeeds, the report itself (docs/reports.md).
 *
 * The row is created as `running` before the agent is started, so a run that
 * never reports back is visible and is closed as `failed` by the timeout sweep.
 * The writer agent stores the Markdown body through the `submit_report` MCP tool
 * (or `fail_report` with a reason). Nothing is written to files.
 *
 * `agent_label` / `agent_runtime` / `model` are a snapshot of who wrote it, so
 * changing the topic's agent later does not rewrite history.
 */
@Entity('reports')
@Index(['topic_id', 'created_at'])
@Index(['status', 'started_at'])
export class Report {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar' })
  topic_id: string;

  /** The topic's owning Account (the run executes there). */
  @Column({ type: 'varchar' })
  account_id: string;

  /** running | succeeded | failed | cancelled */
  @Column({ type: 'varchar', default: 'running' })
  status: string;

  /** schedule | manual */
  @Column({ type: 'varchar', default: 'schedule' })
  trigger_type: string;

  /** User id for a manual run, 'system' for the scheduler. */
  @Column({ type: 'varchar', default: 'system' })
  triggered_by: string;

  @Column({ type: 'varchar', default: '' })
  title: string;

  /** A few sentences the agent gives with the report — lists and the next run's context use it. */
  @Column({ type: 'text', default: '' })
  summary: string;

  /** The report, Markdown. Empty until the agent submits it. */
  @Column({ type: 'text', default: '' })
  body: string;

  /** Why the run failed (dispatch error, the agent's reason, timeout). */
  @Column({ type: 'text', nullable: true, default: null })
  error: string | null;

  @Column({ type: 'varchar', default: '' })
  agent_label: string;

  @Column({ type: 'simple-json', nullable: true, default: null })
  agent_runtime: Record<string, any> | null;

  /** Runtime identity key of the agent that was asked to write it. */
  @Column({ type: 'varchar', default: '' })
  agent_id: string;

  /** The model the agent reports, else the one configured on the topic's agent. */
  @Column({ type: 'varchar', default: '' })
  model: string;

  /** Effective timeout at dispatch. Null only for pre-migration runs. */
  @Column({ type: 'integer', nullable: true, default: null })
  run_timeout_ms: number | null;

  /** Manager process which received this run. A new instance on this host cannot resume its turn. */
  @Column({ type: 'varchar', nullable: true })
  manager_instance_id: string | null;

  /** User or runtime identity. finished_at is also the time of cancellation. */
  @Column({ type: 'varchar', nullable: true })
  cancelled_by: string | null;

  /** Chat room the run was dispatched into (debugging; not shown to shared users). */
  @Column({ type: 'varchar', nullable: true, default: null })
  room_id: string | null;

  @Column({ type: Date, nullable: true, default: null })
  started_at: Date | null;

  @Column({ type: Date, nullable: true, default: null })
  finished_at: Date | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
