import { ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DataSource, EntityManager, In, LessThanOrEqual, MoreThan } from 'typeorm';
import { flushSqljs } from '../../db';
import { Account, ApiKey, RuntimeHost, SiteAccessEnrollment, SiteActionGrant, User } from '../../entities';
import type { GrantStatus } from '../../entities/SiteActionGrant';
import {
  APPROVAL_MS, DRAFT_MS, GRANT_MS, canonicalIntent, checkedResult, checkInput, checkPublicKey, deadline, grantTarget, isSiteId, requireSignature,
  type SiteGrantInput, type SiteOwner, type SiteRuntime,
} from './site-access-protocol';

export type { SiteGrantInput, SiteOwner, SiteRuntime } from './site-access-protocol';

// An old backup or an instance import cannot restore an executable task.
// Enrollment persists, outstanding one-shot tasks belong to this server process.
const processId = randomUUID();
const runtimePattern = /^runtime:[^:]*:(rt-[0-9a-f]{16})$/;
const missing = () => new NotFoundException('site_grant_not_found');
const stale = () => new ConflictException('site_grant_no_longer_available');

function visible(row: SiteActionGrant) {
  const purpose = row.status === 'draft' ? 'grant' : row.operation === 'read_repository' ? 'read' : 'star';
  const signable = row.status === 'draft' || row.status === 'pending';
  return {
    id: row.id, status: row.status, target: grantTarget(row), grantExpiresAt: row.expires_at.toISOString(),
    expiresAt: (row.status === 'draft' || row.status === 'pending' ? deadline(row, purpose) : row.expires_at).toISOString(),
    canonical: signable ? canonicalIntent(row, purpose) : null,
    ...(row.status === 'completed' ? { result: row.result } : {}),
  };
}

@Injectable()
export class SiteAccessService implements OnModuleInit, OnModuleDestroy {
  private sweep?: NodeJS.Timeout;
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async onModuleInit() {
    // Metadata is useful only within the grant lifetime. Sweep at startup and
    // every ten minutes even if the owner never returns to Settings.
    const sweep = async () => {
      try { await this.purgeExpired(); }
      catch { Logger.warn('Expired site action cleanup will retry', 'SiteAccess'); }
    };
    await sweep();
    this.sweep = setInterval(sweep, GRANT_MS).unref();
  }

  onModuleDestroy() { clearInterval(this.sweep); }

  async purgeExpired() {
    const deleted = await this.ds.transaction(em => em.delete(SiteActionGrant, { expires_at: LessThanOrEqual(new Date()) }));
    if (deleted.affected && this.ds.options.type === 'sqljs') await flushSqljs(this.ds, true);
    return deleted.affected ?? 0;
  }

  // Every transition on this account uses the same PG row lock. The SQL.js
  // DataSource serializes transactions. CAS on the task is the last step.
  private async transaction<T>(subject: SiteOwner | string, callback: (em: EntityManager, userId: string) => Promise<T>, write: boolean | (() => boolean) = true) {
    const accountId = typeof subject === 'string' ? subject : subject?.accountId;
    if (!isSiteId(accountId) || (typeof subject !== 'string' && !isSiteId(subject?.userId))) throw new ForbiddenException('site_owner_required');
    const result = await this.ds.transaction(async em => {
      const account = await em.findOne(Account, {
        where: { id: accountId, kind: 'personal' }, select: ['id', 'owner_user_id'],
        ...(this.ds.options.type === 'postgres' ? { lock: { mode: write === false ? 'pessimistic_read' as const : 'pessimistic_write' as const } } : {}),
      });
      if (!account?.owner_user_id || (typeof subject !== 'string' && account.owner_user_id !== subject.userId)) throw new ForbiddenException('site_owner_required');
      const active = await em.findOne(User, { where: { id: account.owner_user_id, status: 'active' }, select: ['id'],
        ...(this.ds.options.type === 'postgres' ? { lock: { mode: 'pessimistic_read' as const } } : {}) });
      if (!active) throw new ForbiddenException('site_owner_required');
      return callback(em, account.owner_user_id);
    });
    // Return execution permission only after its consumption is durable.
    if (this.ds.options.type === 'sqljs' && (typeof write === 'function' ? write() : write) && !await flushSqljs(this.ds, true)) {
      throw new ServiceUnavailableException('site_state_not_persisted');
    }
    return result;
  }

