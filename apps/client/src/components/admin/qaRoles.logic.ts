// Coordinated multi-role QA (docs/qa-multi-role.md) — the editor's pure half.
// The server (apps/server/src/modules/qa/qa-roles.ts) is the authority on every
// rule; this mirrors the checks an author needs while typing (unknown role,
// missing dependency, cycle …) so the editor can say what is wrong before Save,
// and shapes roles/steps for display. No React — test/qa-roles-logic.test.mjs
// imports it directly.

import type { BuildMode, CheckoutMode, QaRun, QaScenarioRole, QaScenarioStep, QaStepResult } from '../../types';

export const QA_ROLE_KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** A translatable problem: an English catalog key plus its interpolation params. */
export interface QaPlanProblem {
  key: string;
  params?: Record<string, string | number>;
}

export interface QaRoleForm {
  /** Client-only React key — survives edits to `key`. */
  uid: string;
  key: string;
  label: string;
  projectId: string;
  runtime: Record<string, any> | null;
  qaDriver: string;
  driverConfigText: string;
  environment: string;
  branch: string;
  checkoutMode: CheckoutMode;
  buildMode: BuildMode;
  buildTarget: string;
  workspaceFolder: string;
  instructions: string;
}

let uidSeq = 0;
const nextUid = () => `role-${Date.now().toString(36)}-${(uidSeq++).toString(36)}`;

/** A new role with a key not taken yet (`role1`, `role2` …). */
export function emptyRoleForm(existing: ReadonlyArray<Pick<QaRoleForm, 'key'>> = []): QaRoleForm {
  const taken = new Set(existing.map((r) => r.key));
  let n = existing.length + 1;
  while (taken.has(`role${n}`)) n += 1;
  return {
    uid: nextUid(), key: `role${n}`, label: '', projectId: '', runtime: null, qaDriver: '', driverConfigText: '{}',
    environment: '', branch: '', checkoutMode: 'reuse', buildMode: 'cold_then_warm', buildTarget: '', workspaceFolder: '', instructions: '',
  };
}

export function roleFormFromRole(role: QaScenarioRole): QaRoleForm {
  return {
    uid: nextUid(),
    key: role.key,
    label: role.label && role.label !== role.key ? role.label : '',
    projectId: role.project_id || '',
    runtime: role.runtime || null,
    qaDriver: role.qa_driver || '',
    driverConfigText: JSON.stringify(role.qa_driver_config ?? {}, null, 2),
    environment: role.environment || '',
    branch: role.repo_ref?.branch || '',
    checkoutMode: role.checkout_mode || 'reuse',
    buildMode: role.build_mode || 'cold_then_warm',
    buildTarget: role.build_target || '',
    workspaceFolder: role.workspace_folder || '',
    instructions: role.instructions || '',
  };
}

function parseConfig(text: string): Record<string, any> | null | undefined {
  const raw = text.trim();
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** What stops these roles from saving (shape only — the server checks hosts and projects). */
export function roleFormProblems(forms: ReadonlyArray<QaRoleForm>): QaPlanProblem[] {
  const problems: QaPlanProblem[] = [];
  if (!forms.length) problems.push({ key: 'Add at least one role' });
  const seen = new Set<string>();
  forms.forEach((form, i) => {
    const key = form.key.trim().toLowerCase();
    if (!QA_ROLE_KEY_RE.test(key)) problems.push({ key: 'Role {n}: the key must start with a letter and use only a-z, 0-9, - or _', params: { n: i + 1 } });
    else if (seen.has(key)) problems.push({ key: 'Role key "{key}" is used twice', params: { key } });
    seen.add(key);
    if (!form.runtime) problems.push({ key: 'Role "{key}": choose its runtime (host, CLI and folder)', params: { key: key || i + 1 } });
    if (parseConfig(form.driverConfigText) === undefined) problems.push({ key: 'Role "{key}": the driver config must be a JSON object', params: { key: key || i + 1 } });
  });
  return problems;
}

/** The roles payload for create/update. Call after roleFormProblems is empty. */
export function rolesPayload(forms: ReadonlyArray<QaRoleForm>): QaScenarioRole[] {
  return forms.map((form) => {
    const key = form.key.trim().toLowerCase();
    const branch = form.branch.trim();
    return {
      key,
      label: form.label.trim() || key,
      project_id: form.projectId || null,
      runtime: form.runtime as Record<string, any>,
      qa_driver: form.qaDriver.trim(),
      qa_driver_config: parseConfig(form.driverConfigText) ?? null,
      environment: form.environment.trim(),
      workspace_folder: form.workspaceFolder.trim(),
      repo_ref: branch ? { branch } : null,
      checkout_mode: form.checkoutMode,
      build_mode: form.buildMode,
      build_target: form.buildTarget.trim(),
      instructions: form.instructions.trim(),
    };
  });
}

/** Parse the steps JSON textarea. */
export function parseStepsText(text: string): { steps: QaScenarioStep[] | null; error: string | null } {
  const raw = text.trim();
  if (!raw) return { steps: [], error: null };
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value)) return { steps: null, error: 'Steps must be valid JSON array' };
    return { steps: value.map((s: any, i: number) => ({ ...s, idx: typeof s?.idx === 'number' ? s.idx : i })), error: null };
  } catch {
    return { steps: null, error: 'Steps must be valid JSON array' };
  }
}

/** Each step's dependencies after defaults: explicit depends_on, else the previous step. */
export function resolveStepDeps(steps: ReadonlyArray<QaScenarioStep>): Map<number, number[]> {
  const deps = new Map<number, number[]>();
  steps.forEach((s, i) => deps.set(s.idx, Array.isArray(s.depends_on) ? [...s.depends_on] : i > 0 ? [steps[i - 1].idx] : []));
  return deps;
}

