/**
 * Coordinated multi-role QA (연계 QA) — the pure half. docs/qa-multi-role.md.
 *
 * A scenario that spans several repositories and machines (API server, web,
 * mobile app, database, native client/server …) declares `roles`: each role is
 * one part of the system under test, tested by its own agent on its own Runtime
 * Host against its own project. Every step names the role that performs it and
 * may depend on steps of other roles, so the run is a DAG across hosts:
 *
 *   #0 [api]  start the API server        → publishes base_url
 *   #1 [web]  log in through the browser  (depends on #0, reads {{api.base_url}})
 *   #2 [app]  log in on the emulator      (depends on #0)
 *   #3 [db]   verify the session rows     (depends on #1, #2)
 *   #4 [api]  stop the server             (depends on #3, always)
 *
 * The server owns the ordering: a lane may only record a step whose
 * dependencies are finished, a failed step blocks everything downstream of it
 * except `always` steps, and published outputs flow to later steps. This file
 * holds every rule that decides those things, as pure functions over the frozen
 * plan and the recorded results — QaRunService only loads, locks and saves.
 */

import { normalizeRuntimeSpec, runtimeIdentityKey } from '../../common/runtime-spec';
import {
  normalizeBuildMode,
  normalizeCheckoutMode,
  normalizeRepoRef,
  normalizeWorkspaceFolder,
  resolveWorkspaceFolder,
} from '../../common/workspace-folder-options';
import { normalizeBuildTarget } from '../../common/build-artifact-options';
import type { QaRoleBuildState, QaScenarioRole, QaScenarioStep } from '../../entities/QaScenario';
import type { QaRunPlan, QaRunPlanRole, QaRunPlanStep, QaRunStatus, QaStepResult } from '../../entities/QaRun';
import { qaConfigError } from './qa-result-policy';

/** A plan this large can no longer be read by the agents it is sent to. */
export const MAX_QA_ROLES = 12;
export const QA_ROLE_KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const QA_OUTPUT_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
export const MAX_QA_OUTPUT_VALUE = 4000;
export const MAX_QA_OUTPUTS_PER_STEP = 32;
export const MAX_QA_CONTEXT_KEYS = 256;
const MAX_ROLE_INSTRUCTIONS = 4000;
/** Default and ceiling of one wait_for_qa_steps long-poll — under every CLI's MCP tool timeout. */
export const QA_WAIT_DEFAULT_MS = 20_000;
export const QA_WAIT_MAX_MS = 50_000;

export type QaStepState = 'done' | 'ready' | 'waiting' | 'blocked';

export interface QaStepStateInfo {
  idx: number;
  role: string;
  state: QaStepState;
  /** Recorded status when `done`. */
  status?: QaStepResult['status'];
  /** Dependencies not finished yet (state `waiting`). */
  waiting_on: number[];
  /** Dependencies that failed or were blocked (state `blocked`, or `done` by the server). */
  blocked_by: number[];
}

