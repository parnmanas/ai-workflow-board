import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * 메모리 항목의 기록(docs/memory.md "기록과 되돌리기"). 항목이 바뀔 때마다 **바뀐 뒤의 상태**를 한 행 남긴다.
 * 자동으로 분류되고 사람을 거치지 않고 퍼지므로, 무엇이 언제 왜 바뀌었는지와 이전 글을 여기서 되찾는다.
 *
 * action:
 *   created · edited · moved(이름 · 범위) · restored — 항목이 그 상태가 됐다
 *   older   — 다른 호스트에 있던 같은 이름의 글. 지금 글보다 오래돼 쓰지 않고 여기 남겼다
 *   deleted — 지워졌다. 다른 항목에 합쳤으면 `replaced_by` 가 그 항목이다
 *
 * 항목을 지워도 행은 남는다. 동기화도 이것을 본다: 호스트의 파일이 기록에 있는 글이면 이미 AWB 가 가진 것이므로
 * 새 항목을 만들거나 사람에게 묻지 않고 지금 내용으로 바꾼다.
 */
@Entity('memory_versions')
@Index('idx_memory_versions_entry', ['entry_id', 'created_at'])
@Index('idx_memory_versions_account', ['account_id', 'created_at'])
export class MemoryVersion {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) entry_id: string;
  /** 항목 안의 순서 — 같은 순간의 두 행도 순서가 있다. */
  @Column({ type: 'int', default: 1 }) rev: number;
  @Column({ type: 'varchar', default: 'edited' }) action: string;
  @Column({ type: 'varchar', default: 'shared' }) scope: string;
  @Column({ type: 'varchar', default: '' }) project_id: string;
  @Column({ type: 'varchar', default: '' }) host_id: string;
  @Column({ type: 'varchar', default: '' }) folder: string;
  @Column({ type: 'varchar', default: '' }) origin_host_id: string;
  @Column({ type: 'varchar', default: '' }) origin_folder: string;
  @Column({ type: 'varchar' }) name: string;
  @Column({ type: 'varchar', default: '' }) description: string;
  @Column({ type: 'varchar', default: '' }) hook: string;
  @Column({ type: 'varchar', default: '' }) type: string;
  @Column({ type: 'text', default: '' }) body: string;
  @Column({ type: 'varchar', default: '' }) digest: string;
  /** 본문만의 해시, 그리고 이 글이 온 호스트 파일의 본문 해시(호스트 이름을 덧붙이기 전). */
  @Column({ type: 'varchar', default: '' }) body_digest: string;
  @Column({ type: 'varchar', default: '' }) raw_digest: string;
  @Column({ type: 'varchar', default: '' }) scope_reason: string;
  @Column({ type: 'varchar', default: '' }) scope_detail: string;
  @Column({ type: 'varchar', default: '' }) source: string;
  @Column({ type: 'varchar', default: '' }) source_host_id: string;
  @Column({ type: 'varchar', default: '' }) by: string;
  /** 왜 바꿨는지(MCP · 병합이 적은 말). */
  @Column({ type: 'varchar', default: '' }) note: string;
  @Column({ type: 'varchar', default: '' }) replaced_by: string;
  @Column({ type: Date, nullable: true, default: null }) content_at: Date | null;
  @CreateDateColumn() created_at: Date;
}
