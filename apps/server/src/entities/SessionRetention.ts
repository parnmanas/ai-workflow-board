import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/** One policy per account or host, plus individually addressable session pins.
 * Empty manager_id is the account default. Never contains transcripts or paths. */
@Entity('session_retention')
@Index(['account_id', 'manager_id'])
export class SessionRetention {
  @PrimaryColumn({ type: 'varchar' }) id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar', default: '' }) manager_id: string;
  @Column({ type: 'varchar', default: '' }) cli: string;
  @Column({ type: 'varchar', default: '' }) session_id: string;
  @Column({ type: 'simple-json', nullable: true }) policy: { enabled: boolean; days: number; trash_days: number } | null;
  @Column({ type: 'simple-json', nullable: true }) first_preview: { at: string; count: number; size_bytes: number; skipped: Record<string, number> } | null;
}
