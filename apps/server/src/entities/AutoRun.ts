import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

/**
 * 자동 개선 · 자동 QA 의 실행 하나(docs/auto-runs.md). 호스트의 프로젝트 폴더에 연 네이티브 세션 하나와 짝이다.
 *
 * 두 번 시작하지 않는 것은 메모리가 아니라 이 표가 지킨다. 도는 동안 `project_lock`(프로젝트 id)과 `slot_lock`
 * (`에이전트 id#자리 번호`)을 쥐고, 둘 다 유일 인덱스다 — 같은 순간에 두 번 돈 점검도, 다시 뜬 서버도, 잠깐 겹친 두 프로세스도
 * 같은 프로젝트를 또 시작하거나 자리 수를 넘길 수 없다. 끝나면 null 로 비운다(null 끼리는 유일 인덱스에 걸리지 않는다).
 * 한 호스트에서 동시에 돌 수를 정했으면 `host_lock`(`호스트 id#자리 번호`)도 같은 방식으로 쥔다. 이것만은 오래 기다리는 동안 내놓는다 —
 * 세션 프로세스를 내려 두어 그 호스트에서 하는 일이 없다.
 *
 * status: starting(세션을 여는 중) → running(턴이 돈다) ⇄ waiting(사용 한도 · 일시적인 오류가 풀리기를 기다린다)
 *         → done | failed | stopped. 끝난 뒤에는 바뀌지 않는다.
 */
@Entity('auto_runs')
@Index('uq_auto_runs_project_lock', ['project_lock'], { unique: true })
@Index('uq_auto_runs_slot_lock', ['slot_lock'], { unique: true })
@Index('uq_auto_runs_host_lock', ['host_lock'], { unique: true })
@Index('idx_auto_runs_account_created', ['account_id', 'created_at'])
@Index('idx_auto_runs_project_created', ['project_id', 'created_at'])
@Index('idx_auto_runs_agent_started', ['agent_id', 'started_at'])
@Index('idx_auto_runs_session', ['manager_id', 'cli', 'session_id'])
export class AutoRun {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar' })
  account_id: string;

  @Column({ type: 'varchar' })
  project_id: string;

  @Column({ type: 'varchar', default: '' })
  project_name: string;

  @Column({ type: 'varchar' })
  agent_id: string;

  /** 그때의 이름 — 에이전트를 지워도 기록에서 읽힌다. */
  @Column({ type: 'varchar', default: '' })
  agent_name: string;

  /** 세션이 도는 Runtime Host. */
  @Column({ type: 'varchar' })
  manager_id: string;

  @Column({ type: 'varchar', default: '' })
  host_name: string;

  @Column({ type: 'varchar' })
  cli: string;

  /** 그때의 모델('' = CLI 의 기본값) — 다음에는 다른 모델이 보게 한다. null = 모델을 적기 전의 기록. */
  @Column({ type: 'varchar', nullable: true, default: null })
  model: string | null;

  @Column({ type: 'varchar', default: '' })
  cwd: string;

  @Column({ type: 'varchar', nullable: true, default: null })
  session_id: string | null;

  /** 마지막으로 보낸 턴. 요청을 내보내기 **전에** 적는다 — 다시 뜬 서버가 어느 턴을 기다리는지 안다. */
  @Column({ type: 'varchar', nullable: true, default: null })
  turn_id: string | null;

  /** 그 턴을 보낸 때 — 다시 뜬 서버가 "아직 여는 중" 과 "사라졌다" 를 가르고, 오래 도는 턴을 센다. */
  @Column({ type: Date, nullable: true, default: null })
  turn_at: Date | null;

  /** 'improve' | 'qa' | 'both' */
  @Column({ type: 'varchar' })
  kind: string;

  /** 'auto' | 'manual' */
  @Column({ type: 'varchar', default: 'auto' })
  trigger: string;

  @Column({ type: 'varchar', default: 'starting' })
  status: string;

  /** 'committed' | 'no_change' | 'blocked' — 끝난 실행의 결과. */
  @Column({ type: 'varchar', nullable: true, default: null })
  outcome: string | null;

  @Column({ type: 'text', default: '' })
  summary: string;

  /** 사용자가 정해야 하는 것 — 바로 알린다. */
  @Column({ type: 'simple-json', nullable: true, default: null })
  decisions: string[] | null;

  /** 하면 좋을 일 — 하루 보고에 싣는다. */
  @Column({ type: 'simple-json', nullable: true, default: null })
  proposals: string[] | null;

  @Column({ type: 'varchar', nullable: true, default: null })
  error_code: string | null;

  @Column({ type: 'text', nullable: true, default: null })
  error: string | null;

  /** 시작할 때와 끝났을 때의 HEAD. */
  @Column({ type: 'varchar', default: '' })
  base_head: string;

  @Column({ type: 'varchar', default: '' })
  end_head: string;

  /** `waiting` 이면 이때 이어서 한다. */
  @Column({ type: Date, nullable: true, default: null })
  resume_at: Date | null;

  /** 도구를 하나라도 썼다 — 폴더에서 무언가 했을 수 있으니, 끊겨도 시작하지 않은 것으로 돌리지 않는다. */
  @Column({ type: 'boolean', default: false })
  worked: boolean;

  /** 결과 없이 끝난 턴 뒤에 다시 물은 횟수. */
  @Column({ type: 'int', default: 0 })
  follow_ups: number;

  /** 끊긴 뒤 이어서 시킨 횟수. */
  @Column({ type: 'int', default: 0 })
  resumes: number;

  /** 도는 동안 프로젝트 id, 끝나면 null. */
  @Column({ type: 'varchar', nullable: true, default: null })
  project_lock: string | null;

  /** 도는 동안 `에이전트 id#자리 번호`, 끝나면 null. */
  @Column({ type: 'varchar', nullable: true, default: null })
  slot_lock: string | null;

  /** 호스트의 자리를 쥔 동안 `호스트 id#자리 번호`. 동시에 돌 수를 정하지 않은 계정에서는 늘 null 이다. */
  @Column({ type: 'varchar', nullable: true, default: null })
  host_lock: string | null;

  /** 세션을 여는 중(`starting`)인 서버 프로세스 — 다시 뜬 서버가 앞 프로세스의 것인지 안다. */
  @Column({ type: 'varchar', default: '' })
  boot_id: string;

  /** 첫 프롬프트를 보낸 때 — 없으면 일을 시작하지 못한 실행이라 "마지막 실행" 으로 세지 않는다. */
  @Column({ type: Date, nullable: true, default: null })
  started_at: Date | null;

  /** 세션이 `finish_auto_run` 으로 결과를 남긴 때. */
  @Column({ type: Date, nullable: true, default: null })
  reported_at: Date | null;

  @Column({ type: Date, nullable: true, default: null })
  stop_requested_at: Date | null;

  /** 오래 돌아 마무리하라고 말한 때. */
  @Column({ type: Date, nullable: true, default: null })
  wrap_up_at: Date | null;

  @Column({ type: Date, nullable: true, default: null })
  finished_at: Date | null;

  /** 하루 보고에 실은 때. */
  @Column({ type: Date, nullable: true, default: null })
  digest_at: Date | null;

  /** 끝난 뒤 바로 알려야 하는데 아직 알리지 못했다 — 그 사이 서버가 다시 떠도 사라지지 않게 행에 둔다. */
  @Column({ type: 'boolean', default: false })
  notice_due: boolean;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
