import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** bigint 칼럼 — Postgres 는 문자열로, sql.js 는 숫자로 돌려준다. 읽을 때 숫자로 맞춘다(합계가 2^53 을 넘을 일은 없다). */
export const PLAY_BIGINT = {
  to: (value: number | null | undefined) => value ?? 0,
  from: (value: string | number | null) => (value == null ? 0 : Number(value)),
};

/**
 * 플레이 분석(docs/play-analytics.md) — 수집 대상 하나. 게임의 배포 형태마다 하나씩 둔다
 * (같은 프로젝트의 데스크톱판과 웹판은 서로 다른 앱이다). 소유 경계는 `account_id` 다.
 */
@Entity('play_apps')
@Index('uq_play_app_key', ['account_id', 'app_key'], { unique: true })
@Index('ix_play_app_project', ['project_id'])
export class PlayApp {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar', nullable: true }) project_id: string | null;
  /** 게임 설정과 묶음의 `app` 에 적는 이름. 계정 안에서 유일하고 바꾸지 않는다. */
  @Column({ type: 'varchar' }) app_key: string;
  @Column({ type: 'varchar', default: '' }) name: string;
  /** ue · web · node · other */
  @Column({ type: 'varchar', default: 'other' }) client_kind: string;
  /** false 면 수집 경로가 410 을 돌려준다 — SDK 는 전송을 멈추고 보관함을 비운다. */
  @Column({ type: 'boolean', default: true }) enabled: boolean;
  /** ask(첫 실행 때 묻고 동의한 사람만) · notice(안내하고 켠 채 시작) · off */
  @Column({ type: 'varchar', default: 'ask' }) consent_mode: string;
  /** Events one ingest key may store per UTC day. */
  @Column({ type: 'integer', default: 500_000 }) daily_event_cap: number;
  @Column({ type: 'integer', default: 14 }) churn_days: number;
  @Column({ type: 'integer', default: 90 }) raw_retention_days: number;
  @Column({ type: 'integer', default: 396 }) detail_retention_days: number;
  @Column({ type: 'boolean', default: true }) store_country: boolean;
  /** 삭제 요청을 받을 연락처. 소유자가 정하기 전에는 비어 있다. */
  @Column({ type: 'varchar', default: '' }) privacy_contact: string;
  /** 구간 목록에서 구간이 아닌 부분(steps · fail_causes · marks · generated_from). */
  @Column({ type: 'simple-json', nullable: true }) catalog_extra: Record<string, unknown> | null;
  @Column({ type: 'varchar', nullable: true }) catalog_at: string | null;
  @Column({ type: 'varchar', nullable: true }) last_event_at: string | null;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
