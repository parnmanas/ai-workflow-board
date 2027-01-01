import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Two records the owner called different people (docs/contacts.md): they are never joined by themselves and never asked about
 * again. Records, not people: a person's records stay the same when they are joined with others or imported again.
 */
@Entity('contact_separations')
@Index('uq_contact_separation', ['record_a', 'record_b'], { unique: true })
@Index('ix_contact_separation_account', ['account_id'])
export class ContactSeparation {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  /** The smaller of the two ids. */
  @Column({ type: 'varchar' }) record_a: string;
  @Column({ type: 'varchar' }) record_b: string;
  @CreateDateColumn() created_at: Date;
}