function str(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

/** True when the scenario (or its stored row) declares at least one role. */
export function hasQaRoles(scenario: { roles?: unknown } | null | undefined): boolean {
  return Array.isArray(scenario?.roles) && scenario!.roles.length > 0;
}

/** True for the parent row of a coordinated run. */
export function isCoordinatedParent(run: { plan_snapshot?: unknown; parent_run_id?: string | null }): boolean {
  return !run.parent_run_id && !!run.plan_snapshot;
}

/** True for a lane row of a coordinated run. */
export function isQaLane(run: { parent_run_id?: string | null }): boolean {
  return !!run.parent_run_id;
}

// ── Normalization (scenario write path) ─────────────────────────────────────

/**
 * Normalize loose REST/MCP `roles` input. null / [] → null (a single-agent
 * scenario). Throws a 400 for anything that would leave a role unrunnable.
 * Referential checks (does the host belong to the account, does the project)
 * are the service's — this owns the shape only.
 */
export function normalizeQaRoles(input: unknown): QaScenarioRole[] | null {
  if (input === undefined || input === null) return null;
  if (!Array.isArray(input)) throw qaConfigError('roles must be an array of role objects');
  if (input.length === 0) return null;
  if (input.length > MAX_QA_ROLES) throw qaConfigError(`a scenario can declare at most ${MAX_QA_ROLES} roles`);
  const seen = new Set<string>();
  return input.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw qaConfigError(`roles[${i}] must be an object`);
    const r = raw as Record<string, any>;
    const key = str(r.key).toLowerCase();
    if (!QA_ROLE_KEY_RE.test(key)) {
      throw qaConfigError(`roles[${i}].key "${key}" must start with a letter and use only a-z, 0-9, "-" or "_" (max 32)`);
    }
    if (seen.has(key)) throw qaConfigError(`roles[${i}].key "${key}" is declared twice`);
    seen.add(key);
    let runtime: Record<string, any>;
    try {
      runtime = { ...normalizeRuntimeSpec(r.runtime, `roles[${i}] (${key}).runtime`) };
    } catch (e: any) {
      throw qaConfigError(e?.message || `roles[${i}].runtime is invalid`);
    }
    const config = r.qa_driver_config;
    if (config != null && (typeof config !== 'object' || Array.isArray(config))) {
      throw qaConfigError(`roles[${i}] (${key}).qa_driver_config must be an object`);
    }
    return {
      key,
      label: str(r.label) || key,
      project_id: str(r.project_id) || null,
      runtime,
      qa_driver: str(r.qa_driver),
      qa_driver_config: config && Object.keys(config).length ? config : null,
      environment: str(r.environment),
      workspace_folder: normalizeWorkspaceFolder(r.workspace_folder),
      repo_ref: normalizeRepoRef(r.repo_ref),
      checkout_mode: normalizeCheckoutMode(r.checkout_mode),
      build_mode: normalizeBuildMode(r.build_mode),
      build_target: normalizeBuildTarget(r.build_target),
      instructions: str(r.instructions).slice(0, MAX_ROLE_INSTRUCTIONS),
    };
  });
}

/**
 * The coordination fields of one loose step input. Absent fields stay absent —
 * an omitted `depends_on` means "the previous step" and must not be stored as
 * `[]` ("no dependency").
 */
export function normalizeStepCoordinationFields(raw: any, i: number): Pick<QaScenarioStep, 'role' | 'depends_on' | 'always' | 'outputs'> {
  const out: Pick<QaScenarioStep, 'role' | 'depends_on' | 'always' | 'outputs'> = {};
  if (raw?.role != null && str(raw.role)) out.role = str(raw.role).toLowerCase();
  if (raw?.depends_on != null) {
    if (!Array.isArray(raw.depends_on)) throw qaConfigError(`steps[${i}].depends_on must be an array of step idx`);
    const deps: number[] = [];
    for (const d of raw.depends_on) {
      const n = Number(d);
      if (!Number.isInteger(n)) throw qaConfigError(`steps[${i}].depends_on must contain step idx numbers`);
      if (!deps.includes(n)) deps.push(n);
    }
    out.depends_on = deps;
  }
  if (raw?.always != null) out.always = !!raw.always;
  if (raw?.outputs != null) {
    if (!Array.isArray(raw.outputs)) throw qaConfigError(`steps[${i}].outputs must be an array of output names`);
    const keys: string[] = [];
    for (const k of raw.outputs) {
      const key = str(k);
      if (!QA_OUTPUT_KEY_RE.test(key)) throw qaConfigError(`steps[${i}].outputs: "${key}" is not a valid output name (letters, digits, "_", ".", "-")`);
      if (!keys.includes(key)) keys.push(key);
    }
    if (keys.length > MAX_QA_OUTPUTS_PER_STEP) throw qaConfigError(`steps[${i}] declares more than ${MAX_QA_OUTPUTS_PER_STEP} outputs`);
    if (keys.length) out.outputs = keys;
  }
  return out;
}

