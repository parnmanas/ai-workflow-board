import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 실행 중인 에이전트(티켓 런)가 MCP 로 낸 메모리 변경 제안(docs/memory.md "MCP"). skill 제안과 같은 흐름이다 —
 * 소유자가 화면에서 승인해야 항목이 바뀐다. 호스트의 CLI 가 auto memory 에 직접 쓴 파일은 이 경로가 아니다.
 */
@Entity('memory_proposals')
@Index('idx_memory_proposals_account_status', ['account_id', 'status'])
export class MemoryProposal {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  /** save | delete */
  @Column({ type: 'varchar', default: 'save' }) action: string;
  @Column({ type: 'varchar', default: 'shared' }) scope: string;
  @Column({ type: 'varchar', default: '' }) project_id: string;
  @Column({ type: 'varchar', default: '' }) host_id: string;
  @Column({ type: 'varchar', default: '' }) folder: string;
  @Column({ type: 'varchar' }) name: string;
  @Column({ type: 'varchar', default: '' }) description: string;
  @Column({ type: 'varchar', default: '' }) type: string;
  @Column({ type: 'text', default: '' }) body: string;
  @Column({ type: 'text', default: '' }) reason: string;
  @Column({ type: 'varchar', default: 'pending' }) status: 'pending' | 'approved' | 'rejected';
  @Column({ type: 'varchar', default: '' }) source_agent_id: string;
  @Column({ type: 'varchar', default: '' }) source_run_id: string;
  @Column({ type: 'varchar', default: '' }) reviewed_by: string;
  @Column({ type: 'text', default: '' }) review_note: string;
  @Column({ type: Date, nullable: true, default: null }) reviewed_at: Date | null;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
