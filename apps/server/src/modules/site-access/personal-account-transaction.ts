import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import { flushSqljs } from '../../db';
import { Account, User } from '../../entities';

const uuid = z.string().uuid();
export interface VaultOwner { userId: string; accountId: string }

/** What was just written is on disk before anything leaves because of it (sql.js keeps the database in memory). */
export async function persistVault(ds: DataSource): Promise<void> {
  if (ds.options.type === 'sqljs' && !await flushSqljs(ds, true)) throw new ServiceUnavailableException('site_state_not_persisted');
}

export async function withPersonalAccount<T>(
  ds: DataSource, owner: VaultOwner, callback: (em: EntityManager) => Promise<T>, write = true,
): Promise<T> {
  if (!uuid.safeParse(owner?.accountId).success || !uuid.safeParse(owner?.userId).success) throw new ForbiddenException('site_owner_required');
  const result = await ds.transaction(async em => {
    const lock = ds.options.type === 'postgres';
    const account = await em.findOne(Account, {
      where: { id: owner.accountId, kind: 'personal', owner_user_id: owner.userId }, select: ['id'],
      ...(lock ? { lock: { mode: write ? 'pessimistic_write' as const : 'pessimistic_read' as const } } : {}),
    });
    if (!account) throw new ForbiddenException('site_owner_required');
    const active = await em.findOne(User, {
      where: { id: owner.userId, status: 'active' }, select: ['id'],
      ...(lock ? { lock: { mode: 'pessimistic_read' as const } } : {}),
    });
    if (!active) throw new ForbiddenException('site_owner_required');
    return callback(em);
  });
  if (write) await persistVault(ds);
  return result;
}
