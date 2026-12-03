import {
  BadRequestException,
  ForbiddenException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { AgentAuthGuard } from '../../common/guards/agent-auth.guard';
import { AuthGuard } from '../../common/guards/auth.guard';
import { CurrentUser, type CurrentUserData } from '../../common/decorators/current-user.decorator';
import { AuthService } from '../../services/auth.service';
import { SiteAccessService } from './site-access.service';
import { SiteActivation } from './site-activation';

function body<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException('Invalid site access request');
  return parsed.data;
}
const uuid = z.string().uuid();
const signature = z.string().regex(/^[\w-]{86}$/);
const grantInput = z
  .object({
    connectionId: uuid,
    runtimeKeyId: uuid,
    hostId: uuid,
    repoOwner: z.string().min(1).max(39),
    repo: z.string().min(1).max(100),
    operation: z.enum(['read_repository', 'star_repository']),
  })
  .strict();
const outcome = z.union([
  z.object({ outcome: z.enum(['success', 'failed', 'unknown']) }).strict(),
  z
    .object({
      outcome: z.literal('success'),
      stars: z.number().int().nonnegative().safe(),
      private: z.boolean(),
      archived: z.boolean(),
    })
    .strict(),
]);

@Controller('api/site-access')
@UseGuards(AuthGuard)
export class SiteAccessController {
  private readonly activation = new SiteActivation();
  constructor(
    private readonly service: SiteAccessService,
    private readonly auth: AuthService,
  ) {}
  private owner(user: CurrentUserData, accountId: string) {
    return { userId: user.id, accountId: body(uuid, accountId) };
  }
  @Get()
  @Header('Cache-Control', 'no-store')
  status(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string) {
    return this.service.status(this.owner(user, id));
  }
  @Post('activation')
  @Header('Cache-Control', 'no-store')
  async challenge(
    @CurrentUser() user: CurrentUserData,
    @Headers('x-account-id') id: string,
    @Headers('authorization') session: string,
    @Body() input: unknown,
  ) {
    const { publicKey } = body(z.object({ publicKey: z.string().max(160) }).strict(), input);
    const owner = this.owner(user, id);
    const state = await this.service.status(owner);
    if (state.enabled) throw new BadRequestException('Site access already active');
    return this.activation.begin(owner, session, publicKey, state.generation);
  }
  @Post('activate')
  async activate(
    @CurrentUser() user: CurrentUserData,
    @Headers('x-account-id') id: string,
    @Headers('authorization') session: string,
    @Body() input: unknown,
  ) {
    const data = body(
      z.object({ canonical: z.string().max(1024), signature, password: z.string().min(1).max(256) }).strict(),
      input,
    );
    const owner = this.owner(user, id);
    const proof = await this.activation.confirm(
      owner,
      session,
      data.canonical,
      data.signature,
      data.password,
      (userId, password) => this.auth.verifyUserPassword(userId, password),
    );
    await this.service.activate(owner, proof.publicKey, proof.generation);
    return { enabled: true };
  }
  @Post('disable')
  async disable(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Body() input: unknown) {
    body(z.object({}).strict(), input);
    await this.service.disable(this.owner(user, id));
    return { enabled: false };
  }
  @Post('grants')
  draft(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Body() input: unknown) {
    return this.service.prepareGrant(this.owner(user, id), body(grantInput, input));
  }
  @Post('grants/:grant/confirm')
  confirm(
    @CurrentUser() user: CurrentUserData,
    @Headers('x-account-id') id: string,
    @Param('grant') grant: string,
    @Body() input: unknown,
  ) {
    const data = body(z.object({ signature }).strict(), input);
    return this.service.confirmGrant(this.owner(user, id), body(uuid, grant), data.signature);
  }
  @Post('grants/:grant/revoke')
  async revoke(
    @CurrentUser() user: CurrentUserData,
    @Headers('x-account-id') id: string,
    @Param('grant') grant: string,
    @Body() input: unknown,
  ) {
    body(z.object({}).strict(), input);
    await this.service.revoke(this.owner(user, id), body(uuid, grant));
    return { revoked: true };
  }
  @Post('actions/:action/reserve')
  reserve(
    @CurrentUser() user: CurrentUserData,
    @Headers('x-account-id') id: string,
    @Param('action') action: string,
    @Body() input: unknown,
  ) {
    const data = body(z.object({ signature }).strict(), input);
    return this.service.reserve(this.owner(user, id), body(uuid, action), data.signature);
  }
  @Post('actions/:action/complete')
  complete(
    @CurrentUser() user: CurrentUserData,
    @Headers('x-account-id') id: string,
    @Param('action') action: string,
    @Body() input: unknown,
  ) {
    const data = body(z.object({ receipt: z.string().min(16).max(128), result: outcome }).strict(), input);
    return this.service.complete(this.owner(user, id), body(uuid, action), data.receipt, data.result);
  }
  @Post('typing/:request/approve')
  approveTyping(
    @CurrentUser() user: CurrentUserData,
    @Headers('x-account-id') id: string,
    @Param('request') request: string,
    @Body() input: unknown,
  ) {
    const data = body(
      z.object({ field: z.enum(['username', 'password', 'username_password']), sealed: z.string().min(126).max(4096), signature }).strict(),
      input,
    );
    return this.service.approveTyping(this.owner(user, id), body(uuid, request), data);
  }
  @Post('typing/:request/reject')
  async rejectTyping(
    @CurrentUser() user: CurrentUserData,
    @Headers('x-account-id') id: string,
    @Param('request') request: string,
    @Body() input: unknown,
  ) {
    body(z.object({}).strict(), input);
    await this.service.rejectTyping(this.owner(user, id), body(uuid, request));
    return { rejected: true };
  }
}

/** Runtime Host side of typing a vault login: authenticated by a write-capable key bound to that host. */
@Controller('api/site-access/host')
@UseGuards(AgentAuthGuard)
export class SiteTypingHostController {
  constructor(private readonly service: SiteAccessService) {}
  private caller(req: any) {
    const accountId = req?.currentAccountId;
    const hostId = req?.currentHostId;
    if (typeof accountId !== 'string' || typeof hostId !== 'string' || !['write', 'full'].includes(req?.apiKey?.scope)) {
      throw new ForbiddenException('site_runtime_unavailable');
    }
    return { accountId, hostId };
  }
  @Post('typing')
  request(@Req() req: unknown, @Body() input: unknown) {
    const data = body(
      z.object({ hostKey: z.string().max(160), windowTitle: z.string().max(1024), note: z.string().max(1024) }).strict(),
      input,
    );
    return this.service.requestTyping(this.caller(req), data);
  }
  @Post('typing/:request/collect')
  collect(@Req() req: unknown, @Param('request') request: string, @Body() input: unknown) {
    body(z.object({}).strict(), input);
    return this.service.collectTyping(this.caller(req), body(uuid, request));
  }
  @Post('typing/:request/result')
  result(@Req() req: unknown, @Param('request') request: string, @Body() input: unknown) {
    const data = body(z.object({ outcome: z.enum(['success', 'failed']) }).strict(), input);
    return this.service.reportTyping(this.caller(req), body(uuid, request), data.outcome);
  }
}
