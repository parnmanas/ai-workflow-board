import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** 플레이 분석 — 일별 집계를 다시 만들어야 하는 (앱, 현지 날짜). 집계가 끝나면 지운다(docs/play-analytics.md "집계"). */
@Entity('play_dirty_days')
@Index('uq_play_dirty_day', ['app_id', 'local_day'], { unique: true })
export class PlayDirtyDay {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) app_id: string;
  @Column({ type: 'varchar' }) local_day: string;
  @Column({ type: 'varchar', default: '' }) marked_at: string;
}
