import { Controller, Get, Header, HttpException, Param, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PlayInputError } from './play-admin.service';
import { PlayQueryService, type PlayRangeQuery } from './play-query.service';

/**
 * Play analytics reads for the screen (docs/play-analytics.md "화면"). The list joins every account the caller
 * can access; a route that names an app resolves that app's owning account and answers 404 for an app the
 * caller cannot see — the account a browser sends is never trusted. Apps, keys and catalogs are registered
 * through the owner's session tools, not here.
 */
@ApiBearerAuth('user-session')
@ApiTags('play-analytics')
@Controller('api/play/apps')
@UseGuards(AuthGuard)
export class PlayAppsController {
  constructor(private readonly query: PlayQueryService) {}

  private async answer<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (error) {
      if (error instanceof PlayInputError) throw new HttpException({ error: error.message, code: error.code }, error.status);
      throw error;
    }
  }

  private accounts(req: any): string[] { return Array.isArray(req.accessibleAccountIds) ? req.accessibleAccountIds : []; }

  @Get() @Header('Cache-Control', 'no-store')
  list(@Req() req: any) { return this.answer(() => this.query.listApps(this.accounts(req))); }

  @Get(':appId/analysis') @Header('Cache-Control', 'no-store')
  analysis(@Param('appId') appId: string, @Query() query: PlayRangeQuery, @Req() req: any) {
    return this.answer(async () => this.query.analysis(await this.query.requireApp(this.accounts(req), appId), query));
  }

  @Get(':appId/overview') @Header('Cache-Control', 'no-store')
  overview(@Param('appId') appId: string, @Query() query: PlayRangeQuery, @Req() req: any) {
    return this.answer(async () => this.query.overview(await this.query.requireApp(this.accounts(req), appId), query));
  }

  @Get(':appId/sessions') @Header('Cache-Control', 'no-store')
  sessions(@Param('appId') appId: string, @Query() query: PlayRangeQuery & { before?: string }, @Req() req: any) {
    return this.answer(async () => this.query.sessions(await this.query.requireApp(this.accounts(req), appId), query));
  }

  @Get(':appId/sessions/:sessionId') @Header('Cache-Control', 'no-store')
  session(@Param('appId') appId: string, @Param('sessionId') sessionId: string, @Req() req: any) {
    return this.answer(async () => this.query.session(await this.query.requireApp(this.accounts(req), appId), sessionId));
  }
}
