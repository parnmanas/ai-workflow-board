import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PERMISSIONS } from '../../../common/types/permissions';
import { resolveSessionCaller } from '../../agent-sessions/session-caller';
import { readOperators, sessionCheckerOf } from '../../voice/operator-config';
import { err, ok } from '../shared/helpers';
import { getCallerAgent } from '../shared/session-auth';
import type { ToolContext } from './context';

export function registerHostSessionCheckTools(server: McpServer, ctx: ToolContext): void {
  server.tool(
    'configure_host_session_checks',
    'Enable or disable hourly and manager-start session checks of all this account’s Hosts by its dedicated session-check operator (chosen in the operator settings). Uses the published built-in awb-session-status-check skill. Preserves manual skill pins.',
    { enabled: z.boolean() },
    async ({ enabled }, extra) => {
      const caller = getCallerAgent(extra);
      if (!ctx.skillsService || !ctx.sessionDirectoryService) return err('Host session checks require the integrated AWB server.');
      if (caller?.source !== 'db' || !caller.agentSessionId) return err('Use an AWB native session on your Runtime Host.', { code: 'native_session_required' });
      try {
        const who = await resolveSessionCaller(ctx.dataSource, caller, [PERMISSIONS.MANAGE_AGENTS, PERMISSIONS.MANAGE_ACTIONS]);
        await ctx.sessionDirectoryService.requireNativeExecution(who, caller.agentSessionId);
        const state = await ctx.skillsService.configureHostSessionChecks(who.accountId, enabled);
        const checker = sessionCheckerOf(await readOperators(ctx.dataSource), who.accountId);
        return ok({
          ...state,
          session_checker: checker ? { id: checker.id, name: checker.name, manager_id: checker.manager_id, cli: checker.cli } : null,
          ...(state.enabled && !checker ? { warning: 'No session-check operator is chosen, so no checks run. Mark one operator as the session checker in its operator settings.' } : {}),
        });
      } catch (error: any) {
        return err(error?.message || 'Host session check configuration failed.', { code: error?.code, status: error?.status });
      }
    },
  );
}