  private async enrollment(em: EntityManager, accountId: string, userId: string) {
    const entry = await em.findOneBy(SiteAccessEnrollment, { account_id: accountId, user_id: userId });
    if (!entry?.public_key) throw new ForbiddenException('site_access_disabled');
    return entry;
  }

  // Parse the provisioned name for the stable runtime identity; no key material is read.
  private async runtime(em: EntityManager, accountId: string, hostId: string, keyId: string, operation: SiteGrantInput['operation']) {
    const lock = this.ds.options.type === 'postgres' ? { lock: { mode: 'pessimistic_read' as const } } : {};
    const host = await em.findOne(RuntimeHost, { where: { id: hostId, account_id: accountId, is_active: 1 }, select: ['id'], ...lock });
    const key = await em.findOne(ApiKey, {
      where: { id: keyId, host_id: hostId, account_id: accountId, is_active: 1 },
      select: ['name', 'scope', 'expires_at'], ...lock,
    });
    const identity = key?.name.match(runtimePattern)?.[1];
    if (!host || !key || !identity || (key.expires_at && key.expires_at.getTime() <= Date.now())
      || !(operation === 'read_repository' ? ['read', 'write', 'full'] : ['write', 'full']).includes(key.scope)) throw new ForbiddenException('site_runtime_unavailable');
    return { identity, scope: key.scope };
  }

  private async grant(em: EntityManager, entry: SiteAccessEnrollment, id: string, caller?: SiteRuntime) {
    if (!isSiteId(id)) throw missing();
    if (caller && (!isSiteId(caller.hostId) || !isSiteId(caller.runtimeKeyId) || !/^rt-[0-9a-f]{16}$/.test(caller.runtimeIdentity))) throw missing();
    const row = await em.findOneBy(SiteActionGrant, {
      id, user_id: entry.user_id, account_id: entry.account_id, generation: entry.generation, process_id: processId,
      ...(caller ? { host_id: caller.hostId, runtime_key_id: caller.runtimeKeyId, runtime_identity: caller.runtimeIdentity } : {}),
    });
    if (!row) throw missing();
    if (row.status === 'revoked' || row.expires_at.getTime() <= Date.now()) throw stale();
    return row;
  }

  private async update(em: EntityManager, row: SiteActionGrant, next: GrantStatus, extra: Partial<SiteActionGrant> = {}) {
    const now = new Date();
    const result = await em.update(SiteActionGrant, {
      id: row.id, account_id: row.account_id, generation: row.generation, process_id: processId, status: row.status,
      expires_at: MoreThan(now),
      ...(next === 'ready' ? { created_at: MoreThan(new Date(now.getTime() - DRAFT_MS)) } : {}),
      ...(next === 'reserved' ? { approval_expires_at: MoreThan(now) } : {}),
    }, { ...extra, status: next });
    if (result.affected !== 1) throw stale();
    Object.assign(row, extra, { status: next });
  }

  /** Called only after the HTTP layer consumes a key-bound fresh owner ceremony. */
  async activate(owner: SiteOwner, publicKey: string, expectedGeneration: string | null) {
    checkPublicKey(publicKey);
    return this.transaction(owner, async em => {
      const old = await em.findOneBy(SiteAccessEnrollment, { account_id: owner.accountId });
      if ((old?.generation ?? null) !== expectedGeneration || old?.public_key) throw new ConflictException('site_activation_stale');
      const generation = randomUUID();
      await em.save(SiteAccessEnrollment, { account_id: owner.accountId, user_id: owner.userId, public_key: publicKey, generation });
      return { enabled: true, generation };
    });
  }

  async disable(owner: SiteOwner) {
    return this.transaction(owner, async em => {
      const generation = randomUUID();
      await em.delete(SiteActionGrant, { account_id: owner.accountId });
      await em.save(SiteAccessEnrollment, { account_id: owner.accountId, user_id: owner.userId, public_key: '', generation });
      return { enabled: false, generation };
    });
  }

