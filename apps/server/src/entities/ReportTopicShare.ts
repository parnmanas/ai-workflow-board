import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * ReportTopicShare — one user's access to someone else's report topic (docs/reports.md "공유와 권한").
 *
 * `permission`:
 *   - `view` — read the topic's settings and its reports;
 *   - `edit` — also change the settings (not the agent) and run it now.
 * Deleting the topic and managing shares stay with the owner. A share is an
 * explicit, per-topic grant by the owner; it never opens the owner's Account
 * (hosts, sessions, tickets) to the shared user.
 *
 * `account_id` is the topic's owning Account, stamped for ownership audits and
 * instance migration like every other work row.
 */
@Entity('report_topic_shares')
@Index(['topic_id', 'user_id'], { unique: true })
@Index(['user_id'])
export class ReportTopicShare {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar' })
  topic_id: string;

  @Column({ type: 'varchar' })
  account_id: string;

  @Column({ type: 'varchar' })
  user_id: string;

  /** view | edit */
  @Column({ type: 'varchar', default: 'view' })
  permission: string;

  @Column({ type: 'varchar', default: '' })
  created_by: string;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
