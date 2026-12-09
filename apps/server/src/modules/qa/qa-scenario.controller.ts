import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { Controller, Get, Post, Patch, Delete, Body, Param, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Response, Request } from 'express';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PERMISSIONS } from '../../common/types/permissions';
import { QaService } from './qa.service';
import { QaRunService } from './qa-run.service';
import { QaRunReaperService } from './qa-run-reaper.service';
import { QaRunBatchReaperService } from './qa-run-batch-reaper.service';
import { QaScheduleService } from './qa-schedule.service';
import { QaRunBatch } from '../../entities/QaRunBatch';
import { QaSchedule } from '../../entities/QaSchedule';
import { validateQaPhasesInput, serializeQaPhases } from './qa-phases';
import { laneToJson } from './qa-run-json';
import { QaRun } from '../../entities/QaRun';

/**
 * Normalize a raw qa_phases field off a REST body into the pre-serialized string
 * (or null) the QaService expects. Returns { error } on a malformed config so the
 * caller can 400, or { value } (string | null | undefined — undefined = field
 * absent, leave untouched). Mirrors how the MCP layer serializes before the service.
 */
function normalizeQaPhasesBody(
  body: any,
): { error: string } | { value: string | null | undefined } {
  if (!body || body.qa_phases === undefined) return { value: undefined };
  if (body.qa_phases === null) return { value: null };
  const checked = validateQaPhasesInput(body.qa_phases);
  if (!checked.ok) return { error: checked.error };
  return { value: serializeQaPhases(checked.value) };
}

/**
 * Normalize a QaRunBatch row for the client: coalesce the nullable simple-json
 * columns to [] and surface `total` (= scenario count) so the progress UI has a
 * stable shape. Mirrors batchToJson in the MCP qa-tools.
 */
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

/**
 * Normalize a QaSchedule row for the client: coalesce the nullable simple-json
 * column to [] so the editor has a stable shape. Mirrors scheduleToJson in the
 * MCP qa-schedule tools.
 */
function scheduleToJson(s: QaSchedule) {
  return {
    id: s.id,
    account_id: s.account_id,
    name: s.name,
    scope: s.scope,
    project_id: s.project_id ?? null,
    scenario_ids: s.scenario_ids ?? [],
    cron: s.cron,
    interval_ms: s.interval_ms,
    enabled: s.enabled,
    stop_on_fail: s.stop_on_fail,
    next_run_at: s.next_run_at,
    last_run_at: s.last_run_at,
    last_batch_id: s.last_batch_id,
    triggered_by_type: s.triggered_by_type,
    created_by: s.created_by,
    created_at: s.created_at,
    updated_at: s.updated_at,
  };
}

/**
 * REST surface for the scenario-based QA feature (QaScenario/QaRun).
 *
 * NOTE: distinct from the existing self-test harness at `api/admin/qa`
 * (qa.controller.ts) which runs AWB's own integration flows. This controller
 * is the first-class, user-facing QA feature: scenario CRUD + run dispatch +
 * history. Mirrors ActionsController. Run-result recording (record step,
 * complete) is agent-driven via MCP tools, so it is intentionally not exposed
 * over REST. Reuses MANAGE_ACTIONS permission (same automation-authoring
 * audience as Actions).
 */
@ApiBearerAuth('user-session')
@ApiTags('qa')
@Controller('api/qa')
@UseGuards(PermissionGuard)
@RequirePermission(PERMISSIONS.MANAGE_ACTIONS)
export class QaScenarioController {
  constructor(
    private readonly qaService: QaService,
    private readonly qaRunService: QaRunService,
    private readonly qaRunReaperService: QaRunReaperService,
    private readonly qaRunBatchReaperService: QaRunBatchReaperService,
    private readonly qaScheduleService: QaScheduleService,
  ) {}

  // ── Scenarios ─────────────────────────────────────────────────────────────

  @Get('scenarios')
  async list(
    @Query('account_id') accountId: string,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    if (!accountId) return res.status(400).json({ error: 'account_id query parameter is required' });
    const ids: string[] = (req as any)?.accessibleAccountIds || [accountId];
    const projectId = typeof req.query.project_id === 'string' ? req.query.project_id : undefined;
    const rows = (await Promise.all(ids.map(id => this.qaService.list(id, projectId)))).flat();
    const unique = Array.from(new Map(rows.map(row => [row.id, row])).values());
    return res.json(unique);
  }

  @Get('scenarios/:id')
  async get(@Param('id') id: string, @Res() res: Response) {
    try {
      return res.json(await this.qaService.get(id));
    } catch (e: any) {
      return res.status(e?.status || 404).json({ error: e?.message || 'QA scenario not found' });
    }
  }

