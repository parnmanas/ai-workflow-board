import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * 재고 쓰기 요청 하나 — 멱등성 키의 주인. (account_id, idempotency_key) 가 유일하다.
 * 같은 키로 같은 요청을 다시 보내면 원래 결과를 돌려주고, 다른 내용이면 409 로 거절한다.
 * 트랜잭션의 첫 문장이 이 행을 넣으므로 Postgres 에서 동시에 같은 키가 오면 뒤의 것이 앞의
 * 커밋을 기다렸다가 유일성 위반으로 끝나고 원래 결과를 받는다.
 */
@Entity('inventory_operations')
@Index('uq_inventory_operations_account_key', ['account_id', 'idempotency_key'], { unique: true })
@Index('idx_inventory_operations_account_created', ['account_id', 'created_at'])
export class InventoryOperation {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) idempotency_key: string;
  @Column({ type: 'varchar' }) kind: string;
  /** 요청 본문의 sha256 — 같은 키의 다른 요청을 구별한다. */
  @Column({ type: 'varchar' }) request_hash: string;
  /** 만들어진 품목·위치·예약 id 등 — 재시도에 같은 대상을 돌려준다. */
  @Column({ type: 'varchar', nullable: true, default: null }) result_ref: string | null;
  @Column({ type: 'varchar' }) actor_type: 'user' | 'agent';
  @Column({ type: 'varchar' }) actor_id: string;
  @Column({ type: 'varchar', default: '' }) actor_name: string;
  @CreateDateColumn() created_at: Date;
}
