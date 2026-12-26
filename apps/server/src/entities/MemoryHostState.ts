import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** 폴더 하나의 마지막 동기화 결과(화면의 호스트 표). */
export interface MemoryFolderState {
  cli: string;
  folder: string;
  project_id: string | null;
  label: string;
  memory_dir: string;
  /** 지금 그 폴더에 있는 AWB 항목 수. */
  entries: number;
  /** MEMORY.md 전체의 줄 수 · 크기 / 그중 AWB 관리 구역의 줄 수. Claude 는 앞 200줄 · 25KB 까지만 읽는다. */
  index_lines: number;
  index_bytes: number;
  managed_lines: number;
  /** 비밀값 때문에 AWB 로 옮기지 않은 파일 수. */
  withheld: number;
}

/** 그 폴더에 그 이름으로 AWB 가 마지막으로 쓰거나 받아들인 것. */
export interface MemoryCopy {
  /** 항목 id. */
  id: string;
  /** 그때 항목의 내용 해시. */
  digest: string;
  /** 그때 호스트 파일의 바이트 해시 — 같으면 호스트에서 손대지 않은 것이다. */
  hash: string;
  /** 그때 파일에 적은 범위 — CLI 가 `scope:` 를 고쳤는지 안다. */
  scope: string;
  /** 색인에 쓴 그 항목 줄의 해시 — CLI 가 구역 안의 줄을 고쳤는지 안다. */
  line: string;
}

/**
 * AWB 의 사본이 아닌 파일 가운데 마지막으로 본 것(사람의 결정을 기다리는 파일 등) — 바뀌지 않았으면 내용을 다시 받지
 * 않고 이것으로 판정한다. 사본은 `copies` 로 충분하다.
 */
export interface MemoryKnownFile {
  hash: string;
  /** 파일의 `metadata.awb_entry` · `awb_digest` · `scope`(없으면 ''). */
  entry_id: string;
  base: string;
  scope: string;
  project: string;
  description: string;
  type: string;
  body_digest: string;
  modified: string;
  /** 서버의 검사에 걸린 비밀값의 종류 — 있으면 위의 값은 모두 비어 있고, 그 파일이 바뀔 때까지 내용을 받지 않는다. */
  secrets?: string[];
}

/**
 * 호스트 하나의 메모리 동기화 상태(docs/memory.md "동기화"). 오프라인이던 호스트가 다시 붙었을 때 무엇을
 * 맞춰야 하는지는 매번 호스트의 실제 파일로 다시 계산하므로, 여기 값은 화면 표시와 두 가지 기억뿐이다:
 * `copies`(어느 폴더에 어느 이름으로 무엇을 썼는가 — 호스트에서 지운 것과 아직 안 쓴 것을 구분하고, AWB 에서
 * 지운 항목의 사본만 지운다)와 `files`(사본이 아닌 파일 — 바뀌지 않은 파일의 내용을 다시 받지 않는다).
 */
@Entity('memory_host_states')
@Index('uq_memory_host_states_host', ['host_id'], { unique: true })
export class MemoryHostState {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) host_id: string;
  /** off(이 계정은 자동 복사를 켜지 않았다) | paused(이 호스트만 멈췄다) | synced | pending(바꿀 것이 남았다) | error | unsupported(매니저가 inventory 를 모른다). */
  @Column({ type: 'varchar', default: 'pending' }) status: string;
  @Column({ type: 'text', default: '' }) error: string;
  @Column({ type: Date, nullable: true, default: null }) synced_at: Date | null;
  @Column({ type: Date, nullable: true, default: null }) attempted_at: Date | null;
  @Column({ type: 'simple-json', default: '[]' }) folders: MemoryFolderState[];
  /** `{ [cli|folder]: { [name]: MemoryCopy } }` */
  @Column({ type: 'simple-json', default: '{}' }) copies: Record<string, Record<string, MemoryCopy>>;
  /** `{ [path]: MemoryKnownFile }` */
  @Column({ type: 'simple-json', default: '{}' }) files: Record<string, MemoryKnownFile>;
  /** 지난번 호스트 파일 전체의 해시와 그때의 AWB 쪽 입력 해시 — 둘 다 그대로면 할 일이 없다. */
  @Column({ type: 'varchar', default: '' }) fingerprint: string;
  @Column({ type: 'varchar', default: '' }) inputs: string;
  /** AWB 가 관리하지 않는 폴더의 auto memory(개수만). */
  @Column({ type: 'simple-json', default: '[]' }) other_dirs: Array<{ memory_dir: string; folder: string | null; files: number }>;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
