import { BadRequestException, Body, Controller, Get, Header, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PERMISSIONS } from '../../common/types/permissions';
import { BusinessMailService } from './business-mail.service';
import { BusinessMailWorkflowService } from './business-mail-workflow.service';

@ApiBearerAuth('user-session')
@ApiTags('business')
@Controller('api/business/mail')
@UseGuards(PermissionGuard)
@RequirePermission(PERMISSIONS.MANAGE_BUSINESS)
export class BusinessMailController {
  constructor(private readonly mail: BusinessMailService, private readonly workflow: BusinessMailWorkflowService) {}
  private scope(req: any) {
    const query = req.query?.company_id;
    const body = req.body?.company_id;
    if (query !== undefined && body !== undefined && query !== body) throw new BadRequestException('회사를 확인하세요.');
    return this.mail.scope(req.accessibleAccountIds || [], req.currentUser.id, query ?? body);
  }
  @Post('connections/:id/assign')
  assign(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    return this.mail.assign(req.accessibleAccountIds || [], id, body?.company_id, body?.revision);
  }
  @Get('connections')
  @Header('Cache-Control', 'no-store')
  async connections(@Req() req: any) { return this.mail.connections(await this.scope(req), req.query?.unassigned === '1'); }
  @Post('connections')
  async configure(@Req() req: any, @Body() body: any) { return this.mail.configure(await this.scope(req), body); }
  @Post('connections/:id/sync')
  async sync(@Req() req: any, @Param('id') id: string) { return this.mail.sync(await this.scope(req), id); }
  @Get('messages')
  @Header('Cache-Control', 'no-store')
  async list(@Req() req: any, @Query() query: any) { return this.mail.list(await this.scope(req), query); }
  @Get('messages/:id')
  @Header('Cache-Control', 'no-store')
  async detail(@Req() req: any, @Param('id') id: string, @Query('thread') thread?: string) {
    return thread === '1' ? this.mail.detailWithThread(await this.scope(req), id) : this.mail.detail(await this.scope(req), id);
  }
  @Post('messages/:id/confirm')
  async confirm(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.mail.confirm(await this.scope(req), id, body, req.currentUser.id); }
  @Post('connections/:id/send')
  async send(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.mail.send(await this.scope(req), id, body, req.currentUser.id); }
  @Get('messages/:id/reply')
  @Header('Cache-Control', 'no-store')
  async reply(@Req() req: any, @Param('id') id: string) { return this.workflow.forMessage(await this.scope(req), id); }
  @Post('messages/:id/reply')
  async startReply(@Req() req: any, @Param('id') id: string) { return this.workflow.start(await this.scope(req), id); }
  @Get('replies')
  @Header('Cache-Control', 'no-store')
  async replies(@Req() req: any, @Query('status') status?: string) { return this.workflow.list(await this.scope(req), status); }
  @Post('replies/:id/draft')
  async editReply(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.workflow.submit(await this.scope(req), id, body, { userId: req.currentUser.id }); }
  @Post('replies/:id/decision')
  async decideReply(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.workflow.decide(await this.scope(req), id, body, req.currentUser.id); }
}
