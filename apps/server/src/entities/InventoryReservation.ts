import { Check, Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 프로젝트 예약. 물품은 Account 소유이고 프로젝트는 같은 Account 의 것을 참조만 한다.
 * remaining 은 아직 잡혀 있는 수량이다 — 원장에서 이 예약의 reserved 델타 합과 같다.
 * 소진(consume)·대여로 쓰거나 해제(release)하면 줄고, 0 이 되면 닫힌다.
 */
@Entity('inventory_reservations')
@Index('idx_inventory_reservations_account_status', ['account_id', 'status', 'created_at'])
@Index('idx_inventory_reservations_project', ['account_id', 'project_id', 'status'])
@Index('idx_inventory_reservations_item', ['item_id', 'status'])
@Check('chk_inventory_reservations_quantities', 'remaining >= 0 AND consumed_qty >= 0 AND released_qty >= 0 AND remaining + consumed_qty + released_qty = quantity')
export class InventoryReservation {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) project_id: string;
  @Column({ type: 'varchar' }) item_id: string;
  @Column({ type: 'integer' }) quantity: number;
  @Column({ type: 'integer' }) remaining: number;
  @Column({ type: 'integer', default: 0 }) consumed_qty: number;
  @Column({ type: 'integer', default: 0 }) released_qty: number;
  @Column({ type: 'varchar', default: 'active' }) status: 'active' | 'fulfilled' | 'released';
  /** 필요한 날짜(YYYY-MM-DD) — 안내용. 예약은 해제·사용 전까지 유지된다. */
  @Column({ type: 'varchar', default: '' }) needed_by: string;
  @Column({ type: 'text', default: '' }) note: string;
  /** 예약을 요청한 사람(비서·요청자 이름) — 기록 주체(created_by)와 다를 수 있다. 안내용. */
  @Column({ type: 'varchar', default: '' }) requested_by: string;
  @Column({ type: 'varchar' }) created_by: string;
  @Column({ type: 'varchar', nullable: true, default: null }) closed_at: string | null;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
