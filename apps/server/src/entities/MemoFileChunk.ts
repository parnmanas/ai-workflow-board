import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** One part of a memo's file, so that no request ever holds a whole video (docs/memos.md). */
@Entity('memo_file_chunks')
@Index('uq_memo_file_chunk', ['file_id', 'seq'], { unique: true })
export class MemoFileChunk {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) file_id: string;
  @Column({ type: 'integer' }) seq: number;
  /** `data` is encrypted: the memo is locked. */
  @Column({ type: 'boolean', default: false }) sealed: boolean;
  /** Base64, because one column type has to work on SQLite and PostgreSQL. */
  @Column({ type: 'text' }) data: string;
}
