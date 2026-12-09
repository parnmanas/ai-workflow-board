import { QaScenario, QaScenarioRole } from '../../entities/QaScenario';
import type { QaRunPlan, QaRunPlanStep } from '../../entities/QaRun';
import { renderWorkspaceFolderBlock, RUN_WORKSPACE_PROMPT_PATH } from '../../common/workspace-folder-options';
import { renderBuildRegistryBlock } from '../../common/build-artifact-options';
import { laneRepoRef, laneWorkspaceFolder, substituteRolePlaceholders } from './qa-roles';

/**
 * Render the instruction prompt sent to the QA agent when a QaRun starts.
 *
 * The prompt tells the agent to drive the scenario's `qa_driver` MCP step by
 * step, recording each step's pass/fail + screenshot via `record_qa_step`, and
 * to finish with `complete_qa_run`. Kept as a pure function so MCP `start_qa_run`
 * and the REST endpoint produce byte-identical output for the same inputs.
 */
export function renderQaRunPrompt(scenario: QaScenario, runId: string): string {
  const steps = Array.isArray(scenario.steps) ? scenario.steps : [];
  const cfg = scenario.qa_driver_config && Object.keys(scenario.qa_driver_config).length
    ? JSON.stringify(scenario.qa_driver_config, null, 2)
    : '(none)';

  const stepLines = steps.length
    ? steps
        .map((s, i) => {
          const idx = typeof s.idx === 'number' ? s.idx : i;
          const tool = s.mcp_tool ? ` — tool: \`${s.mcp_tool}\`` : '';
          const params = s.params ? ` — params: \`${JSON.stringify(s.params)}\`` : '';
          const expect = s.expect ? `\n     expect: ${s.expect}` : '';
          return `  ${idx}. ${s.action}${tool}${params}${expect}`;
        })
        .join('\n')
    : '  (no steps defined — inspect the driver and report what you find)';

  return [
    `# QA Run: ${scenario.name}`,
    scenario.project_id ? `**Project:** \`${scenario.project_id}\`` : ``,
    ``,
    `You are executing a QA scenario against the **${scenario.qa_driver || 'unspecified'}** driver.`,
    scenario.description ? `\n${scenario.description}\n` : ``,
    `**Driver config:**`,
    '```json',
    cfg,
    '```',
    ``,
    `**Run id:** \`${runId}\``,
    ``,
    renderWorkspaceFolderBlock({
      workspace_folder: scenario.workspace_folder,
      repo_ref: scenario.repo_ref,
      checkout_mode: scenario.checkout_mode,
      build_mode: scenario.build_mode,
      last_built_commit: scenario.last_built_commit,
      kind: 'qa',
      id: scenario.id,
    }),
    ``,
    // Build & Artifact Registry (ticket 80d52250): supersedes the COLD/WARM hint
    // above with a server-authoritative "is this exact commit already built?"
    // check, so the agent queries the registry instead of blindly rebuilding.
    // work_path mirrors the workspace-folder block's path token exactly — the
    // provisioner pins the run subagent's cwd to the resolved folder (규약 ③), so
    // both blocks address the current directory (RUN_WORKSPACE_PROMPT_PATH).
    // build_target falls back to qa_driver when unset (keeps the share key stable).
    renderBuildRegistryBlock({
      account_id: scenario.account_id,
      run_id: runId,
      kind: 'qa',
      repo_ref: scenario.repo_ref,
      build_target: scenario.build_target || scenario.qa_driver || '',
      work_path: RUN_WORKSPACE_PROMPT_PATH,
    }),
    ``,
    `## Steps`,
    stepLines,
    ``,
    `## How to run`,
    `Report results through complete_qa_run. The server handles configured fix tickets, sharing and email; do not create additional fix tickets or send result reports yourself.`,
    `1. Use the QA driver MCP (the "${scenario.qa_driver}" driver) to perform each step **in order**.`,
    `2. After each step, capture evidence (screenshot / video / state dump) by uploading it as a Resource (\`save_resource\`), then call \`record_qa_step\` with:`,
    `   - \`run_id\`: \`${runId}\``,
    `   - \`idx\`: the step index`,
    `   - \`status\`: \`passed\` or \`failed\` (\`skipped\` if not reachable)`,
    `   - \`log\`: a short evidence note`,
    `   - \`artifact_resource_ids\`: the Resource id(s) you just uploaded`,
    `3. If a step fails, keep going where it makes sense, but record the failure.`,
    `4. When all steps are done, call \`complete_qa_run\` with \`run_id\` \`${runId}\`, a final \`status\` (\`passed\` if every step passed, otherwise \`failed\`/\`error\`), and a \`summary\`.`,
    `   - **On a PASS, also pass \`built_commit\`** = the repo HEAD SHA you built/tested (e.g. \`git -C <work folder> rev-parse HEAD\`). The server records it as this scenario's \`last_built_commit\` so the **next run builds warm** (incremental, minutes) instead of a full cold rebuild (~35min). Omit it and the next run stays cold.`,
    ``,
    `Refer to \`docs/qa-driver-guide.md\` for the driver contract (setup/do/observe/assert) and the step ↔ driver-action mapping.`,
  ]
    .filter((l) => l !== undefined)
    .join('\n');
}