/** What stops this plan from saving — the server's validateQaPlan, client-side. */
export function planProblems(roleKeys: ReadonlyArray<string>, steps: ReadonlyArray<QaScenarioStep>): QaPlanProblem[] {
  const problems: QaPlanProblem[] = [];
  const keys = new Set(roleKeys);
  if (!steps.length) return [{ key: 'Add steps — each one names the role that performs it' }];
  const idxs = new Set<number>();
  for (const s of steps) {
    if (idxs.has(s.idx)) problems.push({ key: 'Step idx {idx} is used twice', params: { idx: s.idx } });
    idxs.add(s.idx);
    if (!s.role) problems.push({ key: 'Step #{idx} has no role', params: { idx: s.idx } });
    else if (!keys.has(s.role)) problems.push({ key: 'Step #{idx} names role "{role}", which is not declared', params: { idx: s.idx, role: s.role } });
  }
  const deps = resolveStepDeps(steps);
  for (const [idx, list] of deps) {
    for (const d of list) {
      if (d === idx) problems.push({ key: 'Step #{idx} depends on itself', params: { idx } });
      else if (!idxs.has(d)) problems.push({ key: 'Step #{idx} depends on #{dep}, which does not exist', params: { idx, dep: d } });
    }
  }
  const cycle = findCycle(deps);
  if (cycle) problems.push({ key: 'Steps form a dependency cycle: {cycle}', params: { cycle: cycle.map((n) => `#${n}`).join(' → ') } });
  for (const key of keys) {
    if (!steps.some((s) => s.role === key)) problems.push({ key: 'Role "{key}" has no steps', params: { key } });
  }
  return problems;
}

function findCycle(deps: Map<number, number[]>): number[] | null {
  const state = new Map<number, 1 | 2>();
  const stack: number[] = [];
  const visit = (n: number): number[] | null => {
    state.set(n, 1);
    stack.push(n);
    for (const d of deps.get(n) ?? []) {
      if (state.get(d) === 1) return [...stack.slice(stack.indexOf(d)), d];
      if (!state.get(d) && deps.has(d)) {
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

/** Drop the coordination fields — for a scenario whose roles were turned off. */
export function stripCoordination(steps: ReadonlyArray<QaScenarioStep>): QaScenarioStep[] {
  return steps.map(({ role: _r, depends_on: _d, always: _a, outputs: _o, ...rest }) => rest);
}

export interface QaLaneStepView {
  step: QaScenarioStep;
  deps: Array<{ idx: number; role: string }>;
  result?: QaStepResult;
}

export interface QaLaneView {
  key: string;
  label: string;
  steps: QaLaneStepView[];
}

/** Steps grouped into one column per role, each with its resolved dependencies. */
export function laneViews(
  roles: ReadonlyArray<{ key: string; label?: string }>,
  steps: ReadonlyArray<QaScenarioStep>,
  results?: ReadonlyArray<QaStepResult> | null,
): QaLaneView[] {
  const deps = resolveStepDeps(steps);
  const roleOf = new Map(steps.map((s) => [s.idx, s.role || '?']));
  const resultOf = new Map((results ?? []).map((r) => [r.idx, r]));
  return roles.map((role) => ({
    key: role.key,
    label: role.label || role.key,
    steps: steps.filter((s) => s.role === role.key).map((step) => ({
      step,
      deps: (deps.get(step.idx) ?? []).map((d) => ({ idx: d, role: roleOf.get(d) ?? '?' })),
      result: resultOf.get(step.idx),
    })),
  }));
}

export type QaStepBadge = {
  /** Status word shown as-is, like every other QA status badge. */
  label: 'passed' | 'failed' | 'skipped' | 'blocked' | 'pending';
  variant: 'success' | 'danger' | 'warning' | 'info' | 'neutral';
  /** Failed by the server because the step's lane ended first. */
  laneEnded: boolean;
};

/** The badge a step result shows: a server skip reads as `blocked`. */
export function stepResultBadge(result: QaStepResult | undefined): QaStepBadge | null {
  if (!result) return null;
  const laneEnded = !!result.lane_ended;
  if (result.status === 'skipped' && result.blocked_by?.length) return { label: 'blocked', variant: 'warning', laneEnded };
  if (result.status === 'passed') return { label: 'passed', variant: 'success', laneEnded };
  if (result.status === 'failed') return { label: 'failed', variant: 'danger', laneEnded };
  if (result.status === 'skipped') return { label: 'skipped', variant: 'neutral', laneEnded };
  return { label: 'pending', variant: 'info', laneEnded };
}

/** True for a coordinated (multi-role) scenario run. */
export function isCoordinatedRun(run: Pick<QaRun, 'plan_snapshot'> | null | undefined): boolean {
  return !!run?.plan_snapshot;
}

/** Example plan: an API server, a web client and a database check on three hosts. */
export function exampleRoleSteps(roleKeys: ReadonlyArray<string>): QaScenarioStep[] {
  const [a = 'api', b = 'web', c = b] = roleKeys;
  return [
    { idx: 0, role: a, action: 'Build and start the server; publish the address the other hosts can reach', expect: 'GET /health returns 200', outputs: ['base_url'] },
    { idx: 1, role: b, action: 'Log in at {{' + a + '.base_url}} with the QA account', expect: 'The dashboard opens', depends_on: [0] },
    { idx: 2, role: c, action: 'Verify the login was recorded', expect: 'One new session row for the QA account', depends_on: [1] },
    { idx: 3, role: a, action: 'Stop the server and remove its test data', depends_on: [2], always: true },
  ];
}
