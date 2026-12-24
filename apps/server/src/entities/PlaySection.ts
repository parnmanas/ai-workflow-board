import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 플레이 분석 구간(docs/play-analytics.md "구간 목록"). 게임이 올린 목록의 한 줄이다.
 * 이름을 바꾼 옛 ID 는 `alias_of` 가 새 ID 를 가리키는 줄로, 없앤 ID 는 `retired_in` 이 채워진 줄로 남는다.
 */
@Entity('play_sections')
@Index('uq_play_section', ['app_id', 'section_id'], { unique: true })
export class PlaySection {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) app_id: string;
  @Column({ type: 'varchar' }) section_id: string;
  /** main · side · place. 별칭 줄은 가리키는 구간의 레인을 따른다. */
  @Column({ type: 'varchar', default: '' }) lane: string;
  @Column({ type: 'varchar', default: '' }) kind: string;
  @Column({ type: 'varchar', nullable: true }) parent_id: string | null;
  @Column({ type: 'integer', default: 0 }) sort_order: number;
  /** 언어 코드 → 화면 이름. 번역 함수에 넣지 않는다. */
  @Column({ type: 'simple-json', nullable: true }) titles: Record<string, string> | null;
  @Column({ type: 'integer', nullable: true }) expect_seconds: number | null;
  @Column({ type: 'boolean', default: false }) repeatable: boolean;
  @Column({ type: 'varchar', default: '' }) since: string;
  @Column({ type: 'varchar', nullable: true }) alias_of: string | null;
  @Column({ type: 'varchar', nullable: true }) retired_in: string | null;
  /** catalog(게임이 올림) · alias · retired */
  @Column({ type: 'varchar', default: 'catalog' }) source: string;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
