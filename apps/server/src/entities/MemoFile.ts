import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** A file in a memo (docs/memos.md). Its bytes are in MemoFileChunk; it belongs to exactly one memo. */
@Entity('memo_files')
@Index('ix_memo_file_memo', ['memo_id'])
@Index('ix_memo_file_unused', ['unused_since'])
export class MemoFile {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) memo_id: string;
  @Column({ type: 'varchar' }) name: string;
  @Column({ type: 'varchar', default: 'application/octet-stream' }) mime: string;
  @Column({ type: 'integer' }) size: number;
  @Column({ type: 'integer' }) chunk_size: number;
  /** All parts have arrived. */
  @Column({ type: 'boolean', default: false }) ready: boolean;
  /** Of an image or video, in pixels. */
  @Column({ type: 'integer', nullable: true }) width: number | null;
  @Column({ type: 'integer', nullable: true }) height: number | null;
  /** Of a video or recording, in seconds. */
  @Column({ type: 'integer', nullable: true }) duration: number | null;
  /** Of a PDF. */
  @Column({ type: 'integer', nullable: true }) pages: number | null;
  /** Small JPEG for cards, stored like a part (memo-file-bytes.ts); empty when the file has no picture. */
  @Column({ type: 'text', default: '' }) thumb: string;
  @Column({ type: 'boolean', default: false }) has_thumb: boolean;
  /** Since when the memo's text does not name this file (ISO); it is deleted a day later. */
  @Column({ type: 'varchar', nullable: true }) unused_since: string | null;
  @CreateDateColumn() created_at: Date;
}
