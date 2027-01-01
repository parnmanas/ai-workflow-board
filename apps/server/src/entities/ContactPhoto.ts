import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** A picture of a person (docs/contacts.md). The same picture from two sources is stored once. */
@Entity('contact_photos')
@Index('uq_contact_photo', ['account_id', 'sha256'], { unique: true })
export class ContactPhoto {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) sha256: string;
  @Column({ type: 'varchar' }) mime: string;
  @Column({ type: 'integer' }) size: number;
  /** Base64, because one column type has to work on SQLite and PostgreSQL. */
  @Column({ type: 'text' }) data: string;
  @CreateDateColumn() created_at: Date;
}
