import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** `contact`: marked as done on a day that was set for getting in touch. */
export type ContactLogKind = 'meet' | 'call' | 'text' | 'mail' | 'other' | 'contact';

/**
 * A meeting or call somebody wrote down (docs/contacts.md). `contact_id` is the person it was written for and never changes: who
 * is joined into another one brings theirs along, and takes them back when the two are told apart again.
 */
@Entity('contact_logs')
@Index('ix_contact_log_contact', ['account_id', 'contact_id', 'day'])
export class ContactLog {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) contact_id: string;
  @Column({ type: 'varchar' }) kind: ContactLogKind;
  /** `2027-01-02`, as the owner's calendar showed it. */
  @Column({ type: 'varchar' }) day: string;
  @Column({ type: 'text', default: '' }) note: string;
  /** The days of the person before and after it, when it was the reason that one of them is done: to take that back. */
  @Column({ type: 'text', default: '' }) undo: string;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
