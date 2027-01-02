import type { Repository } from 'typeorm';
import { parseMcpServerDefinition, type McpServerDefinition } from '../../common/account-mcp-servers';
import type { AccountMcpServer } from '../../entities/AccountMcpServer';
import { decryptStrict } from '../../services/encryption.service';

/** One server as the Runtime Host gets it, secrets included — `AccountMcpServer` in apps/agent-manager/src/lib/account-mcp-servers.ts. */
export type McpServerLaunch = { id: string; name: string } & McpServerDefinition;

/** null = the row cannot be read: the encryption key changed or the row is damaged. */
export function storedMcpDefinition(row: Pick<AccountMcpServer, 'encrypted_data'>): McpServerDefinition | null {
  try {
    return parseMcpServerDefinition(decryptStrict(row.encrypted_data));
  } catch {
    return null;
  }
}

/** The MCP servers a session or run on this host gets. Rows that cannot be read are named, not dropped silently. */
export async function loadAccountMcpServers(
  repo: Pick<Repository<AccountMcpServer>, 'find'>,
  accountId: string,
  hostId: string,
): Promise<{ servers: McpServerLaunch[]; unreadable: Array<{ name: string; reason: string }> }> {
  const rows = await repo.find({ where: { account_id: accountId, enabled: true }, order: { name: 'ASC' } });
  const servers: McpServerLaunch[] = [];
  const unreadable: Array<{ name: string; reason: string }> = [];
  for (const row of rows) {
    if (row.host_ids && !row.host_ids.includes(hostId)) continue;
    const definition = storedMcpDefinition(row);
    if (definition) servers.push({ id: row.id, name: row.name, ...definition });
    else unreadable.push({ name: row.name, reason: 'MCP server could not be decrypted — enter it again in Settings → Session MCP servers' });
  }
  return { servers, unreadable };
}
