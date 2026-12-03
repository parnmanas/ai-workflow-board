import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { flushSqljs } from '../../db';
import { Account, User } from '../../entities';
import { isSiteId, type SiteOwner } from './site-access-protocol';

// Every transition on this account uses the same PG row lock. The SQL.js
// DataSource serializes transactions. CAS on the task is the last step.
export async function withPersonalAccount<T>(ds: DataSource, subject: SiteOwner | string, callback: (em: EntityManager, userId: string) => Promise<T>, write: boolean | (() => boolean) = true) {
  const accountId = typeof subject === 'string' ? subject : subject?.accountId;
  if (!isSiteId(accountId) || (typeof subject !== 'string' && !isSiteId(subject?.userId))) throw new ForbiddenException('site_owner_required');
  const result = await ds.transaction(async em => {
    const account = await em.findOne(Account, {
      where: { id: accountId, kind: 'personal' }, select: ['id', 'owner_user_id'],
      ...(ds.options.type === 'postgres' ? { lock: { mode: write === false ? 'pessimistic_read' as const : 'pessimistic_write' as const } } : {}),
    });
    if (!account?.owner_user_id || (typeof subject !== 'string' && account.owner_user_id !== subject.userId)) throw new ForbiddenException('site_owner_required');
    const active = await em.findOne(User, { where: { id: account.owner_user_id, status: 'active' }, select: ['id'],
      ...(ds.options.type === 'postgres' ? { lock: { mode: 'pessimistic_read' as const } } : {}) });
    if (!active) throw new ForbiddenException('site_owner_required');
    return callback(em, account.owner_user_id);
  });
  // Return execution permission only after its consumption is durable.
  if (ds.options.type === 'sqljs' && (typeof write === 'function' ? write() : write) && !await flushSqljs(ds, true)) {
    throw new ServiceUnavailableException('site_state_not_persisted');
  }
  return result;
}
