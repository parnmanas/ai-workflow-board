import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** `missed`: nobody took it. Empty for a text message: the phone does not tell who wrote to whom. */
export type ContactCallWay = 'in' | 'out' | 'missed' | '';

/**
 * A call or a text message between the owner's own phone and a number of somebody in the contacts (docs/contacts.md): when, and how
 * long. What a message says never comes here, and a number that belongs to nobody in the contacts is not kept.
 */
@Entity('contact_calls')
@Index('ux_contact_call', ['account_id', 'number_key', 'kind', 'at'], { unique: true })
@Index('ix_contact_call_connection', ['connection_id'])
export class ContactCall {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) connection_id: string;
  @Column({ type: 'varchar' }) kind: 'call' | 'text';
  /** The number as contacts are compared (contact-phones.ts). Whose it is now is looked up when it is read. */
  @Column({ type: 'varchar' }) number_key: string;
  @Column({ type: 'varchar' }) at: string;
  /** `2027-01-02`, as the owner's calendar showed it. */
  @Column({ type: 'varchar' }) day: string;
  @Column({ type: 'int', default: 0 }) seconds: number;
  @Column({ type: 'varchar', default: '' }) way: ContactCallWay;
}