  @Post('scenarios')
  async create(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    try {
      const user = (req as any).currentUser as { id: string } | undefined;
      // qa_phases arrives as an object on REST (no zod tool boundary) — validate
      // + serialize before the service, which expects a pre-serialized string.
      const phases = normalizeQaPhasesBody(body);
      if ('error' in phases) return res.status(400).json({ error: phases.error });
      const row = await this.qaService.create({
        ...body,
        created_by: body?.created_by || user?.id || '',
        ...(phases.value === undefined ? {} : { qa_phases: phases.value }),
      });
      return res.status(201).json(row);
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to create QA scenario' });
    }
  }

  @Patch('scenarios/:id')
  async update(@Param('id') id: string, @Body() body: any, @Res() res: Response) {
    try {
      const phases = normalizeQaPhasesBody(body);
      if ('error' in phases) return res.status(400).json({ error: phases.error });
      const patch = {
        ...body,
        ...(phases.value === undefined ? {} : { qa_phases: phases.value }),
      };
      return res.json(await this.qaService.update(id, body?.account_id, patch));
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to update QA scenario' });
    }
  }

  @Delete('scenarios/:id')
  async remove(@Param('id') id: string, @Query('account_id') accountId: string, @Res() res: Response) {
    try {
      await this.qaService.remove(id, accountId);
      return res.json({ success: true, id });
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to delete QA scenario' });
    }
  }

  // ── Runs ──────────────────────────────────────────────────────────────────

  // Start (or re-run) a scenario. Re-run is the same call → a fresh QaRun.
  @Post('scenarios/:id/run')
  async run(@Param('id') id: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    try {
      const user = (req as any).currentUser as { id: string } | undefined;
      const result = await this.qaRunService.startQaRun({
        scenarioId: id,
        triggeredByType: 'user',
        triggeredById: user?.id || '',
      });
      return res.status(201).json({
        run_id: result.run.id,
        room_id: result.room_id,
        prompt: result.prompt,
        ...(result.lanes ? { lanes: result.lanes.map(({ prompt: _p, ...lane }) => lane) } : {}),
      });
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to start QA run' });
    }
  }

  @Get('scenarios/:id/runs')
  async listRuns(
    @Param('id') id: string,
    @Query('account_id') accountId: string,
    @Query('limit') limit: string | undefined,
    @Res() res: Response,
  ) {
    try {
      const n = limit ? parseInt(limit, 10) : 20;
      const runs = await this.qaRunService.listRuns(id, accountId, Number.isFinite(n) ? n : 20);
      return res.json(await this._withLanes(runs));
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to list QA runs' });
    }
  }

  // Operator lever: fire one reaper sweep on demand (no server restart needed
  // once the code is live). Closes any QaRun stuck non-terminal whose driver
  // died — see QaRunReaperService for the two fuses (zero-progress / 6h-TTL).
  @Post('runs/reap')
  async reap(@Res() res: Response) {
    try {
      const { reaped, details } = await this.qaRunReaperService.runOnce();
      return res.json({ reaped_count: reaped.length, reaped, details });
    } catch (e: any) {
      return res.status(e?.status || 500).json({ error: e?.message || 'Failed to run QA reaper sweep' });
    }
  }

  // Operator lever: fire one QaRunBatch resume sweep on demand (ticket
  // 5a0593ae). Mirrors POST runs/reap — resumes any batch wedged `running`
  // with no live run at current_index regardless of whether a QaSchedule
  // tracks it (ad-hoc batches, orphaned last_batch_id, disabled schedules).
  @Post('batches/reap')
  async reapBatches(@Res() res: Response) {
    try {
      const { resumed } = await this.qaRunBatchReaperService.runOnce();
      return res.json({ resumed_count: resumed.length, resumed });
    } catch (e: any) {
      return res.status(e?.status || 500).json({ error: e?.message || 'Failed to run QA batch reaper sweep' });
    }
  }

  @Get('runs/:runId')
  async getRun(@Param('runId') runId: string, @Query('account_id') accountId: string, @Res() res: Response) {
    try {
      const [row] = await this._withLanes([await this.qaRunService.getRun(runId, accountId)]);
      return res.json(row);
    } catch (e: any) {
      return res.status(e?.status || 404).json({ error: e?.message || 'QA run not found' });
    }
  }

  // Stop a run (a lane id stops its whole coordinated run). Ends `cancelled` —
  // no fix ticket, no result report (QaRunService.cancelRun).
  @Post('runs/:runId/cancel')
  async cancelRun(@Param('runId') runId: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    try {
      const user = (req as any).currentUser as { id: string; name?: string } | undefined;
      const actor = user ? `user ${user.name || user.id}` : 'user';
      const [row] = await this._withLanes([await this.qaRunService.cancelRun(runId, body?.account_id, actor)]);
      return res.json(row);
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to cancel QA run' });
    }
  }

