import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** 호스트 쪽 파일의 내용(비밀값 검사를 통과한 것만 실린다). */
export interface MemoryIssueHostSide {
  description: string;
  type: string;
  scope: string;
  project?: string;
  body: string;
  hash: string | null;
  mtime: string | null;
}

/**
 * 자동으로 정할 수 없어 사람이 골라야 하는 것(docs/memory.md "사람이 정하는 것"). 동기화가 매번 호스트 파일을
 * 보고 다시 만든다 — 같은 (host, folder, name, kind)는 한 행이고, 원인이 사라지면 닫힌다.
 *
 *   both_changed    — AWB 와 호스트에서 같은 항목이 서로 다르게 바뀌었다
 *   deleted_on_host — AWB 가 복사한 파일을 호스트에서 지웠다(항목을 버릴지 묻는다)
 *   kept_after_removal — AWB 에서 지우거나 범위를 옮긴 항목인데 호스트 사본이 그 뒤에 바뀌었다
 *   secret          — 비밀값이 있어 AWB 로 옮기지 않았다(파일 위치만 안다)
 *   unreadable      — 너무 크거나 텍스트가 아니어서 읽지 않았다
 */
@Entity('memory_issues')
@Index('uq_memory_issues_target', ['host_id', 'folder', 'name', 'kind'], { unique: true })
@Index('idx_memory_issues_account_status', ['account_id', 'status'])
export class MemoryIssue {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) host_id: string;
  @Column({ type: 'varchar' }) folder: string;
  @Column({ type: 'varchar', default: '' }) project_id: string;
  @Column({ type: 'varchar' }) name: string;
  @Column({ type: 'varchar' }) kind: string;
  /** 호스트의 그 파일 경로(화면 표시 · secret 은 이것만 안다). */
  @Column({ type: 'varchar', default: '' }) path: string;
  @Column({ type: 'varchar', default: '' }) entry_id: string;
  @Column({ type: 'simple-json', nullable: true, default: null }) host_side: MemoryIssueHostSide | null;
  /** secret 의 종류 등 덧붙이는 말. */
  @Column({ type: 'varchar', default: '' }) detail: string;
  /** open | resolving(고른 쪽을 다음 동기화가 적용한다) | ignored(알고 있으니 그만 알린다) | closed */
  @Column({ type: 'varchar', default: 'open' }) status: string;
  /** awb | host — 어느 쪽을 남기는가. ignore 는 그대로 둔다. */
  @Column({ type: 'varchar', default: '' }) resolution: string;
  @Column({ type: 'varchar', default: '' }) resolved_by: string;
  @Column({ type: Date, nullable: true, default: null }) resolved_at: Date | null;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
