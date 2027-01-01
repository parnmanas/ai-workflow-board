import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

/**
 * 자동 개선 · 자동 QA 를 맡는 에이전트(docs/auto-runs.md) — 호스트 · CLI · 모델 · effort · 로그인과 동시에 돌 수 있는 개수.
 *
 * AWB 는 에이전트마다 빈자리가 있으면 켜진 프로젝트를 차례대로 보고 그 호스트의 프로젝트 폴더에 세션을 연다. 폴더는 프로젝트의
 * 것이라 여기 두지 않는다. `credential_id` 가 비어 있으면 그 호스트의 CLI 설정을 그대로 쓴다.
 *
 * `template_id` 가 있으면 그 Agent 템플릿을 따른다 — 이름 · 호스트 · CLI · 모델 · effort 는 늘 템플릿과 같고, 템플릿을 고치는 요청이 같은
 * 트랜잭션에서 여기도 고친다(`modules/auto-runs/auto-agent-template.ts`). 템플릿 하나를 따르는 에이전트는 하나다.
 */
@Entity('auto_agents')
@Index('idx_auto_agents_account', ['account_id'])
@Index('uq_auto_agents_template', ['template_id'], { unique: true })
export class AutoAgent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar' })
  account_id: string;

  /** AgentTemplate.id. null = 직접 설정한 에이전트. */
  @Column({ type: 'varchar', nullable: true, default: null })
  template_id: string | null;

  @Column({ type: 'varchar' })
  name: string;

  /** RuntimeHost.id */
  @Column({ type: 'varchar' })
  host_id: string;

  @Column({ type: 'varchar' })
  cli: string;

  /** '' = 그 호스트의 CLI 기본값. */
  @Column({ type: 'varchar', default: '' })
  model: string;

  @Column({ type: 'varchar', default: '' })
  effort: string;

  @Column({ type: 'varchar', nullable: true, default: null })
  credential_id: string | null;

  /** 동시에 돌 수 있는 개수. */
  @Column({ type: 'int', default: 1 })
  max_concurrent: number;

  /** 꺼져 있으면 어느 프로젝트도 맡지 않는다. */
  @Column({ type: 'boolean', default: true })
  enabled: boolean;

  /** 공통 에이전트다 — 에이전트를 따로 고르지 않은 모든 프로젝트를 맡는다. false = 자기를 고른 프로젝트(`Project.auto_agent_ids`)만 맡는다. */
  @Column({ type: 'boolean', default: true })
  common: boolean;

  /** 이때까지 새 실행을 맡지 않는다(사용 한도 · 로그인 문제 · 되풀이된 시작 실패 · 디스크 부족). */
  @Column({ type: Date, nullable: true, default: null })
  rest_until: Date | null;

  /** 'limit' | 'login' | 'start_failed' | 'low_disk' */
  @Column({ type: 'varchar', nullable: true, default: null })
  rest_code: string | null;

  /** 쉬는 까닭 — 화면에 그대로 보인다(CLI 가 준 문장 등). */
  @Column({ type: 'text', nullable: true, default: null })
  rest_reason: string | null;

  /** 이어진 시작 실패 수 — 한 번 제대로 시작하면 0. */
  @Column({ type: 'int', default: 0 })
  start_failures: number;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
