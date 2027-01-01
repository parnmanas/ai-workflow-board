import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type ContactSource = 'google' | 'phone' | 'card' | 'remember' | 'file' | 'manual';

/**
 * What one source says about one person (docs/contacts.md), as it arrived. Importing again replaces `data`, never the person.
 * A `dropped` record has no data: the owner deleted the person for good, and the source must not bring them back.
 */
@Entity('contact_records')
@Index('uq_contact_record_source', ['account_id', 'connection_id', 'external_id'], { unique: true })
@Index('ix_contact_record_contact', ['contact_id'])
export class ContactRecord {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  /** A ContactConnection, or `file:phone`, `file:remember`, `file:file`, `card`, `manual`. */
  @Column({ type: 'varchar' }) connection_id: string;
  /** The source's own id of the person; for a file without ids, a digest of what it says. */
  @Column({ type: 'varchar' }) external_id: string;
  @Column({ type: 'varchar' }) source: ContactSource;
  /** The person it belongs to now, and the one it had before people were joined. */
  @Column({ type: 'varchar', default: '' }) contact_id: string;
  @Column({ type: 'varchar', default: '' }) home_id: string;
  /** JSON (PersonData). */
  @Column({ type: 'text', default: '{}' }) data: string;
  @Column({ type: 'varchar', default: '' }) hash: string;
  @Column({ type: 'varchar', nullable: true }) photo_id: string | null;
  /** Which picture of the source `photo_id` is; another one is fetched when the source names another. */
  @Column({ type: 'varchar', default: '' }) photo_src: string;
  /** Both sides of the business card this entry was read from. They are never shown as the picture of the person. */
  @Column({ type: 'varchar', nullable: true }) front_id: string | null;
  @Column({ type: 'varchar', nullable: true }) back_id: string | null;
  /** When AWB last wrote into this entry at Google: what Google says from before that is old. */
  @Column({ type: 'varchar', default: '' }) written_at: string;
  /**
   * What AWB said then (google/google-words.ts). Nothing is written twice, whatever Google or another program makes of it.
   * `shown`: the owner has seen what will be written, and it is not there yet.
   */
  @Column({ type: 'varchar', default: '' }) written_mark: string;
  /** JSON (WrittenFor by the key of a value): what AWB has put into this entry at Google. Of people who are one it can be about another one. */
  @Column({ type: 'text', default: '{}' }) written_for: string;
  /** Since when the source no longer has this person. */
  @Column({ type: 'varchar', nullable: true }) missing_at: string | null;
  @Column({ type: 'boolean', default: false }) dropped: boolean;
  /** An entry of AWB's that holds what a source said before it lost this person. The owner kept them, but has not written it. */
  @Column({ type: 'boolean', default: false }) kept: boolean;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
