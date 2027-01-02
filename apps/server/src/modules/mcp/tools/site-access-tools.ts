import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PersonalVaultService } from '../../site-access/personal-vault.service';
import { getCallerAgent } from '../shared/session-auth';
import { ok, err } from '../shared/helpers';
import type { ToolContext } from './context';

export function registerSiteAccessTools(server: McpServer, ctx: ToolContext) {
  const vault = new PersonalVaultService(ctx.dataSource, ctx.agentManagerCommandService);
  server.tool(
    'site_action',
    'List central logins granted to this Runtime Host. Logins are not in the session env: run the login program with each entry\'s `run` command; it gets the listed env names. When the site asks for a one-time code, the program runs `otp_command` and reads stdout. An entry with `profile` also gets a browser profile dir to use as the browser\'s user data dir; linked sign-ins (Sign in with Google etc.) keep their session there. When the provider wants a person, the program closes its browser and runs `handoff_command`, which waits for the owner. You cannot edit a login. When the owner gives you an authenticator QR picture or otpauth link for a login, run `otp_propose_command` with the file (`--qr <image>`, `--uri-file <file>`, or the link on stdin; never on the command line): it prints a confirmation code, and the owner approves the key on the password manager screen. An entry of kind `host` is a Runtime Host\'s sudo password: do what its `use` says. An entry with `approval` (a card, a bank account, a payment or finance login) is never issued on its own: state the payment with `request_command` (amount, currency, merchant, purpose; amount 0 when nothing is charged now), wait until the owner approves it on the password manager screen, run the paying program once with `run` and that request ID, then report what happened with `result_command`. You cannot approve a payment, and one approval releases the values once. Every use is logged for the owner. Keep values, keys and codes out of tool arguments and output.',
    { mode: z.literal('logins') },
    async (_args, extra) => {
      const auth = getCallerAgent(extra);
      if (auth?.source !== 'db' || !auth.accountId || !auth.agentId || !auth.keyId || !['write', 'full'].includes(auth.scope || '')) {
        return err('A write or full Runtime Host key is required.');
      }
      try { return ok(await vault.agentMetadata(auth.accountId, auth.agentId, auth.keyId)); }
      catch { return err('Personal logins unavailable.'); }
    },
  );
}