/**
 * Each step's dependencies after defaults: an explicit `depends_on`, otherwise
 * the previous step in array order (the first step has none). Keyed by idx.
 */
export function resolveStepDependencies(steps: QaScenarioStep[]): Map<number, number[]> {
  const deps = new Map<number, number[]>();
  steps.forEach((s, i) => {
    if (Array.isArray(s.depends_on)) deps.set(s.idx, [...s.depends_on]);
    else deps.set(s.idx, i > 0 ? [steps[i - 1].idx] : []);
  });
  return deps;
}

/**
 * Whole-plan validation, run on every scenario write and again at dispatch.
 * A scenario without roles must not carry coordination fields — they would be
 * silently ignored by the single agent, which is worse than an error.
 */
export function validateQaPlan(roles: QaScenarioRole[] | null, steps: QaScenarioStep[]): void {
  if (!roles || roles.length === 0) {
    const i = steps.findIndex((s) => s.role !== undefined || s.depends_on !== undefined || s.always !== undefined || s.outputs !== undefined);
    if (i >= 0) {
      throw qaConfigError(`steps[${i}]: role / depends_on / always / outputs only apply to a scenario with roles — declare roles or remove them`);
    }
    return;
  }
  if (steps.length === 0) throw qaConfigError('a scenario with roles needs steps — each step names the role that performs it');
  const keys = new Set(roles.map((r) => r.key));
  const idxs = new Set<number>();
  steps.forEach((s, i) => {
    if (idxs.has(s.idx)) throw qaConfigError(`steps[${i}]: idx ${s.idx} is used twice — every step needs its own idx`);
    idxs.add(s.idx);
    if (!s.role) throw qaConfigError(`steps[${i}] (#${s.idx}) has no role — one of: ${[...keys].join(', ')}`);
    if (!keys.has(s.role)) throw qaConfigError(`steps[${i}] (#${s.idx}) names role "${s.role}", which is not declared (${[...keys].join(', ')})`);
  });
  const deps = resolveStepDependencies(steps);
  for (const [idx, list] of deps) {
    for (const d of list) {
      if (d === idx) throw qaConfigError(`step #${idx} depends on itself`);
      if (!idxs.has(d)) throw qaConfigError(`step #${idx} depends on #${d}, which does not exist`);
    }
  }
  const cycle = findCycle(deps);
  if (cycle) throw qaConfigError(`steps form a dependency cycle: ${cycle.map((n) => `#${n}`).join(' → ')}`);
  for (const role of roles) {
    if (!steps.some((s) => s.role === role.key)) {
      throw qaConfigError(`role "${role.key}" has no steps — remove the role or give it a step`);
    }
  }
}

function findCycle(deps: Map<number, number[]>): number[] | null {
  const state = new Map<number, 1 | 2>(); // 1 = on the stack, 2 = finished
  const stack: number[] = [];
  const visit = (n: number): number[] | null => {
    state.set(n, 1);
    stack.push(n);
    for (const d of deps.get(n) ?? []) {
      const s = state.get(d);
      if (s === 1) return [...stack.slice(stack.indexOf(d)), d];
      if (!s) {
        const found = visit(d);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(n, 2);
    return null;
  };
  for (const n of deps.keys()) {
    if (!state.get(n)) {
      const found = visit(n);
      if (found) return found;
    }
  }
  return null;
}

/** The working folder of a role's lane ('' → `<scenario8>-<key>`, under `.awb/qa/`). */
export function laneWorkspaceFolder(role: Pick<QaScenarioRole, 'key' | 'workspace_folder'>, scenarioId: string): string {
  return role.workspace_folder || `${String(scenarioId || '').slice(0, 8)}-${role.key}`;
}

/**
 * Join a host-relative folder onto a role's absolute working_dir in that host's
 * own path style (a Windows host gets backslashes), for text shown to its agent.
 */
export function joinHostPath(base: string, rel: string): string {
  const windows = /^[a-zA-Z]:[\\/]/.test(base) || base.startsWith('\\\\');
  const sep = windows ? '\\' : '/';
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  return [base.replace(/[\\/]+$/, ''), ...parts].join(sep);
}

/** The absolute folder a role's lane works in on its host. */
export function laneWorkDir(role: Pick<QaScenarioRole, 'key' | 'workspace_folder' | 'runtime'>, scenarioId: string): string {
  const base = str(role.runtime?.working_dir);
  if (!base) return '';
  return joinHostPath(base, resolveWorkspaceFolder(laneWorkspaceFolder(role, scenarioId), 'qa', scenarioId));
}

/** The repo a role checks out: an explicit override, else its project. */
export function laneRepoRef(role: Pick<QaScenarioRole, 'repo_ref' | 'project_id'>) {
  const ref = normalizeRepoRef(role.repo_ref);
  if (ref?.url || ref?.project_id) return ref;
  if (role.project_id) return { project_id: role.project_id, ...(ref?.branch ? { branch: ref.branch } : {}) };
  return ref;
}

/** The role's warm-build commit, only while it still tests the same project. */
export function roleLastBuiltCommit(
  state: Record<string, QaRoleBuildState> | null | undefined,
  role: Pick<QaScenarioRole, 'key' | 'project_id'>,
): string | null {
  const entry = state?.[role.key];
  if (!entry?.last_built_commit) return null;
  return (entry.project_id ?? null) === (role.project_id ?? null) ? entry.last_built_commit : null;
}

// ── Plan (frozen at dispatch) ───────────────────────────────────────────────

export interface PlanRoleExtras {
  project_name: string;
  host_name: string;
  run_id: string;
  work_dir?: string;
}

export function buildQaRunPlan(
  roles: QaScenarioRole[],
  steps: QaScenarioStep[],
  extras: Map<string, PlanRoleExtras>,
): QaRunPlan {
  const deps = resolveStepDependencies(steps);
  const planRoles: QaRunPlanRole[] = roles.map((r) => {
    const extra = extras.get(r.key);
    return {
      key: r.key,
      label: r.label,
      project_id: r.project_id,
      project_name: extra?.project_name ?? '',
      host_id: str(r.runtime?.manager_agent_id),
      host_name: extra?.host_name ?? '',
      cli: str(r.runtime?.cli),
      model: r.runtime?.model ? str(r.runtime.model) : null,
      qa_driver: r.qa_driver,
      environment: r.environment,
      agent_id: runtimeIdentityKey(r.runtime as any),
      run_id: extra?.run_id ?? '',
      ...(extra?.work_dir ? { work_dir: extra.work_dir } : {}),
    };
  });
  const planSteps: QaRunPlanStep[] = steps.map((s) => ({
    idx: s.idx,
    role: s.role as string,
    action: s.action,
    ...(s.expect !== undefined ? { expect: s.expect } : {}),
    ...(s.mcp_tool !== undefined ? { mcp_tool: s.mcp_tool } : {}),
    ...(s.params !== undefined ? { params: s.params } : {}),
    depends_on: deps.get(s.idx) ?? [],
    always: !!s.always,
    outputs: s.outputs ?? [],
  }));
  return { roles: planRoles, steps: planSteps };
}

// ── Step states ─────────────────────────────────────────────────────────────

const TERMINAL_STEP: ReadonlyArray<QaStepResult['status']> = ['passed', 'failed', 'skipped'];

export function isTerminalStepResult(r: QaStepResult | undefined): boolean {
  return !!r && TERMINAL_STEP.includes(r.status);
}

/**
 * A finished dependency that stops its dependents: it failed, or the server
 * skipped it because something upstream failed. A step the agent itself
 * recorded `skipped` (not applicable here) does not block — it counts as done,
 * exactly as the single-agent step gate treats it.
 */
export function isBlockingResult(r: QaStepResult | undefined): boolean {
  if (!r) return false;
  return r.status === 'failed' || (r.status === 'skipped' && !!r.blocked_by?.length);
}

/**
 * Each step's state. A regular step waits for its direct dependencies and is
 * blocked as soon as one of them did not pass. An `always` step (teardown) is
 * never blocked, and waits for EVERY step it follows, transitively: when a
 * failure blocks its direct dependency early, a sibling branch may still be
 * using what the teardown would stop (the API a database check still calls).
 */
export function computeStepStates(plan: QaRunPlan, results: QaStepResult[] | null | undefined): Map<number, QaStepStateInfo> {
  const byIdx = new Map((results ?? []).map((r) => [r.idx, r]));
  const depsOf = new Map(plan.steps.map((s) => [s.idx, s.depends_on]));
  const ancestors = (idx: number): number[] => {
    const seen = new Set<number>();
    const stack = [...(depsOf.get(idx) ?? [])];
    while (stack.length) {
      const d = stack.pop() as number;
      if (seen.has(d)) continue;
      seen.add(d);
      stack.push(...(depsOf.get(d) ?? []));
    }
    return [...seen].sort((a, b) => a - b);
  };
  const out = new Map<number, QaStepStateInfo>();
  for (const step of plan.steps) {
    const own = byIdx.get(step.idx);
    if (isTerminalStepResult(own)) {
      out.set(step.idx, {
        idx: step.idx, role: step.role, state: 'done', status: own!.status,
        waiting_on: [], blocked_by: own!.blocked_by ?? [],
      });
      continue;
    }
    const waiting: number[] = [];
    const blocking: number[] = [];
    for (const d of step.always ? ancestors(step.idx) : step.depends_on) {
      const dep = byIdx.get(d);
      if (!isTerminalStepResult(dep)) waiting.push(d);
      else if (isBlockingResult(dep)) blocking.push(d);
    }
    let state: QaStepState;
    if (blocking.length && !step.always) state = 'blocked';
    else if (waiting.length) state = 'waiting';
    else state = 'ready';
    out.set(step.idx, {
      idx: step.idx, role: step.role, state,
      waiting_on: state === 'waiting' ? waiting : [],
      blocked_by: state === 'blocked' ? blocking : [],
    });
  }
  return out;
}

function roleOf(plan: QaRunPlan, idx: number): string {
  return plan.steps.find((s) => s.idx === idx)?.role ?? '?';
}

function upsertResult(results: QaStepResult[], entry: QaStepResult): QaStepResult[] {
  const next = results.filter((r) => r.idx !== entry.idx);
  next.push(entry);
  return next.sort((a, b) => a.idx - b.idx);
}

/**
 * Record a server `skipped` for every step a failure made unreachable, to a
 * fixpoint (a blocked step blocks its own dependents). `always` steps are never
 * blocked — they run once their dependencies finish, whatever the outcome.
 */
export function propagateBlocks(
  plan: QaRunPlan,
  results: QaStepResult[],
  now: Date,
): { results: QaStepResult[]; added: QaStepResult[] } {
  let current = [...results];
  const added: QaStepResult[] = [];
  for (;;) {
    const states = computeStepStates(plan, current);
    const blocked = [...states.values()].filter((s) => s.state === 'blocked');
    if (!blocked.length) break;
    for (const s of blocked) {
      const entry: QaStepResult = {
        idx: s.idx,
        role: s.role,
        status: 'skipped',
        log: `blocked — ${s.blocked_by.map((d) => `#${d} (${roleOf(plan, d)})`).join(', ')} did not pass, so this step was not run`,
        blocked_by: s.blocked_by,
        recorded_at: now.toISOString(),
      };
      current = upsertResult(current, entry);
      added.push(entry);
    }
  }
  return { results: current, added };
}

/**
 * A lane ended (completed, errored, reaped, cancelled) without recording some
 * of its steps: record them `failed` (lane_ended) so nothing waits on them
 * forever, then block their dependents.
 */
export function failUnrecordedLaneSteps(
  plan: QaRunPlan,
  results: QaStepResult[],
  role: string,
  reason: string,
  now: Date,
): { results: QaStepResult[]; added: QaStepResult[] } {
  let current = [...results];
  const added: QaStepResult[] = [];
  const recorded = new Map(current.map((r) => [r.idx, r]));
  for (const step of plan.steps) {
    if (step.role !== role || isTerminalStepResult(recorded.get(step.idx))) continue;
    const entry: QaStepResult = {
      idx: step.idx,
      role,
      status: 'failed',
      log: reason,
      lane_ended: true,
      recorded_at: now.toISOString(),
    };
    current = upsertResult(current, entry);
    added.push(entry);
  }
  const propagated = propagateBlocks(plan, current, now);
  return { results: propagated.results, added: [...added, ...propagated.added] };
}

/** Steps (by idx) whose recorded result some other recorded result depends on. */
export function hasRecordedDependents(plan: QaRunPlan, results: QaStepResult[], idx: number): number[] {
  const recorded = new Set(results.filter(isTerminalStepResult).map((r) => r.idx));
  return plan.steps.filter((s) => s.depends_on.includes(idx) && recorded.has(s.idx)).map((s) => s.idx);
}

// ── Outputs / context ───────────────────────────────────────────────────────

/** Validate a step's published outputs: string values, bounded. Throws 400. */
export function normalizeStepOutputs(input: unknown): Record<string, string> {
  if (input == null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw qaConfigError('outputs must be an object of name → value');
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_QA_OUTPUTS_PER_STEP) throw qaConfigError(`a step can publish at most ${MAX_QA_OUTPUTS_PER_STEP} outputs`);
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const key = str(k);
    if (!QA_OUTPUT_KEY_RE.test(key)) throw qaConfigError(`output name "${key}" is invalid (letters, digits, "_", ".", "-")`);
    if (v == null) continue;
    const value = typeof v === 'string' ? v : JSON.stringify(v);
    if (value.length > MAX_QA_OUTPUT_VALUE) throw qaConfigError(`output "${key}" is longer than ${MAX_QA_OUTPUT_VALUE} characters — publish a Resource id or URL instead`);
    out[key] = value;
  }
  return out;
}

/** Declared outputs a `passed` step did not publish. */
export function missingDeclaredOutputs(step: Pick<QaRunPlanStep, 'outputs'>, outputs: Record<string, string>): string[] {
  return (step.outputs ?? []).filter((k) => !str(outputs[k]));
}

/** Merge a role's outputs into the run context as `<role>.<key>`. */
export function mergeContext(
  context: Record<string, string> | null | undefined,
  role: string,
  outputs: Record<string, string>,
): Record<string, string> {
  const next = { ...(context ?? {}) };
  for (const [k, v] of Object.entries(outputs)) next[`${role}.${k}`] = v;
  if (Object.keys(next).length > MAX_QA_CONTEXT_KEYS) {
    throw qaConfigError(`the run already holds ${MAX_QA_CONTEXT_KEYS} published values — publish fewer outputs`);
  }
  return next;
}

const PLACEHOLDER_RE = /\{\{\s*([a-z][a-z0-9_-]{0,31})\.([A-Za-z0-9_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;

/**
 * Replace `{{<role>.<key>}}` with published values, deeply through strings in
 * objects and arrays. Only declared role keys are touched, and a value that is
 * not published yet stays as written — other `{{…}}` tokens are the agent's.
 */
export function substituteRolePlaceholders<T>(value: T, context: Record<string, string> | null | undefined, roleKeys: Set<string>): T {
  const ctx = context ?? {};
  const visit = (v: any): any => {
    if (typeof v === 'string') {
      return v.replace(PLACEHOLDER_RE, (whole, role: string, key: string) => {
        if (!roleKeys.has(role)) return whole;
        const hit = ctx[`${role}.${key}`];
        return hit === undefined ? whole : hit;
      });
    }
    if (Array.isArray(v)) return v.map(visit);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x)]));
    return v;
  };
  return visit(value);
}

/** Placeholders a step still cannot fill — named so the agent knows what is missing. */
export function unresolvedRolePlaceholders(value: unknown, roleKeys: Set<string>): string[] {
  const found = new Set<string>();
  const visit = (v: any): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(PLACEHOLDER_RE)) if (roleKeys.has(m[1])) found.add(`${m[1]}.${m[2]}`);
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') Object.values(v).forEach(visit);
  };
  visit(value);
  return [...found];
}

