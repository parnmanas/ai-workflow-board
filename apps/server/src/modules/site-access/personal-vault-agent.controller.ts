import { BadRequestException, Body, Controller, ForbiddenException, Get, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AgentAuthGuard } from '../../common/guards/agent-auth.guard';
import { PersonalVaultService, VAULT_HANDOFF_MAX_SECONDS, VAULT_REQUEST_LOGIN_LIMIT, vaultBrowserUrl, type VaultCaller } from './personal-vault.service';

const label = (max: number) => z.string().max(max).optional();
const issueInput = z.object({
  logins: z.array(z.string().uuid()).min(1).max(VAULT_REQUEST_LOGIN_LIMIT),
  session_id: label(200), cli: label(64), command: label(300), reason: label(300),
}).strict();
const otpInput = z.object({ token: z.string().min(20).max(200), login: z.string().uuid() }).strict();
const handoffInput = otpInput.extend({
  url: z.string().max(2048).refine(value => !!vaultBrowserUrl(value)).optional(),
  message: label(300),
  timeout_seconds: z.number().int().min(60).max(VAULT_HANDOFF_MAX_SECONDS).optional(),
}).strict();

function caller(req: Request): VaultCaller {
  const r = req as any;
  const hostId = String(r.currentHostId || '').trim();
  const accountId = String(r.currentAccountId || '').trim();
  const key = r.apiKey;
  if (!hostId || !accountId || !key?.id || !['write', 'full'].includes(key.scope)) {
    throw new ForbiddenException('A write or full Runtime Host key is required.');
  }
  return { accountId, hostId, keyId: key.id };
}

function parsed<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException('invalid_vault_request');
  return result.data;
}

// Runtime Host → server: a login program asks for the personal logins it needs
// at the moment it runs (`awb-agent-manager with-logins`), and for one-time codes
// while it signs in (`awb-agent-manager vault-otp`). Logins are no longer put in
// agent environments at spawn, so every use passes through here and is logged.
@ApiTags('agent-manager')
@Controller('api/agent-manager/vault')
@UseGuards(AgentAuthGuard)
export class PersonalVaultAgentController {
  constructor(private readonly vault: PersonalVaultService) {}

  // Refusals are answered here, not thrown: the global filter reduces an
  // exception body to one message and the caller needs the refused IDs.
  @ApiSecurity('agent-api-key')
  @Post('logins')
  @ApiOperation({ summary: 'Issue granted personal logins to one login program, recording each issue' })
  async issue(@Req() req: Request, @Res() res: Response, @Body() body: unknown) {
    const who = caller(req);
    const input = parsed(issueInput, body);
    const result = await this.vault.issue(who, input.logins,
      { sessionId: input.session_id, cli: input.cli, command: input.command, reason: input.reason });
    res.setHeader('Cache-Control', 'no-store');
    if ('denied' in result) return res.status(403).json({ error: 'vault_login_not_granted', denied: result.denied });
    return res.status(200).json(result);
  }

  @ApiSecurity('agent-api-key')
  @Post('otp')
  @ApiOperation({ summary: 'One-time code for a login issued to the calling login program' })
  async otp(@Req() req: Request, @Res() res: Response, @Body() body: unknown) {
    const who = caller(req);
    const input = parsed(otpInput, body);
    const result = await this.vault.otp(who, input.token, input.login);
    res.setHeader('Cache-Control', 'no-store');
    if ('denied' in result) return res.status(403).json({ error: 'vault_otp_refused', reason: result.denied });
    return res.status(200).json(result);
  }

  // The program asks its owner to finish the sign-in by hand and waits.
  @ApiSecurity('agent-api-key')
  @Post('handoffs')
  @ApiOperation({ summary: 'Ask the login owner to finish a sign-in for a login issued to the calling program' })
  async handoff(@Req() req: Request, @Res() res: Response, @Body() body: unknown) {
    const who = caller(req);
    const input = parsed(handoffInput, body);
    const result = await this.vault.requestHandoff(who,
      { token: input.token, loginId: input.login, url: input.url, message: input.message, timeoutSeconds: input.timeout_seconds });
    res.setHeader('Cache-Control', 'no-store');
    if ('denied' in result) return res.status(403).json({ error: 'vault_handoff_refused', reason: result.denied });
    return res.status(200).json(result);
  }

  @ApiSecurity('agent-api-key')
  @Get('handoffs/:handoff')
  @ApiOperation({ summary: 'Whether the owner finished a sign-in request from this host key' })
  handoffStatus(@Req() req: Request, @Param('handoff') id: string) {
    return this.vault.handoffStatus(caller(req), parsed(z.string().uuid(), id));
  }

  @ApiSecurity('agent-api-key')
  @Post('handoffs/:handoff/cancel')
  @ApiOperation({ summary: 'Stop waiting for a sign-in request' })
  abandonHandoff(@Req() req: Request, @Param('handoff') id: string) {
    return this.vault.abandonHandoff(caller(req), parsed(z.string().uuid(), id));
  }
}