  async status(owner: SiteOwner) {
    return this.transaction(owner, async em => {
      const entry = await em.findOneBy(SiteAccessEnrollment, { account_id: owner.accountId, user_id: owner.userId });
      const runtimeKeys: { id: string; hostId: string; runtimeIdentity: string; scope: string }[] = [];
      let grants: ReturnType<typeof visible>[] = [];
      if (entry?.public_key) {
        const hosts = new Set((await em.find(RuntimeHost, { where: { account_id: owner.accountId, is_active: 1 }, select: ['id'] })).map(h => h.id));
        const keys = await em.find(ApiKey, { where: { account_id: owner.accountId, is_active: 1 }, select: ['id', 'name', 'host_id', 'scope', 'expires_at'] });
        for (const key of keys) {
          const runtimeIdentity = key.name.match(runtimePattern)?.[1];
          if (runtimeIdentity && key.host_id && hosts.has(key.host_id) && (!key.expires_at || key.expires_at.getTime() > Date.now())
            && ['read', 'write', 'full'].includes(key.scope)) runtimeKeys.push({ id: key.id, hostId: key.host_id, runtimeIdentity, scope: key.scope });
        }
        const rows = await em.find(SiteActionGrant, {
          where: { account_id: owner.accountId, user_id: owner.userId, generation: entry.generation, process_id: processId, expires_at: MoreThan(new Date()) },
          order: { created_at: 'DESC' },
        });
        grants = rows.filter(row => row.status !== 'revoked' && (row.status !== 'pending' || deadline(row, 'star').getTime() > Date.now())
          && (row.status !== 'draft' || deadline(row, 'grant').getTime() > Date.now())).map(visible);
      }
      return { ...owner, enabled: !!entry?.public_key, generation: entry?.generation ?? null, publicKey: entry?.public_key || null,
        runtimeKeys, grants, pending: grants.filter(g => g.status === 'pending') };
    }, false);
  }

  async listPending(owner: SiteOwner) { return (await this.status(owner)).pending; }

  async prepareGrant(owner: SiteOwner, input: SiteGrantInput) {
    checkInput(input);
    return this.transaction(owner, async em => {
      const entry = await this.enrollment(em, owner.accountId, owner.userId);
      const { identity } = await this.runtime(em, owner.accountId, input.hostId, input.runtimeKeyId, input.operation);
      const now = new Date();
      await em.delete(SiteActionGrant, { account_id: owner.accountId, expires_at: LessThanOrEqual(now) });
      if (await em.countBy(SiteActionGrant, { account_id: owner.accountId }) >= 100) throw new HttpException('site_grant_limit', 429);
      const row = em.create(SiteActionGrant, {
        id: randomUUID(), account_id: owner.accountId, user_id: owner.userId, generation: entry.generation, process_id: processId,
        host_id: input.hostId, runtime_key_id: input.runtimeKeyId, runtime_identity: identity,
        connection_id: input.connectionId, repo_owner: input.repoOwner, repo_name: input.repo, operation: input.operation,
        status: 'draft', created_at: now, expires_at: new Date(now.getTime() + GRANT_MS), approval_expires_at: null,
        receipt_hash: null, result: null,
      });
      await em.insert(SiteActionGrant, row);
      return visible(row);
    });
  }

  async confirmGrant(owner: SiteOwner, id: string, signature: string) {
    return this.transaction(owner, async em => {
      const entry = await this.enrollment(em, owner.accountId, owner.userId);
      const row = await this.grant(em, entry, id);
      if (row.status !== 'draft' || deadline(row, 'grant').getTime() <= Date.now()) throw stale();
      await this.checkRuntime(em, row);
      requireSignature(entry.public_key, canonicalIntent(row, 'grant'), signature);
      await this.update(em, row, 'ready');
      return visible(row);
    });
  }

  private async checkRuntime(em: EntityManager, row: SiteActionGrant) {
    if ((await this.runtime(em, row.account_id, row.host_id, row.runtime_key_id, row.operation)).identity !== row.runtime_identity) {
      throw new ForbiddenException('site_runtime_unavailable');
    }
  }