export interface QaLanePromptInput {
  scenario: Pick<QaScenario, 'id' | 'name' | 'description' | 'account_id'>;
  plan: QaRunPlan;
  /** The full definition of this lane's role (driver config, folder, instructions …). */
  role: QaScenarioRole;
  laneRunId: string;
  parentRunId: string;
  /** The role's warm-build commit (roleLastBuiltCommit), null → cold. */
  lastBuiltCommit: string | null;
  /** Values known at dispatch (deployed base URLs) — already substituted into the steps. */
  context: Record<string, string>;
}

/**
 * Render the work order of ONE role in a coordinated (multi-role) QA run.
 *
 * Every lane receives its order once, at run start: all of its own steps with
 * their cross-role dependencies, plus the other roles' steps for context. The
 * agent prepares (checkout, build) immediately and then walks its steps,
 * asking `wait_for_qa_steps` before each — so waiting on another machine costs
 * nothing but a poll, and the one-shot run contract the agent-manager binds to
 * the lane run id (turn-end sweep, exit backstop) still holds: the lane's turn
 * ends only after it completed its own run. Pure, like renderQaRunPrompt.
 */
export function renderQaLanePrompt(input: QaLanePromptInput): string {
  const { scenario, plan, role, laneRunId, parentRunId } = input;
  const roleKeys = new Set(plan.roles.map((r) => r.key));
  const planRole = plan.roles.find((r) => r.key === role.key);
  const stepsByIdx = new Map(plan.steps.map((s) => [s.idx, s]));
  const fill = <T,>(v: T): T => substituteRolePlaceholders(v, input.context, roleKeys);
  const accountId = scenario.account_id;
  const cfg = role.qa_driver_config && Object.keys(role.qa_driver_config).length
    ? JSON.stringify(fill(role.qa_driver_config), null, 2)
    : '(none)';

  const stepRef = (idx: number) => {
    const s = stepsByIdx.get(idx);
    return s ? `#${idx} [${s.role}] ${fill(s.action)}` : `#${idx}`;
  };
  const renderStep = (s: QaRunPlanStep, own: boolean): string => {
    const head = own ? `  #${s.idx} ${fill(s.action)}` : `  #${s.idx} [${s.role}] ${fill(s.action)}`;
    const lines = [head + (s.always ? '  _(always — runs even if earlier steps failed)_' : '')];
    if (own) {
      if (s.mcp_tool) lines.push(`     tool: \`${s.mcp_tool}\``);
      if (s.params) lines.push(`     params: \`${JSON.stringify(fill(s.params))}\``);
      if (s.expect) lines.push(`     expect: ${fill(s.expect)}`);
      lines.push(s.depends_on.length
        ? `     waits for: ${s.depends_on.map(stepRef).join('; ')}${s.always ? ' — and, as a teardown, for every step before those to finish, whatever their outcome' : ''}`
        : `     waits for: nothing — may start as soon as you are prepared`);
    }
    if (s.outputs.length) lines.push(`     publishes: ${s.outputs.map((k) => `\`${k}\` (→ \`{{${s.role}.${k}}}\`)`).join(', ')}`);
    return lines.join('\n');
  };

  const ownSteps = plan.steps.filter((s) => s.role === role.key);
  const otherSteps = plan.steps.filter((s) => s.role !== role.key);
  const rosterRows = plan.roles.map((r) => {
    const idxs = plan.steps.filter((s) => s.role === r.key).map((s) => `#${s.idx}`).join(', ');
    const you = r.key === role.key ? ' **(you)**' : '';
    return `| \`${r.key}\` ${r.label}${you} | ${r.host_name || r.host_id.slice(0, 8)} | ${r.project_name || '—'} | ${r.qa_driver || '—'} | ${idxs} |`;
  });
  const known = Object.entries(input.context);

  return [
    `# QA Run (coordinated): ${scenario.name} — role \`${role.key}\``,
    ``,
    `This scenario is tested by ${plan.roles.length} agents at once, each on its own Runtime Host against its own project.`,
    `**You are the \`${role.key}\` role (${role.label}).** The AWB server coordinates the roles: it tells you when each of`,
    `your steps may start, carries values between roles, and finishes the scenario run once every role is done.`,
    scenario.description ? `\n${scenario.description}\n` : ``,
    `## Your lane`,
    `- **Lane run id:** \`${laneRunId}\` — the \`run_id\` for every QA tool call you make (wait_for_qa_steps, record_qa_step, qa_run_heartbeat, complete_qa_run).`,
    `- **Account:** \`${accountId}\``,
    `- **Scenario run:** \`${parentRunId}\` (aggregates every role — never complete it yourself)`,
    `- **Host:** ${planRole?.host_name || planRole?.host_id || '—'} · **Project:** ${planRole?.project_name || '—'} · **Driver:** ${role.qa_driver || 'unspecified'}`,
    planRole?.work_dir ? `- **Working folder on this host:** \`${planRole.work_dir}\`` : ``,
    ``,
    `**Driver config:**`,
    '```json',
    cfg,
    '```',
    role.instructions ? `\n**Role instructions:**\n${fill(role.instructions)}\n` : ``,
    `## Roles in this run`,
    `| Role | Host | Project | Driver | Steps |`,
    `| --- | --- | --- | --- | --- |`,
    ...rosterRows,
    ``,
    `The roles run on different machines: an address you publish must be reachable from the other hosts (not`,
    `\`localhost\` / \`127.0.0.1\`), and an address you receive points at another machine.`,
    known.length ? `\nKnown before the run started: ${known.map(([k, v]) => `\`{{${k}}}\` = \`${v}\``).join(', ')}.\n` : ``,
    renderWorkspaceFolderBlock({
      workspace_folder: laneWorkspaceFolder(role, scenario.id),
      repo_ref: laneRepoRef(role),
      checkout_mode: role.checkout_mode,
      build_mode: role.build_mode,
      last_built_commit: input.lastBuiltCommit,
      kind: 'qa',
      id: scenario.id,
    }),
    ``,
    renderBuildRegistryBlock({
      account_id: accountId,
      run_id: laneRunId,
      kind: 'qa',
      repo_ref: laneRepoRef(role),
      build_target: role.build_target || role.qa_driver || role.key,
      work_path: RUN_WORKSPACE_PROMPT_PATH,
    }),
    ``,
    `## Your steps`,
    ownSteps.map((s) => renderStep(s, true)).join('\n'),
    ``,
    `## Other roles' steps (context — not yours)`,
    otherSteps.length ? otherSteps.map((s) => renderStep(s, false)).join('\n') : '  (none)',
    ``,
    `## How to run`,
    `**Stay in this turn until every one of your steps is recorded or blocked.** The server sends this lane no further`,
    `message: waiting on other roles happens inside your turn (step 2a), and ending the turn early ends your lane — its`,
    `remaining steps are then recorded as failed.`,
    ``,
    `1. **Prepare now.** Your working folder is checked out; install or build what your steps need right away — the other`,
    `   roles prepare in parallel, and only the steps themselves wait on each other. During a long build or install, call`,
    `   \`qa_run_heartbeat\` { run_id: \`${laneRunId}\`, account_id: \`${accountId}\`, progress_token: <a number that keeps increasing> }`,
    `   every few minutes so the server knows your lane is alive.`,
    `2. For each of your steps, in order:`,
    `   a. Call \`wait_for_qa_steps\` { run_id: \`${laneRunId}\`, account_id: \`${accountId}\`, idxs: [<step idx>] }. It answers \`ready\``,
    `      once the step's dependencies have finished, with \`{{role.key}}\` values from other roles filled in. While it says`,
    `      \`waiting\`, call it again (if the wait is long, sleep 30–60 s in your shell between calls). \`blocked\` means a step`,
    `      it depends on did not pass and the server already recorded this one as skipped — do not run it; move on.`,
    `   b. Perform the step with your driver, capture evidence (screenshot / video / response dump) and upload it with \`save_resource\`.`,
    `   c. Call \`record_qa_step\` { run_id: \`${laneRunId}\`, account_id: \`${accountId}\`, idx, status: \`passed\` | \`failed\` | \`skipped\`, log,`,
    `      artifact_resource_ids, outputs }. \`outputs\` publishes the values listed under "publishes" for the other roles —`,
    `      a step recorded \`passed\` without them is recorded as failed.`,
    `3. Keep what other roles use (a server you started, an emulator, seeded data) running until your last step that needs`,
    `   it, and stop it in your teardown step — or before you complete, if you have none. Do not leave it running.`,
    `4. When every one of your steps is recorded or blocked, call \`complete_qa_run\` { run_id: \`${laneRunId}\`, account_id:`,
    `   \`${accountId}\`, status, summary, built_commit } — \`passed\` only if every step you recorded passed; on a pass include`,
    `   \`built_commit\` (\`git rev-parse HEAD\` of your working folder) so this role's next run builds warm. This completes`,
    `   **your lane only**: the server finishes the scenario run when every role is done, and it files fix tickets and sends`,
    `   result reports — do not do either yourself.`,
    `5. Record only your own steps and never complete another run id. If a QA tool answers that the run was cancelled or`,
    `   has already finished, stop: clean up what you started and end your turn.`,
    ``,
    `Refer to \`docs/qa-multi-role.md\` for the coordination rules and \`docs/qa-driver-guide.md\` for the driver contract.`,
  ]
    .filter((l) => l !== undefined)
    .join('\n');
}
