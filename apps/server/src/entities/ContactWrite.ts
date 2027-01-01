import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * `sending`: on its way to Google, the answer is not here yet. `undo`: the owner wants it back, and Google is asked with the next
 * run. `refused`: Google did not take it.
 */
export type ContactWriteState = 'sending' | 'done' | 'undo' | 'undone' | 'refused';

/**
 * One change that AWB made at Google (docs/contacts.md), with what was there before. Kept for thirty days, to take it back, also
 * when the person is deleted here for good in the meantime.
 */
@Entity('contact_writes')
@Index('ix_contact_write_connection', ['connection_id', 'state', 'created_at'])
export class ContactWrite {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) connection_id: string;
  @Column({ type: 'varchar' }) contact_id: string;
  /** Google's id of the person; empty until somebody new has one. */
  @Column({ type: 'varchar', default: '' }) external_id: string;
  /** `new`: somebody who was not at Google. AWB deletes nobody there, so this is not taken back. */
  @Column({ type: 'varchar' }) kind: 'change' | 'new';
  @Column({ type: 'varchar' }) state: ContactWriteState;
  /** JSON (WriteStep[]): what was different afterwards. */
  @Column({ type: 'text', default: '[]' }) steps: string;
  /** JSON: the fields at Google as they were, in Google's own words. */
  @Column({ type: 'text', default: '{}' }) before: string;
  /** What AWB said of them then (google/google-words.ts), to see whether the owner has changed it while this was on its way. */
  @Column({ type: 'varchar', default: '' }) mark: string;
  @CreateDateColumn() created_at: Date;
}
