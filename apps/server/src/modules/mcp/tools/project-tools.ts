/**
 * Project MCP tools (docs/tickets.md).
 *
 * Tools: list_projects, get_project, save_project
 *
 * A project is one repository plus its main clone folder on each Runtime
 * Host. Agents read it to know where a project lives on THEIR host
 * (`host_folders`) before working on it.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ok, err } from '../shared/helpers';
import { getCallerAgent } from '../shared/session-auth';
import { callerCanAccessAccount } from '../shared/authz';
import type { Project } from '../../../entities/Project';
import { ProjectInputError } from '../../projects/projects.service';
import { PROJECT_COMPLETION_VALUES } from '../../../common/project-completion';
import { MAX_TAGS, MAX_TAG_LENGTH } from '../../../common/tags';
import { AUTO_INTERVAL_MAX_HOURS, AUTO_INTERVAL_MIN_HOURS } from '../../../common/auto-run-options';
import { AgentSessionError } from '../../agent-sessions/agent-sessions.service';
import { AutoRunError } from '../../auto-runs/auto-run-error';
import type { ToolContext } from './context';

const AUTO_OPTIONS = ['auto_improve', 'auto_qa', 'auto_min_interval_hours'] as const;

/** Who may change the auto-run options is decided with live session state, which only the integrated server has. */
async function guardAutoOptions(ctx: ToolContext, caller: ReturnType<typeof getCallerAgent>, accountId: string, args: Record<string, unknown>, existing: Project | null): Promise<void> {
  if (!AUTO_OPTIONS.some((key) => args[key] !== undefined)) return;
  if (!ctx.autoRunsService) throw new AutoRunError(409, 'unavailable', 'The auto-run options need the NestJS-integrated AWB server.');
  await ctx.autoRunsService.guardProjectOptions(caller, accountId, args, existing);
}

export function registerProjectTools(server: McpServer, ctx: ToolContext): void {
  const { dataSource, projectsService } = ctx;

  server.tool(
    'list_projects',
    'List the projects (repositories) of a account, each with its tags and its main clone folder per Runtime Host (`host_folders`).',
    { account_id: z.string().optional().describe('Account (defaults to the caller\'s account)') },
    async ({ account_id }, extra: { sessionId?: string }) => {
      const caller = getCallerAgent(extra);
      const account = account_id || caller?.accountId || '';
      if (!account) return err('account_id is required');
      if (!(await callerCanAccessAccount(dataSource, caller, account))) return err('Unauthorized: caller does not belong to this account');
      return ok(await projectsService.list(account));
    },
  );

  server.tool(
    'get_project',
    'Get one project: repository url, default branch, use_pr, completion_default (how far work handed to a session goes: commit, push or deploy), ' +
    'instructions, default assignee, the auto-run options (auto_improve, auto_qa, auto_min_interval_hours; state in get_auto_runs) and `host_folders` — the main clone folder on each Runtime Host. ' +
    'When you work on this project on a host that has a folder, that folder is the project\'s canonical checkout there.',
    { project_id: z.string().describe('Project ID') },
    async ({ project_id }, extra: { sessionId?: string }) => {
      const project = await projectsService.get(project_id);
      if (!project) return err('Project not found');
      if (!(await callerCanAccessAccount(dataSource, getCallerAgent(extra), project.account_id))) {
        return err('Project not found');
      }
      return ok(await projectsService.view(project));
    },
  );

  server.tool(
    'save_project',
    'Create (omit project_id) or update a project. `host_folders` sets the main clone folder per Runtime Host ' +
    '(absolute path on that host; an empty path removes the entry). Requires access to the project\'s account. ' +
    'auto_improve and auto_qa let the agents designated with save_auto_agent work on the project by themselves (docs: get_auto_runs). ' +
    'A registered operator may turn them on or change the interval only in a turn the user started; an auto run may not change them.',
    {
      project_id: z.string().optional().describe('Omit to create'),
      account_id: z.string().optional().describe('Account for a new project (defaults to the caller\'s account)'),
      name: z.string().optional(),
      description: z.string().optional(),
      tags: z.array(z.string().max(MAX_TAG_LENGTH)).max(MAX_TAGS).optional().describe('Replaces all tags of the project, without "#"'),
      repo_url: z.string().optional(),
      default_branch: z.string().optional(),
      credential_id: z.string().nullable().optional(),
      clone_policy: z.record(z.string(), z.any()).nullable().optional(),
      use_pr: z.boolean().optional().describe('Land through pull requests instead of direct fast-forward merges'),
      completion_default: z.enum(PROJECT_COMPLETION_VALUES).optional().describe(
        'How far work handed to a native CLI session in this project\'s folder goes by default: ' +
        '"commit" = commit locally, do not push (the default); "push" = commit and push; "deploy" = commit, push and deploy.',
      ),
      instructions: z.string().optional().describe('Shown to every agent working on the project (build/test commands, conventions)'),
      default_assignee: z.record(z.string(), z.any()).nullable().optional().describe('RuntimeSpec applied to new tickets of this project that name no assignee'),
      auto_improve: z.boolean().optional().describe('Auto improvement: AWB regularly opens a session that finds and makes an improvement'),
      auto_qa: z.boolean().optional().describe('Auto QA: AWB regularly opens a session that tests the project and fixes defects'),
      auto_min_interval_hours: z.number().int().min(AUTO_INTERVAL_MIN_HOURS).max(AUTO_INTERVAL_MAX_HOURS).nullable().optional()
        .describe('Minimum hours since the last commit and the last auto run; null = the account setting (72)'),
      host_folders: z.array(z.object({ host_id: z.string(), path: z.string() })).optional(),
    },
    async (args, extra: { sessionId?: string }) => {
      const caller = getCallerAgent(extra);
      try {
        let accountId: string;
        let projectId: string;
        if (args.project_id) {
          const existing = await projectsService.get(args.project_id);
          if (!existing) return err('Project not found');
          accountId = existing.account_id;
          if (!(await callerCanAccessAccount(dataSource, caller, accountId))) return err('Project not found');
          await guardAutoOptions(ctx, caller, accountId, args, existing);
          projectId = (await projectsService.update(args.project_id, accountId, args)).id;
        } else {
          accountId = args.account_id || caller?.accountId || '';
          if (!accountId) return err('account_id is required');
          if (!(await callerCanAccessAccount(dataSource, caller, accountId))) return err('Unauthorized: caller does not belong to this account');
          await guardAutoOptions(ctx, caller, accountId, args, null);
          projectId = (await projectsService.create(accountId, args)).id;
        }
        for (const folder of args.host_folders || []) {
          if (folder.path.trim()) await projectsService.setHostFolder(projectId, accountId, folder.host_id, folder.path);
          else await projectsService.clearHostFolder(projectId, accountId, folder.host_id);
        }
        const project = await projectsService.get(projectId);
        return ok(project ? await projectsService.view(project) : null);
      } catch (e: any) {
        if (e instanceof ProjectInputError || e instanceof AutoRunError || e instanceof AgentSessionError) return err(e.message, { code: e.code });
        throw e;
      }
    },
  );
}
