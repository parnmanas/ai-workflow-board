import { ForbiddenException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { canWriteInventory, type InventoryPrincipal } from '../../inventory/inventory.service';
import { ok } from './helpers';
import { ownerAccess, ownerCall } from './owner-access';

/** Inventory MCP 호출자 확인(docs/inventory.md): owner-access.ts 의 계정 소유 확인에 더해, 쓰기는 소유자의 inventory.manage 를 요구한다. */
export async function inventoryAccess(ds: DataSource, extra: { sessionId?: string }, write: boolean) {
  const { accountId, owner, caller, app, identity } = await ownerAccess(ds, extra, write, 'Inventory');
  let permissions: string[] = [];
  try { permissions = JSON.parse(owner.permissions || '[]'); } catch { permissions = []; }
  const principal: InventoryPrincipal = {
    type: app ? 'user' : 'agent',
    id: app ? owner.id : (caller.runtimeKey || caller.agentId || owner.id),
    name: (app ? owner.name : caller.agentName || identity?.name || owner.name) || '', role: owner.role, permissions,
  };
  if (write && !canWriteInventory(principal)) throw new ForbiddenException('The active account owner needs inventory.manage permission.');
  return { accountId, principal, actor: { type: principal.type, id: principal.id, name: principal.name } };
}
export type InventoryAccess = Awaited<ReturnType<typeof inventoryAccess>>;

export function inventoryCall<T>(ds: DataSource, extra: { sessionId?: string }, write: boolean, work: (access: InventoryAccess) => Promise<T>, format: (value: T) => CallToolResult = ok) {
  return ownerCall(async () => work(await inventoryAccess(ds, extra, write)), format,
    'Inventory operation failed. No partial change was saved; read the current state before retrying.');
}
