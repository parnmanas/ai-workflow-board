import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type SiteOperation = 'read_repository' | 'star_repository';
export type GrantStatus = 'draft' | 'ready' | 'pending' | 'reserved' | 'completed' | 'revoked';

@Entity('site_action_grants')
@Index(['account_id', 'generation', 'status'])
export class SiteActionGrant {
  @PrimaryColumn('varchar') id: string;
  @Column('varchar') account_id: string;
  @Column('varchar') user_id: string;
  @Column('varchar') generation: string;
  @Column('varchar') process_id: string;
  @Column('varchar') host_id: string;
  @Column('varchar') runtime_key_id: string;
  @Column('varchar') runtime_identity: string;
  @Column('varchar') connection_id: string;
  @Column('varchar') repo_owner: string;
  @Column('varchar') repo_name: string;
  @Column('varchar') operation: SiteOperation;
  @Column('varchar') status: GrantStatus;
  @Column({ type: Date }) created_at: Date;
  @Column({ type: Date }) expires_at: Date;
  @Column({ type: Date, nullable: true }) approval_expires_at: Date | null;
  @Column({ type: 'varchar', nullable: true, select: false }) receipt_hash: string | null;
  @Column({ type: 'simple-json', nullable: true }) result: { outcome: 'success' | 'failed' | 'unknown'; stars?: number; private?: boolean; archived?: boolean } | null;
}
