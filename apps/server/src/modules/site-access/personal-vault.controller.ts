import { BadRequestException, Body, Controller, Get, Headers, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, type CurrentUserData } from '../../common/decorators/current-user.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PersonalVaultService, VAULT_LOGIN_HOST_LIMIT, vaultLoginInput } from './personal-vault.service';

const uuid = z.string().uuid();
const revision = z.object({ revision: uuid }).strict();
function checked<T>(schema: z.ZodType<T>, input: unknown) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new BadRequestException('invalid_vault_input');
  return parsed.data;
}
const owner = (user: CurrentUserData, id: string) => ({ userId: user.id, accountId: checked(uuid, id) });

@Controller('api/site-access/vault')
@UseGuards(AuthGuard)
export class PersonalVaultController {
  constructor(private readonly vault: PersonalVaultService) {}

  @Get()
  list(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string) {
    return this.vault.list(owner(user, id));
  }

  // Agent requests, refusals and the owner's own changes, newest first.
  @Get('logs')
  logs(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Query('login') login?: string) {
    return this.vault.logs(owner(user, id), login === undefined ? undefined : checked(uuid, login));
  }

  @Post('logins')
  add(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Body() input: unknown) {
    const { entries } = checked(z.object({ entries: z.array(vaultLoginInput).min(1).max(1000) }).strict(), input);
    return this.vault.add(owner(user, id), entries);
  }

  @Post('logins/:login/reveal')
  reveal(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Param('login') login: string, @Body() input: unknown) {
    return this.vault.reveal(owner(user, id), checked(uuid, login), checked(revision, input).revision);
  }

  @Post('logins/:login/edit')
  update(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Param('login') login: string, @Body() input: unknown) {
    const data = checked(revision.extend({ entry: vaultLoginInput }), input);
    return this.vault.update(owner(user, id), checked(uuid, login), data.revision, data.entry);
  }

  // `hostIds` replaces the whole grant set; [] means owner only. The single
  // `hostId` body from earlier clients is still accepted.
  @Post('logins/:login/host')
  grant(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Param('login') login: string, @Body() input: unknown) {
    const data = checked(z.union([
      revision.extend({ hostIds: z.array(uuid).max(VAULT_LOGIN_HOST_LIMIT) }),
      revision.extend({ hostId: uuid.nullable() }).transform(({ hostId, ...rest }) => ({ ...rest, hostIds: hostId ? [hostId] : [] })),
    ]), input);
    return this.vault.setHosts(owner(user, id), checked(uuid, login), data.revision, data.hostIds);
  }

  @Post('logins/:login/remove')
  remove(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Param('login') login: string, @Body() input: unknown) {
    return this.vault.remove(owner(user, id), checked(uuid, login), checked(revision, input).revision);
  }
}