// ── Outcome ─────────────────────────────────────────────────────────────────

export interface LaneOutcome {
  role: string;
  status: QaRunStatus;
  summary?: string;
}

/**
 * The scenario result of a finished coordinated run, most specific first:
 *   0. a cancelled lane → `cancelled` (a person stopped the run; it is not a result);
 *   1. a step an agent recorded `failed` → `failed` (a tested failure, even if
 *      another lane also died — the product defect is the news);
 *   2. a lane died on its build → `build_failed`;
 *   3. a lane errored, or ended before recording its steps → `error` (infra);
 *   4. a lane finished `failed` without a failed step (evidence gate …) → `failed`;
 *   5. otherwise `passed`.
 */
export function aggregateCoordinatedStatus(results: QaStepResult[], lanes: LaneOutcome[]): QaRunStatus {
  if (lanes.some((l) => l.status === 'cancelled')) return 'cancelled';
  if (results.some((r) => r.status === 'failed' && !r.lane_ended)) return 'failed';
  if (lanes.some((l) => l.status === 'build_failed')) return 'build_failed';
  if (lanes.some((l) => l.status === 'error') || results.some((r) => r.lane_ended)) return 'error';
  if (lanes.some((l) => l.status === 'failed')) return 'failed';
  return 'passed';
}

