import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In } from 'typeorm';
import { z } from 'zod';
import { flushSqljs } from '../../db';
import { Account, ApiKey, PersonalVaultAccessLog, PersonalVaultLogin, PersonalVaultLoginHost, RuntimeHost, User } from '../../entities';
import { decryptStrict, encrypt, isEncrypted } from '../../services/encryption.service';
import { withPersonalAccount, type VaultOwner } from './personal-account-transaction';
import { totpCode, totpInput } from './totp';

const cleanText = (max: number) => z.string().trim().max(max).regex(/^[^\u0000-\u001f\u007f]*$/);
const httpsOrigin = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch { return false; }
});
const loginFields = {
  id: z.string().uuid(), username: z.string().max(1024), password: z.string().min(1).max(4096),
  // RFC 6238 setup key for the account's second factor. Agents receive codes, never this.
  totp: totpInput.optional(),
};
export const vaultLoginInput = z.discriminatedUnion('kind', [
  z.object({ ...loginFields, kind: z.literal('website'), origin: httpsOrigin }).strict(),
  z.object({ ...loginFields, kind: z.literal('vpn'), name: cleanText(200).min(1), address: cleanText(2048) }).strict(),
  z.object({ ...loginFields, kind: z.literal('app'), name: cleanText(200).min(1), address: cleanText(2048) }).strict(),
  z.object({ ...loginFields, kind: z.literal('directory'), name: cleanText(200).min(1), address: cleanText(2048) }).strict(),
]);
type Login = z.infer<typeof vaultLoginInput>;

function readLogin(row: PersonalVaultLogin): Login {
  if (!isEncrypted(row.encrypted_data)) throw new Error('Invalid stored login');
  return vaultLoginInput.parse(JSON.parse(decryptStrict(row.encrypted_data)));
}

function metadata(row: PersonalVaultLogin, login: Login, hostIds: string[]) {
  const { password, totp, ...fields } = login;
  return { ...fields, id: row.id, revision: row.revision, hostIds, otp: !!totp };
}

// The number of Runtime Hosts one login can be granted to.
export const VAULT_LOGIN_HOST_LIMIT = 50;
// How long one with-logins run may ask for one-time codes of the logins it was issued.
export const VAULT_GRANT_TTL_MS = 15 * 60_000;
export const VAULT_REQUEST_LOGIN_LIMIT = 20;
const LOG_PAGE_LIMIT = 200;

function envNames(id: string) {
  const prefix = 'PERSONAL_VAULT_' + id.replace(/-/g, '').toUpperCase();
  return { username: prefix + '_USERNAME', password: prefix + '_PASSWORD' };
}

function usableInEnvironment(login: Login) {
  return !login.username.includes('\0') && !login.password.includes('\0');
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const ownerWhere = (owner: VaultOwner) => ({ account_id: owner.accountId, user_id: owner.userId });

/** The authenticated Runtime Host key asking for a login. */
export interface VaultCaller { accountId: string; hostId: string; keyId: string }
/** What the caller says about itself — recorded for the owner, never trusted for access. */
export interface VaultRequestContext { sessionId?: string | null; cli?: string | null; command?: string | null; reason?: string | null }

type LogRow = Pick<PersonalVaultAccessLog, 'account_id' | 'login_id' | 'actor' | 'action'>
  & Partial<Omit<PersonalVaultAccessLog, 'id' | 'created_at'>>;

function ownerLog(owner: VaultOwner, login_id: string, action: string, extra: Partial<LogRow> = {}): LogRow {
  return { account_id: owner.accountId, user_id: owner.userId, login_id, actor: 'owner', action, ...extra };
}

function changedFields(before: Login, after: Login): string {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)].filter(key => key !== 'id'));
  return [...keys].filter(key => JSON.stringify((before as any)[key]) !== JSON.stringify((after as any)[key]))
    .map(key => key === 'totp' ? 'otp' : key).sort().join(',');
}

function runtimeLabel(name: string | null | undefined): string | null {
  return /^runtime:(.*):rt-[0-9a-f]{16}$/.exec(name || '')?.[1] || null;
}

