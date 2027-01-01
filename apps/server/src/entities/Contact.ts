import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** `merged`: joined into the person `merged_into` names; kept so that they can be told apart again. */
export type ContactState = 'active' | 'trash' | 'merged';
export type ContactRepeat = '' | 'month' | 'quarter' | 'half' | 'year';

/**
 * One person (docs/contacts.md). What Google, the phone, Remember and files say about them is in ContactRecord; `view` and the
 * columns above it are computed from those records and from `own`, so importing again never loses what the owner changed here.
 */
@Entity('contacts')
@Index('ix_contact_account_order', ['account_id', 'state', 'sort_key', 'id'])
@Index('ix_contact_merged_into', ['merged_into'])
export class Contact {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar', default: 'active' }) state: ContactState;
  @Column({ type: 'varchar', default: '' }) merged_into: string;

  // ── What a row of the list shows ──
  /** The name, or what stands in for it: company, number or mail. */
  @Column({ type: 'varchar', default: '' }) name: string;
  @Column({ type: 'varchar', default: '' }) company: string;
  @Column({ type: 'varchar', default: '' }) title: string;
  /** The number the call button of a row dials, and the first mail address. */
  @Column({ type: 'varchar', default: '' }) phone: string;
  @Column({ type: 'varchar', default: '' }) email: string;
  /** Comma separated: `google,phone`. */
  @Column({ type: 'varchar', default: '' }) sources: string;
  @Column({ type: 'varchar', nullable: true }) photo_id: string | null;
  /** The heading it stands under (ㄱ, A, #) and its place. Hex, because databases sort text in different ways. */
  @Column({ type: 'varchar', default: '' }) group_key: string;
  @Column({ type: 'varchar', default: '' }) sort_key: string;
  @Column({ type: 'varchar', default: '' }) company_key: string;
  /** In the form they are searched in, a blank line between the three: names; companies, mail and addresses; numbers. */
  @Column({ type: 'text', default: '' }) search_text: string;
  /** JSON (ContactView): every value with the sources it came from. */
  @Column({ type: 'text', default: '{}' }) view: string;

  // ── What the owner wrote or chose in AWB ──
  /** JSON (ContactOwn): values hidden here, the chosen name, and who was joined into them. */
  @Column({ type: 'text', default: '{}' }) own: string;
  @Column({ type: 'text', default: '' }) memo: string;
  /** JSON array of names (docs/tags.md). */
  @Column({ type: 'text', default: '[]' }) tags: string;
  @Column({ type: 'boolean', default: false }) favorite: boolean;
  @Column({ type: 'varchar', nullable: true }) own_photo_id: string | null;
  /** `gone`: every source dropped this person, but there is a memo or tag here, so the owner decides. */
  @Column({ type: 'varchar', default: '' }) notice: '' | 'gone';
  @Column({ type: 'varchar', nullable: true }) trashed_at: string | null;
  /** `source`: the owner deleted the person in the source, not here. */
  @Column({ type: 'varchar', default: '' }) trash_reason: '' | 'owner' | 'source';

  /** JSON: whether AWB writes about them at each Google account (google/google-choice.ts). */
  @Column({ type: 'text', default: '{}' }) google: string;

  // ── When to think of them again (contact-days.ts). Days are `2027-01-02`. ──
  @Column({ type: 'varchar', default: '' }) next_on: string;
  @Column({ type: 'varchar', default: '' }) next_reason: string;
  @Column({ type: 'varchar', default: '' }) next_repeat: ContactRepeat;
  /** The day the repeating counts from: putting a date off does not move the ones after it. */
  @Column({ type: 'varchar', default: '' }) next_from: string;
  /** Birthdays up to this day are dealt with. */
  @Column({ type: 'varchar', default: '' }) birthday_seen: string;
  /** Counts the owner's changes only; an import that arrives while somebody types is no conflict. */
  @Column({ type: 'integer', default: 1 }) revision: number;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
