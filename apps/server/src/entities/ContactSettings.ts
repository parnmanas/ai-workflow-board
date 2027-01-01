import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** Which agents may look at the contacts: every session of the account, the operator and the voice assistant, or none. */
export type ContactAgentAccess = 'all' | 'operator' | 'none';
/** Whose birthdays AWB tells about. */
export type ContactBirthdays = 'all' | 'favorite' | 'none';

/** Per account (docs/contacts.md). Whoever changes people holds this row, so two imports never join people side by side. */
@Entity('contact_settings')
export class ContactSettings {
  @PrimaryColumn({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar', default: 'all' }) agent_access: ContactAgentAccess;
  /** Counts every change of people; what is computed from all of them is computed again when it moved. */
  @Column({ type: 'integer', default: 0 }) revision: number;

  // ── The notice of the day: who has a birthday and whom to get in touch with (contact-days.service.ts) ──
  @Column({ type: 'varchar', default: '09:00' }) notice_time: string;
  @Column({ type: 'varchar', default: 'Asia/Seoul' }) notice_zone: string;
  @Column({ type: 'varchar', default: 'all' }) notice_birthdays: ContactBirthdays;
  /** So many days before a birthday as well; 0 for the day itself only. */
  @Column({ type: 'integer', default: 0 }) notice_ahead: number;
  /** Birthdays before this day are not asked about: nobody wanted to hear of them then. */
  @Column({ type: 'varchar', default: '' }) notice_since: string;
  /** The last day the notice went out, or had nothing to say. Who moves it sends it. */
  @Column({ type: 'varchar', default: '' }) noticed_on: string;

  // ── Business cards that AI has read (contact-card.service.ts) ──
  @Column({ type: 'varchar', default: '' }) cards_on: string;
  /** So many on that day. */
  @Column({ type: 'integer', default: 0 }) cards_read: number;
  @UpdateDateColumn() updated_at: Date;
}
