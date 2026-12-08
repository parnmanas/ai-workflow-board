import { Check, Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 물품 하나(docs/inventory.md). Account 가 소유한다 — 프로젝트는 예약에서 참조만 한다.
 *
 * - `kind = 'quantity'` 수량형(부품·소모품): 위치별 잔량(InventoryBalance)으로 센다.
 * - `kind = 'unit'` 개체형(공구·장비): 개체(InventoryUnit) 하나가 1이다. 위치별 잔량도 함께 유지한다.
 *
 * `qty_*` 는 원장(InventoryLedgerEntry)의 델타 합과 같아야 하는 집계다. 모든 재고 변경은 이 행을
 * 먼저 잠그고(Postgres `FOR UPDATE`, sql.js 는 큐가 직렬화) 원장과 같은 트랜잭션에서 갱신한다.
 * CHECK 는 마지막 방어선이다 — 가용 수량(`qty_on_hand - qty_reserved`)은 음수가 될 수 없다.
 */
@Entity('inventory_items')
@Index('uq_inventory_items_account_sku', ['account_id', 'sku'], { unique: true })
@Index('idx_inventory_items_account_name', ['account_id', 'archived', 'name'])
@Check('chk_inventory_items_quantities', 'qty_on_hand >= 0 AND qty_reserved >= 0 AND qty_lent >= 0 AND qty_on_hand >= qty_reserved')
export class InventoryItem {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  /** 품번·자산 코드. 계정 안에서 유일하다. */
  @Column({ type: 'varchar' }) sku: string;
  @Column({ type: 'varchar' }) name: string;
  /** 제조사 모델명 — 목록에서 사진·위치·단위와 함께 보여 준다. */
  @Column({ type: 'varchar', default: '' }) model: string;
  @Column({ type: 'varchar' }) kind: 'quantity' | 'unit';
  /** 수량 단위(ea, m, box …). 개체형은 'ea'. */
  @Column({ type: 'varchar', default: 'ea' }) unit: string;
  @Column({ type: 'varchar', default: '' }) category: string;
  @Column({ type: 'text', default: '' }) description: string;
  /** 같은 계정의 이미지 Resource(type 'inventory_photo'). */
  @Column({ type: 'varchar', nullable: true, default: null }) photo_resource_id: string | null;
  /** 가용 수량이 이 값 이하이면 목록에서 '부족'으로 표시한다. 0 = 사용 안 함. */
  @Column({ type: 'integer', default: 0 }) reorder_point: number;
  @Column({ type: 'integer', default: 0 }) qty_on_hand: number;
  @Column({ type: 'integer', default: 0 }) qty_reserved: number;
  @Column({ type: 'integer', default: 0 }) qty_lent: number;
  /** 재고 변경마다 1씩 오른다. 원장 행의 item_seq 가 이 값이라 품목 안의 순서가 정확하다. */
  @Column({ type: 'integer', default: 0 }) stock_version: number;
  /** 품목 정보(이름·모델 …) 편집의 낙관적 동시성 번호. */
  @Column({ type: 'integer', default: 0 }) revision: number;
  @Column({ type: 'boolean', default: false }) archived: boolean;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
