import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { PERMISSIONS } from '../../common/types/permissions';
import { VoicePhoneService } from './voice-phone.service';

function userId(req: Request): string {
  return (req as any).currentUser?.id || '';
}

@ApiTags('voice')
@ApiBearerAuth('user-session')
@Controller('api/voice/phone')
@UseGuards(PermissionGuard)
@RequirePermission(PERMISSIONS.PLACE_VOICE_CALLS)
export class VoicePhoneController {
  constructor(private readonly phone: VoicePhoneService) {}

  @Get('options')
  @Header('Cache-Control', 'no-store')
  options(@Headers('x-account-id') account: string, @Req() req: Request) {
    return this.phone.options(account, userId(req));
  }

  @Get('calls')
  @Header('Cache-Control', 'no-store')
  list(@Headers('x-account-id') account: string, @Req() req: Request) {
    return this.phone.list(account, userId(req));
  }

  @Post('calls')
  @Header('Cache-Control', 'no-store')
  @HttpCode(202)
  create(@Headers('x-account-id') account: string, @Req() req: Request, @Body() input: unknown) {
    return this.phone.create(account, userId(req), input);
  }

  @Get('calls/:id')
  @Header('Cache-Control', 'no-store')
  get(@Headers('x-account-id') account: string, @Req() req: Request, @Param('id') id: string) {
    return this.phone.get(account, userId(req), id);
  }

  @Post('calls/:id/cancel')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  cancel(@Headers('x-account-id') account: string, @Req() req: Request, @Param('id') id: string) {
    return this.phone.cancel(account, userId(req), id);
  }
}

@Controller('api/voice/phone/results')
export class VoicePhoneResultController {
  constructor(private readonly phone: VoicePhoneService) {}

  @Post('kat')
  @HttpCode(200)
  kat(
    @Headers('authorization') auth: string,
    @Headers('x-zerocall-agent-id') agent: string,
    @Headers('x-zerocall-call-id') call: string,
    @Headers('idempotency-key') receipt: string,
    @Body() body: unknown,
  ) {
    return this.phone.katResult(auth || '', agent || '', call || '', receipt || '', body);
  }
}
