import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * A Google account or a phone that people come from (docs/contacts.md). Provider tokens and the place in the sync are only in
 * `encrypted_data`; of a phone's ingest token only the digest is stored.
 */
@Entity('contact_connections')
@Index('ix_contact_connection_account', ['account_id', 'provider'])
@Index('ix_contact_connection_due', ['auto_sync', 'next_sync_at'])
@Index('uq_contact_connection_ingest_token', ['ingest_token_hash'], { unique: true })
export class ContactConnection {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) provider: 'google' | 'phone';
  /** Shown to the owner: the Google account's mail address, or the phone's name. */
  @Column({ type: 'varchar', default: '' }) label: string;
  /** Google's id of the account, or the id of the app on the phone: connecting the same one again keeps its people. */
  @Column({ type: 'varchar', default: '' }) external_account: string;
  @Column({ type: 'text', default: '' }) encrypted_data: string;
  @Column({ type: 'varchar', nullable: true }) ingest_token_hash: string | null;
  @Column({ type: 'varchar', default: 'pending' }) status: 'pending' | 'connected' | 'error' | 'disconnected';
  @Column({ type: 'boolean', default: false }) auto_sync: boolean;
  @Column({ type: 'varchar', nullable: true }) next_sync_at: string | null;
  @Column({ type: 'varchar', nullable: true }) synced_at: string | null;
  /** A fixed code the screen has words for; never the provider's own text. */
  @Column({ type: 'varchar', default: '' }) last_error: string;
  @Column({ type: 'integer', default: 0 }) failures: number;
  /** Counts of the last import. */
  @Column({ type: 'simple-json', nullable: true }) last_result: Record<string, number> | null;

  // ── What AWB writes at Google (google/contact-google-writer.service.ts) ──
  /** `review`: the owner allowed it at Google and has not said yes to the list of changes yet. Only `on` writes. */
  @Column({ type: 'varchar', default: '' }) write_mode: '' | 'review' | 'on';
  /** There is something to do, not before this time. */
  @Column({ type: 'varchar', nullable: true }) write_next_at: string | null;
  @Column({ type: 'varchar', default: '' }) write_error: string;
  /** How many people are waiting. */
  @Column({ type: 'integer', default: 0 }) write_left: number;
  /** The state of all contacts (contact_settings.revision) up to which everything is written. */
  @Column({ type: 'integer', default: 0 }) write_revision: number;

  /** Who is talking with the source now; `write:` in front of it while AWB writes there. */
  @Column({ type: 'varchar', default: '' }) lease_token: string;
  @Column({ type: 'varchar', default: '' }) lease_until: string;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
