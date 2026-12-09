import { Injectable } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { In, IsNull, Repository, DataSource } from 'typeorm';
import { QaScenario, QaScenarioStep, QaOnFailureTicketConfig, QaScenarioRole } from '../../entities/QaScenario';
import { QaRun, QaRunStatus } from '../../entities/QaRun';
import { ApiKey } from '../../entities/ApiKey';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { Project } from '../../entities/Project';
import { ProjectHostFolder } from '../../entities/ProjectHostFolder';
import { findOrFail } from '../../common/find-or-fail';
import { agentIsVisibleInAccount } from '../../common/agent-account-scope';
import { normalizeRuntimeSpec, runtimeIdentityKey } from '../../common/runtime-spec';
import { resolveCallerIdentityRow } from '../mcp/shared/authz';
import {
  normalizeWorkspaceFolder,
  normalizeCheckoutMode,
  normalizeBuildMode,
  normalizeRepoRef,
} from '../../common/workspace-folder-options';
import { normalizeBuildTarget } from '../../common/build-artifact-options';
import { normalizeTags as normalizeTicketTags } from '../tickets/ticket.service';
import { QaRunService } from './qa-run.service';
import { normalizeResultDelivery, validateQaProject, validateResultDelivery } from './qa-result-policy';
import { normalizeQaRoles, normalizeStepCoordinationFields, validateQaPlan } from './qa-roles';

