import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PersonalVaultService } from '../../site-access/personal-vault.service';
import { SiteAccessService } from '../../site-access/site-access.service';
import { getCallerAgent } from '../shared/session-auth';
import { ok, err } from '../shared/helpers';
import type { ToolContext } from './context';

export function registerSiteAccessTools(server: McpServer, ctx: ToolContext) {
  const service = new SiteAccessService(ctx.dataSource);
  const vault = new PersonalVaultService(ctx.dataSource);
  server.tool(
    'site_action',
    'Use logins to list login targets and environment variable names granted to this Host (write/full). Use list/request/poll for one-use site permissions with owner approval.',
    { mode: z.enum(['logins', 'list', 'request', 'poll']), id: z.string().uuid().optional() },
    async ({ mode, id }, extra) => {
      const auth = getCallerAgent(extra);
      if (auth?.source !== 'db' || !auth.accountId || !auth.agentId || !auth.keyId) return err('Site action unavailable');
      if (mode === 'logins') {
        if (id || !['write', 'full'].includes(auth.scope || '')) return err('Site action unavailable');
        try { return ok(await vault.agentMetadata(auth.accountId, auth.agentId, auth.keyId)); }
        catch { return err('Site action unavailable'); }
      }
      if (!auth.runtimeKey || !['read', 'write', 'full'].includes(auth.scope || '')) return err('Site action unavailable');
      const caller = {
        accountId: auth.accountId,
        hostId: auth.agentId,
        runtimeKeyId: auth.keyId,
        runtimeIdentity: auth.runtimeKey,
      };
      try {
        if (mode === 'list' && !id) return ok(await service.listGrants(caller));
        if (mode === 'list' || !id) return err('Invalid site action');
        return ok(await (mode === 'request' ? service.requestAction(caller, id) : service.poll(caller, id)));
      } catch {
        return err('Site action unavailable');
      }
    },
  );
}
