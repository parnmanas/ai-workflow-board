import { Injectable } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { QaScenario, QaScenarioRole } from '../../entities/QaScenario';
import {
  NON_TERMINAL_QA_RUN_STATUSES,
  QaRun,
  QaRunPlan,
  QaRunStatus,
  QaStepResult,
  QaPhaseHistoryEntry,
  TERMINAL_QA_RUN_STATUSES,
} from '../../entities/QaRun';
import { QaRunBatch } from '../../entities/QaRunBatch';
import { ChatRoom } from '../../entities/ChatRoom';
import { ChatRoomParticipant } from '../../entities/ChatRoomParticipant';
import { ChatRoomMessage } from '../../entities/ChatRoomMessage';
import { TicketAttachment } from '../../entities/TicketAttachment';
import { Resource } from '../../entities/Resource';
import { RoomMessagingService } from '../chat-rooms/room-messaging.service';
import { LogService } from '../../services/log.service';
import { activityEvents } from '../../services/activity.service';
import { findOrFail } from '../../common/find-or-fail';
import { renderQaLanePrompt, renderQaRunPrompt } from './qa-prompt';
import { QaFailureTicketService } from './qa-failure-ticket.service';
import { QaResultDeliveryService } from './qa-result-delivery.service';
import { isQaFailure, validateQaProject } from './qa-result-policy';
import { buildRunProvision } from '../../common/run-workspace-resolver';
import { Deployment } from '../../entities/Deployment';
import { findLatestDeployment } from '../../common/deployment-options';
import { enforceRunBudget, RunBudgetExceededError } from '../../common/run-budget-guard';
import { isRuntimeIdentityKey, runtimeIdentityKey } from '../../common/runtime-spec';
import { resolveCallerIdentityRow } from '../mcp/shared/authz';
import { isUuidShapedId } from '../../utils/agent-name';
import { Project } from '../../entities/Project';
import { RuntimeHost } from '../../entities/RuntimeHost';
import {
  aggregateCoordinatedStatus,
  buildQaRunPlan,
  composeCoordinatedSummary,
  computeStepStates,
  failUnrecordedLaneSteps,
  hasQaRoles,
  hasRecordedDependents,
  isCoordinatedParent,
  isQaLane,
  isTerminalStepResult,
  laneRepoRef,
  laneWorkDir,
  laneWorkspaceFolder,
  mergeContext,
  missingDeclaredOutputs,
  normalizeStepOutputs,
  propagateBlocks,
  roleLastBuiltCommit,
  substituteRolePlaceholders,
  unresolvedRolePlaceholders,
  validateQaPlan,
  QA_WAIT_DEFAULT_MS,
  QA_WAIT_MAX_MS,
  type PlanRoleExtras,
  type QaStepState,
} from './qa-roles';

