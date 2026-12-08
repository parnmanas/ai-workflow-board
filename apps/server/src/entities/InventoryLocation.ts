import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** 보관 위치(창고·선반·차량 …). Account 소유. 비어 있을 때만 보관 처리(archive)할 수 있다. */
@Entity('inventory_locations')
@Index('uq_inventory_locations_account_code', ['account_id', 'code'], { unique: true })
@Index('idx_inventory_locations_account_name', ['account_id', 'archived', 'name'])
export class InventoryLocation {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) code: string;
  @Column({ type: 'varchar' }) name: string;
  @Column({ type: 'text', default: '' }) description: string;
  @Column({ type: 'integer', default: 0 }) revision: number;
  @Column({ type: 'boolean', default: false }) archived: boolean;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