  /** Attach a coordinated run's lanes (one query for the page). */
  private async _withLanes(runs: QaRun[]): Promise<Array<QaRun & { lanes?: ReturnType<typeof laneToJson>[] }>> {
    const lanes = await this.qaRunService.listLanes(runs.filter((r) => r.plan_snapshot).map((r) => r.id));
    return runs.map((r) => (r.plan_snapshot ? Object.assign(r, { lanes: (lanes.get(r.id) ?? []).map(laneToJson) }) : r));
  }

  // ── Batches (sequential multi-scenario runs) ────────────────────────────────

  // Start a sequential batch. Body: { account_id, scenario_ids?[],
  // all?, stop_on_fail? }. Only index 0 dispatches now; the rest are dispatched
  // one-at-a-time as each run finalizes (see QaRunService.onRunFinalized).
  @Post('batches')
  async startBatch(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    try {
      const user = (req as any).currentUser as { id: string } | undefined;
      const batch = await this.qaRunService.startBatch({
        accountId: body?.account_id,
        scenarioIds: Array.isArray(body?.scenario_ids) ? body.scenario_ids : undefined,
        projectId: typeof body?.project_id === 'string' ? body.project_id : undefined,
        all: !!body?.all,
        stopOnFail: !!body?.stop_on_fail,
        triggeredByType: 'user',
        triggeredById: user?.id || '',
      });
      return res.status(201).json(batchToJson(batch));
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to start QA batch' });
    }
  }

  @Get('batches/:id')
  async getBatch(@Param('id') id: string, @Query('account_id') accountId: string, @Res() res: Response) {
    try {
      return res.json(batchToJson(await this.qaRunService.getBatch(id, accountId)));
    } catch (e: any) {
      return res.status(e?.status || 404).json({ error: e?.message || 'QA batch not found' });
    }
  }

  // ── Schedules (automatic batch trigger layer — ticket b6bb7efd) ──────────────

  @Get('schedules')
  async listSchedules(
    @Query('account_id') accountId: string,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    if (!accountId) return res.status(400).json({ error: 'account_id query parameter is required' });
    try {
      const ids: string[] = (req as any)?.accessibleAccountIds || [accountId];
      const rows = (await Promise.all(ids.map(id => this.qaScheduleService.list(id)))).flat();
      return res.json(rows.map(scheduleToJson));
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to list QA schedules' });
    }
  }

  @Get('schedules/:id')
  async getSchedule(@Param('id') id: string, @Query('account_id') accountId: string, @Res() res: Response) {
    try {
      return res.json(scheduleToJson(await this.qaScheduleService.get(id, accountId)));
    } catch (e: any) {
      return res.status(e?.status || 404).json({ error: e?.message || 'QA schedule not found' });
    }
  }

  @Post('schedules')
  async createSchedule(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    try {
      const user = (req as any).currentUser as { id: string } | undefined;
      const row = await this.qaScheduleService.create({
        accountId: body?.account_id,
        name: body?.name,
        scope: body?.scope,
        scenarioIds: body?.scenario_ids,
        projectId: body?.project_id,
        cron: body?.cron,
        intervalMs: body?.interval_ms,
        enabled: body?.enabled,
        stopOnFail: body?.stop_on_fail,
        createdBy: body?.created_by || user?.id || '',
      });
      return res.status(201).json(scheduleToJson(row));
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to create QA schedule' });
    }
  }

  @Patch('schedules/:id')
  async updateSchedule(@Param('id') id: string, @Body() body: any, @Res() res: Response) {
    try {
      const row = await this.qaScheduleService.update(id, body?.account_id, {
        name: body?.name,
        scope: body?.scope,
        scenarioIds: body?.scenario_ids,
        projectId: body?.project_id,
        cron: body?.cron,
        intervalMs: body?.interval_ms,
        enabled: body?.enabled,
        stopOnFail: body?.stop_on_fail,
      });
      return res.json(scheduleToJson(row));
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to update QA schedule' });
    }
  }

  @Delete('schedules/:id')
  async removeSchedule(@Param('id') id: string, @Query('account_id') accountId: string, @Res() res: Response) {
    try {
      await this.qaScheduleService.remove(id, accountId);
      return res.json({ success: true, id });
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to delete QA schedule' });
    }
  }

  // Manual immediate trigger — dispatch the schedule's batch now (ignores
  // enabled; does not disturb next_run_at). Returns the schedule + started batch.
  @Post('schedules/:id/run-now')
  async runScheduleNow(@Param('id') id: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    try {
      const user = (req as any).currentUser as { id: string } | undefined;
      const { schedule, batch } = await this.qaScheduleService.runNow(id, body?.account_id, user?.id || '');
      return res.status(201).json({ schedule: scheduleToJson(schedule), batch: batchToJson(batch) });
    } catch (e: any) {
      return res.status(e?.status || 400).json({ error: e?.message || 'Failed to run QA schedule' });
    }
  }
}
