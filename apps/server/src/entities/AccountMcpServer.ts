import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * An MCP server that every session and run AWB starts for this account gets, next to AWB's own
 * (docs/session-mcp-servers.md). The definition is encrypted as a whole: an address or an argument can
 * hold a token just as a header or an environment variable does.
 */
@Entity('account_mcp_servers')
@Index(['account_id', 'name'], { unique: true })
export class AccountMcpServer {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar' })
  account_id: string;

  /** What the CLI calls the server. Its tools are named after it, e.g. `mcp__<name>__<tool>`. */
  @Column({ type: 'varchar' })
  name: string;

  /** JSON of `McpServerDefinition` (common/account-mcp-servers.ts). */
  @Column({ type: 'text' })
  encrypted_data: string;

  @Column({ type: 'boolean', default: true })
  enabled: boolean;

  /** The Runtime Hosts that get it. null = every host of the account, also those paired later. */
  @Column({ type: 'simple-json', nullable: true, default: null })
  host_ids: string[] | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
