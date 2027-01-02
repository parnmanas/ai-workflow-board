import { BadRequestException, Body, Controller, Get, Headers, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, type CurrentUserData } from '../../common/decorators/current-user.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { HostSudoService } from '../agent-manager/host-sudo.service';
import { PersonalVaultService, VAULT_LOGIN_HOST_LIMIT } from './personal-vault.service';
import { vaultLoginInput } from './vault-login';
import { VaultPaymentService } from './vault-payments';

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
  constructor(private readonly vault: PersonalVaultService, private readonly hostSudo: HostSudoService,
    private readonly payments: VaultPaymentService) {}

  @Get()
  list(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string) {
    return this.vault.list(owner(user, id));
  }

  // Agent requests, refusals and the owner's own changes, newest first.
  @Get('logs')
  logs(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Query('login') login?: string) {
    return this.vault.logs(owner(user, id), login === undefined ? undefined : checked(uuid, login));
  }

  // `hostIds` comes only with one Runtime Host's sudo password: whose agents may use it.
  @Post('logins')
  add(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Body() input: unknown) {
    const { entries, hostIds } = checked(z.object({
      entries: z.array(vaultLoginInput).min(1).max(1000), hostIds: z.array(uuid).max(VAULT_LOGIN_HOST_LIMIT).optional(),
    }).strict(), input);
    return this.vault.add(owner(user, id), entries, hostIds);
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

  // Opens the login's browser profile on one of the owner's Runtime Hosts so the
  // owner signs in there by hand. Waits briefly for the manager's answer.
  @Post('logins/:login/open-browser')
  openBrowser(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Param('login') login: string, @Body() input: unknown) {
    const data = checked(revision.extend({ hostId: uuid }), input);
    return this.vault.openBrowser(owner(user, id), checked(uuid, login), data.revision, data.hostId);
  }

  // Tries a Runtime Host's saved sudo password there with a command that does
  // nothing, and waits briefly for sudo's answer.
  @Post('logins/:login/check-sudo')
  checkSudo(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Param('login') login: string, @Body() input: unknown) {
    return this.hostSudo.check(owner(user, id), checked(uuid, login), checked(revision, input).revision);
  }

  // Sign-in help that login programs are waiting for.
  @Get('handoffs')
  handoffs(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string) {
    return this.vault.pendingHandoffs(owner(user, id));
  }

  @Post('handoffs/:handoff/:outcome')
  resolveHandoff(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string,
    @Param('handoff') handoff: string, @Param('outcome') outcome: string) {
    const result = checked(z.enum(['done', 'cancel']), outcome);
    return this.vault.resolveHandoff(owner(user, id), checked(uuid, handoff), result === 'done' ? 'done' : 'cancelled');
  }

  // One-time code keys that agents proposed. Approval exists only here, behind
  // the owner's signed-in session: no agent key, MCP tool or message reaches it.
  @Get('otp-proposals')
  otpProposals(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string) {
    return this.vault.pendingOtpProposals(owner(user, id));
  }

  @Post('otp-proposals/:proposal/:outcome')
  resolveOtpProposal(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string,
    @Param('proposal') proposal: string, @Param('outcome') outcome: string) {
    const result = checked(z.enum(['approve', 'decline']), outcome);
    return this.vault.resolveOtpProposal(owner(user, id), checked(uuid, proposal), result === 'approve' ? 'approved' : 'declined');
  }

  // Payments agents asked for, and uses of logins marked "approve each use".
  // Approval exists only here, behind the owner's signed-in session: no agent
  // key, MCP tool or message reaches it.
  @Get('payments')
  listPayments(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string) {
    return this.payments.list(owner(user, id));
  }

  // approve | decline answer a waiting request; paid | failed record what came
  // of a payment whose values left.
  @Post('payments/:payment/:outcome')
  resolvePayment(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string,
    @Param('payment') payment: string, @Param('outcome') outcome: string) {
    const result = checked(z.enum(['approve', 'decline', 'paid', 'failed']), outcome);
    const who = owner(user, id), which = checked(uuid, payment);
    if (result === 'paid' || result === 'failed') return this.payments.settle(who, which, result);
    return this.payments.resolve(who, which, result === 'approve' ? 'approved' : 'declined');
  }

  @Post('logins/:login/remove')
  remove(@CurrentUser() user: CurrentUserData, @Headers('x-account-id') id: string, @Param('login') login: string, @Body() input: unknown) {
    return this.vault.remove(owner(user, id), checked(uuid, login), checked(revision, input).revision);
  }
}
