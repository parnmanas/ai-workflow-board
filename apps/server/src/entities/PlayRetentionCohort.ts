import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** Anonymous cells for one local day. Rebuilt together, with no session or install identifiers. */
@Entity('play_retention_cohorts')
@Index('uq_play_retention_cohorts', ['app_id', 'local_day'], { unique: true })
export class PlayRetentionCohort {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) app_id: string;
  @Column({ type: 'varchar' }) local_day: string;
  @Column({ type: 'varchar' }) computed_at: string;
  @Column({ type: 'simple-json' }) cells: Record<string, unknown>[];
}
