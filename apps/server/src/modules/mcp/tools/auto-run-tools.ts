/**
 * Auto-run MCP tools (docs/auto-runs.md) — auto improvement and auto QA by voice or from any native session.
 *
 * Tools: get_auto_runs, list_auto_runs, save_auto_agent, delete_auto_agent, set_auto_runs, run_project_auto_now,
 * stop_auto_run, finish_auto_run. The per-project options are on save_project.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  AUTO_INTERVAL_MAX_HOURS, AUTO_INTERVAL_MIN_HOURS, AUTO_MAX_CONCURRENT_LIMIT, AUTO_MAX_PER_HOST_LIMIT, AUTO_MIN_FREE_GB_MAX, AUTO_RUN_KINDS,
} from '../../../common/auto-run-options';
import { resolveSessionCaller, type SessionCaller } from '../../agent-sessions/session-caller';
import { AUTO_RUN_RESULTS } from '../../auto-runs/auto-run-prompts';
import { runErrorText, skipText, unusableText } from '../../auto-runs/auto-run-text';
import type { AutoRunsService, AutoRunView } from '../../auto-runs/auto-runs.service';
import { err, ok } from '../shared/helpers';
import { getCallerAgent } from '../shared/session-auth';
import type { ToolContext } from './context';

const WHO = 'Requires a full-scope Host key or the owning account app with awb.manage, and an owner with agent_sessions.use; only your own account.';
const MORE = 'A registered operator may do this only in a turn the user started, and an auto run itself may not do it.';
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const explained = (run: AutoRunView | null) => run && { ...run, ...(run.error_code ? { error_text: runErrorText(run.error_code, 'en') } : {}) };
/** An agent or a template, with why it cannot be used in words. */
const usable = <T extends { problem: string | null; host_name: string }>(item: T) => ({ ...item, ...(item.problem ? { problem_text: unusableText(item.problem, item.host_name, 'en') } : {}) });

