import { Body, Controller, Header, HttpException, Post, Req, UseGuards } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { PERMISSIONS } from '../../common/types/permissions';
import { loadVoiceConfig } from './voice-config';
import { createLiveSession, createLiveTranscription, LiveSessionError } from './live-session';

@ApiBearerAuth('user-session')
@ApiTags('voice')
@Controller('api/voice/live')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermission(PERMISSIONS.USE_VOICE)
export class VoiceLiveController {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  @Post('transcription')
  @Header('Cache-Control', 'no-store')
  async transcription(@Req() req: { currentUser: { id: string } }) {
    try {
      const { live } = await loadVoiceConfig(this.db);
      return await createLiveTranscription(live, req.currentUser.id);
    } catch (err) {
      if (err instanceof LiveSessionError) {
        throw new HttpException({ error: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  }

  @Post('sessions')
  @Header('Cache-Control', 'no-store')
  async create(@Body() body: { provider?: unknown; sdp?: unknown; voice?: unknown } | undefined) {
    try {
      const { live } = await loadVoiceConfig(this.db);
      return await createLiveSession(live, body?.provider, body?.sdp, fetch, body?.voice);
    } catch (err) {
      if (err instanceof LiveSessionError) {
        throw new HttpException({ error: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  }
}
