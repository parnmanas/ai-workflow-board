import { Column, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** The password a user set for their locked memos (docs/memos.md). */
@Entity('memo_locks')
@Index('uq_memo_lock_user', ['user_id'], { unique: true })
export class MemoLock {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) user_id: string;
  @Column({ type: 'varchar' }) password_hash: string;
  /** Wrong tries in a row; they outlive a restart. */
  @Column({ type: 'integer', default: 0 }) failures: number;
  /** No try before this time (ISO). */
  @Column({ type: 'varchar', nullable: true }) retry_at: string | null;
  @UpdateDateColumn() updated_at: Date;
}
