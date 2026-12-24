import { BadRequestException, Body, Controller, Header, HttpCode, NotFoundException, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuthGuard } from '../../common/guards/auth.guard';
import { Account } from '../../entities/Account';
import { PlayApp } from '../../entities/PlayApp';
import { PlayIngestService } from './play-ingest.service';
import { PLAY_UUID_RE } from './play-schema';

/** Private account-owner actions. Keep the full install id out of URLs, responses and request logs. */
@ApiBearerAuth('user-session')
@ApiTags('play-analytics')
@Controller('api/play/apps/:appId/installs')
@UseGuards(AuthGuard)
export class PlayInstallsController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ingest: PlayIngestService,
  ) {}

  private async ownedApp(appId: string, req: any): Promise<PlayApp> {
    // Resolve the owner from the app itself, regardless of the selected account or administrative role.
    if (!PLAY_UUID_RE.test(appId) || !req.currentUser?.id) throw new NotFoundException();
    const app = await this.dataSource.getRepository(PlayApp).findOneBy({ id: appId });
    if (!app || !await this.dataSource.getRepository(Account).existsBy({ id: app.account_id, owner_user_id: req.currentUser.id })) {
      throw new NotFoundException();
    }
    return app;
  }

  @Post('delete') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async remove(@Param('appId') appId: string, @Req() req: any, @Body() body: { install?: string }) {
    const app = await this.ownedApp(appId, req);
    if (typeof body?.install !== 'string' || !PLAY_UUID_RE.test(body.install.toLowerCase())) throw new BadRequestException();
    if (!await this.ingest.changeInstall(app, body.install.toLowerCase(), { kind: 'delete-owner' })) throw new NotFoundException();
    return { ok: true };
  }

  @Post('internal') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async internal(@Param('appId') appId: string, @Req() req: any, @Body() body: { install?: string; internal?: boolean }) {
    const app = await this.ownedApp(appId, req);
    if (typeof body?.install !== 'string' || !PLAY_UUID_RE.test(body.install.toLowerCase()) || typeof body.internal !== 'boolean') throw new BadRequestException();
    if (!await this.ingest.changeInstall(app, body.install.toLowerCase(), { kind: 'internal', internal: body.internal })) throw new NotFoundException();
    return { ok: true };
  }
}
