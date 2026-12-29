import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

// Every use of a personal vault login: an agent receiving a login or a one-time
// code, a refused request, and the owner's own reveal/edit/access changes.
// Values, names and addresses never land here — the login row keeps those
// encrypted, and the owner's view resolves labels from it.
//
// An `issue` row also carries the hash of the short-lived grant token that the
// same login program presents to ask for one-time codes (`otp` rows share its
// request_id).
@Entity('personal_vault_access_logs')
@Index(['account_id', 'created_at'])
@Index(['account_id', 'login_id', 'created_at'])
@Index(['token_hash'])
export class PersonalVaultAccessLog {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('varchar') account_id: string;
  @Column({ type: 'varchar', nullable: true }) login_id: string | null;
  /** agent | owner | system */
  @Column('varchar') actor: string;
  /** issue | otp | sudo | denied | reveal | create | edit | access | remove | … */
  @Column('varchar') action: string;
  /** What was handed out or changed, e.g. "username,password" or "otp". */
  @Column({ type: 'varchar', default: '' }) fields: string;
  @Column({ type: 'varchar', nullable: true }) user_id: string | null;
  @Column({ type: 'varchar', nullable: true }) host_id: string | null;
  @Column({ type: 'varchar', nullable: true }) key_id: string | null;
  @Column({ type: 'varchar', nullable: true }) session_id: string | null;
  @Column({ type: 'varchar', nullable: true }) cli: string | null;
  @Column({ type: 'varchar', nullable: true }) command: string | null;
  /** The agent's stated purpose, or why a request was refused. */
  @Column({ type: 'varchar', nullable: true }) detail: string | null;
  @Column({ type: 'varchar', nullable: true }) request_id: string | null;
  @Column({ type: 'varchar', nullable: true }) token_hash: string | null;
  @Column({ type: Date, nullable: true, default: null }) token_expires_at: Date | null;
  @CreateDateColumn() created_at: Date;
}