/** The parent run's summary: one line per role, then what failed and what it blocked. */
export function composeCoordinatedSummary(plan: QaRunPlan, results: QaStepResult[], lanes: LaneOutcome[]): string {
  const byRole = new Map(lanes.map((l) => [l.role, l]));
  const lines: string[] = [];
  for (const role of plan.roles) {
    const lane = byRole.get(role.key);
    const own = results.filter((r) => r.role === role.key);
    const passed = own.filter((r) => r.status === 'passed').length;
    const total = plan.steps.filter((s) => s.role === role.key).length;
    const where = [role.host_name, role.project_name].filter(Boolean).join(' · ');
    lines.push(`- [${role.key}] ${lane?.status ?? 'unknown'} — ${passed}/${total} steps passed${where ? ` (${where})` : ''}`);
  }
  const failed = results.filter((r) => r.status === 'failed');
  const blocked = results.filter((r) => r.status === 'skipped' && r.blocked_by?.length);
  const detail: string[] = [];
  if (failed.length) {
    detail.push('', 'Failed:');
    for (const r of failed) detail.push(`- #${r.idx} [${r.role ?? roleOf(plan, r.idx)}]${r.lane_ended ? ' (lane ended)' : ''}${r.log ? ` — ${r.log}` : ''}`);
  }
  if (blocked.length) {
    detail.push('', `Blocked: ${blocked.map((r) => `#${r.idx} [${r.role ?? roleOf(plan, r.idx)}]`).join(', ')}`);
  }
  const laneNotes = lanes.filter((l) => l.status !== 'passed' && l.summary?.trim());
  if (laneNotes.length) {
    detail.push('', 'Lane reports:');
    for (const l of laneNotes) detail.push(`- [${l.role}] ${l.summary!.trim().split('\n')[0].slice(0, 400)}`);
  }
  return ['Coordinated QA run (roles):', ...lines, ...detail].join('\n');
}

/**
 * Role whose failure a fix ticket should be about: the first step an agent
 * recorded `failed`, else the first step its lane left unrecorded.
 */
export function firstFailingRole(results: QaStepResult[] | null | undefined): string | null {
  const sorted = [...(results ?? [])].sort((a, b) => a.idx - b.idx);
  return sorted.find((r) => r.status === 'failed' && !r.lane_ended)?.role
    ?? sorted.find((r) => r.status === 'failed')?.role
    ?? null;
}
