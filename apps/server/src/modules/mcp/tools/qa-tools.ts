/**
 * Scenario-based QA MCP tools (QaScenario / QaRun).
 *
 * A QaScenario is a reusable, step-based QA definition addressed to a target
 * QA agent. Starting a run dispatches the rendered step prompt into a fresh
 * ChatRoom (same pipeline as Actions). The QA agent then drives its QA driver
 * MCP step by step, recording pass/fail + screenshot Resources via
 * record_qa_step, and finishes with complete_qa_run. Re-running a scenario is
 * just another start_qa_run → a fresh QaRun, so history accumulates.
 *
 * Tools:
 *   Scenarios: create_qa_scenario / update_qa_scenario / list_qa_scenarios /
 *              get_qa_scenario / delete_qa_scenario
 *   Runs:      start_qa_run / record_qa_step / attach_qa_artifact /
 *              complete_qa_run
 *   Batches:   start_qa_batch / get_qa_batch (sequential multi-scenario runs —
 *              scenario N+1 dispatches only after run N terminates)
 *   Reads:     list_qa_runs / get_qa_run
 *   Coordinated (multi-role) runs: wait_for_qa_steps (a lane asks whether its
 *              steps may run) / cancel_qa_run — docs/qa-multi-role.md
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { QaScenario } from '../../../entities/QaScenario';
import { QaRunBatch } from '../../../entities/QaRunBatch';
import { ok, err } from '../shared/helpers';
import { getCallerAgent } from '../shared/session-auth';
import {
  LivenessPolicySchema,
  serializeLivenessPolicy,
  parseLivenessPolicy,
} from '../../qa/qa-liveness-policy';
import {
  QaPhasesSchema,
  serializeQaPhases,
  parseQaPhases,
} from '../../qa/qa-phases';
import {
  repoRefSchema,
  checkoutModeSchema,
  buildModeSchema,
} from '../../../common/workspace-folder-options';
import type { ToolContext } from './context';
import { qaResultDeliverySchema } from '../../qa/qa-result-policy';
import { QA_WAIT_DEFAULT_MS, QA_WAIT_MAX_MS } from '../../qa/qa-roles';
import { runToJson } from '../../qa/qa-run-json';

function scenarioToJson(s: QaScenario) {
  return {
    id: s.id,
    account_id: s.account_id,
    name: s.name,
    description: s.description,
    steps: s.steps ?? [],
    target_agent_id: s.target_agent_id,
    qa_driver: s.qa_driver,
    qa_driver_config: s.qa_driver_config ?? null,
    enabled: s.enabled,
    tags: s.tags ?? [],
    on_failure_ticket: s.on_failure_ticket ?? null,
    project_id: s.project_id ?? null,
    result_delivery: s.result_delivery ?? null,
    created_by: s.created_by,
    max_runs: s.max_runs,
    // Working-folder options (shared with security profiles, ticket 4c49f567).
    workspace_folder: s.workspace_folder ?? '',
    // Build & Artifact Registry target (ticket 80d52250).
    build_target: s.build_target ?? '',
    // Deployment-awareness target environment (ticket 8ce72b18).
    target_environment: s.target_environment ?? '',
    repo_ref: s.repo_ref ?? null,
    checkout_mode: s.checkout_mode,
    build_mode: s.build_mode,
    last_built_commit: s.last_built_commit ?? null,
    built_at: s.built_at ?? null,
    // Normalized policy object (or null) so the client never sees raw JSON text.
    liveness_policy: parseLivenessPolicy(s.liveness_policy),
    // Normalized phase model object (or null) — the scenario's own phase model
    // qa_phases (multi-phase QA, ticket 90cc22f7).
    qa_phases: parseQaPhases(s.qa_phases),
    // Coordinated multi-role QA (docs/qa-multi-role.md) — null = single agent.
    roles: s.roles ?? null,
    role_build_state: s.role_build_state ?? null,
    created_at: s.created_at,
    updated_at: s.updated_at,
  };
}

function batchToJson(b: QaRunBatch) {
  const ids = b.scenario_ids ?? [];
  return {
    id: b.id,
    account_id: b.account_id,
    scenario_ids: ids,
    run_ids: b.run_ids ?? [],
    current_index: b.current_index,
    total: ids.length,
    status: b.status,
    stop_on_fail: b.stop_on_fail,
    passed: b.passed,
    failed: b.failed,
    errored: b.errored,
    triggered_by_type: b.triggered_by_type,
    triggered_by_id: b.triggered_by_id,
    finished_at: b.finished_at,
    created_at: b.created_at,
    updated_at: b.updated_at,
  };
}

const stepSchema = z.object({
  idx: z.number().describe('Ordinal index of the step (0-based)'),
  action: z.string().describe('What the QA driver should do this step (click/fill/navigate/API call…)'),
  expect: z.string().optional().describe('Expected observable outcome to assert'),
  mcp_tool: z.string().optional().describe('Optional driver MCP tool name to invoke for this step'),
  params: z.record(z.string(), z.any()).optional().describe('Optional params passed to the driver action'),
  // Coordinated multi-role QA — described once on the `steps` parameter (the
  // per-tool schema budget, test/mcp-tool-schema-budget.test.mjs).
  role: z.string().optional(),
  depends_on: z.array(z.number()).optional(),
  always: z.boolean().optional(),
  outputs: z.array(z.string()).optional(),
});

const STEPS_WITH_ROLES =
  'With roles: role (required), depends_on (idx list; omit = previous step, [] = none), always (teardown), ' +
  'outputs (values published as {{role.name}}).';

// Roles stay loosely typed here on purpose: the typed schema doubled the size of
// both scenario tools past the per-tool budget, and QaService (normalizeQaRoles)
// validates every field with an error that names it.
const rolesSchema = z.array(z.record(z.string(), z.any())).nullable().optional();
const ROLES_DESCRIPTION =
  'Parts of the system under test, each tested by its own agent on its own Runtime Host (docs/qa-multi-role.md): ' +
  '{ key, runtime (RuntimeSpec; no working_dir = the project folder on that host, list_projects host_folders), ' +
  'project_id?, label?, qa_driver?, qa_driver_config?, environment?, repo_ref?, checkout_mode?, build_mode?, ' +
  'build_target?, workspace_folder?, instructions? }.';

// On-failure auto-ticket policy. When enabled, a failed/errored QaRun of the
// scenario auto-files a fix ticket carrying the failure evidence. Pass null to
// clear. Optional fields fall back at dispatch (status → todo, priority →
// "high", assignee → scenario target runtime → project default assignee,
// tags → ['qa-failure','auto'], dedupe → 'per_open_ticket').
const onFailureTicketSchema = z.object({
  enabled: z.boolean().describe('Master switch — when false (or the whole object null) no ticket is filed'),
  project_id: z.string().optional().describe('Project the fix ticket is about (its default assignee applies when no assignee is configured)'),
  status: z.enum(['todo', 'backlog']).optional().describe('Initial status of the fix ticket (default todo = queued for its assignee)'),
  priority: z.enum(['low', 'medium', 'high', 'critical']).optional().describe('Ticket priority (default high)'),
  assignee_runtime: z.record(z.string(), z.any()).optional().describe('Runtime settings for the fix ticket; defaults to the scenario/profile runtime'),
  tags: z.array(z.string()).optional().describe("Ticket tags (default ['qa-failure','auto'])"),
  dedupe: z.enum(['per_run', 'per_open_ticket']).optional().describe('per_open_ticket (DEFAULT) = comment on the scenario\'s existing open fix ticket instead of filing a new one, so a flaky scenario converges to ONE ticket (a green run then auto-closes it); per_run = opt back into 1 ticket per failed run'),
  title_template: z.string().optional().describe('Title override; {{scenario.name}} is substituted (default "QA 실패: {{scenario.name}}")'),
  rerun_on_fix: z.boolean().optional().describe('Opt-in: when the auto-filed fix ticket is done, the server re-runs THIS scenario (QA→fix→QA closed loop). Default false. Scoped to tickets carrying the qa-failure/auto/qa-scenario markers.'),
  max_rerun_attempts: z.number().optional().describe('Convergence cap: max automatic reruns before the loop halts with a "human intervention needed" comment (default 3; 0 disables reruns)'),
  rerun_delay_seconds: z.number().optional().describe('Seconds to defer each rerun (best-effort, in-process: a server restart drops it). Default 0. Without an active deployment_gate (gate off, or no target_environment) this is the only deploy-timing wait — a guess that breaks when the deploy lag drifts. With the gate active it is only a safety-net cap from the fix ticket\'s Done: rerun without a confirmed deploy after N s; 0 = no cap (wait indefinitely). Prefer deployment_gate + target_environment. docs/qa-rerun-on-fix.md.'),
  deployment_gate: z.boolean().optional().describe('With the scenario target_environment set, hold each rerun until that environment deploys the fix (its deployed commit includes the fix-commit:<sha> tag, else deployed_at ≥ the fix Done) and fire on the matching report_deployment, instead of a fixed delay. Default false.'),
}).nullable();

export function registerQaTools(server: McpServer, ctx: ToolContext): void {
  const { dataSource, qaService, qaRunService } = ctx;

  // ── Scenario CRUD ─────────────────────────────────────────────────────────

  server.tool(
    'list_qa_scenarios',
    'List reusable QA scenarios in a account.',
    {
      account_id: z.string().describe('Account ID (required)'),
      project_id: z.string().nullable().optional().describe('Project ID; must belong to this Account'),
    },
    async ({ account_id, project_id }) => {
      const repo = dataSource.getRepository(QaScenario);
      const qb = repo.createQueryBuilder('s')
        .where('s.account_id = :account', { account: account_id });
      if (project_id) qb.andWhere('s.project_id = :projectId', { projectId: project_id });
      const rows = await qb.orderBy('s.name', 'ASC').getMany();
      return ok(rows.map(scenarioToJson));
    },
  );

  server.tool(
    'get_qa_scenario',
    'Get a single QA scenario by id (includes its step definitions).',
    { scenario_id: z.string().describe('QaScenario ID') },
    async ({ scenario_id }) => {
      const repo = dataSource.getRepository(QaScenario);
      const row = await repo.findOne({ where: { id: scenario_id } });
      if (!row) return err('QA scenario not found');
      return ok(scenarioToJson(row));
    },
  );

  server.tool(
    'create_qa_scenario',
    'Create a QA scenario. Ordered steps drive the visualizer and run prompt. ' +
    'qa_driver selects the validating MCP driver; qa_driver_config supplies its settings. ' +
    '`roles` spreads one scenario over several projects and Runtime Hosts. See docs/qa-driver-guide.md.',
    {
      account_id: z.string().describe('Account ID (required)'),
      project_id: z.string().nullable().optional().describe('Project ID; must belong to this Account'),
      name: z.string().describe('Scenario name (required)'),
      description: z.string().optional(),
      steps: z.array(stepSchema).optional().describe(`Ordered step definitions. ${STEPS_WITH_ROLES}`),
      target_agent_id: z.string().optional().describe('Agent that runs this scenario. One of target_agent_id / target_runtime is required (not with roles).'),
      target_runtime: z.record(z.string(), z.any()).optional().describe('RuntimeSpec declaring execution without an Agent row (mutually exclusive with target_agent_id)'),
      roles: rolesSchema.describe(`${ROLES_DESCRIPTION} Omit/null = one agent.`),
      qa_driver: z.string().optional().describe('Driver selector, e.g. browser / game-client / http-api'),
      qa_driver_config: z.record(z.string(), z.any()).optional().describe('Driver-specific config object'),
      enabled: z.boolean().optional(),
      tags: z.array(z.string()).optional(),
      result_delivery: qaResultDeliverySchema.nullable().optional().describe('Optional result sharing channels and email; independent of failure tickets'),
      on_failure_ticket: onFailureTicketSchema.optional().describe('On-failure auto-ticket policy (see schema). Omit/null to disable.'),
      max_runs: z.number().optional().describe('FIFO run-history budget per scenario (default 20)'),
      workspace_folder: z.string().optional().describe('agent-home-relative working folder. Omit/"" → deterministic default qa/<scenario_id>.'),
      build_target: z.string().optional().describe('Build & Artifact Registry target — free-text platform/config selector (e.g. "windows/Development"). Keys artifacts in the registry and renders into the run prompt\'s "check the registry before you build" block. Omit/"" → falls back to qa_driver.'),
      target_environment: z.string().optional().describe('Deployment.environment this scenario validates (e.g. "production"): each run records its live commit as tested_commit, and on_failure_ticket.deployment_gate holds reruns until the fix is deployed there. Omit/"" = not env-bound.'),
      repo_ref: repoRefSchema.nullable().optional(),
      checkout_mode: checkoutModeSchema.optional(),
      build_mode: buildModeSchema.optional(),
      liveness_policy: LivenessPolicySchema.nullable().optional()
        .describe('Reaper liveness policy override: zero_progress (reap when run age > deadline_sec, default the global TTL) or ' +
          'heartbeat_deadline (reap only when the monotonic qa_run_heartbeat token has not strictly advanced within deadline_sec). ' +
          'Omit/null for the built-in zero_progress default.'),
      qa_phases: QaPhasesSchema.nullable().optional()
        .describe('Ordered phases (e.g. import → build → run; ids unique): the reaper judges each against its own timeout_sec from when ' +
          'the run entered it (set_qa_phase). Omit/null for one timeout over the whole run.'),
    },
    async (args, extra: { sessionId?: string }) => {
      if (!qaService) return err('QA service unavailable in this MCP context');
      const caller = getCallerAgent(extra);
      try {
        const row = await qaService.create({
          account_id: args.account_id,
          name: args.name,
          description: args.description,
          steps: args.steps,
          target_agent_id: args.target_agent_id,
          target_runtime: (args as any).target_runtime,
          roles: args.roles,
          qa_driver: args.qa_driver,
          qa_driver_config: args.qa_driver_config ?? null,
          enabled: args.enabled,
          tags: args.tags,
          on_failure_ticket: args.on_failure_ticket,
          project_id: args.project_id,
          result_delivery: args.result_delivery,
          created_by: caller?.agentId ?? '',
          max_runs: args.max_runs,
          workspace_folder: args.workspace_folder,
          build_target: args.build_target,
          target_environment: args.target_environment,
          repo_ref: args.repo_ref ?? null,
          checkout_mode: args.checkout_mode,
          build_mode: args.build_mode,
          liveness_policy: args.liveness_policy === undefined ? undefined : serializeLivenessPolicy(args.liveness_policy),
          qa_phases: args.qa_phases === undefined ? undefined : serializeQaPhases(args.qa_phases),
        });
        return ok(scenarioToJson(row));
      } catch (e: any) {
        return err(e?.message || 'Failed to create QA scenario');
      }
    },
  );

  server.tool(
    'update_qa_scenario',
    'Update a QA scenario. Only the provided fields change. `account_id` is required for scope safety.',
    {
      scenario_id: z.string().describe('QaScenario ID'),
      account_id: z.string().describe('Account ID (required, scope guard)'),
      project_id: z.string().nullable().optional(),
      name: z.string().optional(),
      description: z.string().optional(),
      steps: z.array(stepSchema).optional().describe(STEPS_WITH_ROLES),
      target_agent_id: z.string().optional(),
      target_runtime: z.record(z.string(), z.any()).nullable().optional().describe('RuntimeSpec declaring execution without an Agent row (mutually exclusive with target_agent_id); null clears it on a scenario with roles'),
      roles: rolesSchema.describe('Roles (see create_qa_scenario): the full list; null = back to one agent (needs target_runtime, steps without role fields).'),
      qa_driver: z.string().optional(),
      qa_driver_config: z.record(z.string(), z.any()).optional(),
      enabled: z.boolean().optional(),
      tags: z.array(z.string()).optional(),
      result_delivery: qaResultDeliverySchema.nullable().optional().describe('Optional result sharing channels and email; independent of failure tickets'),
      on_failure_ticket: onFailureTicketSchema.optional().describe('On-failure auto-ticket policy (see create_qa_scenario). Pass null to clear, omit to leave unchanged.'),
      max_runs: z.number().optional(),
      workspace_folder: z.string().optional().describe('agent-home-relative working folder (see create_qa_scenario). "" resets to the qa/<scenario_id> default.'),
      build_target: z.string().optional().describe('Build & Artifact Registry target (see create_qa_scenario). "" resets to the qa_driver fallback.'),
      target_environment: z.string().optional().describe('Deployment-awareness target environment (see create_qa_scenario). "" clears the env binding.'),
      repo_ref: repoRefSchema.nullable().optional().describe('Repo to run against (see create_qa_scenario). Pass null to clear the override (uses the scenario project when set).'),
      checkout_mode: checkoutModeSchema.optional(),
      build_mode: buildModeSchema.optional(),
      liveness_policy: LivenessPolicySchema.nullable().optional()
        .describe('Reaper liveness policy (see create_qa_scenario). Pass null to clear (built-in default).'),
      qa_phases: QaPhasesSchema.nullable().optional()
        .describe('QA multi-phase model (see create_qa_scenario). Pass null to clear (legacy single-running).'),
    },
    async ({ scenario_id, account_id, liveness_policy, qa_phases, ...patch }) => {
      if (!qaService) return err('QA service unavailable in this MCP context');
      try {
        const row = await qaService.update(scenario_id, account_id, {
          ...(patch as any),
          // Serialize only when the key was provided; undefined leaves it untouched.
          ...(liveness_policy === undefined ? {} : { liveness_policy: serializeLivenessPolicy(liveness_policy) }),
          ...(qa_phases === undefined ? {} : { qa_phases: serializeQaPhases(qa_phases) }),
        });
        return ok(scenarioToJson(row));
      } catch (e: any) {
        return err(e?.message || 'Failed to update QA scenario');
      }
    },
  );

  server.tool(
    'delete_qa_scenario',
    'Delete a QA scenario and cascade-delete all its runs (and the chat room each run created).',
    {
      scenario_id: z.string().describe('QaScenario ID'),
      account_id: z.string().describe('Account ID (required, scope guard)'),
    },
    async ({ scenario_id, account_id }) => {
      if (!qaService) return err('QA service unavailable in this MCP context');
      try {
        await qaService.remove(scenario_id, account_id);
        return ok({ success: true, id: scenario_id });
      } catch (e: any) {
        return err(e?.message || 'Failed to delete QA scenario');
      }
    },
  );

  // ── Runs ──────────────────────────────────────────────────────────────────

  server.tool(
    'start_qa_run',
    'Start (or re-run) a QA scenario. Creates a QaRun + a ChatRoom, adds the scenario\'s ' +
    'target agent, and posts the rendered step prompt. Returns run_id + room_id. Call again ' +
    'with the same scenario to re-run — a fresh QaRun is stacked, preserving history. ' +
    'A scenario with roles starts a coordinated run: run_id is the scenario run, and `lanes` lists one lane run + room per role, each dispatched to that role\'s host.',
    {
      scenario_id: z.string().describe('QaScenario ID to run'),
      initial_phase: z.string().optional()
        .describe('Optional phase id to stamp on the new run at dispatch (multi-phase QA). Seeds current_phase / current_phase_at and the first phase_history entry so the phase_timeouts reaper measures the opening phase from run start. Typically the first id in the resolved qa_phases (e.g. "import"). Omit for legacy single-running.'),
    },
    async ({ scenario_id, initial_phase }, extra: { sessionId?: string }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      const caller = getCallerAgent(extra);
      try {
        const result = await qaRunService.startQaRun({
          scenarioId: scenario_id,
          triggeredByType: caller?.agentId ? 'agent' : 'system',
          triggeredById: caller?.agentId ?? '',
          initialPhase: initial_phase,
        });
        return ok({
          run_id: result.run.id,
          room_id: result.room_id,
          prompt: result.prompt,
          ...(result.lanes ? { lanes: result.lanes.map(({ prompt: _p, ...lane }) => lane) } : {}),
        });
      } catch (e: any) {
        return err(e?.message || 'Failed to start QA run');
      }
    },
  );

  server.tool(
    'record_qa_step',
    'Record one step result on a running QaRun. Upload the step\'s evidence (screenshot/video/' +
    'dump) as Resources first (save_resource), then pass their ids in artifact_resource_ids. ' +
    'Re-recording the same idx overwrites that step. In a coordinated (multi-role) run, use your LANE run id and record only ' +
    'your role\'s steps: a step whose dependencies have not finished is refused (409 — call wait_for_qa_steps), a blocked ' +
    'step cannot be recorded, `outputs` publishes values for the other roles, and a result later steps went on from cannot change.',
    {
      run_id: z.string().describe('QaRun ID (in a coordinated run: your lane run id)'),
      account_id: z.string().describe('Account ID (required, scope guard)'),
      idx: z.number().describe('Step index this result is for'),
      status: z.enum(['pending', 'passed', 'failed', 'skipped']).describe('Step outcome'),
      log: z.string().optional().describe('Short evidence note for this step'),
      artifact_resource_ids: z.array(z.string()).optional().describe('Resource ids of screenshots/videos/dumps for this step'),
      outputs: z.record(z.string(), z.string()).optional().describe('Coordinated runs only: values this step publishes to the other roles (name → value, e.g. { "base_url": "http://10.0.0.5:8080" }); readable as {{<your role>.<name>}}. Addresses must be reachable from the other hosts.'),
    },
    async ({ run_id, account_id, idx, status, log, artifact_resource_ids, outputs }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      try {
        const row = await qaRunService.recordStep({
          runId: run_id,
          accountId: account_id,
          idx,
          status,
          log,
          artifactResourceIds: artifact_resource_ids,
          outputs,
        });
        return ok(runToJson(row));
      } catch (e: any) {
        return err(e?.message || 'Failed to record QA step');
      }
    },
  );

  server.tool(
    'qa_run_heartbeat',
    'Emit a lightweight liveness heartbeat for a running QaRun — SEPARATE from record_qa_step. ' +
    'Liveness ≠ "recorded a step": under the heartbeat_deadline policy a run stays alive only while ' +
    'its monotonic progress_token keeps STRICTLY increasing within the scenario deadline. ' +
    'Re-sending the same token (or a lower one) is accepted but does NOT extend the deadline — so a ' +
    'dead drive that keeps replaying the same token (e.g. artifact_count frozen at 141) is still reaped. ' +
    'What the token counts (disk artifact count, frame counter, request count…) is the client\'s ' +
    'choice; AWB only enforces that it advances in time. Rejected once the run is terminal.',
    {
      run_id: z.string().describe('QaRun ID'),
      account_id: z.string().describe('Account ID (required, scope guard)'),
      progress_token: z.number().describe('Monotonic progress token. STRICTLY increase to reset the liveness deadline; a same/lower value is a no-progress heartbeat that does not.'),
      note: z.string().optional().describe('Optional human-readable note (what advanced, e.g. "artifact_count 141→152")'),
    },
    async ({ run_id, account_id, progress_token, note }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      try {
        const row = await qaRunService.recordHeartbeat({
          runId: run_id,
          accountId: account_id,
          progressToken: progress_token,
          note,
        });
        return ok(runToJson(row));
      } catch (e: any) {
        return err(e?.message || 'Failed to record QA heartbeat');
      }
    },
  );

  server.tool(
    'set_qa_phase',
    'Transition a running QaRun into a new phase (multi-phase QA — e.g. Unity import → build → run). ' +
    'SEPARATE from qa_run_heartbeat: heartbeat is a within-phase progress token; this is a STAGE transition. ' +
    'Stamps current_phase + current_phase_at (which RESETS the phase_timeouts deadline clock — the new phase ' +
    'is judged against its own timeout_sec from this instant) and appends a phase_history entry, closing the ' +
    'previous one. The phase id is stored verbatim; it need not appear in the resolved qa_phases model (an ' +
    'unmatched phase just falls back to the first-phase / global TTL timeout in the reaper). Rejected once the ' +
    'run is terminal.',
    {
      run_id: z.string().describe('QaRun ID'),
      account_id: z.string().describe('Account ID (required, scope guard)'),
      phase: z.string().describe('Phase id to enter (e.g. "import", "build", "run"). Should match an id in the resolved qa_phases for its timeout to apply.'),
    },
    async ({ run_id, account_id, phase }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      try {
        const row = await qaRunService.setPhase(run_id, account_id, phase);
        return ok(runToJson(row));
      } catch (e: any) {
        return err(e?.message || 'Failed to set QA phase');
      }
    },
  );

  server.tool(
    'attach_qa_artifact',
    'Attach one or more artifact Resource ids (video/image/dump) to a QaRun at the run level ' +
    '(not tied to a specific step). Use record_qa_step for per-step evidence.',
    {
      run_id: z.string().describe('QaRun ID'),
      account_id: z.string().describe('Account ID (required, scope guard)'),
      resource_ids: z.array(z.string()).describe('Resource ids to attach'),
    },
    async ({ run_id, account_id, resource_ids }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      try {
        const row = await qaRunService.attachArtifact(run_id, account_id, resource_ids);
        return ok(runToJson(row));
      } catch (e: any) {
        return err(e?.message || 'Failed to attach QA artifact');
      }
    },
  );

  server.tool(
    'complete_qa_run',
    'Finalize a QaRun with an overall status (passed if every step passed, else failed/error) ' +
    'and a summary. Stamps finished_at. `built_commit` is the repo HEAD SHA you built/tested — ' +
    'REPORT IT ON A PASS so the scenario records it as last_built_commit and the NEXT run of this ' +
    'scenario builds WARM (incremental, minutes) instead of cold-rebuilding from scratch (~35min). ' +
    'A self-reported pass that fails the step/evidence gates is downgraded and will NOT advance the warm commit. ' +
    'A run finishes exactly once — a later call returns it unchanged. In a coordinated (multi-role) run, complete your LANE ' +
    'run id once all your role\'s steps are recorded or blocked; the scenario run finishes by itself when every lane is done.',
    {
      run_id: z.string().describe('QaRun ID (in a coordinated run: your lane run id)'),
      account_id: z.string().describe('Account ID (required, scope guard)'),
      status: z.enum(['passed', 'failed', 'error']).describe('Final run status'),
      summary: z.string().optional().describe('Human-readable run summary'),
      built_commit: z.string().optional().describe('Repo HEAD SHA built/tested. On a PASS it becomes the scenario last_built_commit → the next run is warm (cold_then_warm). Omit and the next run stays cold.'),
    },
    async ({ run_id, account_id, status, summary, built_commit }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      try {
        const row = await qaRunService.completeRun(run_id, account_id, status, summary, built_commit);
        return ok(runToJson(row));
      } catch (e: any) {
        return err(e?.message || 'Failed to complete QA run');
      }
    },
  );

  server.tool(
    'list_qa_runs',
    'List runs for a QA scenario, newest first (history). Each run carries status, step_results, ' +
    'and artifact_resource_ids for comparison across re-runs.',
    {
      scenario_id: z.string().describe('QaScenario ID'),
      account_id: z.string().describe('Account ID (required)'),
      limit: z.number().optional().describe('Max rows (default 20, cap 100)'),
    },
    async ({ scenario_id, account_id, limit }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      try {
        const rows = await qaRunService.listRuns(scenario_id, account_id, limit ?? 20);
        const lanes = await qaRunService.listLanes(rows.filter((r) => r.plan_snapshot).map((r) => r.id));
        return ok(rows.map((r) => runToJson(r, r.plan_snapshot ? lanes.get(r.id) ?? [] : undefined)));
      } catch (e: any) {
        return err(e?.message || 'Failed to list QA runs');
      }
    },
  );

  server.tool(
    'get_qa_run',
    'Get a single QA run with its step_results and accumulated artifact_resource_ids.',
    {
      run_id: z.string().describe('QaRun ID'),
      account_id: z.string().describe('Account ID (required)'),
    },
    async ({ run_id, account_id }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      try {
        const row = await qaRunService.getRun(run_id, account_id);
        const lanes = row.plan_snapshot ? (await qaRunService.listLanes([row.id])).get(row.id) ?? [] : undefined;
        return ok(runToJson(row, lanes));
      } catch (e: any) {
        return err(e?.message || 'QA run not found');
      }
    },
  );

  // ── Coordinated (multi-role) runs ────────────────────────────────────────────

  server.tool(
    'wait_for_qa_steps',
    'Coordinated (multi-role) QA runs only — docs/qa-multi-role.md. Ask whether your steps may run: long-polls (up to ' +
    `timeout_sec, default ${QA_WAIT_DEFAULT_MS / 1000}s, max ${QA_WAIT_MAX_MS / 1000}s) until one of the asked steps is ready (its dependencies finished), ` +
    'blocked (a dependency did not pass — the server already recorded it as skipped; do not run it) or done, or the run ' +
    'finishes. Returns each step with other roles\' published values filled into its {{role.key}} placeholders, the run ' +
    'context, and a `message` saying what to do next. Still `waiting` → call again. Any agent in the run\'s account may ' +
    'call it; each call also tells the server your lane is alive.',
    {
      run_id: z.string().describe('Your lane run id (or the scenario run id together with idxs)'),
      account_id: z.string().describe('Account ID (required, scope guard)'),
      idxs: z.array(z.number()).optional().describe('Steps to wait for (usually the next step you want to run). Omit = all of your role\'s steps not recorded yet.'),
      timeout_sec: z.number().optional().describe(`Long-poll budget in seconds (default ${QA_WAIT_DEFAULT_MS / 1000}, max ${QA_WAIT_MAX_MS / 1000}; 0 = answer immediately)`),
    },
    async ({ run_id, account_id, idxs, timeout_sec }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      try {
        const snapshot = await qaRunService.waitForSteps({
          runId: run_id,
          accountId: account_id,
          idxs,
          timeoutMs: timeout_sec === undefined ? undefined : Number(timeout_sec) * 1000,
        });
        return ok(snapshot);
      } catch (e: any) {
        return err(e?.message || 'Failed to wait for QA steps');
      }
    },
  );

  server.tool(
    'cancel_qa_run',
    'Cancel a running QA run (single-agent or coordinated; a lane id cancels its whole coordinated run). The run ends as ' +
    '`cancelled` — no fix ticket and no result report; agents still working on it are told to stop by their next QA tool ' +
    'call. No-op on a finished run. Any agent in the run\'s account may call it.',
    {
      run_id: z.string().describe('QaRun ID (scenario run or one of its lanes)'),
      account_id: z.string().describe('Account ID (required, scope guard)'),
      reason: z.string().optional().describe('Short reason, recorded in the run summary'),
    },
    async ({ run_id, account_id, reason }, extra: { sessionId?: string }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      const caller = getCallerAgent(extra);
      try {
        const actor = [caller?.agentId ? `agent ${caller.agentId}` : 'agent', reason ? `— ${reason}` : ''].filter(Boolean).join(' ');
        const row = await qaRunService.cancelRun(run_id, account_id, actor);
        const lanes = row.plan_snapshot ? (await qaRunService.listLanes([row.id])).get(row.id) ?? [] : undefined;
        return ok(runToJson(row, lanes));
      } catch (e: any) {
        return err(e?.message || 'Failed to cancel QA run');
      }
    },
  );

  // ── Batches (sequential multi-scenario runs) ────────────────────────────────

  server.tool(
    'start_qa_batch',
    'Start a SEQUENTIAL batch run of several QA scenarios — scenario N+1 only dispatches after ' +
    'scenario N reaches a terminal status (passed/failed/error), never all at once. Pass an ordered ' +
    '`scenario_ids` list, OR `all: true` to expand to every enabled scenario in the Account. ' +
    '`stop_on_fail` (default false) halts the batch ' +
    'on the first non-passed run. Returns the batch with current_index/total + pass/fail rollup; poll ' +
    'get_qa_batch for progress.',
    {
      account_id: z.string().describe('Account ID (required)'),
      project_id: z.string().nullable().optional().describe('Project ID; must belong to this Account'),
      scenario_ids: z.array(z.string()).optional().describe('Ordered scenario ids to run (takes precedence over `all`)'),
      all: z.boolean().optional().describe('Run every enabled scenario in scope, in name order'),
      stop_on_fail: z.boolean().optional().describe('Halt on first non-passed run (default false → continue)'),
    },
    async ({ account_id, project_id, scenario_ids, all, stop_on_fail }, extra: { sessionId?: string }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      const caller = getCallerAgent(extra);
      try {
        const batch = await qaRunService.startBatch({
          accountId: account_id,
          scenarioIds: scenario_ids,
          projectId: project_id || undefined,
          all: !!all,
          stopOnFail: !!stop_on_fail,
          triggeredByType: caller?.agentId ? 'agent' : 'system',
          triggeredById: caller?.agentId ?? '',
        });
        return ok(batchToJson(batch));
      } catch (e: any) {
        return err(e?.message || 'Failed to start QA batch');
      }
    },
  );

  server.tool(
    'get_qa_batch',
    'Get a sequential QA batch: ordered scenario_ids + run_ids, current_index/total progress, status ' +
    '(running/done/aborted), and the passed/failed/errored rollup.',
    {
      batch_id: z.string().describe('QaRunBatch ID'),
      account_id: z.string().describe('Account ID (required)'),
    },
    async ({ batch_id, account_id }) => {
      if (!qaRunService) return err('QA run service unavailable in this MCP context');
      try {
        const batch = await qaRunService.getBatch(batch_id, account_id);
        return ok(batchToJson(batch));
      } catch (e: any) {
        return err(e?.message || 'QA batch not found');
      }
    },
  );
}
