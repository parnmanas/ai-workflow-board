import { Body, Controller, Header, HttpException, Post, Req, UseGuards } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { PERMISSIONS } from '../../common/types/permissions';
import { ContactsService } from '../contacts/contacts.service';
import { loadVoiceConfig } from './voice-config';
import { createLiveSession, createLiveTranscription, LiveSessionError } from './live-session';

@ApiBearerAuth('user-session')
@ApiTags('voice')
@Controller('api/voice/live')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermission(PERMISSIONS.USE_VOICE)
export class VoiceLiveController {
  constructor(@InjectDataSource() private readonly db: DataSource, private readonly contacts: ContactsService) {}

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
  async create(@Body() body: { provider?: unknown; sdp?: unknown; voice?: unknown; contacts?: unknown } | undefined, @Req() req: { currentUser: { id: string }; currentAccountId?: string }) {
    try {
      const { live } = await loadVoiceConfig(this.db);
      // A page from before this tool does not ask for it, and could not answer it.
      const contacts = body?.contacts === true && await this.contacts.openToAssistant(req.currentAccountId, req.currentUser.id);
      return await createLiveSession(live, body?.provider, body?.sdp, fetch, body?.voice, contacts);
    } catch (err) {
      if (err instanceof LiveSessionError) {
        throw new HttpException({ error: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  }
}