export function registerAutoRunTools(server: McpServer, ctx: ToolContext): void {
  const call = <T>(work: (service: AutoRunsService, args: T, who: SessionCaller, caller: ReturnType<typeof getCallerAgent>) => Promise<unknown>) =>
    async (args: T, extra: Parameters<typeof getCallerAgent>[0]) => {
      if (!ctx.autoRunsService) return err('Auto runs require the NestJS-integrated AWB server.');
      try {
        const caller = getCallerAgent(extra);
        return ok(await work(ctx.autoRunsService, args, await resolveSessionCaller(ctx.dataSource, caller), caller));
      } catch (error: any) {
        return err(error?.message || 'Auto-run call failed', { code: error?.code, status: error?.status });
      }
    };

  server.tool(
    'get_auto_runs',
    'Read the state of auto improvement and auto QA: whether everything is paused, the agents (the Agent template each follows in template_id, host, CLI, model, slots in use, why one is resting; ' +
    'common = it takes every project that has no agents of its own, projects = the projects that chose it), ' +
    'the Agent templates that can be chosen (`templates`; agent_id = the agent that follows it, problem = why it cannot be used), ' +
    'and each project that has an option on, with its agents (`agents`: null = the common ones, otherwise only those chosen for it), the Hosts that have its folder (`folder_hosts`), ' +
    'its last commit, last run and result, the run working on it now, and why it is being skipped (`reason`). ' +
    'session_path opens a run\'s session in AWB. Options are changed with save_project (auto_improve, auto_qa, auto_min_interval_hours, auto_agents). ' + WHO,
    {},
    READ,
    call(async (service, _args, who) => {
      const { settings, checking, agents, templates, projects } = await service.overview(who.accountId);
      const on = projects.filter((project) => project.auto_improve || project.auto_qa || project.running);
      return {
        settings, checking, agents: agents.map(usable), templates: templates.map(usable),
        projects: on.map((project) => ({
          ...project, last_run: explained(project.last_run), running: explained(project.running),
          ...(project.skip ? { reason: skipText(project.skip, 'en', settings.digest_timezone) } : {}),
        })),
        projects_with_both_options_off: projects.length - on.length,
      };
    }),
  );

  server.tool(
    'list_auto_runs',
    'List auto runs, newest first: project, kind, result, summary, decisions left for the user, proposals, error and the session (session_path). ' + WHO,
    {
      project_id: z.string().optional().describe('Only this project (list_projects)'),
      limit: z.number().int().min(1).max(100).optional().describe('Default 20'),
      before: z.string().optional().describe('next_before of the previous page'),
    },
    READ,
    call<{ project_id?: string; limit?: number; before?: string }>(async (service, args, who) => {
      const page = await service.history(who.accountId, args);
      return { ...page, runs: page.runs.map(explained) };
    }),
  );

  server.tool(
    'save_auto_agent',
    'Designate a common agent for auto runs (omit agent_id) or change an agent. Normally give only `template`: the agent then follows that registered Agent template, later edits included, and if one already follows it, that one is turned on and made common. ' +
    'The common agents take every project that has no agents of its own; to choose the agents of one project use save_project auto_agents instead. ' +
    'AWB opens its sessions in the project\'s folder on that Host, one project per slot. Changes count from the next run; a run that is working keeps what it started with. ' +
    'With several agents a project goes to one that did not do its last run, of another model if there is one; while that agent is off, resting or busy, another takes it at once. ' +
    `Only CLIs with a permission mode that never asks can be used. ${MORE} Turning an agent off (enabled=false alone) is always allowed; runs it already works on finish. ${WHO}`,
    {
      agent_id: z.string().optional().describe('From get_auto_runs; omit to add a common agent, or to make the one that follows `template` common'),
      template: z.string().optional().describe('Agent template to follow: ID or exact name (`templates` in get_auto_runs). It sets the name, Host, CLI, model and effort, so leave those out. "" = stop following and keep the present values'),
      name: z.string().optional().describe('Without a template. Unique in the account; default "<CLI> · <Host>"'),
      host_id: z.string().optional().describe('Runtime Host (manager_id in list_session_hosts). Required for a new agent without a template'),
      cli: z.string().optional().describe('CLI, e.g. claude or codex. Required for a new agent without a template'),
      model: z.string().optional().describe('Model value or name; "" = the CLI default'),
      effort: z.string().optional().describe('Effort level; "" = the CLI default'),
      credential: z.string().optional().describe('Login: credential ID or exact name; "" = the login set for this CLI on the Host'),
      max_concurrent: z.number().int().min(1).max(AUTO_MAX_CONCURRENT_LIMIT).optional().describe('How many projects it may work on at once (default 1); set_auto_runs max_per_host limits all agents of a Host together'),
      enabled: z.boolean().optional().describe('false = it takes no project at all, not even those that chose it'),
      common: z.boolean().optional().describe('false = take it out of the common agents; it goes on with the projects that chose it, and is off when there are none. true = make it common and turn it on'),
      end_rest: z.boolean().optional().describe('true = work again now although it is resting (usage limit, login problem, low disk)'),
    },
    call<{ agent_id?: string; end_rest?: boolean; enabled?: boolean } & Record<string, unknown>>(async (service, { agent_id, end_rest, ...input }, who, caller) => {
      const given = Object.keys(input).filter((key) => input[key] !== undefined);
      await service.guardChange(caller, who.owner.id, !(agent_id && !end_rest && given.length === 1 && input.enabled === false));
      if (end_rest && !agent_id) return Promise.reject(Object.assign(new Error('end_rest needs an agent_id.'), { code: 'invalid_value', status: 400 }));
      const saved = given.length || !end_rest ? await service.saveAgent(who.accountId, input, agent_id) : null;
      return usable(saved && !end_rest ? saved : await service.wakeAgent(who.accountId, agent_id!));
    }),
  );

  server.tool(
    'delete_auto_agent',
    'Remove an auto-run agent. Refused while it is working; its earlier runs stay in the history. projects_left = projects that had chosen only this agent: ' +
    `nothing starts there until you choose again with save_project auto_agents, so tell the user. ${MORE} ${WHO}`,
    { agent_id: z.string().describe('From get_auto_runs') },
    { destructiveHint: true, readOnlyHint: false },
    call<{ agent_id: string }>(async (service, { agent_id }, who, caller) => {
      await service.guardChange(caller, who.owner.id, true);
      return { deleted: agent_id, projects_left: await service.deleteAgent(who.accountId, agent_id) };
    }),
  );

  server.tool(
    'set_auto_runs',
    'Pause or resume all auto runs of the account, or change the shared settings. paused=true starts nothing new and lets the runs that are working finish; stop_running=true pauses and stops those too. ' +
    `Pausing and stopping are allowed in any turn. For the rest: ${MORE} ${WHO}`,
    {
      paused: z.boolean().optional(),
      stop_running: z.boolean().optional().describe('true = pause and stop every run that is working now; not together with paused=false'),
      min_interval_hours: z.number().int().min(AUTO_INTERVAL_MIN_HOURS).max(AUTO_INTERVAL_MAX_HOURS).optional()
        .describe('Default minimum time since a project\'s last commit and last run (72 = 3 days); a project can have its own on save_project'),
      min_free_gb: z.number().int().min(0).max(AUTO_MIN_FREE_GB_MAX).optional().describe('Do not start on a Host with less free disk space (GB)'),
      max_per_host: z.number().int().min(1).max(AUTO_MAX_PER_HOST_LIMIT).nullable().optional()
        .describe('How many auto runs may work at once on one Host, whichever agents they belong to; 1 = one after another. null = no limit (default)'),
      digest_hour: z.number().int().min(0).max(23).optional().describe('Hour of the daily report'),
      digest_timezone: z.string().optional().describe('IANA time zone of the daily report, e.g. Asia/Seoul'),
    },
    call<{ stop_running?: boolean; paused?: boolean } & Record<string, unknown>>(async (service, { stop_running, ...patch }, who, caller) => {
      const given = Object.keys(patch).filter((key) => patch[key] !== undefined);
      if (stop_running && patch.paused === false) return Promise.reject(Object.assign(new Error('stop_running=true also pauses, so it cannot be combined with paused=false.'), { code: 'invalid_value', status: 400 }));
      await service.guardChange(caller, who.owner.id, given.some((key) => !(key === 'paused' && patch.paused === true)));
      if (given.length || !stop_running) await service.saveSettings(who.accountId, patch);
      const stopped = stop_running ? await service.stopAll(who.accountId) : [];
      const { settings } = await service.overview(who.accountId);
      return { settings, ...(stop_running ? { stopping: stopped.map(({ id, project_name, status }) => ({ id, project_name, status })) } : {}) };
    }),
  );

  server.tool(
    'run_project_auto_now',
    'Start an auto run for one project now. It ignores only the minimum interval: a project that is in use, has uncommitted changes or has no free agent is still skipped, and `reason` says why. ' +
    `It asks every Host first, so it can take up to 45 seconds; checking=true means the answer is still coming — read it with get_auto_runs. ${MORE} ${WHO}`,
    {
      project_id: z.string().describe('list_projects'),
      kind: z.enum(AUTO_RUN_KINDS).optional().describe('improve, qa or both; default: the options that are on. Required when both are off'),
    },
    call<{ project_id: string; kind?: string }>(async (service, { project_id, kind }, who, caller) => {
      await service.guardChange(caller, who.owner.id, true);
      const result = await service.runNow(who.accountId, project_id, kind);
      return { ...result, ...(result?.skip ? { reason: skipText(result.skip, 'en', 'UTC') } : {}) };
    }),
  );

  server.tool(
    'stop_auto_run',
    `Stop one auto run. Its session stays readable, and changes it has not committed stay in the folder. Allowed in any turn. ${WHO}`,
    { run_id: z.string().describe('From get_auto_runs or list_auto_runs') },
    call<{ run_id: string }>(async (service, { run_id }, who, caller) => {
      await service.guardChange(caller, who.owner.id, false);
      return service.stopRun(who.accountId, run_id);
    }),
  );

  server.tool(
    'finish_auto_run',
    'Only for a session AWB opened as an auto run: record the result as your last step, then end your turn; AWB closes the session. ' +
    'Calling it again before the turn ends replaces the result. Refused for any other session. Requires a full-scope Host key and an owner with agent_sessions.use.',
    {
      run_id: z.string().describe('The run id from the order'),
      result: z.enum(AUTO_RUN_RESULTS).describe('committed; no_change = nothing worth changing; blocked = could not do it; low_disk = not started, not enough disk space'),
      summary: z.string().describe('3-5 sentences for the user: what changed, how it was checked, what was not checked'),
      decisions: z.array(z.string()).optional().describe('Only what cannot go on without the user — they are notified at once'),
      proposals: z.array(z.string()).optional().describe('Things worth doing; reported once a day'),
    },
    async (args, extra) => {
      if (!ctx.autoRunsService) return err('Auto runs require the NestJS-integrated AWB server.');
      try {
        const run = await ctx.autoRunsService.finish(getCallerAgent(extra), args);
        return ok({ recorded: true, result: run.error_code ?? run.outcome, next: 'End your turn now. Leave no background work running.' });
      } catch (error: any) {
        return err(error?.message || 'finish_auto_run failed', { code: error?.code, status: error?.status });
      }
    },
  );
}
