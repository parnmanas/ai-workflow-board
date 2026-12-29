import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type MemoState = 'active' | 'archived' | 'trash';

/**
 * Memo (docs/memos.md) — a note of an Account. The text is Markdown; a `- [ ]` line is a check row and a
 * `![name](memo-file:<id>)` line is an attached file. A locked memo has its text only in `encrypted_body`.
 */
@Entity('memos')
@Index('ix_memo_account_state', ['account_id', 'state', 'edited_at'])
export class Memo {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar', default: '' }) title: string;
  @Column({ type: 'text', default: '' }) body: string;
  @Column({ type: 'text', default: '' }) encrypted_body: string;
  @Column({ type: 'varchar', default: '' }) color: string;
  /** JSON array of names. */
  @Column({ type: 'text', default: '[]' }) labels: string;
  @Column({ type: 'boolean', default: false }) pinned: boolean;
  @Column({ type: 'boolean', default: false }) locked: boolean;
  @Column({ type: 'varchar', default: 'active' }) state: MemoState;
  @Column({ type: 'varchar', nullable: true }) trashed_at: string | null;
  /** When title or text last changed (ISO). Pinning, colours and labels do not move a memo. */
  @Column({ type: 'varchar' }) edited_at: string;
  /** Name of the agent that wrote the last change; empty for the owner. */
  @Column({ type: 'varchar', default: '' }) edited_by: string;
  /** Counts the changes of title and text; a writer that saw an older one is refused. */
  @Column({ type: 'integer', default: 1 }) revision: number;
  @CreateDateColumn() created_at: Date;
}
