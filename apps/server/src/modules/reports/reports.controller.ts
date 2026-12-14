import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Put, Query, Req, UseFilters, UseGuards } from '@nestjs/common';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { ReportService } from './report.service';
import { ReportConversationService } from './report-conversation.service';
import { ReportErrorFilter } from './report-error.filter';

/**
 * Reports REST (docs/reports.md). Signed-in users only — no admin permission:
 * what a caller may see or change comes from owning the topic's Account or from
 * a share (ReportService.accessOf), and the same rule backs the MCP tools.
 * A ReportError answers with its HTTP status and, when it has one, its `code` (ReportErrorFilter).
 */
@Controller('api/reports')
@UseGuards(PermissionGuard)
@UseFilters(ReportErrorFilter)
export class ReportsController {
  constructor(private readonly reports: ReportService, private readonly conversations: ReportConversationService) {}

  private principal(req: any) {
    return this.reports.principalForUser(req.currentUser, req.currentAccountId);
  }

  @Get('topics') @Header('Cache-Control', 'no-store')
  async listTopics(@Req() req: any) {
    return { topics: await this.reports.listTopics(await this.principal(req)) };
  }

  @Post('topics')
  async createTopic(@Body() body: any, @Req() req: any) {
    return this.reports.createTopic(await this.principal(req), body && typeof body === 'object' ? body : {}, req.currentAccountId);
  }

  @Get('share-candidates') @Header('Cache-Control', 'no-store')
  async shareCandidates(@Req() req: any) {
    return { users: await this.reports.shareCandidates(await this.principal(req)) };
  }

  @Get('topics/:id') @Header('Cache-Control', 'no-store')
  async getTopic(@Param('id') id: string, @Req() req: any) {
    return this.reports.getTopic(await this.principal(req), id);
  }

  @Patch('topics/:id')
  async updateTopic(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return this.reports.updateTopic(await this.principal(req), id, body && typeof body === 'object' ? body : {});
  }

  /** CLIs, models and effort levels of the writer's Runtime Host — for anyone who may edit the topic. */
  @Get('topics/:id/agent-choices') @Header('Cache-Control', 'no-store')
  async agentChoices(@Param('id') id: string, @Req() req: any) {
    return this.reports.agentChoices(await this.principal(req), id);
  }

  @Delete('topics/:id')
  async deleteTopic(@Param('id') id: string, @Req() req: any) {
    return this.reports.deleteTopic(await this.principal(req), id);
  }

  @Post('topics/:id/run')
  async runNow(@Param('id') id: string, @Req() req: any) {
    return this.reports.runNow(await this.principal(req), id);
  }

  @Post('topics/:id/reports/:reportId/stop')
  async stopReport(@Param('id') id: string, @Param('reportId') reportId: string, @Req() req: any) {
    return this.reports.stopReport(await this.principal(req), id, reportId);
  }

  @Get('topics/:id/reports') @Header('Cache-Control', 'no-store')
  async listReports(@Param('id') id: string, @Query() query: any, @Req() req: any) {
    return this.reports.listReports(await this.principal(req), id, { limit: query?.limit, before: query?.before });
  }

  @Get('topics/:id/reports/:reportId') @Header('Cache-Control', 'no-store')
  async getReport(@Param('id') id: string, @Param('reportId') reportId: string, @Req() req: any) {
    return this.reports.getReport(await this.principal(req), reportId, id);
  }

  /** The caller's own "리포터" conversation about a report (docs/reports.md "리포터 대화") — view access is enough. */
  @Get('topics/:id/reports/:reportId/conversation') @Header('Cache-Control', 'no-store')
  async getConversation(@Param('id') id: string, @Param('reportId') reportId: string, @Req() req: any) {
    return this.conversations.get(await this.principal(req), id, reportId);
  }

  @Post('topics/:id/reports/:reportId/conversation/messages')
  async askReport(@Param('id') id: string, @Param('reportId') reportId: string, @Body() body: any, @Req() req: any) {
    return this.conversations.send(await this.principal(req), id, reportId, body && typeof body === 'object' ? body : {});
  }

  @Delete('topics/:id/reports/:reportId/conversation')
  async deleteConversation(@Param('id') id: string, @Param('reportId') reportId: string, @Req() req: any) {
    return this.conversations.remove(await this.principal(req), id, reportId);
  }

  @Get('topics/:id/shares') @Header('Cache-Control', 'no-store')
  async listShares(@Param('id') id: string, @Req() req: any) {
    return { shares: await this.reports.listShares(await this.principal(req), id) };
  }

  @Put('topics/:id/shares/:userId')
  async setShare(@Param('id') id: string, @Param('userId') userId: string, @Body() body: any, @Req() req: any) {
    return { shares: await this.reports.setShare(await this.principal(req), id, userId, body?.permission) };
  }

  @Delete('topics/:id/shares/:userId')
  async removeShare(@Param('id') id: string, @Param('userId') userId: string, @Req() req: any) {
    return { shares: await this.reports.removeShare(await this.principal(req), id, userId) };
  }
}
