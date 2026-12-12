import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { accountCheckView } from '../../agent-sessions/project-check';
import { err, ok } from '../shared/helpers';
import { getCallerAgent } from '../shared/session-auth';
import type { ToolContext } from './context';

/** Project check (docs/project-check.md) — the same collection the operator's scheduled check uses. */
export function registerHostProjectCheckTools(server: McpServer, ctx: ToolContext): void {
  server.tool(
    'check_host_projects',
    'Check the git repositories on your account’s Runtime Hosts for unfinished work: uncommitted and untracked files, unpushed commits, ' +
    'commits behind the remote, stashes, leftover worktrees, detached HEAD, a merge/rebase/cherry-pick in progress, and unpushed local branches. ' +
    'Scope per Host: the project folders registered in AWB plus the working folders of sessions used in the last 30 days. ' +
    'Each Host’s Agent Manager only reads (it never fetches; it asks the remote for branch tips), so this is safe to call any time; it can take up to two minutes. ' +
    'Returns each Host with status (checked, or offline/unsupported/timeout/failed = not checked) and the repositories that have something left. ' +
    'Zero counts, empty lists and false flags are omitted. in_use=true means a session is mid-turn in that repository, so its state is still changing. ' +
    'leftovers "behind" alone means the clone only needs a pull. Requires a full-scope Host key and an owner with agent_sessions.use; only your account’s Hosts are checked. Read-only.',
    {
      manager_id: z.string().uuid().optional().describe('One Host from list_session_hosts; default: every Host of your account.'),
      remote: z.boolean().optional().describe('Ask each remote for its branch tips so ahead/behind is current (default true). false compares against the last fetch only and is faster.'),
      include_clean: z.boolean().optional().describe('Also list repositories with nothing left (default false: only their count).'),
    },
    { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ manager_id, remote, include_clean }, extra) => {
      if (!ctx.projectCheckService) return err('Project checks require the NestJS-integrated AWB server.');
      try {
        const check = await ctx.projectCheckService.checkForCaller(getCallerAgent(extra), { manager_id, remote });
        return ok(accountCheckView(check, { include_clean }));
      } catch (error: any) {
        return err(error?.message || 'Project check failed', { code: error?.code, status: error?.status });
      }
    },
  );
}
