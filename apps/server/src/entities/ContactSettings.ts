import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** Which agents may look at the contacts: every session of the account, the operator and the voice assistant, or none. */
export type ContactAgentAccess = 'all' | 'operator' | 'none';

/** Per account (docs/contacts.md). Whoever changes people holds this row, so two imports never join people side by side. */
@Entity('contact_settings')
export class ContactSettings {
  @PrimaryColumn({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar', default: 'all' }) agent_access: ContactAgentAccess;
  /** Counts every change of people; what is computed from all of them is computed again when it moved. */
  @Column({ type: 'integer', default: 0 }) revision: number;
  @UpdateDateColumn() updated_at: Date;
}
