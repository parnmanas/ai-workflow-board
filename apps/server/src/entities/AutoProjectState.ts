import { Entity, PrimaryColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

/** 어느 원격에도 없는 커밋이 있는 브랜치 끝 하나. */
export interface AutoHostTip {
  sha: string;
  branch: string;
  /** 커밋한 때(ISO). `exact` 가 아니면 AWB 가 처음 본 때다 — 그보다 늦게 커밋됐을 수는 없다. */
  at: string;
  exact: boolean;
}

/** 한 호스트에서 마지막으로 확인한 이 프로젝트의 저장소. */
export interface AutoHostSighting {
  host: string;
  checked_at: string;
  /** 그 호스트에 이 저장소가 있었나. */
  present: boolean;
  path: string;
  branch: string;
  head: string;
  /** 주 worktree 의 브랜치에 있는, 푸시하지 않은 커밋 수. */
  unpushed: number;
  tips: AutoHostTip[];
}

/** 지금 건너뛰는 까닭 — 문장은 화면이 만든다(네 언어). */
export interface AutoSkipReason {
  code: string;
  /** 이때가 지나면 다시 본다(ISO). */
  until?: string;
  /** 호스트에 물어 안 까닭이 언제부터 이어졌나(ISO). */
  since?: string;
  host?: string;
  agent?: string;
  /** in_use: 무엇이 돌고 있나. */
  what?: string;
  title?: string;
  /** 화면에서 가는 곳(`/tickets/…`, `/sessions/…`). */
  path?: string;
  branch?: string;
  count?: number;
  files?: string[];
  detail?: string;
}

/**
 * 자동 개선 · 자동 QA 가 켜진 프로젝트를 AWB 가 마지막으로 본 상태(docs/auto-runs.md).
 *
 * 커밋 시각을 알 수 없는 커밋은 "처음 본 때" 로 세므로 메모리에 두면 안 된다 — 서버는 하루에도 여러 번 다시 뜨고, 그때마다
 * 처음 본 것이 되면 그 프로젝트는 영영 시작하지 못한다.
 */
@Entity('auto_project_states')
@Index('idx_auto_project_states_account', ['account_id'])
export class AutoProjectState {
  @PrimaryColumn({ type: 'varchar' })
  project_id: string;

  @Column({ type: 'varchar' })
  account_id: string;

  /** 원격과 모든 호스트를 통틀어 가장 새로운 커밋. */
  @Column({ type: Date, nullable: true, default: null })
  last_commit_at: Date | null;

  @Column({ type: 'varchar', default: '' })
  last_commit_sha: string;

  @Column({ type: 'varchar', default: '' })
  last_commit_branch: string;

  /** 푸시하지 않은 커밋이면 그 호스트의 이름, 원격의 커밋이면 ''. */
  @Column({ type: 'varchar', default: '' })
  last_commit_host: string;

  /** false = 커밋한 때를 몰라 처음 본 때로 셌다. */
  @Column({ type: 'boolean', default: true })
  last_commit_exact: boolean;

  /** 원격 브랜치 끝을 모두 모은 해시 — 같으면 커밋 시각을 다시 읽지 않는다. */
  @Column({ type: 'varchar', default: '' })
  remote_digest: string;

  @Column({ type: Date, nullable: true, default: null })
  remote_commit_at: Date | null;

  @Column({ type: 'varchar', default: '' })
  remote_commit_sha: string;

  @Column({ type: 'varchar', default: '' })
  remote_commit_branch: string;

  @Column({ type: Date, nullable: true, default: null })
  remote_checked_at: Date | null;

  @Column({ type: 'text', nullable: true, default: null })
  remote_error: string | null;

  /** host_id → 마지막으로 확인한 모습. */
  @Column({ type: 'simple-json', nullable: true, default: null })
  hosts: Record<string, AutoHostSighting> | null;

  /** 마지막으로 호스트에 물었을 때 나온 까닭. 서버가 스스로 아는 까닭(최소 기간 · 진행 중인 일 · 자리)은 볼 때마다 새로 정한다. */
  @Column({ type: 'simple-json', nullable: true, default: null })
  skip: AutoSkipReason | null;

  /** 시작하지 않은 것으로 거둔 실행이 쓰던 세션 → 거둔 때(ms). 실행의 행은 지우므로, 사용자가 막 쓰던 세션으로 보지 않게 여기 남긴다. */
  @Column({ type: 'simple-json', nullable: true, default: null })
  released_sessions: Record<string, number> | null;

  /** 모든 호스트에 마지막으로 물은 때. */
  @Column({ type: Date, nullable: true, default: null })
  checked_at: Date | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