function makeError(status: number, message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

/**
 * Normalize the loose `steps` input into a clean ordered array. The
 * coordination fields (role / depends_on / always / outputs) are kept only when
 * given — validateQaPlan decides whether they are allowed.
 */
function normalizeSteps(steps: any): QaScenarioStep[] {
  if (!Array.isArray(steps)) return [];
  return steps.map((s, i) => ({
    idx: typeof s?.idx === 'number' ? s.idx : i,
    action: String(s?.action ?? ''),
    expect: s?.expect != null ? String(s.expect) : undefined,
    mcp_tool: s?.mcp_tool != null ? String(s.mcp_tool) : undefined,
    params: s?.params && typeof s.params === 'object' ? s.params : undefined,
    ...normalizeStepCoordinationFields(s, i),
  }));
}

function normalizeTags(tags: any): string[] {
  if (!Array.isArray(tags)) return [];
  return tags.map((t) => String(t)).filter(Boolean);
}

/**
 * Normalize the loose `on_failure_ticket` input into a clean config (or null).
 * `null` / `{ enabled:false }` both disable the side-effect; every other field
 * is optional and defaulted at dispatch time in QaFailureTicketService.
 * A `labels` input (the pre-board-removal name) is accepted as `tags`; the
 * removed board/column/assignee_id keys are dropped.
 */
function normalizeOnFailureTicket(input: any): QaOnFailureTicketConfig | null {
  if (input == null) return null;
  if (typeof input !== 'object') return null;
  const priority = ['low', 'medium', 'high', 'critical'].includes(input.priority) ? input.priority : undefined;
  const dedupe = input.dedupe === 'per_open_ticket' ? 'per_open_ticket' : (input.dedupe === 'per_run' ? 'per_run' : undefined);
  const status = input.status === 'backlog' || input.status === 'todo' ? input.status : undefined;
  const rawTags = input.tags ?? input.labels;
  const tags = rawTags === undefined || rawTags === null ? undefined : normalizeTicketTags(rawTags);
  const projectId = input.project_id != null ? String(input.project_id).trim() : '';
  const maxRerun = Number(input.max_rerun_attempts);
  const rerunDelay = Number(input.rerun_delay_seconds);
  return {
    enabled: !!input.enabled,
    project_id: projectId || undefined,
    status,
    priority,
    assignee_runtime: input.assignee_runtime ? normalizeRuntimeSpec(input.assignee_runtime, 'Failure ticket runtime') : undefined,
    tags,
    dedupe,
    title_template: input.title_template ? String(input.title_template) : undefined,
    rerun_on_fix: input.rerun_on_fix === undefined ? undefined : !!input.rerun_on_fix,
    max_rerun_attempts: Number.isFinite(maxRerun) && maxRerun >= 0 ? Math.floor(maxRerun) : undefined,
    rerun_delay_seconds: Number.isFinite(rerunDelay) && rerunDelay >= 0 ? Math.floor(rerunDelay) : undefined,
    deployment_gate: input.deployment_gate === undefined ? undefined : !!input.deployment_gate,
  };
}

/**
 * List view-model: a QaScenario row enriched with a last-run rollup so the QA
 * dashboard can render a status table (last-run time + result + pass-rate)
 * without an N+1 fetch-runs-per-scenario. Computed in QaService.list via a
 * single qa_runs query keyed on the listed scenario ids.
 */
export interface QaScenarioListItem extends Omit<QaScenario, 'refreshRuntimeIdentity'> {
  last_run_at: string | null;
  last_run_status: QaRunStatus | null;
  /** Total retained runs for the scenario (bounded by max_runs). */
  run_count: number;
}

export interface CreateScenarioInput {
  account_id: string;
  project_id?: string | null;
  result_delivery?: unknown;
  name: string;
  description?: string;
  steps?: any;
  /**
   * Coordinated multi-role QA (docs/qa-multi-role.md). Loose input normalized
   * by normalizeQaRoles; null / [] = a single-agent scenario.
   */
  roles?: unknown;
  /** P4c-3b: target_agent_id / target_runtime 중 하나 필수 (service resolveTarget). Optional with roles. */
  target_agent_id?: string;
  /**
   * P4c-3b: spec-direct target. Present → normalized, identity-keyed, and
   * authoritative (target_agent_id is set to the identity key). Absent →
   * legacy agent path (row looked up, snapshot dual-written).
   */
  target_runtime?: unknown;
  qa_driver?: string;
  qa_driver_config?: Record<string, any> | null;
  enabled?: boolean;
  tags?: any;
  on_failure_ticket?: any;
  created_by?: string;
  max_runs?: number;
  /** Working-folder options (shared with SecurityProfile). repo_ref is loose
   *  input normalized via normalizeRepoRef; the rest are normalized scalars. */
  workspace_folder?: string;
  repo_ref?: any;
  checkout_mode?: any;
  build_mode?: any;
  /** Build & Artifact Registry target (free-text platform/config selector). */
  build_target?: string;
  /** Deployment-awareness target environment (ticket 8ce72b18) — the
   *  Deployment.environment join key this scenario validates. '' = unset. */
  target_environment?: string;
  /** Pre-serialized LivenessPolicy JSON string (or null to clear). The MCP/REST
   *  layer validates + serializes via qa-liveness-policy before calling in. */
  liveness_policy?: string | null;
  /** Pre-serialized QaPhasesConfig JSON string (or null to clear).
   *  The MCP/REST layer validates + serializes via qa-phases before calling in. */
  qa_phases?: string | null;
}

/**
 * Owns QaScenario CRUD. Mirrors ActionsService's CRUD half (account scope
 * checks, target-agent validation). The Run dispatch + result recording live
 * in QaRunService.
 */
@Injectable()
export class QaService {
  constructor(
    @InjectRepository(QaScenario) private readonly scenarioRepo: Repository<QaScenario>,
    @InjectRepository(QaRun) private readonly runRepo: Repository<QaRun>,
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(RuntimeHost) private readonly hostRepo: Repository<RuntimeHost>,
    private readonly runService: QaRunService,
  ) {}

  async list(accountId: string, projectId?: string): Promise<QaScenarioListItem[]> {
    if (!accountId) throw makeError(400, 'account_id is required');
    const qb = this.scenarioRepo.createQueryBuilder('s')
      .where('s.account_id = :account', { account: accountId });
    if (projectId) qb.andWhere('s.project_id = :projectId', { projectId });
    const scenarios = await qb.orderBy('s.name', 'ASC').getMany();
    return this._attachLastRun(scenarios);
  }

  /**
   * Fold each scenario's last-run summary in with ONE qa_runs query (no N+1).
   * We pull the retained runs (already FIFO-capped at max_runs) for the listed
   * scenario ids ordered created_at DESC, then reduce per scenario in JS — the
   * first row seen per scenario is its latest run. Using the entity `find`
   * (not raw SQL) keeps Date hydration + the result DB-agnostic across
   * SQLite(dev) and Postgres(prod); no DISTINCT ON / window-function syntax that
   * diverges between the two engines.
   */
  private async _attachLastRun(scenarios: QaScenario[]): Promise<QaScenarioListItem[]> {
    if (scenarios.length === 0) return [];
    const ids = scenarios.map((s) => s.id);
    // Parent / single-agent runs only — a coordinated run's lanes are parts of
    // one run, not runs of their own (they would inflate run_count and could
    // report a lane's status as the scenario's last result).
    const runs = await this.runRepo.find({
      where: { scenario_id: In(ids), parent_run_id: IsNull() },
      select: ['scenario_id', 'status', 'started_at', 'finished_at', 'created_at'],
      order: { created_at: 'DESC' },
    });

    type Agg = { latest: QaRun | null; count: number };
    const byScenario = new Map<string, Agg>();
    for (const r of runs) {
      let agg = byScenario.get(r.scenario_id);
      if (!agg) { agg = { latest: null, count: 0 }; byScenario.set(r.scenario_id, agg); }
      if (!agg.latest) agg.latest = r; // DESC order → first row per scenario is the latest.
      agg.count++;
    }

    return scenarios.map((s) => {
      const agg = byScenario.get(s.id);
      const latest = agg?.latest ?? null;
      const lastRunAt = latest ? (latest.finished_at ?? latest.started_at ?? latest.created_at) : null;
      return {
        ...s,
        last_run_at: lastRunAt ? new Date(lastRunAt).toISOString() : null,
        last_run_status: latest ? latest.status : null,
        run_count: agg ? agg.count : 0,
      };
    });
  }

  async get(id: string): Promise<QaScenario> {
    return findOrFail(this.scenarioRepo, { where: { id } }, 'QA scenario not found');
  }

  /**
   * P4c-3b: target resolution shared by create/update. Returns the stored
   * id + snapshot for EITHER input shape. Spec shape needs no Agent row —
   * dispatch resolves the identity key without one.
   */
  private async resolveTarget(
    accountId: string,
    targetAgentId: string | undefined,
    targetRuntime: unknown,
  ): Promise<{ target_agent_id: string; target_runtime: Record<string, any> | null }> {
    if (targetRuntime !== undefined && targetRuntime !== null) {
      let spec;
      try {
        spec = normalizeRuntimeSpec(targetRuntime, 'target_runtime');
      } catch (e: any) {
        throw makeError(400, e?.message || 'invalid target_runtime');
      }
      // P4c-4: Host 직접 조회 후 api_keys 페어링 링크 (Agent 테이블 없음).
      const hostRow = await this.hostRepo.findOne({ where: { id: spec.manager_agent_id } });
      if (!hostRow?.is_active || !accountId || hostRow.account_id !== accountId) {
        throw makeError(400, 'target_runtime references a Runtime Host outside this account');
      }
      return { target_agent_id: runtimeIdentityKey(spec), target_runtime: { ...spec } };
    }
    throw makeError(400, 'target_runtime is required; Agent references are no longer supported');
  }

  async create(input: CreateScenarioInput): Promise<QaScenario> {
    if (!input.account_id) throw makeError(400, 'account_id is required');
    if (!input.name || !input.name.trim()) throw makeError(400, 'name is required');
    const roles = normalizeQaRoles(await this.resolveRoleFolders(input.account_id, input.roles));
    const steps = normalizeSteps(input.steps);
    validateQaPlan(roles, steps);
    // A coordinated scenario's agents are its roles; a scenario-level runtime is
    // then optional (kept only as the fix-ticket assignee fallback).
    const target = roles && input.target_runtime == null
      ? { target_agent_id: '', target_runtime: null }
      : await this.resolveTarget(input.account_id, input.target_agent_id, input.target_runtime);
    const projectId = input.project_id?.trim() || null;
    const resultDelivery = normalizeResultDelivery(input.result_delivery);
    const failureTicket = normalizeOnFailureTicket(input.on_failure_ticket);
    await this.validateSettings(input.account_id, projectId, resultDelivery, failureTicket);
    await this.validateRoles(input.account_id, roles);

    const created = this.scenarioRepo.create({
      account_id: input.account_id,
      project_id: projectId,
      result_delivery: resultDelivery,
      name: input.name.trim(),
      description: input.description ?? '',
      steps,
      roles,
      role_build_state: null,
      target_agent_id: target.target_agent_id,
      target_runtime: target.target_runtime,
      qa_driver: input.qa_driver ?? '',
      qa_driver_config: input.qa_driver_config ?? null,
      enabled: input.enabled !== false,
      tags: normalizeTags(input.tags),
      on_failure_ticket: failureTicket,
      created_by: input.created_by ?? '',
      max_runs: typeof input.max_runs === 'number' && input.max_runs > 0 ? Math.floor(input.max_runs) : 20,
      workspace_folder: normalizeWorkspaceFolder(input.workspace_folder),
      build_target: normalizeBuildTarget(input.build_target),
      target_environment: (input.target_environment ?? '').trim(),
      repo_ref: normalizeRepoRef(input.repo_ref),
      checkout_mode: normalizeCheckoutMode(input.checkout_mode),
      build_mode: normalizeBuildMode(input.build_mode),
      // cold/warm state starts empty — advanced by the provisioner after a build.
      last_built_commit: null,
      built_at: null,
      liveness_policy: input.liveness_policy ?? null,
      qa_phases: input.qa_phases ?? null,
    });
    return this.scenarioRepo.save(created);
  }

  async update(id: string, accountId: string, patch: Partial<CreateScenarioInput>): Promise<QaScenario> {
    if (!accountId) throw makeError(400, 'account_id is required');
    const existing = await findOrFail(this.scenarioRepo, { where: { id, account_id: accountId } }, 'QA scenario not found in account');
    if (patch.project_id !== undefined) {
      const projectId = patch.project_id?.trim() || null;
      if (existing.project_id !== projectId) { existing.last_built_commit = null; existing.built_at = null; }
      existing.project_id = projectId;
    }
    if (patch.result_delivery !== undefined) existing.result_delivery = normalizeResultDelivery(patch.result_delivery);

    if (patch.name !== undefined) {
      if (!patch.name || !patch.name.trim()) throw makeError(400, 'name cannot be empty');
      existing.name = patch.name.trim();
    }
    if (patch.description !== undefined) existing.description = patch.description ?? '';
    if (patch.steps !== undefined) existing.steps = normalizeSteps(patch.steps);
    if (patch.roles !== undefined) existing.roles = normalizeQaRoles(await this.resolveRoleFolders(accountId, patch.roles));
    if (patch.target_runtime === null && existing.roles?.length) {
      // Clearing the scenario-level runtime is allowed once roles run the steps.
      existing.target_agent_id = '';
      existing.target_runtime = null;
    } else if (patch.target_agent_id !== undefined || patch.target_runtime !== undefined) {
      // P4c-3b: spec present → spec path (sets both columns); id-only → legacy.
      const target = await this.resolveTarget(
        accountId,
        patch.target_agent_id !== undefined ? patch.target_agent_id : existing.target_agent_id,
        patch.target_runtime,
      );
      existing.target_agent_id = target.target_agent_id;
      existing.target_runtime = target.target_runtime;
    }
    if (patch.qa_driver !== undefined) existing.qa_driver = patch.qa_driver ?? '';
    if (patch.qa_driver_config !== undefined) existing.qa_driver_config = patch.qa_driver_config ?? null;
    if (patch.enabled !== undefined) existing.enabled = !!patch.enabled;
    if (patch.tags !== undefined) existing.tags = normalizeTags(patch.tags);
    if (patch.on_failure_ticket !== undefined) existing.on_failure_ticket = normalizeOnFailureTicket(patch.on_failure_ticket);
    if (patch.max_runs !== undefined) {
      const n = Number(patch.max_runs);
      if (Number.isFinite(n) && n > 0) existing.max_runs = Math.floor(n);
    }
    // Working-folder options (normalized). Changing checkout/build/repo does NOT
    // reset last_built_commit here — the provisioner owns that state.
    if (patch.workspace_folder !== undefined) existing.workspace_folder = normalizeWorkspaceFolder(patch.workspace_folder);
    if (patch.build_target !== undefined) existing.build_target = normalizeBuildTarget(patch.build_target);
    if (patch.target_environment !== undefined) existing.target_environment = (patch.target_environment ?? '').trim();
    if (patch.repo_ref !== undefined) existing.repo_ref = normalizeRepoRef(patch.repo_ref);
    if (patch.checkout_mode !== undefined) existing.checkout_mode = normalizeCheckoutMode(patch.checkout_mode);
    if (patch.build_mode !== undefined) existing.build_mode = normalizeBuildMode(patch.build_mode);
    // liveness_policy arrives pre-validated + serialized (string) or null to clear.
    if (patch.liveness_policy !== undefined) existing.liveness_policy = patch.liveness_policy ?? null;
    // qa_phases arrives pre-validated + serialized (string) or null to clear.
    if (patch.qa_phases !== undefined) existing.qa_phases = patch.qa_phases ?? null;
    validateQaPlan(existing.roles?.length ? existing.roles : null, Array.isArray(existing.steps) ? existing.steps : []);
    if (!existing.roles?.length && !existing.target_runtime) {
      throw makeError(400, 'target_runtime is required for a scenario without roles');
    }
    await this.validateSettings(accountId, existing.project_id, existing.result_delivery, existing.on_failure_ticket);
    if (patch.roles !== undefined) await this.validateRoles(accountId, existing.roles);
    return this.scenarioRepo.save(existing);
  }

  /**
   * A role may leave `runtime.working_dir` out: its folder on the role's host is
   * then that project's main clone there (ProjectHostFolder — what list_projects
   * reports as host_folders), the same rule mission slots follow. This is what
   * lets an MCP author declare a role from a project + host alone. A host with
   * no folder for the project is an error that says how to fix it; a project
   * outside the account is left for validateRoles to refuse.
   */
  private async resolveRoleFolders(accountId: string, input: unknown): Promise<unknown> {
    if (!Array.isArray(input)) return input;
    const resolved: unknown[] = [];
    for (const [i, raw] of input.entries()) {
      const role = raw as Record<string, any> | null;
      const runtime = role?.runtime;
      const projectId = String(role?.project_id ?? '').trim();
      const hostId = String(runtime?.manager_agent_id ?? '').trim();
      if (!runtime || typeof runtime !== 'object' || String(runtime.working_dir ?? '').trim() || !projectId || !hostId) {
        resolved.push(raw);
        continue;
      }
      const project = await this.dataSource.getRepository(Project).findOne({ where: { id: projectId, account_id: accountId } });
      if (!project) {
        resolved.push(raw);
        continue;
      }
      const folder = await this.dataSource.getRepository(ProjectHostFolder).findOne({ where: { project_id: projectId, host_id: hostId } });
      if (!folder?.path) {
        throw makeError(
          400,
          `roles[${i}] (${role?.key ?? i}): project "${project.name}" has no folder registered on host ${hostId} — ` +
            `register its main clone there (save_project host_folders, or Projects → host folders) or give runtime.working_dir`,
        );
      }
      resolved.push({ ...role, runtime: { ...runtime, working_dir: folder.path } });
    }
    return resolved;
  }

  /**
   * Referential half of role validation (the shape is normalizeQaRoles'): each
   * role's Runtime Host and project must belong to the scenario's account —
   * the same boundary target_runtime and project_id already keep.
   */
  private async validateRoles(accountId: string, roles: QaScenarioRole[] | null): Promise<void> {
    for (const role of roles ?? []) {
      try {
        await this.resolveTarget(accountId, undefined, role.runtime);
      } catch (e: any) {
        throw makeError(e?.status || 400, `role "${role.key}": ${e?.message || 'invalid runtime'}`);
      }
      try {
        await validateQaProject(this.dataSource, accountId, role.project_id);
        if (role.repo_ref?.project_id) await validateQaProject(this.dataSource, accountId, role.repo_ref.project_id);
      } catch (e: any) {
        throw makeError(400, `role "${role.key}": ${e?.message || 'project not found'}`);
      }
    }
  }

  private async validateSettings(accountId: string, projectId: string | null, delivery: QaScenario['result_delivery'], ticket: QaOnFailureTicketConfig | null) {
    await validateQaProject(this.dataSource, accountId, projectId);
    if (ticket?.enabled) {
      await validateQaProject(this.dataSource, accountId, ticket.project_id);
      if (ticket.assignee_runtime) await this.resolveTarget(accountId, undefined, ticket.assignee_runtime);
    }
    await validateResultDelivery(this.dataSource, accountId, delivery);
  }

  async remove(id: string, accountId: string): Promise<void> {
    if (!accountId) throw makeError(400, 'account_id is required');
    const existing = await this.scenarioRepo.findOne({ where: { id, account_id: accountId } });
    if (!existing) throw makeError(404, 'QA scenario not found in account');
    // Cascade: tear down every run + the room each run created so the chat
    // list doesn't end up with orphan rooms pointing at a deleted scenario.
    await this.runService.deleteRunsForScenario(id);
    await this.scenarioRepo.delete({ id, account_id: accountId });
  }
}
