import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PersonalVaultService } from '../../site-access/personal-vault.service';
import { getCallerAgent } from '../shared/session-auth';
import { ok, err } from '../shared/helpers';
import type { ToolContext } from './context';

export function registerSiteAccessTools(server: McpServer, ctx: ToolContext) {
  const vault = new PersonalVaultService(ctx.dataSource);
  server.tool(
    'site_action',
    'List central logins granted to this Runtime Host. Run the login program as `awb-agent-manager with-logins -- <command>` so it gets current grants (session env keeps launch-time values), and read the returned environment variable names there. Keep their values and verification codes out of tool arguments and output.',
    { mode: z.literal('logins') },
    async (_args, extra) => {
      const auth = getCallerAgent(extra);
      if (auth?.source !== 'db' || !auth.accountId || !auth.agentId || !auth.keyId || !['write', 'full'].includes(auth.scope || '')) {
        return err('A write or full Runtime Host key is required.');
      }
      try { return ok(await vault.agentMetadata(auth.accountId, auth.agentId, auth.keyId)); }
      catch { return err('Personal logins unavailable.'); }
    },
  );
}
