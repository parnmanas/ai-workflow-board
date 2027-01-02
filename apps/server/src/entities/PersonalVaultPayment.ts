import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { MINOR_AMOUNT_TRANSFORMER } from '../common/marketing/money';

// An agent asks its owner to approve one payment with a saved card or bank
// account, or one use of a login the owner marked "approve each use". The values
// of that item leave the server once, for the program of an approved request,
// and the agent then says what came of it. Only the owner's signed-in session
// approves. Nothing here holds a card number or a password: the amount, the
// merchant and the purpose are what the agent stated. Each step is also written
// to personal_vault_access_logs, without the amount or the merchant.
@Entity('personal_vault_payments')
@Index(['account_id', 'status', 'created_at'])
@Index(['account_id', 'created_at'])
@Index(['login_id', 'host_id', 'status'])
export class PersonalVaultPayment {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('varchar') account_id: string;
  /** The owner of the card, account or login, who is notified and decides. */
  @Column('varchar') user_id: string;
  /** The saved card, bank account or login the payment uses. */
  @Column('varchar') login_id: string;
  @Column('varchar') host_id: string;
  @Column('varchar') key_id: string;
  @Column({ type: 'varchar', nullable: true }) session_id: string | null;
  @Column({ type: 'varchar', nullable: true }) cli: string | null;
  /** What the agent says it will pay, in the currency's smallest unit; 0 when nothing is charged now. */
  @Column({ type: 'bigint', transformer: MINOR_AMOUNT_TRANSFORMER }) amount_minor: number;
  @Column('varchar') currency: string;
  @Column('varchar') merchant: string;
  @Column({ type: 'varchar', nullable: true }) purpose: string | null;
  /** The checkout page, when the agent named one. */
  @Column({ type: 'varchar', nullable: true }) url: string | null;
  /** pending | approved | declined | cancelled | expired | issued | paid | failed | unknown */
  @Column({ type: 'varchar', default: 'pending' }) status: string;
  /** When the current state runs out: the owner's answer, the use of an approval, or the agent's result. */
  @Column({ type: Date }) expires_at: Date;
  /** Approved, declined, cancelled or expired, before any value left. */
  @Column({ type: Date, nullable: true, default: null }) resolved_at: Date | null;
  /** When the values went to the program, and the with-logins request that took them. */
  @Column({ type: Date, nullable: true, default: null }) issued_at: Date | null;
  @Column({ type: 'varchar', nullable: true }) issue_request_id: string | null;
  /** When the outcome was last recorded, and by whom: agent | owner | system. */
  @Column({ type: Date, nullable: true, default: null }) settled_at: Date | null;
  @Column({ type: 'varchar', nullable: true }) settled_by: string | null;
  /** What the agent says was charged, when it reported an amount. */
  @Column({ type: 'bigint', nullable: true, transformer: MINOR_AMOUNT_TRANSFORMER }) paid_minor: number | null;
  /** The merchant's order or receipt number, and a note. */
  @Column({ type: 'varchar', nullable: true }) reference: string | null;
  @Column({ type: 'varchar', nullable: true }) note: string | null;
  @CreateDateColumn() created_at: Date;
}
