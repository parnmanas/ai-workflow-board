import { Check, Column, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 품목 × 위치의 현재 보유 수량. 원장에서 그 위치의 on_hand 델타 합과 같다(reconcile 이 대조한다).
 * 쓰기는 품목 행을 잠근 트랜잭션 안에서만 한다.
 */
@Entity('inventory_balances')
@Index('uq_inventory_balances_item_location', ['item_id', 'location_id'], { unique: true })
@Index('idx_inventory_balances_account_location', ['account_id', 'location_id'])
@Check('chk_inventory_balances_on_hand', 'qty_on_hand >= 0')
export class InventoryBalance {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) item_id: string;
  @Column({ type: 'varchar' }) location_id: string;
  @Column({ type: 'integer', default: 0 }) qty_on_hand: number;
  @UpdateDateColumn() updated_at: Date;
}
