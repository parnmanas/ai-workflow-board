import { ForbiddenException, HttpException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Account } from '../../../entities/Account';
import { User } from '../../../entities/User';
import { canWriteInventory, type InventoryPrincipal } from '../../inventory/inventory.service';
import { getCallerAgent } from './session-auth';
import { resolveCallerAccountId, resolveCallerIdentityRow } from './authz';
import { err, ok } from './helpers';

/**
 * Inventory MCP 호출자 확인(docs/inventory.md). 계정은 키가 묶인 계정 하나뿐이다 — 인자로 받지 않는다.
 * 읽기: DB 키(read · write · full) 또는 전체 권한 앱 연결, 활성 계정 소유자.
 * 쓰기: full 스코프 DB 키(또는 전체 권한 앱 연결) + 계정 소유자의 inventory.manage.
 * 앱 연결은 그 소유자 본인의 위임일 때만 받는다. 관리자 권한은 다른 계정을 열지 않는다.
 */
export async function inventoryAccess(ds: DataSource, extra: { sessionId?: string }, write: boolean) {
  const caller = getCallerAgent(extra);
  const app = caller?.source === 'oauth' && caller.scope === 'full' && !!caller.userId;
  if (!caller || (!app && caller.source !== 'db') || !['read', 'write', 'full'].includes(caller.scope || '') || (write && caller.scope !== 'full')) {
    throw new ForbiddenException(write ? 'Inventory writes require a DB-backed full-scope MCP key.' : 'Inventory tools require a DB-backed MCP key.');
  }
  const identity = await resolveCallerIdentityRow(ds, caller.agentId);
  const accountId = await resolveCallerAccountId(ds, caller);
  if (!accountId || (!app && identity?.account_id !== accountId)) throw new ForbiddenException('The active Runtime Host must belong to the caller account.');
  const account = await ds.getRepository(Account).findOneBy({ id: accountId });
  const owner = account?.owner_user_id ? await ds.getRepository(User).findOneBy({ id: account.owner_user_id }) : null;
  if (!owner || owner.status !== 'active' || (app && owner.id !== caller.userId)) throw new ForbiddenException('The account needs an active owner.');
  let permissions: string[] = [];
  try { permissions = JSON.parse(owner.permissions || '[]'); } catch { permissions = []; }
  const principal: InventoryPrincipal = {
    type: app ? 'user' : 'agent',
    id: app ? owner.id : (caller.runtimeKey || caller.agentId || owner.id),
    name: (app ? owner.name : caller.agentName || identity?.name || owner.name) || '',
    role: owner.role, permissions,
  };
  if (write && !canWriteInventory(principal)) throw new ForbiddenException('The active account owner needs inventory.manage permission.');
  return { accountId, principal, actor: { type: principal.type, id: principal.id, name: principal.name } };
}
export type InventoryAccess = Awaited<ReturnType<typeof inventoryAccess>>;

/** SQL 오류 · 내부 메시지는 돌려주지 않는다. 4xx 는 사람이 고칠 수 있는 문장이다. */
export async function inventoryCall<T>(ds: DataSource, extra: { sessionId?: string }, write: boolean, work: (access: InventoryAccess) => Promise<T>, format: (value: T) => CallToolResult = ok) {
  try { return format(await work(await inventoryAccess(ds, extra, write))); }
  catch (error) {
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const message = error instanceof HttpException ? (typeof error.getResponse() === 'object' ? (error.getResponse() as any).message ?? error.message : error.message) : '';
    return err(status < 500 && message ? String(Array.isArray(message) ? message.join('; ') : message) : 'Inventory operation failed. No partial change was saved; read the current state before retrying.', { status });
  }
}
