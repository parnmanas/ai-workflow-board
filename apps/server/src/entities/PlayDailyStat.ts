import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { PLAY_BIGINT } from './PlayApp';

/**
 * 플레이 분석 일별 집계(docs/play-analytics.md "집계"). 현지 날짜 × 버전 × 채널 × 실행 주체 × OS × 내부 여부 한 칸이다.
 * 그 날짜의 세션에서 통째로 다시 만든다. 설치 ID 가 없어서 세션을 지운 뒤에도 추세가 남는다.
 */
@Entity('play_daily_stats')
@Index('uq_play_daily_stat', ['app_id', 'local_day', 'version', 'channel', 'actor_kind', 'os', 'internal'], { unique: true })
export class PlayDailyStat {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) app_id: string;
  @Column({ type: 'varchar' }) local_day: string;
  @Column({ type: 'varchar', default: '' }) version: string;
  @Column({ type: 'varchar', default: '' }) channel: string;
  @Column({ type: 'varchar', default: '' }) actor_kind: string;
  @Column({ type: 'varchar', default: '' }) os: string;
  @Column({ type: 'boolean', default: false }) internal: boolean;
  @Column({ type: 'integer', default: 0 }) sessions: number;
  /** 이 칸에서 그날 세션이 있었던 설치 수. 한 설치가 두 칸에 걸치면 양쪽에 센다. */
  @Column({ type: 'integer', default: 0 }) active_installs: number;
  /** 그날 처음 온 설치 수. 첫 세션의 칸에만 센다. */
  @Column({ type: 'integer', default: 0 }) new_installs: number;
  @Column({ type: 'bigint', default: 0, transformer: PLAY_BIGINT }) active_ms_sum: number;
  @Column({ type: 'bigint', default: 0, transformer: PLAY_BIGINT }) dur_ms_sum: number;
  /** 활동 시간 구간별 세션 수(play-rollup.logic.ts PLAY_LENGTH_EDGES_MS). */
  @Column({ type: 'simple-json' }) length_buckets: number[];
  /** 종료 방식 → 세션 수. 아직 열린 세션은 open. */
  @Column({ type: 'simple-json' }) end_reasons: Record<string, number>;
  @Column({ type: 'varchar', default: '' }) computed_at: string;
}
