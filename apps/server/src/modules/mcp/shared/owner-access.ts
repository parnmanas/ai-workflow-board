import { ForbiddenException, HttpException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Account } from '../../../entities/Account';
import { User } from '../../../entities/User';
import { getCallerAgent } from './session-auth';
import { resolveCallerAccountId, resolveCallerIdentityRow } from './authz';
import { err } from './helpers';

/**
 * The account an MCP caller works for, and its active owner. The account is the one the key is bound to, never an argument.
 * Reads accept a Runtime Host key of any scope, writes a full-scope one; an app connection acts for the user who allowed it.
 * Administrator rights do not open another account.
 */
export async function ownerAccess(ds: DataSource, extra: { sessionId?: string }, write: boolean, what: string) {
  const caller = getCallerAgent(extra);
  const app = caller?.source === 'oauth' && caller.scope === 'full' && !!caller.userId;
  if (!caller || (!app && caller.source !== 'db') || !['read', 'write', 'full'].includes(caller.scope || '') || (write && caller.scope !== 'full')) {
    throw new ForbiddenException(write ? `${what} writes require a DB-backed full-scope MCP key.` : `${what} tools require a DB-backed MCP key.`);
  }
  const identity = await resolveCallerIdentityRow(ds, caller.agentId);
  const accountId = await resolveCallerAccountId(ds, caller);
  if (!accountId || (!app && identity?.account_id !== accountId)) throw new ForbiddenException('The active Runtime Host must belong to the caller account.');
  const account = await ds.getRepository(Account).findOneBy({ id: accountId });
  const owner = account?.owner_user_id ? await ds.getRepository(User).findOneBy({ id: account.owner_user_id }) : null;
  if (!owner || owner.status !== 'active' || (app && owner.id !== caller.userId)) throw new ForbiddenException('The account needs an active owner.');
  return { accountId, owner, caller, app, identity };
}

/** Runs a tool's work. SQL and other internal messages are not passed on; a 4xx is a sentence somebody can act on. */
export async function ownerCall<T>(work: () => Promise<T>, format: (value: T) => CallToolResult, failed: string): Promise<CallToolResult> {
  try { return format(await work()); }
  catch (error) {
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const message = error instanceof HttpException ? (typeof error.getResponse() === 'object' ? (error.getResponse() as any).message ?? error.message : error.message) : '';
    return err(status < 500 && message ? String(Array.isArray(message) ? message.join('; ') : message) : failed, { status });
  }
}
