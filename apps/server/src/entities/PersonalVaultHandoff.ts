import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

// A login program asks its owner to finish a sign-in by hand: a provider such as
// Google wants a new password check, a device prompt or a CAPTCHA that the agent
// must not answer itself. The program waits; the owner finishes the sign-in on
// the Runtime Host (the program opens its browser profile there) and marks the
// request done or cancels it in the password manager. Each step is also written
// to personal_vault_access_logs.
@Entity('personal_vault_handoffs')
@Index(['account_id', 'status', 'created_at'])
@Index(['login_id', 'host_id', 'status'])
export class PersonalVaultHandoff {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('varchar') account_id: string;
  /** The login's owner, who receives the notification. */
  @Column('varchar') user_id: string;
  @Column('varchar') login_id: string;
  @Column('varchar') host_id: string;
  @Column('varchar') key_id: string;
  /** The with-logins issue this program received. */
  @Column({ type: 'varchar', nullable: true }) request_id: string | null;
  @Column({ type: 'varchar', nullable: true }) session_id: string | null;
  @Column({ type: 'varchar', nullable: true }) cli: string | null;
  @Column({ type: 'varchar', nullable: true }) command: string | null;
  /** Where the program opens the browser for the owner. */
  @Column({ type: 'varchar', nullable: true }) url: string | null;
  /** What the program says it needs, shown to the owner. */
  @Column({ type: 'varchar', nullable: true }) message: string | null;
  /** pending | done | cancelled | expired */
  @Column({ type: 'varchar', default: 'pending' }) status: string;
  @Column({ type: Date }) expires_at: Date;
  @Column({ type: Date, nullable: true, default: null }) resolved_at: Date | null;
  @CreateDateColumn() created_at: Date;
}
