import type { QaRun } from '../../entities/QaRun';

/**
 * The JSON shape of a QaRun on the MCP surface, and of a coordinated run's
 * lanes on both MCP and REST (docs/qa-multi-role.md). Shared so an agent and
 * the QA screen read one lane shape.
 */

/** Compact lane view embedded in a coordinated run's JSON. */
export function laneToJson(r: QaRun) {
  return {
    role: r.role_key,
    run_id: r.id,
    status: r.status,
    room_id: r.room_id,
    agent_id: r.agent_id,
    summary: r.summary,
    built_commit: r.built_commit,
    tested_commit: r.tested_commit ?? '',
    tested_environment: r.tested_environment ?? '',
    current_phase: r.current_phase ?? null,
    last_seen_at: r.last_seen_at ?? null,
    started_at: r.started_at,
    finished_at: r.finished_at,
  };
}

export function runToJson(r: QaRun, lanes?: QaRun[]) {
  return {
    id: r.id,
    scenario_id: r.scenario_id,
    account_id: r.account_id,
    status: r.status,
    room_id: r.room_id,
    step_results: r.step_results ?? [],
    artifact_resource_ids: r.artifact_resource_ids ?? [],
    summary: r.summary,
    // Warm-build provenance (ticket be2f998a): the repo HEAD SHA this run
    // built/tested. On a PASS it advanced the scenario's last_built_commit.
    built_commit: r.built_commit,
    // Deployment awareness (ticket 8ce72b18): SERVER-authoritative live commit of
    // the scenario's target environment at dispatch — the "tested against" evidence.
    tested_commit: r.tested_commit ?? '',
    tested_environment: r.tested_environment ?? '',
    auto_ticket_id: r.auto_ticket_id ?? null,
    result_policy_snapshot: r.result_policy_snapshot ?? null,
    delivery_status: r.delivery_status ?? null,
    delivery_results: r.delivery_results ?? [],
    rerun_generation: r.rerun_generation ?? 0,
    triggered_by_type: r.triggered_by_type,
    triggered_by_id: r.triggered_by_id,
    batch_id: r.batch_id ?? null,
    batch_index: r.batch_index ?? null,
    started_at: r.started_at,
    finished_at: r.finished_at,
    // Liveness heartbeat state (ticket 40010b25): the high-water progress token
    // and the time it last STRICTLY advanced (the deadline baseline).
    liveness_token: r.liveness_token ?? null,
    liveness_token_at: r.liveness_token_at ?? null,
    // Multi-phase QA state (ticket 90cc22f7): the active phase id, the instant it
    // was entered (the phase_timeouts deadline baseline), and the ordered
    // transition log for the RunDetail timeline. null on legacy single-running runs.
    current_phase: r.current_phase ?? null,
    current_phase_at: r.current_phase_at ?? null,
    phase_history: r.phase_history ?? [],
    // Coordinated multi-role QA: a lane names its parent + role; a parent carries
    // the frozen plan, the published values and (when loaded) its lanes.
    parent_run_id: r.parent_run_id ?? null,
    role_key: r.role_key ?? null,
    agent_id: r.agent_id ?? '',
    plan: r.plan_snapshot ?? null,
    context: r.context ?? null,
    last_seen_at: r.last_seen_at ?? null,
    ...(lanes ? { lanes: lanes.map(laneToJson) } : {}),
    created_at: r.created_at,
  };
}
