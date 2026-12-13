import { ForbiddenException, HttpException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { Account } from '../../../entities/Account';
import { User } from '../../../entities/User';
import { getCallerAgent } from './session-auth';
import { resolveCallerAccountId, resolveCallerIdentityRow } from './authz';
import { err, ok } from './helpers';

/**
 * Health MCP 호출자 확인(docs/wellness.md). 읽기 전용이다 — 쓰기와 연결 변경은 화면에서 계정 소유자만 한다.
 * 계정은 키가 묶인 계정 하나뿐이고(인자로 받지 않는다), 그 계정의 활성 소유자가 있어야 한다.
 * 외부 채팅 앱 연결(OAuth)은 받지 않는다 — 건강 데이터를 AWB 밖 서비스로 내보내지 않기 위해서다.
 */
export async function wellnessAccess(ds: DataSource, extra: { sessionId?: string }) {
  const caller = getCallerAgent(extra);
  if (!caller || caller.source !== 'db' || !['read', 'write', 'full'].includes(caller.scope || '')) {
    throw new ForbiddenException('Health tools require a DB-backed MCP key in the owning Account. External app connections cannot read health data.');
  }
  const identity = await resolveCallerIdentityRow(ds, caller.agentId);
  const accountId = await resolveCallerAccountId(ds, caller);
  if (!accountId || identity?.account_id !== accountId) throw new ForbiddenException('The active Runtime Host must belong to the caller account.');
  const account = await ds.getRepository(Account).findOneBy({ id: accountId });
  const owner = account?.owner_user_id ? await ds.getRepository(User).findOneBy({ id: account.owner_user_id }) : null;
  if (!owner || owner.status !== 'active') throw new ForbiddenException('The account needs an active owner.');
  return { accountId };
}

/** 내부 오류 문장은 돌려주지 않는다. 4xx 는 사람이 고칠 수 있는 문장이다. */
export async function wellnessCall<T>(ds: DataSource, extra: { sessionId?: string }, work: (accountId: string) => Promise<T>) {
  try { return ok(await work((await wellnessAccess(ds, extra)).accountId)); }
  catch (error) {
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const message = error instanceof HttpException ? (typeof error.getResponse() === 'object' ? (error.getResponse() as any).message ?? error.message : error.message) : '';
    return err(status < 500 && message ? String(Array.isArray(message) ? message.join('; ') : message) : 'Health data could not be read. Try again later.', { status });
  }
}
