import { BadRequestException, Body, Controller, Get, Headers, Param, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, type CurrentUserData } from '../../common/decorators/current-user.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PersonalVaultService, vaultLoginInput } from './personal-vault.service';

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

  @Post('logins/:login/host')
  grant(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Param('login') login: string, @Body() input: unknown) {
    const data = checked(revision.extend({ hostId: uuid.nullable() }), input);
    return this.vault.allowHost(owner(user, id), checked(uuid, login), data.revision, data.hostId);
  }

  @Post('logins/:login/remove')
  remove(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Param('login') login: string, @Body() input: unknown) {
    return this.vault.remove(owner(user, id), checked(uuid, login), checked(revision, input).revision);
  }
}
