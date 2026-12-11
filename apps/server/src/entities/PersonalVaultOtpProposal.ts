import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

// An agent proposes a one-time code (TOTP) setup key for a login its Runtime Host
// may use, e.g. from an authenticator QR picture the owner gave it. Only the owner
// edits a login, so nothing changes until the owner approves the proposal on the
// password manager screen, where it is shown with the confirmation code the agent
// printed and the code the proposed key produces right now. A proposal is used
// once and expires after a few minutes. Each step is also written to
// personal_vault_access_logs, without the key.
@Entity('personal_vault_otp_proposals')
@Index(['account_id', 'status', 'created_at'])
@Index(['login_id', 'host_id', 'status'])
export class PersonalVaultOtpProposal {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('varchar') account_id: string;
  /** The login's owner, who is notified and decides. */
  @Column('varchar') user_id: string;
  @Column('varchar') login_id: string;
  @Column('varchar') host_id: string;
  @Column('varchar') key_id: string;
  @Column({ type: 'varchar', nullable: true }) session_id: string | null;
  @Column({ type: 'varchar', nullable: true }) cli: string | null;
  /**
   * Encrypted like a login: the proposed key and its settings, the issuer and
   * account it was labelled with, and the confirmation code. Emptied as soon as
   * the proposal is approved, declined, withdrawn or expired.
   */
  @Column('text') encrypted_data: string;
  /** pending | approved | declined | cancelled | expired */
  @Column({ type: 'varchar', default: 'pending' }) status: string;
  @Column({ type: Date }) expires_at: Date;
  @Column({ type: Date, nullable: true, default: null }) resolved_at: Date | null;
  @CreateDateColumn() created_at: Date;
}
