import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * 프로젝트가 아닌데 AWB 메모리를 받는 폴더(docs/memory.md "폴더"). operator 작업 폴더나 저장소 모음 폴더처럼
 * 세션이 도는 자리다. 공용 · 호스트 범위와 그 폴더의 local 범위 항목이 복사되고, 거기서 CLI 가 쓴 메모리는
 * 표시가 없으면 그 폴더의 local 항목이 된다. 프로젝트 폴더는 `ProjectHostFolder` 가, operator 폴더는
 * operator 설정이 이미 알려 주므로 여기 적지 않는다.
 */
@Entity('memory_folders')
@Index('uq_memory_folders_host_path', ['host_id', 'path'], { unique: true })
export class MemoryFolder {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) host_id: string;
  @Column({ type: 'varchar' }) path: string;
  @Column({ type: 'varchar', default: '' }) label: string;
  @Column({ type: 'varchar', default: '' }) created_by: string;
  @CreateDateColumn() created_at: Date;
}
