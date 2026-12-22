import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PERMISSIONS } from '../../../common/types/permissions';
import { resolveSessionCaller, type SessionCaller } from '../../agent-sessions/session-caller';
import type { SkillsService } from '../../skills/skills.service';
import { err, ok } from '../shared/helpers';
import { getCallerAgent } from '../shared/session-auth';
import type { ToolContext } from './context';

const CALLER_RULE = 'Caller: an AWB native session on your Runtime Host, acting as the account owner, who needs Manage Agents. Ticket runs use propose_skill_change.';
const SLUG = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

/**
 * Skill 카탈로그 쓰기(docs/skills.md "MCP로 카탈로그 관리"). 사람이 화면에서 하던 생성·게시·배정을
 * 소유자가 AWB 에서 연 네이티브 세션에도 연다. 경계는 configure_host_session_checks 와 같다 — Host 키의
 * 네이티브 세션 + 계정 소유자의 agent_sessions.use · admin.agents. 티켓 런(실행 키)은 여전히 제안만 한다.
 */
export function registerSkillCatalogTools(server: McpServer, ctx: ToolContext): void {
  async function run(extra: unknown, operation: (who: SessionCaller, skills: SkillsService) => Promise<unknown>) {
    const caller = getCallerAgent(extra as any);
    if (!ctx.skillsService || !ctx.sessionDirectoryService) return err('Skill catalog tools require the integrated AWB server.');
    if (caller?.source !== 'db' || !caller.agentSessionId) {
      return err('Use an AWB native session on your Runtime Host.', { code: 'native_session_required' });
    }
    try {
      const who = await resolveSessionCaller(ctx.dataSource, caller, [PERMISSIONS.MANAGE_AGENTS]);
      await ctx.sessionDirectoryService.requireNativeExecution(who, caller.agentSessionId);
      return ok(await operation(who, ctx.skillsService));
    } catch (error: any) {
      return err(error?.message || 'Skill request failed.', { code: error?.code, status: error?.status });
    }
  }

  server.tool(
    'list_skills',
    `List the account's skills and the global ones it can use, with latest version numbers and every shared, project and runtime assignment. A global row hidden by an account skill of the same slug is shadowed. No bodies; read assigned text with get_skill. ${CALLER_RULE}`,
    {},
    async (_args, extra) => run(extra, (who, skills) => skills.catalog(who.accountId)),
  );

  server.tool(
    'save_skill',
    `Create or update an account skill by slug. A new slug creates version 1; a changed body or support files append an immutable version (assignments keep their pin until assign_skill); identical content returns the existing version. support_files replace the previous files. name and description update the catalog entry. Refuses slugs only a global skill uses (fork it in Knowledge → Skills first) and quarantined skills. ${CALLER_RULE}`,
    {
      slug: SLUG,
      name: z.string().min(1).max(200).optional(),
      description: z.string().max(2000).optional().describe('When to use it; shown in skill indexes.'),
      body: z.string().min(1).describe('SKILL.md text, max 128 KiB.'),
      support_files: z.array(z.object({ path: z.string(), content: z.string() })).optional()
        .describe('Relative paths; 64 KiB per file, 512 KiB per skill.'),
    },
    async (args, extra) => run(extra, async (who, skills) => {
      const saved = await skills.saveBySlug(who.accountId, args, who.owner.id);
      return {
        action: saved.action,
        metadata_updated: saved.metadata_updated,
        skill: {
          id: saved.skill.id,
          slug: saved.skill.slug,
          name: saved.skill.name,
          description: saved.skill.description,
          scope: saved.skill.scope,
        },
        version: { id: saved.version.id, version: saved.version.version, digest: saved.version.digest },
      };
    }),
  );

  server.tool(
    'assign_skill',
    `Pin a skill version (default latest) for the whole account (scope account, shown as Shared) or one project (scope project + project_id). Re-assigning a target re-pins it; a project pin beats a shared one; started ticket runs keep their pin. ${CALLER_RULE}`,
    {
      slug: SLUG,
      version: z.number().int().min(1).optional(),
      scope: z.enum(['account', 'project']),
      project_id: z.string().optional(),
    },
    async ({ slug, version, scope, project_id }, extra) => run(extra, async (who, skills) => {
      if (scope === 'project' && !project_id) {
        throw Object.assign(new Error('project_id is required when scope is "project".'), { status: 400, code: 'project_required' });
      }
      return skills.assignBySlug(
        who.accountId,
        { slug, version, target: scope === 'project' ? { scope, project_id } : { scope } },
        who.owner.id,
      );
    }),
  );

  server.tool(
    'unassign_skill',
    `Remove a skill assignment by id (from list_skills or assign_skill). Started runs keep their pin. ${CALLER_RULE}`,
    { assignment_id: z.string().min(1) },
    async ({ assignment_id }, extra) => run(extra, (who, skills) => skills.unassign(who.accountId, assignment_id)),
  );
}
