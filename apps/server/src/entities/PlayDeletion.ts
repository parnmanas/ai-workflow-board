import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** A 45-day guard against an offline queue recreating erased details. Never store the id or secret here. */
@Entity('play_deletions')
@Index('uq_play_deletion', ['app_id', 'install_hash'], { unique: true })
@Index('ix_play_deletion_age', ['app_id', 'deleted_at'])
export class PlayDeletion {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) app_id: string;
  @Column({ type: 'varchar' }) install_hash: string;
  @Column({ type: 'varchar' }) deleted_at: string;
}