  private runtimeRequest(caller: SiteRuntime, id: string, queue: boolean) {
    let changed = false;
    return this.transaction(caller.accountId, async (em, userId) => {
      const row = await this.grant(em, await this.enrollment(em, caller.accountId, userId), id, caller);
      await this.checkRuntime(em, row);
      if (row.status === 'draft') throw missing();
      if (row.status === 'pending' && deadline(row, 'star').getTime() <= Date.now()) throw stale();
      if (queue && row.status === 'ready') {
        await this.update(em, row, 'pending', { approval_expires_at: new Date(Math.min(row.expires_at.getTime(), Date.now() + APPROVAL_MS)) });
        changed = true;
      }
      return { id: row.id, status: row.status, ...(row.status === 'completed' ? { result: row.result } : {}) };
    }, queue && (() => changed));
  }

  requestAction(caller: SiteRuntime, id: string) { return this.runtimeRequest(caller, id, true); }
  poll(caller: SiteRuntime, id: string) { return this.runtimeRequest(caller, id, false); }

  async listGrants(caller: SiteRuntime) {
    if (!isSiteId(caller.hostId) || !isSiteId(caller.runtimeKeyId) || !/^rt-[0-9a-f]{16}$/.test(caller.runtimeIdentity)) throw missing();
    return this.transaction(caller.accountId, async (em, userId) => {
      const entry = await this.enrollment(em, caller.accountId, userId);
      const key = await this.runtime(em, caller.accountId, caller.hostId, caller.runtimeKeyId, 'read_repository');
      if (key.identity !== caller.runtimeIdentity) throw missing();
      const rows = await em.find(SiteActionGrant, {
        where: { account_id: caller.accountId, user_id: userId, generation: entry.generation, process_id: processId,
          host_id: caller.hostId, runtime_key_id: caller.runtimeKeyId, runtime_identity: caller.runtimeIdentity,
          status: In(['ready', 'pending']), expires_at: MoreThan(new Date()) }, order: { created_at: 'DESC' },
      });
      return rows.filter(r => (r.status !== 'pending' || deadline(r, 'star').getTime() > Date.now())
        && (key.scope !== 'read' || r.operation === 'read_repository'))
        .map(r => ({ id: r.id, repoOwner: r.repo_owner, repo: r.repo_name, operation: r.operation, expiresAt: r.expires_at.toISOString() }));
    }, false);
  }

  async reserve(owner: SiteOwner, id: string, signature?: string) {
    return this.transaction(owner, async em => {
      const entry = await this.enrollment(em, owner.accountId, owner.userId);
      const row = await this.grant(em, entry, id);
      if (row.status !== 'pending' || deadline(row, 'star').getTime() <= Date.now()) throw stale();
      await this.checkRuntime(em, row);
      const purpose = row.operation === 'read_repository' ? 'read' : 'star';
      requireSignature(entry.public_key, canonicalIntent(row, purpose), signature || '');
      const receipt = randomBytes(32).toString('base64url');
      await this.update(em, row, 'reserved', { receipt_hash: createHash('sha256').update(receipt).digest('hex') });
      const dispatchExpiresAt = new Date(Math.min(deadline(row, purpose).getTime(), Date.now() + 15_000)).toISOString();
      return { id, target: grantTarget(row), receipt, dispatchExpiresAt };
    });
  }

  async complete(owner: SiteOwner, id: string, receipt: string, result: NonNullable<SiteActionGrant['result']>) {
    return this.transaction(owner, async em => {
      const entry = await this.enrollment(em, owner.accountId, owner.userId);
      const row = await this.grant(em, entry, id);
      if (row.status !== 'reserved') throw stale();
      await this.checkRuntime(em, row);
      const saved = await em.findOne(SiteActionGrant, { where: { id }, select: ['receipt_hash'] });
      if (!saved?.receipt_hash || typeof receipt !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(receipt)
        || !timingSafeEqual(createHash('sha256').update(receipt).digest(), Buffer.from(saved.receipt_hash, 'hex'))) {
        throw new ForbiddenException('invalid_site_receipt');
      }
      await this.update(em, row, 'completed', { receipt_hash: null, result: checkedResult(row.operation, result) });
      return { id, status: row.status };
    });
  }

  async revoke(owner: SiteOwner, id: string) {
    return this.transaction(owner, async em => {
      const entry = await this.enrollment(em, owner.accountId, owner.userId);
      const row = await this.grant(em, entry, id);
      await this.update(em, row, 'revoked', { receipt_hash: null, result: null });
      return { id, status: row.status };
    });
  }
}
