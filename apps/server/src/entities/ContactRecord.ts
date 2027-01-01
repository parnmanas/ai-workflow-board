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
  /** Since when the source no longer has this person. */
  @Column({ type: 'varchar', nullable: true }) missing_at: string | null;
  @Column({ type: 'boolean', default: false }) dropped: boolean;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
