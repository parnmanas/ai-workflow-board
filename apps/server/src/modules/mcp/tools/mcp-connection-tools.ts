import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Account } from '../../../entities/Account';
import { ApiKey } from '../../../entities/ApiKey';
import { RuntimeHost } from '../../../entities/RuntimeHost';
import { User } from '../../../entities/User';
import { err, ok } from '../shared/helpers';
import { getCallerAgent } from '../shared/session-auth';
import type { ToolContext } from './context';

export function registerMcpConnectionTools(server: McpServer, ctx: ToolContext) {
  const oauth = ctx.mcpOAuthService;
  if (!oauth) return;
  server.tool(
    'get_mcp_connection_diagnostics',
    'Read MCP app connection status and recent OAuth events for the owner of this paired Runtime Host’s account. Requires its full-scope Host key.',
    {}, { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (_args, extra) => {
      const caller = getCallerAgent(extra);
      const denied = 'An active paired Host key and account owner are required.';
      if (caller?.source !== 'db' || caller.scope !== 'full' || caller.runtimeKey || !caller.accountId || !caller.agentId || !caller.keyId) {
        return err(denied);
      }
      const owner = await ctx.dataSource.getRepository(User).createQueryBuilder('owner')
        .innerJoin(Account, 'account', 'account.owner_user_id = CAST(owner.id AS varchar) AND account.id = :accountId')
        .innerJoin(RuntimeHost, 'host', 'host.account_id = CAST(account.id AS varchar) AND host.id = :hostId AND host.is_active = 1')
        .innerJoin(ApiKey, 'k', 'k.account_id = host.account_id AND k.host_id = CAST(host.id AS varchar) AND k.id = :keyId')
        .where('owner.status = :status AND k.scope = :scope AND k.is_active = 1 AND (k.expires_at IS NULL OR k.expires_at > :now)')
        .setParameters({ accountId: caller.accountId, hostId: caller.agentId, keyId: caller.keyId, status: 'active', scope: 'full', now: new Date() })
        .select('owner.id', 'id').getRawOne<{ id: string }>();
      if (!owner) return err(denied);
      return ok(await oauth.diagnostics(owner.id, caller.accountId));
    },
  );
}