function makeError(status: number, message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

/** Order-preserving union of id lists (null-safe). */
function union(...lists: Array<string[] | null | undefined>): string[] {
  return [...new Set(lists.flatMap((l) => (l ?? []).filter(Boolean)))];
}

function firstLine(text: string | null | undefined): string {
  return (text || '').trim().split('\n')[0].slice(0, 300);
}

/**
 * Drivers whose "PASSED" must be backed by visual evidence. A browser /
 * game-client run that an agent self-reports as passed but produced zero
 * image/video artifacts is treated as unproven — completeRun downgrades it to
 * `failed`. MCP/http drivers have no screen to capture, so they're exempt.
 */
const VISUAL_DRIVERS = new Set(['browser', 'game-client']);

/** True when a Resource's mimetype is an image or video (evidence of a screen). */
function isVisualEvidence(mimetype: string | null | undefined): boolean {
  const m = (mimetype || '').toLowerCase();
  return m.startsWith('image/') || m.startsWith('video/');
}

export interface StartQaRunArgs {
  scenarioId: string;
  triggeredByType: 'user' | 'system' | 'agent';
  triggeredById: string;
  // Rerun generation to stamp on the new QaRun (ticket 467dbc7a). Defaults to 0
  // (a first-time / manual / seeded run). QaRerunOnFixService passes the fix
  // ticket's generation + 1 so a re-failure files the next-generation fix ticket
  // and the QA↔fix loop can converge at max_rerun_attempts.
  rerunGeneration?: number;
  // Sequential-batch wiring. When present, the dispatched QaRun is stamped with
  // its batch membership so completeRun()/the reaper can advance the batch when
  // this run finalizes. Standalone runs omit both.
  batchId?: string;
  batchIndex?: number;
  // Optional opening phase (multi-phase QA, ticket 90cc22f7). When set, the new
  // run is stamped current_phase/current_phase_at + a first phase_history entry
  // at dispatch, so the phase_timeouts reaper measures the opening phase from run
  // start (rather than waiting for the first set_qa_phase). Omit = legacy null.
  initialPhase?: string;
}

export interface StartQaRunResult {
  run: QaRun;
  room_id: string;
  prompt: string;
  /** Coordinated runs: one entry per role (its lane run, room and work order). */
  lanes?: Array<{ role: string; run_id: string; room_id: string; agent_id: string; prompt: string; dispatched: boolean; error?: string }>;
}

export interface StartBatchArgs {
  accountId: string;
  projectId?: string;
  // Explicit ordered scenario ids, OR `all: true` to expand to every enabled
  // scenario in the account. Exactly one is used —
  // scenarioIds wins if both are given.
  scenarioIds?: string[];
  all?: boolean;
  stopOnFail?: boolean;
  triggeredByType: 'user' | 'system' | 'agent';
  triggeredById: string;
}

export interface RecordStepArgs {
  runId: string;
  accountId: string;
  idx: number;
  status: QaStepResult['status'];
  log?: string;
  artifactResourceIds?: string[];
  /** Coordinated runs: values this step publishes to the other roles (`{{<role>.<key>}}`). */
  outputs?: unknown;
}

export interface WaitForStepsArgs {
  runId: string;
  accountId: string;
  /** Steps to wait for; omitted = the caller lane's steps that are not finished yet. */
  idxs?: number[];
  /** Long-poll budget; clamped to [0, QA_WAIT_MAX_MS]. */
  timeoutMs?: number;
}

/** What a lane sees when it asks whether its steps may run (wait_for_qa_steps). */
export interface QaWaitSnapshot {
  run_id: string;
  parent_run_id: string;
  role: string | null;
  run_status: QaRunStatus;
  lane_status: QaRunStatus | null;
  ready: number[];
  waiting: number[];
  blocked: number[];
  done: number[];
  steps: Array<{
    idx: number;
    role: string;
    state: QaStepState;
    status: QaStepResult['status'] | null;
    waiting_on: Array<{ idx: number; role: string; lane_status: QaRunStatus | null }>;
    blocked_by: number[];
    action: string;
    expect?: string;
    mcp_tool?: string;
    params?: Record<string, any>;
    always: boolean;
    outputs: string[];
    unresolved_placeholders: string[];
  }>;
  context: Record<string, string>;
  message: string;
}

/** A parent with no lane rows this long after dispatch was abandoned mid-start. */
const COORDINATED_START_GRACE_MS = 10 * 60_000;
const LAST_SEEN_THROTTLE_MS = 15_000;

export interface RecordHeartbeatArgs {
  runId: string;
  accountId: string;
  /** Monotonic progress token; only a STRICT increase resets the liveness deadline. */
  progressToken: number;
  note?: string;
}

/**
 * Owns QaRun lifecycle: dispatch (startQaRun) + result accumulation
 * (recordStep / attachArtifact / completeRun) + history reads.
 *
 * startQaRun mirrors ActionsService.dispatch() 1:1 — it reuses the existing
 * ChatRoom + chat_room_message pipeline instead of inventing a new dispatcher:
 *   1. Create a ChatRoom stamped (by name) as a QA run room.
 *   2. Persist the QaRun row (status=running) with the room id.
 *   3. Add the target QA agent (+ a synthetic 'system' sender) as participants.
 *   4. FIFO-prune older runs beyond scenario.max_runs.
 *   5. Send the rendered step prompt as the first message — the agent-manager
 *      routes chat_room_message to the target agent's session.
 * Re-running a scenario is just calling startQaRun again → a fresh QaRun row,
 * so history is preserved.
 */
@Injectable()
export class QaRunService {
  // In-flight batch-dispatch guard (ticket 5a0593ae, reviewer handoff on
  // a51ec6d9 round 3). _dispatchBatchIndex now has THREE entry points —
  // onRunFinalized, resumeWedgedBatch (schedule tick), and
  // QaRunBatchReaperService (schedule-agnostic sweep) — none of which
  // mutually excluded before this. onRunFinalized persists the advanced
  // current_index BEFORE awaiting the (slow) dispatch, so during that window
  // the batch's DB state (running + no run recorded at current_index) is
  // indistinguishable from a genuine wedge. Without this guard, a
  // resume-style entry point racing that window would dispatch the SAME
  // index a second time. See _dispatchBatchIndex / resumeWedgedBatch.
  private readonly _inFlightBatchIds = new Set<string>();

  // wait_for_qa_steps long-polls, keyed by the coordinated run's parent id.
  // Woken on every change this process makes to that run; a waiter also re-reads
  // the DB on a short timer, so a change written by another server instance is
  // seen within one tick (the map is only a latency shortcut, never the truth).
  private readonly _waiters = new Map<string, Set<() => void>>();

  constructor(
    @InjectRepository(QaScenario) private readonly scenarioRepo: Repository<QaScenario>,
    @InjectRepository(QaRun) private readonly runRepo: Repository<QaRun>,
    @InjectRepository(QaRunBatch) private readonly batchRepo: Repository<QaRunBatch>,
    @InjectRepository(ChatRoom) private readonly roomRepo: Repository<ChatRoom>,
    @InjectRepository(ChatRoomParticipant) private readonly participantRepo: Repository<ChatRoomParticipant>,
    @InjectRepository(ChatRoomMessage) private readonly messageRepo: Repository<ChatRoomMessage>,
    @InjectRepository(TicketAttachment) private readonly attachmentRepo: Repository<TicketAttachment>,
    @InjectRepository(Resource) private readonly resourceRepo: Repository<Resource>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly messaging: RoomMessagingService,
    private readonly logService: LogService,
    private readonly failureTicketService: QaFailureTicketService,
    private readonly resultDeliveryService: QaResultDeliveryService,
  ) {}

  // ── Reads ─────────────────────────────────────────────────────────────────

  async listRuns(scenarioId: string, accountId: string, limit = 20): Promise<QaRun[]> {
    if (!accountId) throw makeError(400, 'account_id is required');
    await findOrFail(this.scenarioRepo, { where: { id: scenarioId, account_id: accountId } }, 'QA scenario not found in account');
    // Scenario history = scenario runs. A coordinated run's lanes ride along via
    // listLanes; they are parts of one run, not runs of their own.
    return this.runRepo.find({
      where: { scenario_id: scenarioId, account_id: accountId, parent_run_id: IsNull() },
      order: { created_at: 'DESC' },
      take: Math.min(limit, 100),
    });
  }

  /** Lane runs of the given coordinated runs, grouped by parent id (one query). */
  async listLanes(parentIds: string[]): Promise<Map<string, QaRun[]>> {
    const ids = [...new Set(parentIds.filter(Boolean))];
    const out = new Map<string, QaRun[]>();
    if (!ids.length) return out;
    const rows = await this.runRepo.find({ where: { parent_run_id: In(ids) }, order: { created_at: 'ASC' } });
    for (const row of rows) {
      const list = out.get(row.parent_run_id as string) ?? [];
      list.push(row);
      out.set(row.parent_run_id as string, list);
    }
    return out;
  }

  async getRun(runId: string, accountId: string): Promise<QaRun> {
    if (!accountId) throw makeError(400, 'account_id is required');
    return findOrFail(this.runRepo, { where: { id: runId, account_id: accountId } }, 'QA run not found in account');
  }

  // ── Dispatch ──────────────────────────────────────────────────────────────

  async startQaRun(args: StartQaRunArgs): Promise<StartQaRunResult> {
    const scenario = await findOrFail(this.scenarioRepo, { where: { id: args.scenarioId } }, 'QA scenario not found');
    // Run-creation-rate ceiling (ticket a51ec6d9) — head of the chokepoint,
    // before any side effect below. Account-scoped; throws 429 on breach.
    await enforceRunBudget(
      { dataSource: this.dataSource, roomMessagingService: this.messaging, logger: this.logService },
      'qa',
      scenario.account_id,
    );
    if (scenario.enabled === false) throw makeError(400, 'QA scenario is disabled');
    await validateQaProject(this.dataSource, scenario.account_id, scenario.project_id);
    // A scenario with roles runs as one lane per role on each role's own host —
    // see _startCoordinatedRun. Everything below is the single-agent run.
    if (hasQaRoles(scenario)) return this._startCoordinatedRun(scenario, args);
    if (!scenario.target_agent_id) throw makeError(400, 'QA scenario has no target agent set');

    // P4c-4: uuid 타겟은 Host/링크 해소 (Agent 행 없음). rt- 는 스냅샷이 해소.
    const agent = await resolveCallerIdentityRow(this.dataSource, scenario.target_agent_id);
    if (!agent && !isRuntimeIdentityKey(scenario.target_agent_id)) {
      throw makeError(400, 'target agent not found');
    }

    // Pre-allocate the run id so the prompt can reference {{run.id}} and we can
    // write a complete row in one INSERT (same rationale as ActionsService).
    const runId = randomUUID();
    // A project supplies the default checkout; an explicit repo_ref may target a component.
    scenario.repo_ref ??= scenario.project_id ? { project_id: scenario.project_id } : null;
    const prompt = renderQaRunPrompt(scenario, runId);

    const room = await this.roomRepo.save(this.roomRepo.create({
      account_id: scenario.account_id,
      type: 'group',
      name: `QA: ${scenario.name} · ${runId.slice(0, 8)}`,
      last_message_at: null,
      // 티켓 9fd27487 리뷰 후속 조치 — ChatRoom.run_kind 문서 주석 참고.
      run_kind: 'qa',
    }));

    const now = new Date();
    // Optional opening phase (multi-phase QA). Seed current_phase + the deadline
    // baseline + the first (still-open) phase_history entry so the phase_timeouts
    // reaper measures from run start. Empty/whitespace → treated as unset (null).
    const initialPhase = (args.initialPhase || '').trim();

    // Deployment awareness (ticket 8ce72b18, DoD item 4): record the SERVER-
    // authoritative live commit of the scenario's target environment AT DISPATCH
    // — the "tested against commit X" evidence, distinct from the agent-reported
    // built_commit. '' when the scenario is not env-bound or the environment has
    // no deployment on record yet (regression-safe).
    const targetEnv = (scenario.target_environment || '').trim();
    let testedCommit = '';
    if (targetEnv) {
      const dep = await findLatestDeployment(
        this.dataSource.getRepository(Deployment),
        scenario.account_id,
        targetEnv,
      );
      testedCommit = dep?.deployed_commit_sha ?? '';
    }

    const run = await this.runRepo.save(this.runRepo.create({
      id: runId,
      scenario_id: scenario.id,
      account_id: scenario.account_id,
      result_policy_snapshot: {
        name: scenario.name, project_id: scenario.project_id ?? null,
        on_failure_ticket: scenario.on_failure_ticket, result_delivery: scenario.result_delivery ?? null,
      },
      status: 'running',
      room_id: room.id,
      step_results: [],
      artifact_resource_ids: [],
      summary: '',
      tested_commit: testedCommit,
      tested_environment: targetEnv,
      agent_id: scenario.target_agent_id,
      triggered_by_type: args.triggeredByType,
      triggered_by_id: args.triggeredById || '',
      rerun_generation: args.rerunGeneration && args.rerunGeneration > 0 ? Math.floor(args.rerunGeneration) : 0,
      batch_id: args.batchId ?? null,
      batch_index: args.batchIndex ?? null,
      current_phase: initialPhase || null,
      current_phase_at: initialPhase ? now : null,
      phase_history: initialPhase ? [{ phase: initialPhase, entered_at: now.toISOString(), left_at: null }] : null,
      started_at: now,
      finished_at: null,
    }));

    // Add the QA agent as a participant. A synthetic 'system' user carries the
    // first message (no real triggering user in scope), exactly like Actions.
    // P4a: scenario 스냅샷 우선, agent 행 폴백.
    // P4c-3b: rt- targets resolve via the snapshot (no Agent row).
    const joinedAt = new Date();
    await this.participantRepo.save([
      this.participantRepo.create({
        room_id: room.id,
        participant_type: 'agent',
        participant_id: scenario.target_agent_id,
        // P4c-4: scenario 스냅샷만 기록한다 (Agent 행 없음).
        runtime_spec: scenario.target_runtime
          ? { ...scenario.target_runtime }
          : null,
        last_read_at: joinedAt,
        left_at: null,
      }),
      this.participantRepo.create({
        room_id: room.id,
        participant_type: 'user',
        participant_id: 'system',
        last_read_at: joinedAt,
        left_at: null,
      }),
    ]);

    await this._pruneOldRuns(scenario.id, scenario.max_runs);

    // Run-workspace provisioning hint (ticket 25db3cc6 4/5). Resolve the
    // scenario's workspace_folder + repo_ref + checkout_mode into a concrete
    // RunProvision and ship it on the dispatch message so the agent-manager
    // prepares the working folder (clone / fetch+ff-pull, reuse vs fresh) BEFORE
    // the run subagent spawns. Never throws (degrades repo→null on a bad ref).
    const runProvision = await buildRunProvision(this.dataSource, {
      kind: 'qa',
      id: scenario.id,
      runId,
      accountId: scenario.account_id,
      workspaceFolder: scenario.workspace_folder,
      repoRef: scenario.repo_ref,
      checkoutMode: scenario.checkout_mode,
    });

    try {
      await this.messaging.sendMessage(
        room.id,
        scenario.account_id,
        'user',
        'system',
        'QA',
        prompt,
        undefined,
        undefined,
        'message',
        // bypassContentLimit: the rendered step prompt is machine-authored and can
        // legitimately exceed the 10k interactive chat cap (ticket acd24e5d) — the
        // 10,257-char INV-VIS scenario was 400-blocked here for 7 runs straight.
        { runProvision, bypassContentLimit: true },
      );
    } catch (e: any) {
      // Dispatch send failed — the target agent never received the run prompt.
      // Do NOT leave the run 'running': it would sit as an empty-room zombie
      // until the reaper collects it 40+ min later with 0 steps (ticket
      // acd24e5d). Finalize it to `error` NOW with the reason in the summary,
      // then rethrow so the caller sees the failure. For a sequential batch the
      // dispatcher (_dispatchBatchIndex) catches this, tallies the run as
      // errored, and advances to the next scenario instead of stalling — we do
      // NOT call onRunFinalized here to avoid a reentrant batch advance while
      // _dispatchBatchIndex still holds the batch row.
      const reason =
        `[dispatch failed] QA 지시 프롬프트를 런 방에 게시하지 못했습니다: ${e?.message || e} ` +
        `(렌더된 프롬프트 ${prompt.length}자)`;
      this.logService.error('QA', `dispatch send failed for run ${runId}, finalizing as error: ${e?.message || e}`);
      run.status = 'error';
      run.summary = run.summary ? `${reason}\n\n${run.summary}` : reason;
      run.finished_at = new Date();
      await this.runRepo.save({ id: run.id, status: run.status, summary: run.summary, finished_at: run.finished_at });
      await this.processRunResult(run).catch(() => {});
      throw makeError(e?.status ?? 502, reason);
    }

    this.logService.info('QA', `started qa run ${runId} scenario ${scenario.id} → agent ${scenario.target_agent_id} room ${room.id}`);

    // Live QA task push (ticket 09ed8def): a QA run just went 'running' and was
    // dispatched, so tell AgentStatusService to add a kind:'qa' entry to the
    // executor agent's active_tasks. That rides the live agent_status SSE event
    // — the AI Agents view surfaces the QA run the instant it starts, not only
    // on the next REST refetch. Internal fire-and-forget bus signal (like
    // agent_idle); the removal half fires from onRunFinalized. Emitted AFTER the
    // successful dispatch so the failed-dispatch path (which finalizes to 'error'
    // above without an onRunFinalized) never leaves a phantom live task.
    activityEvents.emit('qa_task_changed', {
      active: true,
      run_id: runId,
      agent_id: scenario.target_agent_id,
      scenario_name: scenario.name,
      started_at: (run.started_at ?? now).toISOString(),
    });

    return { run, room_id: room.id, prompt };
  }

  // ── Result accumulation ────────────────────────────────────────────────────

  async recordStep(args: RecordStepArgs): Promise<QaRun> {
    const run = await this.getRun(args.runId, args.accountId);
    // Coordinated runs gate every record on the shared step DAG (dependencies,
    // blocking, published outputs) under the parent row's lock.
    if (isQaLane(run) || isCoordinatedParent(run)) return this._recordCoordinatedStep(run, args);
    if (args.outputs != null && Object.keys(normalizeStepOutputs(args.outputs)).length) {
      throw makeError(400, 'outputs apply to coordinated (multi-role) runs only — this run has a single agent');
    }
    const results: QaStepResult[] = Array.isArray(run.step_results) ? [...run.step_results] : [];
    const artifacts = (args.artifactResourceIds || []).filter(Boolean);

    const entry: QaStepResult = {
      idx: args.idx,
      status: args.status,
      log: args.log ?? '',
      artifact_resource_ids: artifacts,
    };
    // Upsert by idx so a re-recorded step overwrites rather than duplicates.
    const existingPos = results.findIndex((r) => r.idx === args.idx);
    if (existingPos >= 0) results[existingPos] = entry;
    else results.push(entry);
    results.sort((a, b) => a.idx - b.idx);
    run.step_results = results;

    // Fold the step's artifacts into the flat run-level accumulation.
    if (artifacts.length) {
      const all = new Set([...(run.artifact_resource_ids || []), ...artifacts]);
      run.artifact_resource_ids = Array.from(all);
    }
    await this.runRepo.save({ id: run.id, step_results: run.step_results, artifact_resource_ids: run.artifact_resource_ids });
    return run;
  }

  /**
   * Ingest a liveness heartbeat (ticket 40010b25) — SEPARATE from recordStep so
   * "alive" is decoupled from "recorded a graded step". Records the monotonic
   * progress token as a high-water mark and stamps `liveness_token_at` ONLY on a
   * STRICT increase:
   *   - strict increase  → advance token + reset the deadline clock (the live run
   *                         keeps resetting even with empty step_results — the
   *                         false-reap guard).
   *   - same/lower token → still accepted (a no-progress heartbeat) but does NOT
   *                         touch liveness_token_at, so a dead drive replaying the
   *                         same token cannot keep the run immortal (the
   *                         false-immortal guard).
   * Rejected once the run is terminal — there is nothing left to keep alive.
   */
  async recordHeartbeat(args: RecordHeartbeatArgs): Promise<QaRun> {
    const run = await this.getRun(args.runId, args.accountId);
    if (TERMINAL_QA_RUN_STATUSES.includes(run.status)) {
      throw makeError(409, `QA run is already '${run.status}'; heartbeats are only accepted while running/pending`);
    }
    const token = Number(args.progressToken);
    if (!Number.isFinite(token)) throw makeError(400, 'progress_token must be a finite number');

    const prev = run.liveness_token;
    if (prev == null || token > prev) {
      run.liveness_token = token;
      run.liveness_token_at = new Date();
    }
    // else: a repeat/stale token — keep the high-water mark and its advance time
    // untouched so the deadline is NOT extended.
    // A lane's heartbeat is also its sign of life for the zero-progress fuse
    // (it may legitimately record nothing while other roles work).
    if (isQaLane(run)) run.last_seen_at = new Date();
    await this.runRepo.save({
      id: run.id, liveness_token: run.liveness_token, liveness_token_at: run.liveness_token_at,
      ...(isQaLane(run) ? { last_seen_at: run.last_seen_at } : {}),
    });
    return run;
  }

  /**
   * Transition a run to a new phase (multi-phase QA, ticket 90cc22f7). Stamps
   * `current_phase` + `current_phase_at` (the deadline baseline the
   * `phase_timeouts` detector measures from — so entering a phase RESETS its
   * timeout clock) and appends a phase_history entry, closing the previous
   * entry's `left_at`. Rejected once the run is terminal (no phase to enter on a
   * finished run). The phase id is stored verbatim — it need not exist in the
   * resolved qa_phases model; an unmatched phase simply falls back in the reaper.
   *
   * accountId is required (scopes the read, like recordStep/completeRun). The
   * MCP/REST surface that exposes this is a follow-up ticket; this is the service
   * entry point so callers (and tests) can drive transitions now.
   */
  async setPhase(runId: string, accountId: string, phase: string): Promise<QaRun> {
    const phaseId = (phase || '').trim();
    if (!phaseId) throw makeError(400, 'phase is required');
    const run = await this.getRun(runId, accountId);
    if (TERMINAL_QA_RUN_STATUSES.includes(run.status)) {
      throw makeError(409, `QA run is already '${run.status}'; phase transitions are only accepted while running/pending`);
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const history: QaPhaseHistoryEntry[] = Array.isArray(run.phase_history) ? [...run.phase_history] : [];
    // Close the currently-open phase (if any) before opening the new one.
    const last = history[history.length - 1];
    if (last && last.left_at == null) last.left_at = nowIso;
    history.push({ phase: phaseId, entered_at: nowIso, left_at: null });

    run.current_phase = phaseId;
    run.current_phase_at = now;
    run.phase_history = history;
    await this.runRepo.save({ id: run.id, current_phase: run.current_phase, current_phase_at: run.current_phase_at, phase_history: run.phase_history });
    return run;
  }

  async attachArtifact(runId: string, accountId: string, resourceIds: string[]): Promise<QaRun> {
    const run = await this.getRun(runId, accountId);
    const add = (resourceIds || []).filter(Boolean);
    if (add.length) {
      const all = new Set([...(run.artifact_resource_ids || []), ...add]);
      run.artifact_resource_ids = Array.from(all);
    }
    await this.runRepo.save({ id: run.id, artifact_resource_ids: run.artifact_resource_ids });
    return run;
  }

  async completeRun(runId: string, accountId: string, status: QaRunStatus, summary?: string, builtCommit?: string): Promise<QaRun> {
    const run = await this.getRun(runId, accountId);
    // `build_failed` (ticket 80d52250) is accepted here — it is set by
    // report_build_failure via this same choke point. It bypasses the PASSED
    // gates below (they only fire on status==='passed') and is treated as a
    // genuine failure by the on-failure hook + batch rollup further down.
    // `cancelled` is cancelRun's alone.
    const valid: QaRunStatus[] = ['pending', 'running', 'passed', 'failed', 'error', 'build_failed'];
    if (!valid.includes(status)) throw makeError(400, `status must be one of ${valid.join(', ')}`);
    if (isCoordinatedParent(run)) {
      throw makeError(
        409,
        `run ${run.id} is a coordinated (multi-role) scenario run — it finishes by itself once every role's lane completes. ` +
          `Complete your own lane run instead (lanes: ${(run.plan_snapshot?.roles ?? []).map((r) => `${r.key}=${r.run_id}`).join(', ')}).`,
      );
    }
    const plan = isQaLane(run) ? await this._planOf(run) : null;
    const laneRole = plan?.roles.find((r) => r.key === run.role_key) ?? null;

    let finalStatus = status;
    let finalSummary = summary;

    // PASSED gates — a self-reported `passed` is never trusted on the agent's
    // word alone. Independent checks run; any failing downgrades the run to
    // `failed` and appends its reason to the summary.
    //   1) Step gate — the run can't be `passed` if any recorded step is
    //      `failed`, or if any step is still `pending` (incomplete). This stops
    //      the "run=passed 인데 step 은 failed" mismatch the UI surfaced as <100%.
    //   2) Evidence gate — a visual-driver run needs at least one image/video
    //      artifact ("증거 없는 PASSED" guard). A lane uses its role's driver.
    //   3) Lane coverage — a lane is `passed` only if every one of its role's
    //      steps has a result; the coordinated run counts on each of them.
    if (status === 'passed') {
      const reasons: string[] = [];

      const stepGate = this._stepGate(run);
      if (!stepGate.ok) reasons.push(stepGate.reason);

      const evidenceGate = await this._evidenceGate(run, laneRole ? laneRole.qa_driver : undefined);
      if (!evidenceGate.ok) reasons.push(evidenceGate.reason);

      if (plan && run.role_key) {
        const recorded = new Set((run.step_results ?? []).filter((r) => isTerminalStepResult(r)).map((r) => r.idx));
        const missing = plan.steps.filter((s) => s.role === run.role_key && !recorded.has(s.idx)).map((s) => `#${s.idx}`);
        if (missing.length) {
          reasons.push(
            `⚠️ 미기록 step (lane gate): 이 역할의 step ${missing.join(', ')} 결과가 없어 PASSED 를 거부하고 failed 로 강등함 — ` +
              `서버가 그 step 들을 failed 로 기록합니다.`,
          );
        }
      }

      for (const reason of reasons) {
        this.logService.warn('QA', `run ${run.id} self-reported passed but ${reason.split('\n')[0]} — downgraded to failed`);
      }
      if (reasons.length) {
        finalStatus = 'failed';
        finalSummary = [...reasons, summary].filter(Boolean).join('\n\n');
      }
    }

    // ── Atomic idempotent terminal transition ──
    // Same contract as complete_security_run / complete_action_run: running →
    // terminal flips exactly once, in one guarded UPDATE. After an agent
    // completes, the agent-manager's exit backstop fires complete_qa_run(error)
    // once more when the session later exits (idle, kill, crash); unguarded, that
    // overwrote a finished run with "run 세션 프로세스가 … 종료" — a passed run
    // turned into an error and filed a fix ticket. Only the winner runs the side
    // effects (warm-build advance, fix ticket, batch / coordinated-run advance);
    // a late call returns the run as it is.
    const finishedAt = new Date();
    const set: Partial<QaRun> = { status: finalStatus, finished_at: finishedAt };
    if (finalSummary !== undefined) set.summary = finalSummary;
    if (builtCommit) set.built_commit = builtCommit;
    const claim = await this.runRepo.update(
      { id: run.id, account_id: accountId, status: In(NON_TERMINAL_QA_RUN_STATUSES) },
      set,
    );
    if ((claim.affected ?? 0) === 0) {
      const current = await this.getRun(run.id, accountId);
      this.logService.info('QA', `completeRun no-op — run ${run.id} already ${current.status} (requested ${status})`);
      return current;
    }
    const saved = await this.getRun(run.id, accountId);

    // Warm-build advance (ticket be2f998a) — the QA mirror of the security
    // last_passed_commit advance (security-run.service.ts). On a genuine PASS with
    // a reported built commit, stamp the scenario's last_built_commit/built_at so
    // decideRunFreshness flips the NEXT run of this scenario cold → warm
    // (cold_then_warm). Without this stamp the "이후 warm" branch never turns on and
    // every run cold-rebuilds (~35min) — the exact bug this ticket fixes.
    //
    // CRITICAL QA-specific difference from the security mirror: gate on
    // `saved.status` (the POST-gate status), NOT the raw `status` arg. A
    // self-reported `passed` that the step/evidence gates above downgraded to
    // `failed` must NOT advance the warm commit — otherwise an unproven run would
    // poison the next run into skipping a needed cold rebuild. Skip silently when
    // no commit was reported (can't warm to an unknown SHA; staying cold is safe).
    // A lane advances its ROLE's state instead (each role builds its own repo).
    if (saved.status === 'passed' && saved.built_commit) {
      if (isQaLane(saved)) {
        await this._advanceRoleBuildState(saved).catch((e) =>
          this.logService.warn('QA', `role build-state advance for lane ${saved.id} failed: ${e?.message || e}`));
      } else {
        const warmed = await this.scenarioRepo.update(
          { id: saved.scenario_id, ...(saved.result_policy_snapshot ? { project_id: saved.result_policy_snapshot.project_id || IsNull() } : {}) },
          { last_built_commit: saved.built_commit, built_at: saved.finished_at ?? new Date() },
        );
        if (warmed.affected) this.logService.info(
          'QA',
          `run ${runId} passed → scenario ${saved.scenario_id} last_built_commit advanced to ${saved.built_commit} (next run warm)`,
        );
      }
    }

    // Single terminal point for agent-driven completion → advance the batch
    // (if any) from here. Never let a batch hiccup fail the complete call.
    await this.onRunFinalized(saved).catch((e) =>
      this.logService.warn('QA', `batch advance after completeRun ${runId} failed: ${e?.message || e}`),
    );
    return saved;
  }

  /**
   * Decide whether the recorded step results justify a `passed`. A run is only
   * allowed to pass when every step it recorded resolved cleanly:
   *   - `failed`  → reject (a failed step can never live under a passed run)
   *   - `pending` → reject (incomplete — the step never reached a verdict)
   *   - `skipped` → allowed (intentionally not run, treated as a pass)
   *   - `passed`  → allowed
   * A run with no recorded steps passes the gate (nothing to contradict the
   * agent's verdict — the evidence gate still applies for visual drivers).
   */
  private _stepGate(run: QaRun): { ok: true } | { ok: false; reason: string } {
    const steps = run.step_results || [];
    const failed = steps.filter((s) => s.status === 'failed');
    const pending = steps.filter((s) => s.status === 'pending');
    if (!failed.length && !pending.length) return { ok: true };

    const parts: string[] = [];
    if (failed.length) parts.push(`failed step ${failed.length}개`);
    if (pending.length) parts.push(`미완료(pending) step ${pending.length}개`);
    const idxList = (arr: typeof steps) =>
      arr.map((s) => `#${s.idx}`).join(', ');
    const detail: string[] = [];
    if (failed.length) detail.push(`failed: ${idxList(failed)}`);
    if (pending.length) detail.push(`pending: ${idxList(pending)}`);

    return {
      ok: false,
      reason:
        `⚠️ step 불일치 (step gate): run 은 passed 로 보고됐으나 ${parts.join(', ')}가 ` +
        `남아 있어 PASSED 를 거부하고 failed 로 강등함 (${detail.join(' / ')}). ` +
        `모든 step 이 passed/skipped 여야 passed 가 허용됩니다.`,
    };
  }

  /**
   * Decide whether a run earned its `passed`. Visual drivers (browser /
   * game-client) require at least one image/video artifact among the run's
   * accumulated resources; non-visual drivers always pass the gate (nothing to
   * capture). Returns a downgrade reason when the gate fails.
   */
  private async _evidenceGate(run: QaRun, driverOverride?: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    // A lane is judged by its role's driver (a web lane needs screenshots, an
    // api lane does not); a single-agent run by the scenario's.
    const driver = driverOverride !== undefined
      ? driverOverride.toLowerCase()
      : ((await this.scenarioRepo.findOne({ where: { id: run.scenario_id } }))?.qa_driver || '').toLowerCase();
    if (!VISUAL_DRIVERS.has(driver)) return { ok: true };

    const ids = (run.artifact_resource_ids || []).filter(Boolean);
    if (ids.length) {
      const resources = await this.resourceRepo.find({ where: { id: In(ids) } });
      if (resources.some((r) => isVisualEvidence(r.file_mimetype))) return { ok: true };
    }

    return {
      ok: false,
      reason:
        `⚠️ 증거 누락 (evidence gate): \`${driver}\` visual driver QA run 인데 ` +
        `image/video 아티팩트가 0개라 PASSED 를 거부하고 failed 로 강등함. ` +
        `각 step 의 스크린샷/비디오를 Resource 로 업로드한 뒤 record_qa_step 의 ` +
        `artifact_resource_ids 로 첨부하세요.`,
    };
  }

  /** Cascade helper for QaService.remove — tear down every run + its room. */
  async deleteRunsForScenario(scenarioId: string): Promise<void> {
    const runs = await this.runRepo.find({ where: { scenario_id: scenarioId } });
    for (const r of runs) {
      await this._deleteRunWithRoom(r);
    }
  }

  // ── Sequential batches ──────────────────────────────────────────────────────

  async getBatch(batchId: string, accountId: string): Promise<QaRunBatch> {
    if (!accountId) throw makeError(400, 'account_id is required');
    return findOrFail(this.batchRepo, { where: { id: batchId, account_id: accountId } }, 'QA batch not found in account');
  }

  /**
   * Start a sequential batch: resolve the ordered scenario list, persist the
   * batch row, and dispatch ONLY the first scenario. Subsequent scenarios are
   * dispatched one-at-a-time from onRunFinalized() as each run terminates — so
   * runs never overlap. (A naive for-loop over startQaRun would fire them all
   * at once, since startQaRun returns before the run completes.)
   */
  async startBatch(args: StartBatchArgs): Promise<QaRunBatch> {
    if (!args.accountId) throw makeError(400, 'account_id is required');
    const scenarioIds = await this._resolveBatchScenarioIds(args);
    if (scenarioIds.length === 0) {
      throw makeError(400, 'no runnable scenarios for this batch (none selected, or none enabled in scope)');
    }

    const batch = await this.batchRepo.save(this.batchRepo.create({
      account_id: args.accountId,
      scenario_ids: scenarioIds,
      run_ids: [],
      current_index: 0,
      status: 'running',
      stop_on_fail: !!args.stopOnFail,
      passed: 0,
      failed: 0,
      errored: 0,
      triggered_by_type: args.triggeredByType,
      triggered_by_id: args.triggeredById || '',
      finished_at: null,
    }));

    // Dispatch index 0. _dispatchBatchIndex walks forward past any scenario
    // whose dispatch throws (deleted/disabled), so a bad first scenario can't
    // wedge the whole batch. throwOnBudget=true here (unlike the internal
    // onRunFinalized/resumeWedgedBatch re-entries): nothing in this batch has
    // dispatched yet, so there's no partial progress to protect by swallowing
    // the rejection — the caller should see the 429 instead of a
    // misleadingly "successful" empty batch (ticket a51ec6d9 review round 2,
    // subsidiary point).
    await this._dispatchBatchIndex(batch, 0, { throwOnBudget: true });
    return this.getBatch(batch.id, args.accountId);
  }

  /**
   * Retry the dispatch `_dispatchBatchIndex` parked on a transient
   * RunBudgetExceededError (ticket a51ec6d9 review round 2 — the rolling-
   * window guard's own escape hatch is "wait for the window to clear", but
   * nothing was re-driving that retry, so a batch hitting the guard mid-walk
   * stayed `running` forever with no live run at its current index, and a
   * schedule pointing at it via last_batch_id skipped every tick permanently).
   * Called from QaScheduleService.runOnce AND QaRunBatchReaperService (ticket
   * 5a0593ae — the schedule-agnostic sweep for batches no schedule tracks).
   * No-op unless the batch is actually wedged that way — a batch that's
   * `done`/`aborted`, or `running` with a live run already recorded at
   * current_index, is left alone. Also a no-op while `_dispatchBatchIndex` is
   * already in flight for this batch (see the in-flight guard comment on
   * `_inFlightBatchIds`) — that window looks identical to a wedge in DB state
   * alone, so checking the in-memory set first (before even reading the row)
   * is what keeps a concurrent resume from double-dispatching the same index.
   */
  async resumeWedgedBatch(batchId: string): Promise<void> {
    if (this._inFlightBatchIds.has(batchId)) return;
    const batch = await this.batchRepo.findOne({ where: { id: batchId } });
    if (!batch || batch.status !== 'running') return;
    const runIds = Array.isArray(batch.run_ids) ? batch.run_ids : [];
    if (runIds[batch.current_index]) return; // live run already dispatched — not wedged
    await this._dispatchBatchIndex(batch, batch.current_index);
  }

  /** Shared by agent completion, timeout reaping and dispatch failure. */
  private async processRunResult(run: QaRun): Promise<void> {
    if (!TERMINAL_QA_RUN_STATUSES.includes(run.status)) return;
    // A lane is part of a run; its scenario run carries the result. A person
    // cancelling is not a result — no fix ticket, no report.
    if (isQaLane(run) || run.status === 'cancelled') return;
    if (this.failureTicketService) {
      const scenario = await this.scenarioRepo.findOne({ where: { id: run.scenario_id, account_id: run.account_id } });
      if (scenario) {
        Object.assign(scenario, run.result_policy_snapshot ?? {});
        if (run.status === 'passed') {
          await this.failureTicketService.maybeCloseSiblingsOnPass(run, scenario);
        } else if (isQaFailure(run.status)) {
          const ticketId = await this.failureTicketService.maybeCreateOnFailure(run, scenario);
          if (ticketId) run.auto_ticket_id = ticketId;
        }
      }
    }
    await this.resultDeliveryService?.deliver(run);
  }

  /**
   * Called when a run reaches a terminal status — from completeRun (agent-
   * driven) or the reaper (dead run). If the run belongs to a still-running
   * batch AND is the batch's current index, tally the result and dispatch the
   * next scenario (or finalize the batch). The `batch_index === current_index`
   * check is the idempotency guard: a re-finalized or stale run whose index has
   * already been advanced past is a no-op, so the next scenario is never
   * double-dispatched.
   */
  async onRunFinalized(run: QaRun): Promise<void> {
    await this.processRunResult(run).catch(e =>
      this.logService.warn('QA', `Result processing failed for run ${run.id}: ${e?.message || e}`));
    // Live QA task removal (ticket 09ed8def): this run reached a terminal status
    // — via completeRun (agent-driven) or the reaper (dead run) — so drop its
    // live kind:'qa' entry from the executor agent's active_tasks. agent_id is
    // omitted; AgentStatusService locates the owning agent by run id. Fires for
    // batch AND non-batch runs, so it sits ABOVE the batch-only early return.
    activityEvents.emit('qa_task_changed', { active: false, run_id: run.id });

    // A lane ending (completed, reaped, cancelled, build death) moves the
    // coordinated run forward: its unrecorded steps fail, their dependents are
    // blocked, and the scenario run finalizes once the last lane is done.
    if (isQaLane(run)) {
      await this._onLaneFinalized(run);
      return;
    }

    if (!run.batch_id || run.batch_index == null) return;
    const batch = await this.batchRepo.findOne({ where: { id: run.batch_id } });
    if (!batch || batch.status !== 'running') return;
    if (run.batch_index !== batch.current_index) return; // already advanced past — idempotent no-op

    // Tally this run into the rollup. Anything not 'passed'/'failed' (i.e.
    // 'error', 'cancelled', or a non-terminal value slipping through) counts as errored.
    if (run.status === 'passed') batch.passed += 1;
    else if (run.status === 'failed') batch.failed += 1;
    else batch.errored += 1;

    const ids = Array.isArray(batch.scenario_ids) ? batch.scenario_ids : [];

    // stop-on-fail: halt on the first non-passed run.
    if (batch.stop_on_fail && run.status !== 'passed') {
      batch.status = 'aborted';
      batch.finished_at = new Date();
      await this.batchRepo.save(batch);
      this.logService.info('QA', `batch ${batch.id} aborted at index ${batch.current_index} (stop_on_fail, run ${run.status})`);
      return;
    }

    const nextIndex = batch.current_index + 1;
    if (nextIndex >= ids.length) {
      batch.status = 'done';
      batch.finished_at = new Date();
      await this.batchRepo.save(batch);
      this.logService.info('QA', `batch ${batch.id} done (${batch.passed}P/${batch.failed}F/${batch.errored}E of ${ids.length})`);
      return;
    }

    // Advance the cursor + persist BEFORE the (slow, async) dispatch so a
    // duplicate finalize of this same run sees current_index already moved and
    // no-ops — closing the idempotency window around startQaRun.
    batch.current_index = nextIndex;
    await this.batchRepo.save(batch);
    await this._dispatchBatchIndex(batch, nextIndex);
  }

  /** Resolve the ordered scenario id list for a new batch (explicit list, else all-in-scope). */
  private async _resolveBatchScenarioIds(args: StartBatchArgs): Promise<string[]> {
    // Explicit list wins. Preserve caller order; drop ids that aren't enabled
    // scenarios in this account so a stale/foreign id can't wedge the batch.
    if (Array.isArray(args.scenarioIds) && args.scenarioIds.length > 0) {
      const found = await this.scenarioRepo.find({
        where: { id: In(args.scenarioIds), account_id: args.accountId, ...(args.projectId ? { project_id: args.projectId } : {}) },
      });
      const byId = new Map(found.map((s) => [s.id, s]));
      return [...new Set(args.scenarioIds)].filter((id) => {
        const s = byId.get(id);
        return !!s && s.enabled !== false;
      });
    }
    if (args.all) {
      const qb = this.scenarioRepo.createQueryBuilder('s')
        .where('s.account_id = :account', { account: args.accountId })
        .andWhere('s.enabled = :en', { en: true });
      if (args.projectId) qb.andWhere('s.project_id = :projectId', { projectId: args.projectId });
      const rows = await qb.orderBy('s.name', 'ASC').getMany();
      return rows.map((s) => s.id);
    }
    return [];
  }

  /**
   * Dispatch the scenario at `index` for this batch, walking forward past any
   * index whose dispatch throws (scenario deleted/disabled since the batch was
   * built) so one bad scenario can't stall the rest. If every remaining index
   * fails, the batch is finalized as done.
   *
   * `RunBudgetExceededError` is deliberately NOT treated as one of those
   * permanent failures (ticket a51ec6d9 review): the guard's own escape hatch
   * is "wait for the window to roll over", but the walk-forward has no such
   * wait — every remaining index would hit the SAME breach deterministically
   * (not a race, the count only grows), burning the whole rest of the batch as
   * `errored` and finalizing it `done` off one transient rejection, with no
   * documented recovery path for a batch (unlike a ticket, which the ticket-
   * scoped guard auto-pends instead of destroying). Leave the batch `running`
   * at this index instead so a later retrigger can resume once the window
   * clears.
   */
  private async _dispatchBatchIndex(batch: QaRunBatch, index: number, opts?: { throwOnBudget?: boolean }): Promise<void> {
    // In-flight guard (ticket 5a0593ae) — shared by all three dispatch entry
    // points (startBatch, onRunFinalized, resumeWedgedBatch). Test-and-set is
    // race-free here: no `await` separates the `has` check from the `add`, so
    // nothing can interleave on Node's single-threaded event loop between them.
    if (this._inFlightBatchIds.has(batch.id)) {
      this.logService.debug('QA', `batch ${batch.id} dispatch index ${index} skipped — already in flight`);
      return;
    }
    this._inFlightBatchIds.add(batch.id);
    try {
      const ids = Array.isArray(batch.scenario_ids) ? batch.scenario_ids : [];
      let i = index;
      while (i < ids.length) {
        batch.current_index = i;
        try {
          const result = await this.startQaRun({
            scenarioId: ids[i],
            triggeredByType: batch.triggered_by_type as StartQaRunArgs['triggeredByType'],
            triggeredById: batch.triggered_by_id,
            batchId: batch.id,
            batchIndex: i,
          });
          const runIds = Array.isArray(batch.run_ids) ? [...batch.run_ids] : [];
          runIds[i] = result.run.id;
          batch.run_ids = runIds;
          await this.batchRepo.save(batch);
          return;
        } catch (e: any) {
          if (e instanceof RunBudgetExceededError) {
            if (opts?.throwOnBudget) {
              // startBatch의 최초 디스패치(throwOnBudget=true, 항상 index 0)에서 예산
              // 초과가 나면 caller는 이미 429 거부를 받아 배치가 시작되지 않았다고
              // 알고 있다. QaRunBatchReaperService(ticket 5a0593ae) 도입 이후로 이
              // running 행은 "아무도 조회 못 하는 고아"가 아니라 리퍼 술어에 그대로
              // 걸린다 — 남겨두면 리퍼가 조용히 되살려 위 429 거부 계약과 모순되므로,
              // 조회 불가가 아니라 거부를 이미 통지했다는 이유로 지운다.
              await this.batchRepo.delete(batch.id);
              this.logService.warn('QA', `batch ${batch.id} hit run budget on first dispatch — removed (429 propagated, nothing to resume): ${e.message}`);
              throw e;
            }
            batch.current_index = i;
            await this.batchRepo.save(batch);
            this.logService.warn('QA', `batch ${batch.id} dispatch index ${i} hit run budget — leaving batch running for retry: ${e.message}`);
            return;
          }
          // Scenario gone/disabled at dispatch time — record the skip, count it as
          // errored, and try the next index.
          this.logService.warn('QA', `batch ${batch.id} dispatch index ${i} failed: ${e?.message || e}`);
          const runIds = Array.isArray(batch.run_ids) ? [...batch.run_ids] : [];
          runIds[i] = '';
          batch.run_ids = runIds;
          batch.errored += 1;
          i += 1;
        }
      }
      // Walked off the end — every remaining index failed to dispatch.
      batch.current_index = Math.max(0, ids.length - 1);
      batch.status = 'done';
      batch.finished_at = new Date();
      await this.batchRepo.save(batch);
      this.logService.info('QA', `batch ${batch.id} done — no further runnable scenarios from index ${index}`);
    } finally {
      this._inFlightBatchIds.delete(batch.id);
    }
  }

  // ── Coordinated multi-role runs (연계 QA — docs/qa-multi-role.md) ──────────
  //
  // One parent row (the scenario run) + one lane row per role. Every lane is
  // dispatched ONCE, at start, to its own room on its own host with its own
  // checkout; the lane agent walks its steps and asks wait_for_qa_steps before
  // each. All shared state — the step results, published outputs and blocking —
  // lives on the parent row and is only changed under its lock (_withRunLock),
  // with the rules in qa-roles.ts. The parent finishes when its last lane does.

  private async _startCoordinatedRun(scenario: QaScenario, args: StartQaRunArgs): Promise<StartQaRunResult> {
    const roles = scenario.roles as QaScenarioRole[];
    const steps = Array.isArray(scenario.steps) ? scenario.steps : [];
    // Re-validated at dispatch: a row written before a rule existed (or edited by
    // hand) fails here with a reason, not halfway through a run on five machines.
    validateQaPlan(roles, steps);

    const accountId = scenario.account_id;
    const hostRepo = this.dataSource.getRepository(RuntimeHost);
    const projectRepo = this.dataSource.getRepository(Project);
    const extras = new Map<string, PlanRoleExtras>();
    for (const role of roles) {
      const hostId = String(role.runtime?.manager_agent_id || '');
      const host = hostId ? await hostRepo.findOne({ where: { id: hostId } }) : null;
      if (!host?.is_active || host.account_id !== accountId) {
        throw makeError(400, `role "${role.key}": its Runtime Host is not an active host of this account — edit the role's runtime`);
      }
      let projectName = '';
      if (role.project_id) {
        const project = await projectRepo.findOne({ where: { id: role.project_id, account_id: accountId } });
        if (!project) throw makeError(400, `role "${role.key}": its project is not in this account — edit the role's project`);
        projectName = project.name;
      }
      extras.set(role.key, {
        project_name: projectName,
        host_name: host.name || host.hostname || '',
        run_id: randomUUID(),
        work_dir: laneWorkDir(role, scenario.id),
      });
    }

    const parentId = randomUUID();
    const plan = buildQaRunPlan(roles, steps, extras);
    const now = new Date();
    const rerunGeneration = args.rerunGeneration && args.rerunGeneration > 0 ? Math.floor(args.rerunGeneration) : 0;

    // Deployment awareness per role: a role bound to an environment stamps its
    // lane with the commit live there (tested_commit) and exposes the
    // environment's base URL as {{<role>.base_url}} before anyone publishes.
    const depRepo = this.dataSource.getRepository(Deployment);
    const context: Record<string, string> = {};
    const laneCommit = new Map<string, string>();
    for (const role of roles) {
      if (!role.environment) continue;
      const dep = await findLatestDeployment(depRepo, accountId, role.environment);
      if (dep?.deployed_commit_sha) laneCommit.set(role.key, dep.deployed_commit_sha);
      if (dep?.base_url) context[`${role.key}.base_url`] = dep.base_url;
    }
    const targetEnv = (scenario.target_environment || '').trim();
    const scenarioDep = targetEnv ? await findLatestDeployment(depRepo, accountId, targetEnv) : null;

    const parent = await this.runRepo.save(this.runRepo.create({
      id: parentId,
      scenario_id: scenario.id,
      account_id: accountId,
      result_policy_snapshot: {
        name: scenario.name, project_id: scenario.project_id ?? null,
        on_failure_ticket: scenario.on_failure_ticket, result_delivery: scenario.result_delivery ?? null,
      },
      status: 'running',
      room_id: '',
      step_results: [],
      artifact_resource_ids: [],
      summary: '',
      tested_commit: scenarioDep?.deployed_commit_sha ?? '',
      tested_environment: targetEnv,
      agent_id: '',
      plan_snapshot: plan,
      context,
      triggered_by_type: args.triggeredByType,
      triggered_by_id: args.triggeredById || '',
      rerun_generation: rerunGeneration,
      batch_id: args.batchId ?? null,
      batch_index: args.batchIndex ?? null,
      started_at: now,
      finished_at: null,
    }));

    const initialPhase = (args.initialPhase || '').trim();
    const lanes: Array<{ role: QaScenarioRole; run: QaRun; prompt: string; provision: any }> = [];
    for (const role of roles) {
      const laneId = extras.get(role.key)!.run_id;
      const agentId = runtimeIdentityKey(role.runtime as any);
      const room = await this.roomRepo.save(this.roomRepo.create({
        account_id: accountId,
        type: 'group',
        name: `QA: ${scenario.name} · ${parentId.slice(0, 8)} · ${role.key}`,
        last_message_at: null,
        run_kind: 'qa',
      }));
      const run = await this.runRepo.save(this.runRepo.create({
        id: laneId,
        scenario_id: scenario.id,
        account_id: accountId,
        result_policy_snapshot: null,
        status: 'running',
        room_id: room.id,
        step_results: [],
        artifact_resource_ids: [],
        summary: '',
        tested_commit: laneCommit.get(role.key) ?? '',
        tested_environment: role.environment,
        agent_id: agentId,
        parent_run_id: parentId,
        role_key: role.key,
        triggered_by_type: args.triggeredByType,
        triggered_by_id: args.triggeredById || '',
        rerun_generation: rerunGeneration,
        batch_id: null,
        batch_index: null,
        current_phase: initialPhase || null,
        current_phase_at: initialPhase ? now : null,
        phase_history: initialPhase ? [{ phase: initialPhase, entered_at: now.toISOString(), left_at: null }] : null,
        started_at: now,
        finished_at: null,
      }));
      const joinedAt = new Date();
      await this.participantRepo.save([
        this.participantRepo.create({
          room_id: room.id, participant_type: 'agent', participant_id: agentId,
          runtime_spec: { ...role.runtime }, last_read_at: joinedAt, left_at: null,
        }),
        this.participantRepo.create({
          room_id: room.id, participant_type: 'user', participant_id: 'system', last_read_at: joinedAt, left_at: null,
        }),
      ]);
      const prompt = renderQaLanePrompt({
        scenario, plan, role, laneRunId: laneId, parentRunId: parentId,
        lastBuiltCommit: roleLastBuiltCommit(scenario.role_build_state, role), context,
      });
      // Each lane checks out ITS role's repo into ITS folder on ITS host — the
      // same provisioner contract as a single-agent run (kind 'qa', the lane id
      // as run id, so the manager's run binding targets the lane).
      const provision = await buildRunProvision(this.dataSource, {
        kind: 'qa',
        id: scenario.id,
        runId: laneId,
        accountId,
        workspaceFolder: laneWorkspaceFolder(role, scenario.id),
        repoRef: laneRepoRef(role),
        checkoutMode: role.checkout_mode,
      });
      lanes.push({ role, run, prompt, provision });
    }

    await this._pruneOldRuns(scenario.id, scenario.max_runs);

    const results: NonNullable<StartQaRunResult['lanes']> = [];
    for (const lane of lanes) {
      try {
        await this.messaging.sendMessage(
          lane.run.room_id, accountId, 'user', 'system', 'QA', lane.prompt, undefined, undefined, 'message',
          { runProvision: lane.provision, bypassContentLimit: true },
        );
        results.push({ role: lane.role.key, run_id: lane.run.id, room_id: lane.run.room_id, agent_id: lane.run.agent_id, prompt: lane.prompt, dispatched: true });
        activityEvents.emit('qa_task_changed', {
          active: true,
          run_id: lane.run.id,
          agent_id: lane.run.agent_id,
          scenario_name: `${scenario.name} · ${lane.role.key}`,
          started_at: now.toISOString(),
        });
      } catch (e: any) {
        const reason =
          `[dispatch failed] role ${lane.role.key}: QA 지시 프롬프트를 런 방에 게시하지 못했습니다: ${e?.message || e} ` +
          `(렌더된 프롬프트 ${lane.prompt.length}자)`;
        this.logService.error('QA', `coordinated run ${parentId}: lane ${lane.role.key} dispatch failed: ${e?.message || e}`);
        await this.runRepo.update(
          { id: lane.run.id, status: In(NON_TERMINAL_QA_RUN_STATUSES) },
          { status: 'error', summary: reason, finished_at: new Date() },
        );
        results.push({ role: lane.role.key, run_id: lane.run.id, room_id: lane.run.room_id, agent_id: lane.run.agent_id, prompt: lane.prompt, dispatched: false, error: reason });
      }
    }

    const failed = results.filter((r) => !r.dispatched);
    if (failed.length === results.length) {
      // Nothing reached any host. Like a failed single-agent dispatch: finish the
      // run as error NOW (result processing, no batch advance — the batch
      // dispatcher that called us tallies it) and surface the failure.
      const reason = failed.map((f) => f.error).join('\n');
      const claim = await this.runRepo.update(
        { id: parentId, status: In(NON_TERMINAL_QA_RUN_STATUSES) },
        { status: 'error', summary: reason, finished_at: new Date() },
      );
      if (claim.affected) {
        const saved = await this.runRepo.findOne({ where: { id: parentId } });
        if (saved) await this.processRunResult(saved).catch(() => {});
      }
      throw makeError(502, reason);
    }
    for (const f of failed) {
      const lane = await this.runRepo.findOne({ where: { id: f.run_id } });
      if (lane) await this._onLaneFinalized(lane).catch((e) =>
        this.logService.warn('QA', `coordinated run ${parentId}: closing undispatched lane ${f.role} failed: ${e?.message || e}`));
    }

    this.logService.info(
      'QA',
      `started coordinated qa run ${parentId} scenario ${scenario.id} — lanes ${results.map((r) => `${r.role}${r.dispatched ? '' : '(failed)'}`).join(', ')}`,
    );
    const fresh = await this.runRepo.findOne({ where: { id: parentId } });
    return { run: fresh ?? parent, room_id: results[0]?.room_id ?? '', prompt: results[0]?.prompt ?? '', lanes: results };
  }

  /** Record one step of a coordinated run — gated on the DAG, under the parent lock. */
  private async _recordCoordinatedStep(run: QaRun, args: RecordStepArgs): Promise<QaRun> {
    const parentId = run.parent_run_id || run.id;
    const outputs = normalizeStepOutputs(args.outputs);
    const artifacts = (args.artifactResourceIds || []).filter(Boolean);
    const now = new Date();
    let laneId = '';
    await this._withRunLock(parentId, async (m, parent, lanes) => {
      const plan = parent.plan_snapshot;
      if (!plan) throw makeError(409, `run ${parentId} is not a coordinated run`);
      if (TERMINAL_QA_RUN_STATUSES.includes(parent.status)) {
        throw makeError(409, this._finishedMessage(parent.status, 'scenario run'));
      }
      const step = plan.steps.find((s) => s.idx === args.idx);
      if (!step) {
        throw makeError(400, `step #${args.idx} is not part of this run (steps: ${plan.steps.map((s) => `#${s.idx}`).join(', ')})`);
      }
      // A lane records its own steps; recording through the parent id is routed
      // to the step's lane (agents do mix the two ids up).
      const lane = run.parent_run_id ? lanes.find((l) => l.id === run.id) : lanes.find((l) => l.role_key === step.role);
      if (!lane) throw makeError(404, `no lane for role "${step.role}" in run ${parentId}`);
      if (lane.role_key !== step.role) {
        throw makeError(400, `step #${step.idx} belongs to role "${step.role}"; this lane is "${lane.role_key}" — record only your own steps`);
      }
      if (TERMINAL_QA_RUN_STATUSES.includes(lane.status)) {
        throw makeError(409, this._finishedMessage(lane.status, 'lane'));
      }

      const results = parent.step_results ?? [];
      const existing = results.find((r) => r.idx === step.idx);
      if (existing?.blocked_by?.length || existing?.lane_ended) {
        throw makeError(409, `step #${step.idx} was already recorded by the server: ${existing.log || existing.status} — do not run it`);
      }
      const state = computeStepStates(plan, results).get(step.idx)!;
      if (state.state === 'blocked') {
        throw makeError(409, `step #${step.idx} is blocked — ${state.blocked_by.map((d) => `#${d}`).join(', ')} did not pass, so it must not run`);
      }
      if (state.state === 'waiting' && args.status !== 'pending') {
        const lanesByRole = new Map(lanes.map((l) => [l.role_key, l]));
        const pending = state.waiting_on.map((d) => {
          const depRole = plan.steps.find((s) => s.idx === d)?.role ?? '?';
          return `#${d} [${depRole}] (lane ${lanesByRole.get(depRole)?.status ?? 'unknown'}, not recorded yet)`;
        });
        throw makeError(409, `step #${step.idx} is still waiting on ${pending.join(', ')} — call wait_for_qa_steps and record it once it is ready`);
      }
      // Re-recording keeps what the step already published; a result (or a
      // published value) that later steps went on from is final.
      const published = { ...(existing?.outputs ?? {}), ...outputs };
      if (isTerminalStepResult(existing)) {
        const changesOutputs = Object.entries(outputs).some(([k, v]) => existing!.outputs?.[k] !== v);
        const dependents = existing!.status !== args.status || changesOutputs ? hasRecordedDependents(plan, results, step.idx) : [];
        if (dependents.length) {
          throw makeError(409, `step #${step.idx} is already recorded as ${existing!.status} and ${dependents.map((d) => `#${d}`).join(', ')} went on from it — it can no longer change`);
        }
      }

      let status = args.status;
      let log = args.log ?? '';
      if (status === 'passed') {
        const missing = missingDeclaredOutputs(step, published);
        if (missing.length) {
          status = 'failed';
          log = `⚠️ declared output(s) not published: ${missing.join(', ')} — recorded as failed so the steps that need them do not run with missing values.${log ? `\n${log}` : ''}`;
        }
      }
      const entry: QaStepResult = {
        idx: step.idx,
        role: step.role,
        status,
        log,
        artifact_resource_ids: artifacts,
        recorded_at: now.toISOString(),
        ...(Object.keys(published).length ? { outputs: published } : {}),
      };
      let next = results.filter((r) => r.idx !== step.idx);
      next.push(entry);
      next.sort((a, b) => a.idx - b.idx);
      const context = Object.keys(outputs).length ? mergeContext(parent.context, step.role, outputs) : (parent.context ?? {});
      const propagated = propagateBlocks(plan, next, now);
      next = propagated.results;

      const touched = new Set<string>([step.role, ...propagated.added.map((a) => a.role as string)]);
      await this._saveResults(m, parent, lanes, next, touched, {
        parent: { context, artifact_resource_ids: union(parent.artifact_resource_ids, artifacts) },
        lane: { id: lane.id, artifact_resource_ids: union(lane.artifact_resource_ids, artifacts), last_seen_at: now },
      });
      laneId = lane.id;
    });
    this._notifyRun(parentId);
    return this.getRun(laneId, args.accountId);
  }

  /**
   * wait_for_qa_steps — long-poll until one of the asked steps can be acted on
   * (ready / blocked / done), the run or lane finishes, or the budget runs out.
   * Every call also stamps the lane's last_seen_at: a lane waiting on another
   * machine records nothing for a long time and must not look dead.
   */
  async waitForSteps(args: WaitForStepsArgs): Promise<QaWaitSnapshot> {
    const timeoutMs = Math.max(0, Math.min(QA_WAIT_MAX_MS, Number.isFinite(args.timeoutMs) ? Number(args.timeoutMs) : QA_WAIT_DEFAULT_MS));
    const deadline = Date.now() + timeoutMs;
    const first = await this.getRun(args.runId, args.accountId);
    const parentId = first.parent_run_id || (isCoordinatedParent(first) ? first.id : '');
    if (!parentId) {
      throw makeError(400, 'wait_for_qa_steps applies to coordinated (multi-role) runs — this run has a single agent: run its steps in order and record each one');
    }
    let stampedAt = 0;
    for (;;) {
      const parent = await this.runRepo.findOne({ where: { id: parentId, account_id: args.accountId } });
      if (!parent?.plan_snapshot) throw makeError(404, 'QA run not found in account');
      const lanes = await this.runRepo.find({ where: { parent_run_id: parentId } });
      const lane = first.parent_run_id ? lanes.find((l) => l.id === first.id) ?? null : null;
      const snapshot = this._waitSnapshot(parent, lane, lanes, args.idxs);
      if (lane && !TERMINAL_QA_RUN_STATUSES.includes(lane.status) && Date.now() - stampedAt >= LAST_SEEN_THROTTLE_MS) {
        stampedAt = Date.now();
        await this.runRepo.update({ id: lane.id }, { last_seen_at: new Date(stampedAt) });
      }
      const settled =
        TERMINAL_QA_RUN_STATUSES.includes(parent.status) ||
        (!!lane && TERMINAL_QA_RUN_STATUSES.includes(lane.status)) ||
        snapshot.waiting.length < snapshot.steps.length ||
        snapshot.steps.length === 0;
      const remaining = deadline - Date.now();
      if (settled || remaining <= 0) return snapshot;
      await this._waitForChange(parentId, Math.min(2_000, remaining));
    }
  }

  private _waitSnapshot(parent: QaRun, lane: QaRun | null, lanes: QaRun[], idxs?: number[]): QaWaitSnapshot {
    const plan = parent.plan_snapshot as QaRunPlan;
    const results = parent.step_results ?? [];
    const states = computeStepStates(plan, results);
    const role = lane?.role_key ?? null;
    let requested: number[];
    if (Array.isArray(idxs) && idxs.length) {
      for (const i of idxs) {
        if (!states.has(i)) throw makeError(400, `step #${i} is not part of this run (steps: ${[...states.keys()].map((k) => `#${k}`).join(', ')})`);
      }
      requested = [...new Set(idxs)];
    } else {
      requested = plan.steps.filter((s) => (!role || s.role === role) && states.get(s.idx)!.state !== 'done').map((s) => s.idx);
    }
    const roleKeys = new Set(plan.roles.map((r) => r.key));
    const context = parent.context ?? {};
    const laneStatus = new Map(lanes.map((l) => [l.role_key as string, l.status]));
    const roleOf = (i: number) => plan.steps.find((s) => s.idx === i)?.role ?? '?';
    const steps: QaWaitSnapshot['steps'] = requested.map((i) => {
      const st = states.get(i)!;
      const def = plan.steps.find((s) => s.idx === i)!;
      const action = substituteRolePlaceholders(def.action, context, roleKeys);
      const expect = def.expect !== undefined ? substituteRolePlaceholders(def.expect, context, roleKeys) : undefined;
      const params = def.params !== undefined ? substituteRolePlaceholders(def.params, context, roleKeys) : undefined;
      // A server-recorded skip reads as `blocked` to the lane: it must not run it.
      const state: QaStepState = st.state === 'done' && st.blocked_by.length ? 'blocked' : st.state;
      return {
        idx: i,
        role: def.role,
        state,
        status: st.status ?? null,
        waiting_on: st.waiting_on.map((d) => ({ idx: d, role: roleOf(d), lane_status: laneStatus.get(roleOf(d)) ?? null })),
        blocked_by: st.blocked_by,
        action,
        ...(expect !== undefined ? { expect } : {}),
        ...(def.mcp_tool !== undefined ? { mcp_tool: def.mcp_tool } : {}),
        ...(params !== undefined ? { params } : {}),
        always: def.always,
        outputs: def.outputs,
        unresolved_placeholders: state === 'ready' ? unresolvedRolePlaceholders([action, expect, params], roleKeys) : [],
      };
    });
    const pick = (state: QaStepState) => steps.filter((s) => s.state === state).map((s) => s.idx);
    const snapshot: QaWaitSnapshot = {
      run_id: lane?.id ?? parent.id,
      parent_run_id: parent.id,
      role,
      run_status: parent.status,
      lane_status: lane?.status ?? null,
      ready: pick('ready'),
      waiting: pick('waiting'),
      blocked: pick('blocked'),
      done: pick('done'),
      steps,
      context,
      message: '',
    };
    snapshot.message = this._waitMessage(snapshot);
    return snapshot;
  }

  private _waitMessage(s: QaWaitSnapshot): string {
    if (TERMINAL_QA_RUN_STATUSES.includes(s.run_status)) return this._finishedMessage(s.run_status, 'scenario run');
    if (s.lane_status && TERMINAL_QA_RUN_STATUSES.includes(s.lane_status)) return this._finishedMessage(s.lane_status, 'lane');
    if (!s.steps.length) return 'Every one of your steps is recorded — complete your lane with complete_qa_run.';
    const parts: string[] = [];
    if (s.ready.length) parts.push(`Ready: ${s.ready.map((i) => `#${i}`).join(', ')} — run it (values from other roles are filled in below), then record_qa_step.`);
    if (s.blocked.length) parts.push(`Blocked: ${s.blocked.map((i) => `#${i}`).join(', ')} — a step it depends on did not pass; the server recorded it as skipped. Do not run it.`);
    if (s.done.length) parts.push(`Already recorded: ${s.done.map((i) => `#${i}`).join(', ')}.`);
    const waiting = s.steps.filter((x) => x.state === 'waiting');
    if (waiting.length) {
      const on = [...new Map(waiting.flatMap((x) => x.waiting_on).map((w) => [w.idx, w])).values()]
        .map((w) => `#${w.idx} [${w.role}]${w.lane_status ? ` (lane ${w.lane_status})` : ''}`);
      parts.push(`Waiting: ${waiting.map((x) => `#${x.idx}`).join(', ')} on ${on.join(', ')} — call wait_for_qa_steps again (sleep 30–60 s between calls if the wait is long).`);
    }
    return parts.join(' ');
  }

  private _finishedMessage(status: QaRunStatus, what: 'scenario run' | 'lane'): string {
    if (status === 'cancelled') return `This QA run was cancelled — stop now: clean up what you started for it and end your turn. Do not record further results.`;
    return what === 'lane'
      ? `Your lane already finished (${status}) — there is nothing more to record for it.`
      : `This QA run already finished (${status}) — stop: clean up what you started for it and end your turn.`;
  }

  /**
   * Stop a run on a person's request. A coordinated run is cancelled as a whole
   * (asking through a lane id cancels its run). Each lane's agent learns it from
   * its next QA tool call (409 "cancelled — stop"); at that lane's turn end the
   * agent-manager reaps what it left running, because the run is no longer one
   * it counts as finished. `cancelled` files no fix ticket and sends no report.
   */
  async cancelRun(runId: string, accountId: string, actor = ''): Promise<QaRun> {
    const run = await this.getRun(runId, accountId);
    const target = run.parent_run_id ? await this.getRun(run.parent_run_id, accountId) : run;
    if (TERMINAL_QA_RUN_STATUSES.includes(target.status)) return target;
    const now = new Date();
    const reason = `[cancelled${actor ? ` by ${actor}` : ''}] ${now.toISOString()}`;
    if (isCoordinatedParent(target)) {
      const lanes = (await this.listLanes([target.id])).get(target.id) ?? [];
      for (const lane of lanes) {
        const claim = await this.runRepo.update(
          { id: lane.id, status: In(NON_TERMINAL_QA_RUN_STATUSES) },
          { status: 'cancelled', summary: lane.summary ? `${reason}\n\n${lane.summary}` : reason, finished_at: now },
        );
        if (claim.affected) activityEvents.emit('qa_task_changed', { active: false, run_id: lane.id });
      }
      await this._finalizeParentIfDone(target.id, { cancelledReason: reason });
    } else {
      const claim = await this.runRepo.update(
        { id: target.id, status: In(NON_TERMINAL_QA_RUN_STATUSES) },
        { status: 'cancelled', summary: target.summary ? `${reason}\n\n${target.summary}` : reason, finished_at: now },
      );
      if (claim.affected) await this.onRunFinalized(await this.getRun(target.id, accountId));
    }
    this.logService.info('QA', `run ${target.id} cancelled${actor ? ` by ${actor}` : ''}`);
    return this.getRun(target.id, accountId);
  }

  /**
   * Reaper hook for a coordinated run's parent (it has no agent of its own to
   * time out): finish it when every lane has finished but the closing step was
   * lost (crash between the last lane and its parent), or when no lane row was
   * ever written. Returns the reason when it finished the run, else null.
   */
  async healCoordinatedRun(parent: QaRun, now: Date = new Date()): Promise<string | null> {
    const lanes = (await this.listLanes([parent.id])).get(parent.id) ?? [];
    if (!lanes.length) {
      const startedAt = parent.started_at ?? parent.created_at;
      if (startedAt && now.getTime() - new Date(startedAt).getTime() < COORDINATED_START_GRACE_MS) return null;
      const reason = '[coordinated run abandoned] no lane was ever created for this run (the server stopped while starting it) — re-run the scenario.';
      return (await this._finalizeParentIfDone(parent.id, { abandonedReason: reason })) ? reason : null;
    }
    if (lanes.some((l) => !TERMINAL_QA_RUN_STATUSES.includes(l.status))) return null;
    const finished = await this._finalizeParentIfDone(parent.id);
    return finished
      ? `coordinated run closed — every lane had finished (${lanes.map((l) => `${l.role_key}=${l.status}`).join(', ')})`
      : null;
  }

  /** A lane reached a terminal status: fail what it left unrecorded, then try to finish the run. */
  private async _onLaneFinalized(lane: QaRun): Promise<void> {
    const parentId = lane.parent_run_id as string;
    if (lane.status !== 'cancelled') {
      await this._withRunLock(parentId, async (m, parent, lanes) => {
        const plan = parent.plan_snapshot;
        if (!plan || TERMINAL_QA_RUN_STATUSES.includes(parent.status)) return;
        const note = firstLine(lane.summary);
        const reason = `lane "${lane.role_key}" ended (${lane.status}) before recording this step${note ? ` — ${note}` : ''}`;
        const { results, added } = failUnrecordedLaneSteps(plan, parent.step_results ?? [], lane.role_key as string, reason, new Date());
        if (!added.length) return;
        await this._saveResults(m, parent, lanes, results, new Set(added.map((a) => a.role as string)));
      });
      this._notifyRun(parentId);
    }
    await this._finalizeParentIfDone(parentId);
  }

  /**
   * Finish the scenario run once every lane is terminal: aggregate status +
   * summary + artifacts, flip it terminal under the lock (exactly once), then
   * run the scenario-level side effects (fix ticket, delivery, batch advance).
   */
  private async _finalizeParentIfDone(
    parentId: string,
    opts: { cancelledReason?: string; abandonedReason?: string } = {},
  ): Promise<QaRun | null> {
    let finalized: QaRun | null = null;
    await this._withRunLock(parentId, async (m, parent, lanes) => {
      const plan = parent.plan_snapshot;
      if (!plan || TERMINAL_QA_RUN_STATUSES.includes(parent.status)) return;
      if (lanes.some((l) => !TERMINAL_QA_RUN_STATUSES.includes(l.status))) return;
      if (!lanes.length && !opts.abandonedReason) return;
      const now = new Date();
      let results = [...(parent.step_results ?? [])];
      const outcomes = lanes.map((l) => ({ role: l.role_key as string, status: l.status, summary: l.summary }));
      // A cancelled lane means the run was cancelled — also when an agent's own
      // completion reaches this point first, between cancelRun's lane updates
      // and its own call here. Its unrecorded steps were not run, not failed.
      const cancelledReason = opts.cancelledReason
        || (lanes.some((l) => l.status === 'cancelled')
          ? firstLine(lanes.find((l) => l.status === 'cancelled')?.summary) || '[cancelled]'
          : '');
      if (!cancelledReason) {
        // Normally _onLaneFinalized already did this; it also covers a lane that
        // ended while this process was down, and roles that never got a lane.
        for (const role of plan.roles) {
          const lane = lanes.find((l) => l.role_key === role.key);
          const reason = lane
            ? `lane "${role.key}" ended (${lane.status}) before recording this step`
            : `lane "${role.key}" was never dispatched`;
          results = failUnrecordedLaneSteps(plan, results, role.key, reason, now).results;
          if (!lane) outcomes.push({ role: role.key, status: 'error', summary: opts.abandonedReason || reason });
        }
      }
      const status: QaRunStatus = cancelledReason ? 'cancelled' : aggregateCoordinatedStatus(results, outcomes);
      const summary = [cancelledReason, opts.abandonedReason, composeCoordinatedSummary(plan, results, outcomes)]
        .filter(Boolean).join('\n\n');
      const artifacts = union(parent.artifact_resource_ids, ...lanes.map((l) => l.artifact_resource_ids));
      const claim = await m.getRepository(QaRun).update(
        { id: parent.id, status: In(NON_TERMINAL_QA_RUN_STATUSES) },
        { status, summary, step_results: results, artifact_resource_ids: artifacts, finished_at: now },
      );
      if (!claim.affected) return;
      for (const lane of lanes) {
        const mirror = results.filter((r) => r.role === lane.role_key);
        if (JSON.stringify(mirror) !== JSON.stringify(lane.step_results ?? [])) {
          await m.getRepository(QaRun).update({ id: lane.id }, { step_results: mirror });
        }
      }
      finalized = Object.assign(parent, { status, summary, step_results: results, artifact_resource_ids: artifacts, finished_at: now });
    });
    if (finalized) {
      const done = finalized as QaRun;
      this._notifyRun(parentId);
      this.logService.info('QA', `coordinated run ${parentId} finished ${done.status}`);
      await this.onRunFinalized(done).catch((e) =>
        this.logService.warn('QA', `finalizing coordinated run ${parentId} failed: ${e?.message || e}`));
    }
    return finalized;
  }

  /** On a passed lane with a built commit, advance that role's warm-build state. */
  private async _advanceRoleBuildState(lane: QaRun): Promise<void> {
    const plan = await this._planOf(lane);
    const role = plan?.roles.find((r) => r.key === lane.role_key);
    if (!role) return;
    await this.dataSource.transaction(async (m) => {
      const repo = m.getRepository(QaScenario);
      const driver = m.connection.options.type;
      const scenario = await repo.findOne({
        where: { id: lane.scenario_id },
        ...(driver === 'postgres' || driver === 'mysql' ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      const current = (scenario?.roles ?? []).find((r) => r.key === role.key);
      // Only while the role still tests what this lane built — a role moved to
      // another project must start cold.
      if (!scenario || !current || (current.project_id ?? null) !== (role.project_id ?? null)) return;
      const state = {
        ...(scenario.role_build_state ?? {}),
        [role.key]: {
          last_built_commit: lane.built_commit,
          built_at: (lane.finished_at ? new Date(lane.finished_at) : new Date()).toISOString(),
          project_id: role.project_id,
        },
      };
      await repo.update({ id: scenario.id }, { role_build_state: state });
    });
    this.logService.info('QA', `lane ${lane.id} passed → role ${lane.role_key} of scenario ${lane.scenario_id} builds warm from ${lane.built_commit}`);
  }

  private async _planOf(lane: QaRun): Promise<QaRunPlan | null> {
    if (!lane.parent_run_id) return null;
    const parent = await this.runRepo.findOne({ where: { id: lane.parent_run_id } });
    return parent?.plan_snapshot ?? null;
  }

  /**
   * Serialize every change to one coordinated run on its parent row — the step
   * results, context and blocking are read-modify-write and several lanes on
   * several machines write at once. Postgres/MySQL take a row lock; sql.js has
   * one connection whose transaction is already the serialization boundary
   * (and supports no lock mode) — same split as lockMissionEventWrites. The
   * callback must write through `m` only and do no other I/O.
   */
  private async _withRunLock<T>(
    parentId: string,
    fn: (m: EntityManager, parent: QaRun, lanes: QaRun[]) => Promise<T>,
  ): Promise<T> {
    return this.dataSource.transaction(async (m) => {
      const driver = m.connection.options.type;
      const repo = m.getRepository(QaRun);
      const parent = await repo.findOne({
        where: { id: parentId },
        ...(driver === 'postgres' || driver === 'mysql' ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      if (!parent) throw makeError(404, 'QA run not found');
      const lanes = await repo.find({ where: { parent_run_id: parentId } });
      return fn(m, parent, lanes);
    });
  }

  /** Write the parent's results and the per-role mirrors of the lanes they touched. */
  private async _saveResults(
    m: EntityManager,
    parent: QaRun,
    lanes: QaRun[],
    results: QaStepResult[],
    touchedRoles: Set<string>,
    extra: {
      parent?: Partial<Pick<QaRun, 'context' | 'artifact_resource_ids'>>;
      lane?: { id: string } & Partial<Pick<QaRun, 'artifact_resource_ids' | 'last_seen_at'>>;
    } = {},
  ): Promise<void> {
    const repo = m.getRepository(QaRun);
    await repo.update({ id: parent.id }, { step_results: results, ...(extra.parent ?? {}) });
    for (const lane of lanes) {
      const own = extra.lane?.id === lane.id;
      if (!own && !touchedRoles.has(lane.role_key as string)) continue;
      const { id: _id, ...laneExtra } = (own ? extra.lane : undefined) ?? { id: '' };
      await repo.update({ id: lane.id }, { step_results: results.filter((r) => r.role === lane.role_key), ...laneExtra });
    }
  }

  private _notifyRun(parentId: string): void {
    const waiters = this._waiters.get(parentId);
    if (!waiters) return;
    this._waiters.delete(parentId);
    for (const wake of [...waiters]) wake();
  }

  private _waitForChange(parentId: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let set = this._waiters.get(parentId);
      if (!set) {
        set = new Set();
        this._waiters.set(parentId, set);
      }
      const waiters = set;
      const wake = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        if (!waiters.size && this._waiters.get(parentId) === waiters) this._waiters.delete(parentId);
        resolve();
      };
      const timer = setTimeout(wake, Math.max(0, ms));
      timer.unref?.();
      waiters.add(wake);
    });
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private async _pruneOldRuns(scenarioId: string, max: number): Promise<void> {
    const cap = Math.max(1, max || 20);
    // The budget counts scenario runs; a pruned coordinated run takes its lanes
    // (and their rooms) with it.
    const runs = await this.runRepo.find({
      where: { scenario_id: scenarioId, parent_run_id: IsNull() },
      order: { created_at: 'DESC' },
    });
    if (runs.length <= cap) return;
    const pruned = runs.slice(cap);
    const lanes = await this.listLanes(pruned.filter((r) => isCoordinatedParent(r)).map((r) => r.id));
    for (const r of pruned) {
      for (const lane of lanes.get(r.id) ?? []) await this._deleteRunWithRoom(lane);
      await this._deleteRunWithRoom(r);
    }
  }

  private async _deleteRunWithRoom(run: QaRun): Promise<void> {
    if (run.room_id) {
      await this.attachmentRepo.delete({ room_id: run.room_id });
      await this.messageRepo.delete({ room_id: run.room_id });
      await this.participantRepo.delete({ room_id: run.room_id });
      await this.roomRepo.delete({ id: run.room_id });
    }
    await this.runRepo.delete({ id: run.id });
  }
}
