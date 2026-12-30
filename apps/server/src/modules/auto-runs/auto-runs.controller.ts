import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { PERMISSIONS } from '../../common/types/permissions';
import { AgentSessionError } from '../agent-sessions/agent-sessions.service';
import { AutoRunError } from './auto-run-error';
import { AutoRunsService } from './auto-runs.service';

/**
 * 자동 개선 · 자동 QA 의 화면 표면(docs/auto-runs.md). 사용자의 호스트에 세션을 여는 일이라 네이티브 세션과 같은 권한을 쓴다. 계정은
 * AccountAccessService 가 확인해 `currentAccountId` 에 둔다. 프로젝트마다 켜고 끄는 옵션은 `PATCH /api/projects/:id` 다.
 */
@ApiBearerAuth('user-session')
@ApiTags('auto-runs')
@Controller('api/auto-runs')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermission(PERMISSIONS.USE_AGENT_SESSIONS)
export class AutoRunsController {
  constructor(private readonly autoRuns: AutoRunsService) {}

  private async run(req: Request, res: Response, status: number, work: (accountId: string) => Promise<unknown>): Promise<Response> {
    const accountId = (req as any).currentAccountId as string | null;
    if (!accountId) return res.status(400).json({ error: 'account_required', message: 'account_id is required' });
    try {
      return res.status(status).json(await work(accountId));
    } catch (error) {
      if (error instanceof AutoRunError || error instanceof AgentSessionError) {
        return res.status(error.status).json({ error: error.code, code: error.code, message: error.message });
      }
      throw error;
    }
  }

  @Get()
  overview(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, (accountId) => this.autoRuns.overview(accountId));
  }

  @Patch('settings')
  saveSettings(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, async (accountId) => {
      await this.autoRuns.saveSettings(accountId, body ?? {});
      return this.autoRuns.overview(accountId);
    });
  }

  /** 모든 호스트를 지금 확인한다 — 끝나기를 기다리지 않는다(화면이 상태를 다시 묻는다). */
  @Post('check')
  check(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 202, async (accountId) => {
      this.autoRuns.checkNow(accountId);
      return { checking: true };
    });
  }

  @Post('stop-all')
  stopAll(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, async (accountId) => ({ runs: await this.autoRuns.stopAll(accountId) }));
  }

  @Post('agents')
  createAgent(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 201, (accountId) => this.autoRuns.saveAgent(accountId, body ?? {}));
  }

  @Patch('agents/:id')
  updateAgent(@Param('id') id: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, (accountId) => this.autoRuns.saveAgent(accountId, body ?? {}, id));
  }

  @Delete('agents/:id')
  deleteAgent(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, async (accountId) => {
      await this.autoRuns.deleteAgent(accountId, id);
      return { ok: true, id };
    });
  }

  @Post('agents/:id/wake')
  wakeAgent(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, (accountId) => this.autoRuns.wakeAgent(accountId, id));
  }

  @Get('runs')
  history(@Query('project_id') projectId: string | undefined, @Query('limit') limit: string | undefined, @Query('before') before: string | undefined,
    @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, (accountId) => this.autoRuns.history(accountId, { project_id: projectId || undefined, limit: Number(limit) || undefined, before: before || undefined }));
  }

  @Post('runs/:id/stop')
  stopRun(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, (accountId) => this.autoRuns.stopRun(accountId, id));
  }

  @Get('projects/:id')
  project(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, (accountId) => this.autoRuns.project(accountId, id));
  }

  @Post('projects/:id/run')
  runNow(@Param('id') id: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, (accountId) => this.autoRuns.runNow(accountId, id, body?.kind));
  }
}
