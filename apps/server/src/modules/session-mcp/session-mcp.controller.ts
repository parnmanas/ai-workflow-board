import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Body, Controller, Delete, Get, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { McpServerInputError } from '../../common/account-mcp-servers';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { PERMISSIONS } from '../../common/types/permissions';
import { SessionMcpService } from './session-mcp.service';

/**
 * Settings → Session MCP servers (docs/session-mcp-servers.md). A server given as a command runs on the
 * owner's hosts, so this needs the same permission as opening a session there. AccountAccessService puts the
 * checked account in `currentAccountId`.
 */
@ApiBearerAuth('user-session')
@ApiTags('session-mcp')
@Controller('api/session-mcp-servers')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermission(PERMISSIONS.USE_AGENT_SESSIONS)
export class SessionMcpController {
  constructor(private readonly sessionMcp: SessionMcpService) {}

  private async run(req: Request, res: Response, status: number, work: (accountId: string) => Promise<unknown>): Promise<Response> {
    const accountId = (req as any).currentAccountId as string | null;
    if (!accountId) return res.status(400).json({ error: 'account_required', code: 'account_required', message: 'account_id is required' });
    res.setHeader('Cache-Control', 'no-store');
    try {
      return res.status(status).json(await work(accountId));
    } catch (error) {
      if (!(error instanceof McpServerInputError)) throw error;
      return res.status(error.status).json({ error: error.code, code: error.code, field: error.field, message: error.message });
    }
  }

  @Get()
  overview(@Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, (accountId) => this.sessionMcp.overview(accountId));
  }

  @Post()
  create(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 201, (accountId) => this.sessionMcp.create(accountId, body ?? {}));
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, (accountId) => this.sessionMcp.update(accountId, id, body ?? {}));
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, async (accountId) => {
      await this.sessionMcp.remove(accountId, id);
      return { ok: true, id };
    });
  }

  @Post(':id/check')
  check(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    return this.run(req, res, 200, (accountId) => this.sessionMcp.check(accountId, (req as any).currentUser.id, id));
  }
}
