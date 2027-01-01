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
import { ProjectInputError, type ProjectAutoAgents } from '../../projects/projects.service';
import { PROJECT_COMPLETION_VALUES } from '../../../common/project-completion';
import { MAX_TAGS, MAX_TAG_LENGTH } from '../../../common/tags';
import { AUTO_INTERVAL_MAX_HOURS, AUTO_INTERVAL_MIN_HOURS } from '../../../common/auto-run-options';
import { AgentSessionError } from '../../agent-sessions/agent-sessions.service';
import { AutoRunError } from '../../auto-runs/auto-run-error';
import type { ProjectOptionsInput } from '../../auto-runs/auto-runs.service';
import type { ToolContext } from './context';

const AUTO_OPTIONS = ['auto_improve', 'auto_qa', 'auto_min_interval_hours', 'auto_agents'] as const;

/**
 * Who may change the auto-run options is decided with live session state, which only the integrated server has. Returns what
 * has to be saved together with the project: the agents, once they are checked and ready.
 */
async function prepareAutoOptions(ctx: ToolContext, caller: ReturnType<typeof getCallerAgent>, accountId: string, args: ProjectOptionsInput, existing: Project | null): Promise<ProjectAutoAgents> {
  if (!AUTO_OPTIONS.some((key) => args[key] !== undefined)) return {};
  if (!ctx.autoRunsService) throw new AutoRunError(409, 'unavailable', 'The auto-run options need the NestJS-integrated AWB server.');
  const agents = await ctx.autoRunsService.prepareProjectOptions(caller, accountId, args, existing);
  return agents === undefined ? {} : { auto_agent_ids: agents };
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
    'instructions, default assignee, the auto-run options (auto_improve, auto_qa, auto_min_interval_hours, auto_agents with null = the common agents; state in get_auto_runs) and `host_folders` — the main clone folder on each Runtime Host. ' +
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
    'auto_improve and auto_qa let auto-run agents work on the project by themselves (docs: get_auto_runs): the common agents designated with save_auto_agent, or only those in auto_agents. ' +
    'A registered operator may turn them on or change the interval or the agents only in a turn the user started; an auto run may not change them.',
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
      auto_agents: z.array(z.string().min(1)).nullable().optional()
        .describe('Who takes turns on this project, and only they: IDs or exact names of Agent templates (`templates` in get_auto_runs) or of auto-run agents. Replaces the whole list. ' +
          'One that is not a common agent works only on the projects that choose it. Each needs a project folder on its Host (host_folders; may be given in the same call). ' +
          'null or [] = back to the common agents. Counts from the next run; if they cannot work, the common agents do not step in'),
      host_folders: z.array(z.object({ host_id: z.string(), path: z.string() })).optional(),
    },
    async (args, extra: { sessionId?: string }) => {
      const caller = getCallerAgent(extra);
      try {
        let accountId: string;
        let projectId: string;
        let auto: ProjectAutoAgents;
        if (args.project_id) {
          const existing = await projectsService.get(args.project_id);
          if (!existing) return err('Project not found');
          accountId = existing.account_id;
          if (!(await callerCanAccessAccount(dataSource, caller, accountId))) return err('Project not found');
          auto = await prepareAutoOptions(ctx, caller, accountId, args, existing);
          projectId = (await projectsService.update(args.project_id, accountId, args, auto)).id;
        } else {
          accountId = args.account_id || caller?.accountId || '';
          if (!accountId) return err('account_id is required');
          if (!(await callerCanAccessAccount(dataSource, caller, accountId))) return err('Unauthorized: caller does not belong to this account');
          auto = await prepareAutoOptions(ctx, caller, accountId, args, null);
          projectId = (await projectsService.create(accountId, args, auto)).id;
        }
        for (const folder of args.host_folders || []) {
          if (folder.path.trim()) await projectsService.setHostFolder(projectId, accountId, folder.host_id, folder.path);
          else await projectsService.clearHostFolder(projectId, accountId, folder.host_id);
        }
        if (auto.auto_agent_ids !== undefined) ctx.autoRunsService!.lookSoon(accountId);
        const project = await projectsService.get(projectId);
        return ok(project ? await projectsService.view(project) : null);
      } catch (e: any) {
        if (e instanceof ProjectInputError || e instanceof AutoRunError || e instanceof AgentSessionError) return err(e.message, { code: e.code });
        throw e;
      }
    },
  );
}
