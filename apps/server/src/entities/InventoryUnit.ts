import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 개체형 품목의 개체 하나(시리얼·자산 태그). `in_stock` 이면 location_id 에 있고, `lent` 이면
 * borrower 에게 대여 중이며, `retired` 는 폐기·분실로 재고에서 빠진 상태다(행은 이력 때문에 남긴다).
 * reservation_id 는 프로젝트 예약이 잡아 둔 개체다 — 예약된 개체는 그 예약으로만 대여된다.
 */
@Entity('inventory_units')
@Index('uq_inventory_units_item_serial', ['item_id', 'serial'], { unique: true })
@Index('idx_inventory_units_account_item', ['account_id', 'item_id', 'status'])
@Index('idx_inventory_units_reservation', ['reservation_id'])
export class InventoryUnit {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) item_id: string;
  @Column({ type: 'varchar' }) serial: string;
  @Column({ type: 'varchar', default: 'in_stock' }) status: 'in_stock' | 'lent' | 'retired';
  @Column({ type: 'varchar', nullable: true, default: null }) location_id: string | null;
  @Column({ type: 'varchar', nullable: true, default: null }) reservation_id: string | null;
  @Column({ type: 'varchar', default: '' }) borrower: string;
  @Column({ type: 'varchar', nullable: true, default: null }) lent_at: string | null;
  @Column({ type: 'varchar', nullable: true, default: null }) due_at: string | null;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
