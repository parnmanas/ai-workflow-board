import { BadRequestException, Body, Controller, Delete, Get, Header, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiExcludeController, ApiTags } from '@nestjs/swagger';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { requestOrigin } from '../../common/public-url';
import { WellnessService } from './wellness.service';
import { WellnessConnectionsService } from './wellness-connections.service';

/**
 * Health REST(docs/wellness.md). 모든 경로가 계정 소유자 본인에게만 열린다 — 대상 계정은
 * AccountAccessService 가 정한 req.currentAccountId 이고, 그 계정의 owner_user_id 가 로그인한 사용자여야 한다.
 * 건강 수치가 브라우저 · 프록시 캐시에 남지 않도록 응답은 모두 no-store 다.
 */
@ApiTags('wellness')
@Controller('api/wellness')
@UseGuards(PermissionGuard)
export class WellnessController {
  constructor(private readonly wellness: WellnessService, private readonly connections: WellnessConnectionsService) {}

  private async account(req: any): Promise<string> {
    await this.connections.assertOwner(req.currentAccountId, req.currentUser?.id);
    return req.currentAccountId;
  }

  @Get('overview') @Header('Cache-Control', 'no-store')
  async overview(@Query('date') date: string, @Req() req: any) { return this.wellness.overview(await this.account(req), date); }

  @Get('trends') @Header('Cache-Control', 'no-store')
  async trends(@Query() query: any, @Req() req: any) { return this.wellness.trends(await this.account(req), query); }

  @Get('workouts') @Header('Cache-Control', 'no-store')
  async workouts(@Query() query: any, @Req() req: any) { return this.wellness.workouts(await this.account(req), query); }

  @Get('workouts/:id') @Header('Cache-Control', 'no-store')
  async workout(@Param('id') id: string, @Req() req: any) { return this.wellness.workout(await this.account(req), id); }

  @Get('sleep') @Header('Cache-Control', 'no-store')
  async sleep(@Query() query: any, @Req() req: any) { return this.wellness.sleep(await this.account(req), query); }

  @Get('metrics/:metric') @Header('Cache-Control', 'no-store')
  async metric(@Param('metric') metric: string, @Query() query: any, @Req() req: any) { return this.wellness.metricSeries(await this.account(req), { ...query, metric }); }

  @Get('apps') @Header('Cache-Control', 'no-store')
  async apps(@Req() req: any) { return this.connections.list(await this.account(req), requestOrigin(req)); }

  @Post('connections') @Header('Cache-Control', 'no-store')
  async create(@Body() body: any, @Req() req: any) { return this.connections.create(await this.account(req), body); }

  @Patch('connections/:id') @Header('Cache-Control', 'no-store')
  async update(@Param('id') id: string, @Body() body: any, @Req() req: any) { return this.connections.update(await this.account(req), id, body); }

  @Delete('connections/:id')
  async disconnect(@Param('id') id: string, @Query('purge') purge: string, @Req() req: any) { return this.connections.disconnect(await this.account(req), id, { purge: purge === '1' || purge === 'true' }); }

  @Post('connections/:id/sync') @Header('Cache-Control', 'no-store')
  async sync(@Param('id') id: string, @Req() req: any) { return this.connections.sync(await this.account(req), id); }

  @Post('connections/:id/token') @Header('Cache-Control', 'no-store')
  async token(@Param('id') id: string, @Req() req: any) { return this.connections.rotateToken(await this.account(req), id); }

  /** 운동 파일 한 개(GPX · TCX · FIT, .gz 포함). 본문은 파일 바이트 그대로다(common/http-body-parsers.ts). */
  @Post('import') @Header('Cache-Control', 'no-store')
  async importFile(@Query('filename') filename: string, @Req() req: any) {
    if (!Buffer.isBuffer(req.body)) throw new BadRequestException('파일 본문을 그대로 보내세요.');
    return this.connections.importFile(await this.account(req), filename || '', req.body);
  }
}

/**
 * 세션 없이 들어오는 수신 경로. 연결마다 발급한 수신 토큰(Bearer)으로 확인한다. 토큰 모양이 아닌 요청은
 * 본문을 읽기 전에 돌려보낸다(common/http-body-parsers.ts). 수신 본문은 로그에 싣지 않는다.
 */
@ApiExcludeController()
@Controller('api/wellness')
export class WellnessPublicController {
  constructor(private readonly connections: WellnessConnectionsService) {}

  private bearer(req: any): string {
    const header = typeof req.headers?.authorization === 'string' ? req.headers.authorization : '';
    return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  }

  /** AWB 형식 묶음(Android 앱의 Health Connect 브리지 · 단축어 · 직접 만든 스크립트). */
  @Post('ingest') @Header('Cache-Control', 'no-store')
  ingest(@Body() body: unknown, @Req() req: any) { return this.connections.ingestByToken(this.bearer(req), body, 'awb'); }

  /** iPhone 의 Health Auto Export 앱이 보내는 JSON(REST API 자동화). */
  @Post('ingest/health-auto-export') @Header('Cache-Control', 'no-store')
  ingestHealthAutoExport(@Body() body: unknown, @Req() req: any) { return this.connections.ingestByToken(this.bearer(req), body, 'health_auto_export'); }
}
