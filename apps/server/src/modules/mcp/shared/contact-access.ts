import { ForbiddenException } from '@nestjs/common';
import type { ContactBookService } from '../../contacts/contact-book.service';
import { OperatorDecisionError } from '../../voice/operator-decision.service';
import type { ToolContext } from '../tools/context';
import { ownerAccess } from './owner-access';
import { getCallerAgent } from './session-auth';

/**
 * Which agents may look at or change the contacts of an account (docs/contacts.md). Every tool asks here and nowhere else.
 *
 * - Reading: what the owner chose on the contacts screen — every session of their hosts, the operator only, or nobody.
 * - Writing: an operator session of the account, in a turn its owner started. A report from another session is no order.
 * - Apps connected from outside AWB (OAuth): never. To let in a single one, name its client here.
 */
export async function contactAccess(ctx: ToolContext, books: ContactBookService, extra: { sessionId?: string }, write: boolean): Promise<string> {
  const caller = getCallerAgent(extra);
  if (caller?.source !== 'db') throw new ForbiddenException('Contacts are open to sessions on the owner\'s Runtime Hosts only, not to connected apps.');
  const { accountId, owner } = await ownerAccess(ctx.dataSource, extra, write, 'Contact');
  const { agent_access } = await books.settings(accountId);
  if (agent_access === 'none') throw new ForbiddenException('The owner closed the contacts to agents. They can open them on the contacts screen (Import · Connect → What agents can see).');
  if (!write && agent_access === 'all') return accountId;
  const decisions = ctx.operatorDecisionService;
  if (!decisions) throw new ForbiddenException('This AWB server cannot tell which session is the operator.');
  try {
    const operator = await decisions.operatorFor(caller);
    if (operator.account_id !== accountId) throw new ForbiddenException('This operator belongs to another account.');
    if (write) {
      decisions.requireUserTurn(operator);
      if (decisions.userOf(operator) !== owner.id) throw new ForbiddenException('Only the owner of the contacts can have them changed.');
    }
  } catch (error) {
    if (!(error instanceof OperatorDecisionError)) throw error;
    throw new ForbiddenException(write
      ? 'Contacts are changed by the AWB operator session in a turn the user started, or by the user on the contacts screen.'
      : 'The owner lets only the AWB operator and the voice assistant look at the contacts.');
  }
  return accountId;
}
