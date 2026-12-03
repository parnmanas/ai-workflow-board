import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type TypingField = 'username' | 'password' | 'username_password';
export type TypingStatus = 'pending' | 'sealed' | 'delivered' | 'completed' | 'rejected';

/**
 * A Runtime Host asks its owner to type one vault login into the window that has focus
 * on that host. The owner picks the login and approves in the vault page. Only the
 * ciphertext sealed for the host's one-use key passes through this row, and it is
 * cleared as soon as the host collects it.
 */
@Entity('site_typing_requests')
@Index(['account_id', 'status'])
export class SiteTypingRequest {
  @PrimaryColumn('varchar') id: string;
  @Column('varchar') account_id: string;
  @Column('varchar') user_id: string;
  @Column('varchar') generation: string;
  @Column('varchar') process_id: string;
  @Column('varchar') host_id: string;
  @Column('text') host_key: string;
  @Column('varchar') window_title: string;
  @Column('varchar') note: string;
  @Column('varchar') status: TypingStatus;
  @Column({ type: 'varchar', nullable: true }) field: TypingField | null;
  @Column({ type: 'text', nullable: true, select: false }) sealed: string | null;
  @Column({ type: 'varchar', nullable: true }) outcome: 'success' | 'failed' | null;
  @Column({ type: Date }) created_at: Date;
  @Column({ type: Date }) expires_at: Date;
}
