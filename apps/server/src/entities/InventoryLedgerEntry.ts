import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * 재고 원장(docs/inventory.md). 추가만 한다 — 고치거나 지우지 않는다.
 *
 * 수량 변경은 델타 세 개로 적는다: on_hand(위치의 보유), reserved(예약), lent(대여).
 * 품목·위치·예약의 현재 값은 같은 트랜잭션에서 갱신한 집계이고, 언제든 이 델타 합과 대조할 수
 * 있다(InventoryService.reconcile). 품목·위치 정보 변경도 델타 0 인 행으로 남겨 이력이 끊기지 않는다.
 */
@Entity('inventory_ledger_entries')
@Index('idx_inventory_ledger_account_created', ['account_id', 'created_at'])
@Index('idx_inventory_ledger_item', ['account_id', 'item_id', 'item_seq'])
@Index('idx_inventory_ledger_project', ['account_id', 'project_id', 'created_at'])
@Index('idx_inventory_ledger_reservation', ['reservation_id'])
@Index('idx_inventory_ledger_operation', ['operation_id', 'line'])
export class InventoryLedgerEntry {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) operation_id: string;
  /** 같은 요청 안의 순서. */
  @Column({ type: 'integer', default: 0 }) line: number;
  @Column({ type: 'varchar' }) kind: string;
  @Column({ type: 'varchar', nullable: true, default: null }) item_id: string | null;
  /** 그 품목의 stock_version — 품목 안에서 원장의 정확한 순서. */
  @Column({ type: 'integer', nullable: true, default: null }) item_seq: number | null;
  @Column({ type: 'varchar', nullable: true, default: null }) location_id: string | null;
  @Column({ type: 'varchar', nullable: true, default: null }) unit_id: string | null;
  @Column({ type: 'varchar', nullable: true, default: null }) reservation_id: string | null;
  @Column({ type: 'varchar', nullable: true, default: null }) project_id: string | null;
  @Column({ type: 'integer', default: 0 }) on_hand_delta: number;
  @Column({ type: 'integer', default: 0 }) reserved_delta: number;
  @Column({ type: 'integer', default: 0 }) lent_delta: number;
  @Column({ type: 'integer', nullable: true, default: null }) location_on_hand_after: number | null;
  @Column({ type: 'integer', nullable: true, default: null }) item_on_hand_after: number | null;
  @Column({ type: 'integer', nullable: true, default: null }) item_reserved_after: number | null;
  /** 실사(stocktake) 때 센 수량. */
  @Column({ type: 'integer', nullable: true, default: null }) counted_qty: number | null;
  /** 대여 받은 사람. */
  @Column({ type: 'varchar', default: '' }) counterparty: string;
  @Column({ type: 'text', default: '' }) note: string;
  /** 정보 변경의 전후 값(JSON). 비밀 값은 들어오지 않는다 — 입력 검증이 거절한다. */
  @Column({ type: 'text', default: '' }) detail: string;
  @Column({ type: 'varchar' }) actor_type: 'user' | 'agent';
  @Column({ type: 'varchar' }) actor_id: string;
  @Column({ type: 'varchar', default: '' }) actor_name: string;
  @CreateDateColumn() created_at: Date;
}