@Injectable()
export class PersonalVaultService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  list(owner: VaultOwner) {
    return withPersonalAccount(this.ds, owner, async em => {
      const rows = await em.findBy(PersonalVaultLogin, ownerWhere(owner));
      const hosts = await em.find(RuntimeHost, { where: { account_id: owner.accountId, is_active: 1 }, select: ['id', 'name'], order: { name: 'ASC' } });
      const granted = new Map<string, string[]>();
      const grants = await em.find(PersonalVaultLoginHost, { where: { account_id: owner.accountId }, order: { host_id: 'ASC' } });
      for (const grant of grants) granted.set(grant.login_id, [...granted.get(grant.login_id) ?? [], grant.host_id]);
      return { logins: rows.map(row => metadata(row, readLogin(row), granted.get(row.id) ?? [])), hosts };
    }, false);
  }

  private async current(em: EntityManager, owner: VaultOwner, id: string, revision: string) {
    const row = await em.findOneBy(PersonalVaultLogin, { ...ownerWhere(owner), id });
    if (!row) throw new NotFoundException('vault_login_missing');
    if (row.revision !== revision) throw new ConflictException('vault_login_changed');
    return row;
  }

  // The owner opens one login to edit it. That is recorded like any other use.
  reveal(owner: VaultOwner, id: string, revision: string) {
    return withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      const { password, totp } = readLogin(row);
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'reveal', { fields: totp ? 'password,otp' : 'password' }));
      return { password, ...(totp ? { totp } : {}) };
    });
  }

  // New logins and browser imports arrive with a stable source ID. Retries and old
  // backups never overwrite edits or grant an agent access.
  add(owner: VaultOwner, entries: Login[]) {
    return withPersonalAccount(this.ds, owner, async em => {
      const scope = ownerWhere(owner);
      const existing = await em.find(PersonalVaultLogin, { where: scope, select: ['source_id'] });
      const known = new Set(existing.map(row => row.source_id));
      const insert: Omit<PersonalVaultLogin, 'id'>[] = [];
      for (const login of entries) {
        if (known.has(login.id)) continue;
        known.add(login.id);
        if (known.size > 1000) throw new BadRequestException('vault_login_limit');
        insert.push({ ...scope, source_id: login.id, revision: randomUUID(), agent_host_id: null,
          encrypted_data: encrypt(JSON.stringify(login)) });
      }
      // Chunked saves also respect SQLite's bind parameter limit. One account transaction
      // covers the entire import, including failures partway through.
      if (insert.length) {
        const saved = await em.save(PersonalVaultLogin, insert, { chunk: 80 });
        await em.save(PersonalVaultAccessLog, saved.map(row => ownerLog(owner, row.id, 'create')), { chunk: 80 });
      }
      return { added: insert.length, skipped: entries.length - insert.length };
    });
  }

  update(owner: VaultOwner, id: string, revision: string, login: Login) {
    return withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      const next = { ...login, id: row.source_id };
      const before = readLogin(row);
      if (JSON.stringify(next) !== JSON.stringify(before)) {
        // A changed login starts owner-only again; the owner re-grants each host.
        await em.delete(PersonalVaultLoginHost, { login_id: row.id });
        await em.update(PersonalVaultLogin, row.id, {
          encrypted_data: encrypt(JSON.stringify(next)), revision: randomUUID(), agent_host_id: null,
        });
        await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'edit', { fields: changedFields(before, next) }));
      }
      return { saved: true };
    });
  }

  // Replaces the whole set of Runtime Hosts whose agents may request this login.
  // An empty set means owner only.
  setHosts(owner: VaultOwner, id: string, revision: string, hostIds: readonly string[]) {
    const wanted = [...new Set(hostIds)];
    if (wanted.length > VAULT_LOGIN_HOST_LIMIT) throw new BadRequestException('vault_host_limit');
    return withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      if (wanted.length && !usableInEnvironment(readLogin(row))) throw new BadRequestException('vault_login_not_usable_in_env');
      if (wanted.length && await em.countBy(RuntimeHost, { id: In(wanted), account_id: owner.accountId, is_active: 1 }) !== wanted.length) {
        throw new NotFoundException('vault_host_missing');
      }
      await em.delete(PersonalVaultLoginHost, { login_id: row.id });
      if (wanted.length) {
        await em.insert(PersonalVaultLoginHost, wanted.map(host_id => ({ login_id: row.id, account_id: owner.accountId, host_id })));
      }
      await em.update(PersonalVaultLogin, row.id, { agent_host_id: null, revision: randomUUID() });
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'access', { detail: wanted.sort().join(',') }));
      return { saved: true };
    });
  }

  remove(owner: VaultOwner, id: string, revision: string) {
    return withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      await em.delete(PersonalVaultLoginHost, { login_id: row.id });
      await em.delete(PersonalVaultLogin, row.id);
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'remove'));
      return { removed: true };
    });
  }

  /** Newest first. Labels come from the live login rows; a removed login has none. */
  logs(owner: VaultOwner, loginId?: string) {
    return withPersonalAccount(this.ds, owner, async em => {
      const rows = await em.find(PersonalVaultAccessLog, {
        where: { account_id: owner.accountId, ...(loginId ? { login_id: loginId } : {}) },
        order: { created_at: 'DESC' }, take: LOG_PAGE_LIMIT,
      });
      const hostIds = new Set<string>();
      for (const row of rows) {
        if (row.host_id) hostIds.add(row.host_id);
        if (row.action === 'access' && row.detail) for (const id of row.detail.split(',')) hostIds.add(id);
      }
      const hosts = hostIds.size ? await em.find(RuntimeHost, { where: { id: In([...hostIds]), account_id: owner.accountId }, select: ['id', 'name'] }) : [];
      const hostName = new Map(hosts.map(host => [host.id, host.name]));
      const keyIds = [...new Set(rows.map(row => row.key_id).filter((id): id is string => !!id))];
      const keys = keyIds.length ? await em.find(ApiKey, { where: { id: In(keyIds), account_id: owner.accountId }, select: ['id', 'name'] }) : [];
      const keyLabel = new Map(keys.map(key => [key.id, runtimeLabel(key.name)]));
      return {
        entries: rows.map(row => ({
          id: row.id, at: row.created_at, actor: row.actor, action: row.action, fields: row.fields ? row.fields.split(',') : [],
          login_id: row.login_id, request_id: row.request_id,
          host: row.host_id ? { id: row.host_id, name: hostName.get(row.host_id) ?? null } : null,
          agent: row.key_id ? keyLabel.get(row.key_id) ?? null : null,
          session_id: row.session_id, cli: row.cli, command: row.command,
          detail: row.action === 'access' ? null : row.detail,
          ...(row.action === 'access' ? { hosts: row.detail ? row.detail.split(',').map(id => hostName.get(id) ?? null) : [] } : {}),
        })),
      };
    }, false);
  }

  // The host and key come from authentication. Check the live rows on each read,
  // including MCP sessions that were opened before access was revoked.
  // The authenticated host must be one of the login's granted hosts, and the key
  // must be bound to that same host.
  private grantedQuery(em: EntityManager, caller: VaultCaller, ids?: readonly string[]) {
    const query = em.createQueryBuilder(PersonalVaultLogin, 'login')
      .innerJoin(PersonalVaultLoginHost, 'allowed', 'allowed.login_id = CAST(login.id AS varchar) AND allowed.account_id = login.account_id AND allowed.host_id = :hostId', { hostId: caller.hostId })
      .innerJoin(Account, 'account', 'CAST(account.id AS varchar) = login.account_id AND account.owner_user_id = login.user_id AND account.kind = :kind', { kind: 'personal' })
      .innerJoin(User, 'owner', 'CAST(owner.id AS varchar) = login.user_id AND owner.status = :status', { status: 'active' })
      .innerJoin(RuntimeHost, 'host', 'CAST(host.id AS varchar) = allowed.host_id AND host.account_id = login.account_id AND host.is_active = 1')
      .innerJoin(ApiKey, 'k', 'k.id = :keyId AND k.host_id = allowed.host_id AND k.account_id = login.account_id AND k.is_active = 1 AND k.scope IN (:...scopes) AND (k.expires_at IS NULL OR k.expires_at > :now)',
        { keyId: caller.keyId, scopes: ['write', 'full'], now: new Date() })
      .where('login.account_id = :accountId', { accountId: caller.accountId });
    if (ids) query.andWhere('CAST(login.id AS varchar) IN (:...ids)', { ids: ids.length ? [...ids] : [''] });
    return query.orderBy('login.id', 'ASC').getMany();
  }

  async agentMetadata(accountId: string, hostId: string, keyId: string) {
    // A serialized sql.js transaction also keeps a Host from seeing an in-flight grant.
    const rows = await this.ds.transaction(em => this.grantedQuery(em, { accountId, hostId, keyId }));
    return rows.map(row => {
      const login = readLogin(row);
      return { id: row.id, kind: login.kind, name: login.kind === 'website' ? login.origin : login.name,
        target: login.kind === 'website' ? login.origin : login.address, env: envNames(row.id), otp: !!login.totp,
        run: `awb-agent-manager with-logins --login ${row.id} -- <command>`,
        ...(login.totp ? { otp_command: `awb-agent-manager vault-otp --login ${row.id}` } : {}) };
    });
  }

  private async persist() {
    if (this.ds.options.type === 'sqljs' && !await flushSqljs(this.ds, true)) {
      throw new ServiceUnavailableException('site_state_not_persisted');
    }
  }

  private agentLog(caller: VaultCaller, context: VaultRequestContext, login_id: string, action: string, extra: Partial<LogRow> = {}): LogRow {
    const text = (value: unknown, max: number) => {
      const clean = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
      return clean || null;
    };
    return {
      account_id: caller.accountId, login_id, actor: 'agent', action, host_id: caller.hostId, key_id: caller.keyId,
      session_id: text(context.sessionId, 200), cli: text(context.cli, 64), command: text(context.command, 300), ...extra,
    };
  }

  /**
   * One login program asks for the logins it needs. Each granted login is
   * recorded before any value leaves; if one is not granted, nothing is issued
   * and the refusal is recorded. The returned token lets that same program ask
   * for one-time codes of these logins until it expires.
   */
  async issue(caller: VaultCaller, loginIds: readonly string[], context: VaultRequestContext) {
    const ids = [...new Set(loginIds)];
    const requestId = randomUUID();
    const reason = String(context.reason ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300) || null;
    const result = await this.ds.transaction(async em => {
      const rows = await this.grantedQuery(em, caller, ids);
      const byId = new Map(rows.map(row => [row.id, row]));
      const logins = ids.flatMap(id => {
        const row = byId.get(id);
        const login = row ? readLogin(row) : null;
        return login && usableInEnvironment(login) ? [{ id, login }] : [];
      });
      const denied = ids.filter(id => !logins.some(entry => entry.id === id));
      if (denied.length) {
        await em.insert(PersonalVaultAccessLog, denied.map(id => this.agentLog(caller, context, id, 'denied',
          { request_id: requestId, detail: byId.has(id) ? 'not_usable_in_env' : 'not_granted' })));
        return { denied };
      }
      const token = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + VAULT_GRANT_TTL_MS);
      const env: Record<string, string> = {};
      for (const { id, login } of logins) {
        const names = envNames(id);
        env[names.username] = login.username;
        env[names.password] = login.password;
      }
      await em.insert(PersonalVaultAccessLog, logins.map(({ id }) => this.agentLog(caller, context, id, 'issue', {
        fields: 'username,password', detail: reason, request_id: requestId, token_hash: sha256(token), token_expires_at: expiresAt,
      })));
      return {
        env, token, expires_at: expiresAt.toISOString(), request_id: requestId,
        logins: logins.map(({ id, login }) => ({ id, env: envNames(id), otp: !!login.totp })),
      };
    });
    await this.persist();
    return result;
  }

  /** A one-time code for a login issued to the program holding `token`. */
  async otp(caller: VaultCaller, token: string, loginId: string) {
    const result = await this.ds.transaction(async em => {
      const issued = await em.findOne(PersonalVaultAccessLog, { where: {
        token_hash: sha256(token), login_id: loginId, action: 'issue',
        account_id: caller.accountId, host_id: caller.hostId, key_id: caller.keyId,
      } });
      const context: VaultRequestContext = { sessionId: issued?.session_id, cli: issued?.cli, command: issued?.command };
      const refuse = async (detail: string) => {
        await em.insert(PersonalVaultAccessLog, this.agentLog(caller, context, loginId, 'denied',
          { fields: 'otp', detail, request_id: issued?.request_id ?? null }));
        return { denied: detail };
      };
      if (!issued) return refuse('grant_invalid');
      if (!issued.token_expires_at || issued.token_expires_at.getTime() <= Date.now()) return refuse('grant_expired');
      const [row] = await this.grantedQuery(em, caller, [loginId]);
      if (!row) return refuse('not_granted');
      const login = readLogin(row);
      if (!login.totp) return refuse('no_otp');
      const { code, expiresAt } = totpCode(login.totp);
      await em.insert(PersonalVaultAccessLog, this.agentLog(caller, context, loginId, 'otp',
        { fields: 'otp', request_id: issued.request_id }));
      return { code, expires_at: expiresAt.toISOString() };
    });
    await this.persist();
    return result;
  }
}
