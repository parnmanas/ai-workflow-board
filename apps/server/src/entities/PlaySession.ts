import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 플레이 분석 세션(docs/play-analytics.md "투영"). 저장된 이벤트에서 통째로 다시 계산하는 줄이라
 * 같은 묶음이 여러 번, 어떤 순서로 와도 같은 값이 된다. 하트비트는 저장하지 않으므로 `hb_*` 에 가장 나중 것만 남긴다.
 * 길이는 모두 게임의 단조 시계(ms)에서 온다.
 */
@Entity('play_sessions')
@Index('uq_play_session', ['app_id', 'session_id'], { unique: true })
@Index('ix_play_session_day', ['app_id', 'local_day'])
@Index('ix_play_session_install', ['app_id', 'install_id', 'started_at'])
@Index('ix_play_session_open', ['end_reason', 'last_seen_at'])
export class PlaySession {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) app_id: string;
  @Column({ type: 'varchar' }) session_id: string;
  @Column({ type: 'varchar' }) install_id: string;
  @Column({ type: 'varchar', default: '' }) launch_id: string;
  /** 이 설치의 몇 번째 세션인지(1부터). session_start 가 아직 안 왔으면 0. */
  @Column({ type: 'integer', default: 0 }) n: number;
  @Column({ type: 'boolean', default: false }) has_start: boolean;
  @Column({ type: 'varchar', default: '' }) started_at: string;
  @Column({ type: 'varchar', nullable: true }) ended_at: string | null;
  /** 세션이 시작된 현지 날짜(YYYY-MM-DD). 일별 집계의 기준이다. */
  @Column({ type: 'varchar', default: '' }) local_day: string;
  @Column({ type: 'integer', default: 0 }) tz_min: number;
  /** '' = 아직 열림. unknown = 끝 기록 없이 24시간이 지나 서버가 닫음. */
  @Column({ type: 'varchar', default: '' }) end_reason: string;
  @Column({ type: 'boolean', default: false }) end_synthetic: boolean;
  @Column({ type: 'integer', default: 0 }) dur_ms: number;
  @Column({ type: 'integer', default: 0 }) active_ms: number;
  @Column({ type: 'integer', default: 0 }) idle_ms: number;
  @Column({ type: 'integer', default: 0 }) bg_ms: number;
  @Column({ type: 'integer', default: 0 }) pause_ms: number;
  @Column({ type: 'varchar', default: '' }) version: string;
  @Column({ type: 'varchar', default: '' }) commit_sha: string;
  @Column({ type: 'integer', nullable: true }) build_number: number | null;
  /** dev · playtest · release. session_start 가 아직 안 왔으면 ''. */
  @Column({ type: 'varchar', default: '' }) channel: string;
  @Column({ type: 'varchar', default: '' }) config: string;
  @Column({ type: 'varchar', default: '' }) engine: string;
  @Column({ type: 'varchar', default: '' }) actor_kind: string;
  @Column({ type: 'varchar', default: '' }) actor_via: string;
  @Column({ type: 'boolean', default: false }) internal: boolean;
  @Column({ type: 'varchar', default: '' }) consent: string;
  @Column({ type: 'varchar', default: '' }) client: string;
  @Column({ type: 'varchar', default: '' }) os: string;
  @Column({ type: 'varchar', default: '' }) os_ver: string;
  @Column({ type: 'varchar', default: '' }) arch: string;
  @Column({ type: 'varchar', default: '' }) device: string;
  @Column({ type: 'integer', nullable: true }) cpu_cores: number | null;
  @Column({ type: 'float', nullable: true }) ram_gb: number | null;
  @Column({ type: 'varchar', default: '' }) gpu: string;
  @Column({ type: 'varchar', default: '' }) gpu_vendor: string;
  @Column({ type: 'varchar', default: '' }) screen: string;
  @Column({ type: 'varchar', default: '' }) browser: string;
  @Column({ type: 'varchar', default: '' }) locale: string;
  @Column({ type: 'simple-json', nullable: true }) tags: string[] | null;
  @Column({ type: 'varchar', default: '' }) sdk: string;
  @Column({ type: 'integer', default: 0 }) dropped: number;
  /** 저장된 이벤트 수(하트비트 제외). */
  @Column({ type: 'integer', default: 0 }) events: number;
  @Column({ type: 'integer', default: 0 }) fails: number;
  @Column({ type: 'float', nullable: true }) fps_avg: number | null;
  @Column({ type: 'float', nullable: true }) fps_p05: number | null;
  /** 세션이 끝날 때 열려 있던 가장 깊은 main · place 구간. */
  @Column({ type: 'varchar', nullable: true }) end_main: string | null;
  @Column({ type: 'varchar', nullable: true }) end_place: string | null;
  /** 이 세션의 이벤트나 하트비트를 마지막으로 받은 서버 시각. */
  @Column({ type: 'varchar', default: '' }) last_seen_at: string;
  @Column({ type: 'integer', default: -1 }) hb_seq: number;
  @Column({ type: 'integer', default: 0 }) hb_ms: number;
  @Column({ type: 'integer', default: 0 }) hb_act: number;
  @Column({ type: 'integer', nullable: true }) hb_idle_ms: number | null;
  @Column({ type: 'integer', nullable: true }) hb_bg_ms: number | null;
  @Column({ type: 'integer', nullable: true }) hb_pause_ms: number | null;
  @Column({ type: 'varchar', default: '' }) hb_state: string;
  @Column({ type: 'varchar', nullable: true }) hb_main: string | null;
  @Column({ type: 'varchar', nullable: true }) hb_place: string | null;
  @Column({ type: 'varchar', nullable: true }) hb_event_time: string | null;
  /** Active gaps exclude idle time. Null means the session predates pace measurement. */
  @Column({ type: 'integer', nullable: true }) gap_ms: number | null;
  @Column({ type: 'simple-json', nullable: true }) early_steps: string[] | null;
  @Column({ type: 'integer', nullable: true }) hitches: number | null;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
