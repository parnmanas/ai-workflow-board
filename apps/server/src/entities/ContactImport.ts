import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import type { ContactSource } from './ContactRecord';

/** A file that was imported (docs/contacts.md). Its name is not kept: it is often somebody's name. */
@Entity('contact_imports')
@Index('ix_contact_import_account', ['account_id', 'created_at'])
export class ContactImport {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) source: ContactSource;
  @Column({ type: 'varchar', default: 'applied' }) state: 'applied' | 'undone';
  @Column({ type: 'simple-json', nullable: true }) counts: Record<string, number> | null;
  /** JSON (ImportUndo): how to take it back. Only the newest import has one. */
  @Column({ type: 'text', default: '' }) undo: string;
  @CreateDateColumn() created_at: Date;
}
