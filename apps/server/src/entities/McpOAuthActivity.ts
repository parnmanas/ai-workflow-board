import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type McpOAuthOutcome = 'issued' | 'refreshed' | 'invalid_scope' | 'invalid_target' | 'refresh_reused' | 'refresh_expired' | 'access_expired' | 'access_removed' | 'revoked';
export type McpOAuthRequestedScope = 'omitted' | 'with_offline_access' | 'without_offline_access';

/** Verified grant events only. Never store bearer credentials or untrusted request parameters. */
@Entity('mcp_oauth_activity')
@Index(['user_id', 'account_id', 'at'])
@Index(['at'])
@Index(['grant_id', 'observed_access_version'], { unique: true })
export class McpOAuthActivity {
  @PrimaryGeneratedColumn('uuid') id: string;
  // varchar like every non-PK id: pre-sync casts non-PK uuid columns to varchar on each Postgres boot.
  @Column('varchar') grant_id: string;
  @Column('varchar') user_id: string;
  @Column('varchar') account_id: string;
  @Column('varchar') client_name: string;
  @Column({ type: Date }) at: Date;
  @Column('varchar') outcome: McpOAuthOutcome;
  @Column({ type: 'varchar', nullable: true }) requested_scope: McpOAuthRequestedScope | null;
  @Column({ type: 'int', nullable: true }) observed_access_version: number | null;
}
