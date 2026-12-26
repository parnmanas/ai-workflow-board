import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * AWB 가 원본인 메모리 한 항목(docs/memory.md) — 이름 · 한 줄 설명 · 본문. Claude auto memory 의 주제 파일
 * 하나와 같은 모양이고, AWB 가 범위에 맞는 호스트의 auto memory 폴더로 복사한다.
 *
 * 범위(`scope`)와 그 대상:
 *   shared  — 계정의 모든 호스트 · 모든 폴더
 *   project — 그 프로젝트의 폴더(모든 호스트)            → project_id
 *   host    — 그 호스트의 모든 폴더                      → host_id
 *   local   — 그 호스트의 한 폴더                        → host_id + (project_id | folder)
 *
 * 대상 컬럼은 해당 없을 때 빈 문자열이다(NULL 이 아니다) — 유일 인덱스가 SQLite · PostgreSQL 에서 같은 뜻이
 * 되도록. 같은 폴더에 같은 이름이 둘 이상 해당하면 좁은 범위가 이긴다(memory-format.ts `applicableEntries`).
 */
@Entity('memory_entries')
@Index('uq_memory_entries_target_name', ['account_id', 'scope', 'project_id', 'host_id', 'folder', 'name'], { unique: true })
@Index('idx_memory_entries_account', ['account_id'])
export class MemoryEntry {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar', default: 'shared' }) scope: 'shared' | 'project' | 'host' | 'local';
  /** Project.id — project 범위, 그리고 프로젝트 폴더에 묶인 local 범위. */
  @Column({ type: 'varchar', default: '' }) project_id: string;
  /** RuntimeHost.id — host · local 범위. */
  @Column({ type: 'varchar', default: '' }) host_id: string;
  /** 프로젝트가 아닌 폴더에 묶인 local 범위의 그 폴더(호스트의 절대 경로). */
  @Column({ type: 'varchar', default: '' }) folder: string;
  /** 파일 이름에서 `.md` 를 뗀 것. `[[name]]` 링크와 MCP 가 이 이름으로 가리킨다. */
  @Column({ type: 'varchar' }) name: string;
  @Column({ type: 'varchar', default: '' }) description: string;
  /** `MEMORY.md` 에 보이는 한 줄. 비어 있으면 설명을 쓴다 — CLI 가 색인에 적은 말을 잃지 않으려고 따로 둔다. */
  @Column({ type: 'varchar', default: '' }) hook: string;
  /** Claude auto memory 의 `metadata.type` — user | feedback | project | reference, 또는 빈 값. */
  @Column({ type: 'varchar', default: '' }) type: string;
  @Column({ type: 'text', default: '' }) body: string;
  /** 이름 · 설명 · 종류 · 본문의 해시(memory-format.ts `fieldsDigest`). 호스트 파일과 견주는 값. */
  @Column({ type: 'varchar', default: '' }) digest: string;
  /** 범위를 정한 이유(memory-format.ts `MemoryScopeReason`)와 그 근거. */
  @Column({ type: 'varchar', default: 'chosen' }) scope_reason: string;
  @Column({ type: 'varchar', default: '' }) scope_detail: string;
  /**
   * 처음 쓰인 폴더 — 정해진 범위가 그 폴더에 닿지 않을 때만 적는다(operator 폴더에서 쓴 한 프로젝트 이야기). 그
   * 폴더에는 사본을 남긴다: 분류가 그것을 쓴 쪽의 기억을 지워서는 안 된다. 사람이 범위를 정하면 비운다.
   */
  @Column({ type: 'varchar', default: '' }) origin_host_id: string;
  @Column({ type: 'varchar', default: '' }) origin_folder: string;
  /** 마지막으로 내용을 바꾼 경로 — user(화면) | mcp | cli(호스트의 CLI 가 쓴 파일) | proposal | restore. */
  @Column({ type: 'varchar', default: 'user' }) source: string;
  /** source 가 cli 일 때 그 호스트. */
  @Column({ type: 'varchar', default: '' }) source_host_id: string;
  @Column({ type: 'varchar', default: '' }) updated_by: string;
  /** 지금 글이 쓰인 때(호스트 파일이면 그 파일의 시각). 같은 이름의 다른 글이 나타나면 더 새로운 쪽을 쓴다. */
  @Column({ type: Date, nullable: true, default: null }) content_at: Date | null;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
