import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveSessionCaller } from '../../agent-sessions/session-caller';
import { cleanupPolicy } from '../../agent-sessions/session-cleanup.service';
import { err, ok } from '../shared/helpers';
import { getCallerAgent } from '../shared/session-auth';
import type { ToolContext } from './context';

const owner = 'Owner only. Requires a full-scope Host key or the owning account app with awb.manage and agent_sessions.use.';
const host = { manager_id: z.string().uuid() };
const scope = { manager_id: host.manager_id.optional().describe('Omit for account defaults.') };
const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

export function registerSessionCleanupTools(server: McpServer, ctx: ToolContext) {
  const call = (action: string) => async (args: Record<string, unknown>, extra: Parameters<typeof getCallerAgent>[0]) => {
    if (!ctx.sessionCleanupService) return err('Cleanup requires the integrated AWB server.');
    try {
      const who = await resolveSessionCaller(ctx.dataSource, getCallerAgent(extra));
      return ok(await ctx.sessionCleanupService.execute(who.accountId, who.owner.id, { ...args, action }));
    } catch (e: any) {
      return err(e.message || 'Session cleanup failed', { code: e.code, status: e.status });
    }
  };
  server.tool('get_session_cleanup', 'Read session retention defaults and optional Host override. ' + owner,
    scope, read, call('get'));
  server.tool('set_session_cleanup', 'Set account or Host retention. Null resets a Host override. Zero trash_days permanently removes expired sessions after the first run. ' + owner,
    { ...scope, policy: cleanupPolicy.nullable() }, call('set'));
  server.tool('preview_session_cleanup', 'Preview old sessions and bytes on a Host without changing files. ' + owner,
    host, read, call('preview'));
  server.tool('run_session_cleanup', 'Run cleanup now, including expired trash. May permanently delete records. ' + owner,
    host, { destructiveHint: true, readOnlyHint: false }, call('run'));
  server.tool('list_session_trash', 'Read a Host’s recoverable sessions and most recent cleanup result. ' + owner,
    host, read, call('trash'));
  server.tool('restore_session', 'Restore a session using its manager trash ID. ' + owner,
    { ...host, trash_id: z.string().uuid() }, call('restore'));
}
