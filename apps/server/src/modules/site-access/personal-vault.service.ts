import { BadRequestException, ConflictException, Injectable, NotFoundException, type OnModuleDestroy, type OnModuleInit, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In } from 'typeorm';
import { z } from 'zod';
import { flushSqljs } from '../../db';
import { Account, ApiKey, PersonalVaultAccessLog, PersonalVaultHandoff, PersonalVaultLogin, PersonalVaultLoginHost, PersonalVaultOtpProposal, RuntimeHost, User } from '../../entities';
import { activityEvents } from '../../services/activity.service';
import { decryptStrict, encrypt, isEncrypted } from '../../services/encryption.service';
import { AgentManagerCommandService } from '../agent-manager/agent-manager-command.service';
import { withPersonalAccount, type VaultOwner } from './personal-account-transaction';
import { totpCode, totpInput, type TotpConfig } from './totp';

const cleanText = (max: number) => z.string().trim().max(max).regex(/^[^\u0000-\u001f\u007f]*$/);
const httpsOrigin = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch { return false; }
});
// A browser profile on each Runtime Host (`awb-agent-manager` keeps it under its
// own home) that holds a site's signed-in session between runs. Logins that
// share a name share the profile, so one Google session serves every site that
// signs in with that Google account.
export const vaultProfileName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
export const VAULT_PROVIDERS = ['google', 'apple', 'microsoft', 'kakao', 'naver', 'github', 'other'] as const;
const loginFields = {
  id: z.string().uuid(), username: z.string().max(1024), password: z.string().min(1).max(4096),
  // RFC 6238 setup key for the account's second factor. Agents receive codes, never this.
  totp: totpInput.optional(),
  profile: vaultProfileName.optional(),
};
export const vaultLoginInput = z.discriminatedUnion('kind', [
  z.object({ ...loginFields, kind: z.literal('website'), origin: httpsOrigin }).strict(),
  z.object({ ...loginFields, kind: z.literal('vpn'), name: cleanText(200).min(1), address: cleanText(2048) }).strict(),
  z.object({ ...loginFields, kind: z.literal('app'), name: cleanText(200).min(1), address: cleanText(2048) }).strict(),
  z.object({ ...loginFields, kind: z.literal('directory'), name: cleanText(200).min(1), address: cleanText(2048) }).strict(),
  // A site the owner signs in to with another account ("Sign in with Google").
  // There is no password: the browser profile keeps the provider's and the
  // site's sessions. `providerLogin` names the saved login of the provider
  // account (with its one-time codes), for programs that sign in again
  // themselves when the provider asks.
  z.object({
    id: z.string().uuid(), kind: z.literal('federated'), origin: httpsOrigin, provider: z.enum(VAULT_PROVIDERS),
    account: cleanText(320), profile: vaultProfileName, providerLogin: z.string().uuid().optional(),
  }).strict(),
]);
type Login = z.infer<typeof vaultLoginInput>;

function readLogin(row: PersonalVaultLogin): Login {
  if (!isEncrypted(row.encrypted_data)) throw new Error('Invalid stored login');
  return vaultLoginInput.parse(JSON.parse(decryptStrict(row.encrypted_data)));
}

function metadata(row: PersonalVaultLogin, login: Login, hostIds: string[]) {
  if (login.kind === 'federated') return { ...login, id: row.id, revision: row.revision, hostIds, otp: false };
  const { password, totp, ...fields } = login;
  return { ...fields, id: row.id, revision: row.revision, hostIds, otp: !!totp };
}

const label = (login: Login) => login.kind === 'website' || login.kind === 'federated' ? login.origin : login.name;
const target = (login: Login) => login.kind === 'website' || login.kind === 'federated' ? login.origin : login.address;

// The number of Runtime Hosts one login can be granted to.
export const VAULT_LOGIN_HOST_LIMIT = 50;
// How long one with-logins run may ask for one-time codes of the logins it was issued.
export const VAULT_GRANT_TTL_MS = 15 * 60_000;
export const VAULT_REQUEST_LOGIN_LIMIT = 20;
// What an `edit` record says about the login's host grants.
export const VAULT_EDIT_HOSTS_KEPT = 'hosts_kept';
export const VAULT_EDIT_HOSTS_CLEARED = 'hosts_cleared:not_usable_in_env';
const LOG_PAGE_LIMIT = 200;
// How long a login program may wait for its owner to finish a sign-in.
export const VAULT_HANDOFF_DEFAULT_SECONDS = 600;
export const VAULT_HANDOFF_MAX_SECONDS = 1800;
const VAULT_HANDOFF_PENDING_LIMIT = 20;
// How long the owner has to approve a one-time code key an agent proposed.
export const VAULT_OTP_PROPOSAL_TTL_MS = 10 * 60_000;
// Proposals waiting in one account, and proposals one Runtime Host may make in an hour.
export const VAULT_OTP_PROPOSAL_PENDING_LIMIT = 10;
export const VAULT_OTP_PROPOSAL_HOURLY_LIMIT = 12;
// Letters only, so the confirmation code is never mistaken for a one-time code.
const CONFIRMATION_LETTERS = 'ABCDEFGHJKMNPQRSTVWXYZ';
const OPEN_BROWSER_ACK_MS = 10_000;

// PROFILE_DIR is filled in by the manager on the host; the server never knows the path.
function envNames(id: string, login: Login): Record<string, string> {
  const prefix = 'PERSONAL_VAULT_' + id.replace(/-/g, '').toUpperCase();
  const names: Record<string, string> = login.kind === 'federated'
    ? { account: prefix + '_ACCOUNT' }
    : { username: prefix + '_USERNAME', password: prefix + '_PASSWORD' };
  if (login.profile) names.profile_dir = prefix + '_PROFILE_DIR';
  return names;
}

function issuedFields(login: Login) {
  return [...(login.kind === 'federated' ? ['account'] : ['username', 'password']), ...(login.profile ? ['profile'] : [])].join(',');
}

function usableInEnvironment(login: Login) {
  if (login.kind === 'federated') return !login.account.includes('\0');
  return !login.username.includes('\0') && !login.password.includes('\0');
}

const oneLine = (value: unknown, max: number) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) || null;

/** An https URL without credentials, for the owner's browser window. */
export function vaultBrowserUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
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

type HandoffStatus = 'pending' | 'done' | 'cancelled' | 'expired';
interface HandoffEvent { user_id: string; account_id: string; handoff_id: string; login_id: string; status: HandoffStatus; title?: string; body?: string }

type ProposalStatus = 'pending' | 'approved' | 'declined' | 'cancelled' | 'expired';
interface ProposalEvent { user_id: string; account_id: string; proposal_id: string; login_id: string; status: ProposalStatus; title?: string }
const proposalData = z.object({ totp: totpInput, issuer: z.string(), account: z.string(), code: z.string() }).strict();
type ProposalData = z.infer<typeof proposalData>;
/** What the agent that proposes a key says about it and itself. */
export interface VaultOtpProposalInput { loginId: string; totp: TotpConfig; issuer?: string | null; account?: string | null; sessionId?: string | null; cli?: string | null }

function readProposal(row: PersonalVaultOtpProposal): ProposalData {
  if (!isEncrypted(row.encrypted_data)) throw new Error('Invalid stored proposal');
  return proposalData.parse(JSON.parse(decryptStrict(row.encrypted_data)));
}

function confirmationCode(): string {
  const letters = Array.from({ length: 8 }, () => CONFIRMATION_LETTERS[randomInt(CONFIRMATION_LETTERS.length)]).join('');
  return letters.slice(0, 4) + '-' + letters.slice(4);
}

/** A grant check that failed, by reason; or the issue it found. */
type GrantCheck = { denied: string; issued: PersonalVaultAccessLog | null } | { issued: PersonalVaultAccessLog; row: PersonalVaultLogin; login: Login };

@Injectable()
export class PersonalVaultService implements OnModuleInit, OnModuleDestroy {
  private proposalSweep: NodeJS.Timeout | null = null;

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    // Only the owner's "open sign-in window" needs it; the MCP tool lists logins without it.
    @Optional() private readonly commands?: AgentManagerCommandService,
  ) {}

  // Proposals that ran out while the server was down are discarded soon after start.
  onModuleInit() {
    this.proposalSweep = setTimeout(() => { void this.sweepOtpProposals(); }, 5_000);
    this.proposalSweep.unref();
  }
  onModuleDestroy() { if (this.proposalSweep) clearTimeout(this.proposalSweep); this.proposalSweep = null; }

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
      const login = readLogin(row);
      // A linked sign-in keeps nothing secret here; its fields are in the list.
      if (login.kind === 'federated') return {};
      const { password, totp } = login;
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

  /**
   * Saves a changed login; the owner's edit form and an approved proposal both
   * end here. Editing keeps the hosts the owner allowed: only setHosts changes
   * them. The one exception is a login no process can receive any more; its
   * grants are cleared and the edit record says why. `source` names the Runtime
   * Host whose proposal the owner approved.
   */
  private async applyEdit(em: EntityManager, owner: VaultOwner, row: PersonalVaultLogin, before: Login, next: Login,
    source: Partial<LogRow> = {}, events: ProposalEvent[] = []) {
    if (JSON.stringify(next) === JSON.stringify(before)) return { changed: false, cleared: false };
    const hosts = await em.countBy(PersonalVaultLoginHost, { login_id: row.id });
    const cleared = hosts > 0 && !usableInEnvironment(next);
    if (cleared) {
      await em.delete(PersonalVaultLoginHost, { login_id: row.id });
      events.push(...await this.closeProposals(em, { login_id: row.id }, 'owner', 'not_granted'));
    }
    await em.update(PersonalVaultLogin, row.id, {
      encrypted_data: encrypt(JSON.stringify(next)), revision: randomUUID(), agent_host_id: null,
    });
    await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'edit', {
      ...source, fields: changedFields(before, next),
      detail: cleared ? VAULT_EDIT_HOSTS_CLEARED : hosts ? VAULT_EDIT_HOSTS_KEPT : null,
    }));
    return { changed: true, cleared };
  }

  async update(owner: VaultOwner, id: string, revision: string, login: Login) {
    const events: ProposalEvent[] = [];
    const result = await withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      const { cleared } = await this.applyEdit(em, owner, row, readLogin(row), { ...login, id: row.source_id }, {}, events);
      return cleared ? { saved: true, hostsCleared: 'not_usable_in_env' as const } : { saved: true };
    });
    this.emitProposals(events);
    return result;
  }

  // Replaces the whole set of Runtime Hosts whose agents may request this login.
  // An empty set means owner only.
  async setHosts(owner: VaultOwner, id: string, revision: string, hostIds: readonly string[]) {
    const wanted = [...new Set(hostIds)];
    if (wanted.length > VAULT_LOGIN_HOST_LIMIT) throw new BadRequestException('vault_host_limit');
    const events: ProposalEvent[] = [];
    const result = await withPersonalAccount(this.ds, owner, async em => {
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
      // A host that lost the login can no longer have a key approved for it.
      events.push(...await this.closeProposals(em, { login_id: row.id }, 'owner', 'not_granted', wanted));
      return { saved: true };
    });
    this.emitProposals(events);
    return result;
  }

  async remove(owner: VaultOwner, id: string, revision: string) {
    const events: ProposalEvent[] = [];
    const result = await withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      events.push(...await this.closeProposals(em, { login_id: row.id }, 'owner', 'login_removed'));
      await em.delete(PersonalVaultLoginHost, { login_id: row.id });
      await em.delete(PersonalVaultLogin, row.id);
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'remove'));
      return { removed: true };
    });
    this.emitProposals(events);
    return result;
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
    const granted = new Set(rows.map(row => row.id));
    return rows.map(row => {
      const login = readLogin(row);
      const totp = login.kind !== 'federated' && !!login.totp;
      // A linked sign-in's provider login rides along when this host may use it too,
      // so a program can sign in to the provider again by itself.
      const provider = login.kind === 'federated' && login.providerLogin && granted.has(login.providerLogin) ? login.providerLogin : null;
      return { id: row.id, kind: login.kind, name: label(login), target: target(login), env: envNames(row.id, login), otp: totp,
        ...(login.kind === 'federated' ? { provider: login.provider, provider_login: provider } : {}),
        ...(login.profile ? { profile: login.profile, handoff_command: `awb-agent-manager vault-handoff --login ${row.id} --message <what the owner should do>` } : {}),
        run: `awb-agent-manager with-logins --login ${row.id}${provider ? ` --login ${provider}` : ''} -- <command>`,
        ...(totp ? { otp_command: `awb-agent-manager vault-otp --login ${row.id}` } : {}),
        // The agent never saves a key itself: this hands one to the owner to approve.
        ...(login.kind !== 'federated' ? { otp_propose_command: `awb-agent-manager vault-propose-otp --login ${row.id} --qr <image file>` } : {}) };
    });
  }

  private async persist() {
    if (this.ds.options.type === 'sqljs' && !await flushSqljs(this.ds, true)) {
      throw new ServiceUnavailableException('site_state_not_persisted');
    }
  }

  private agentLog(caller: VaultCaller, context: VaultRequestContext, login_id: string, action: string, extra: Partial<LogRow> = {}): LogRow {
    return {
      account_id: caller.accountId, login_id, actor: 'agent', action, host_id: caller.hostId, key_id: caller.keyId,
      session_id: oneLine(context.sessionId, 200), cli: oneLine(context.cli, 64), command: oneLine(context.command, 300), ...extra,
    };
  }

  /**
   * One login program asks for the logins it needs. Each granted login is
   * recorded before any value leaves; if one is not granted, nothing is issued
   * and the refusal is recorded. The returned token lets that same program ask
   * for one-time codes, and for its owner's help, until it expires.
   */
  async issue(caller: VaultCaller, loginIds: readonly string[], context: VaultRequestContext) {
    const ids = [...new Set(loginIds)];
    const requestId = randomUUID();
    const reason = oneLine(context.reason, 300);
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
        const names = envNames(id, login);
        if (login.kind === 'federated') env[names.account] = login.account;
        else {
          env[names.username] = login.username;
          env[names.password] = login.password;
        }
      }
      await em.insert(PersonalVaultAccessLog, logins.map(({ id, login }) => this.agentLog(caller, context, id, 'issue', {
        fields: issuedFields(login), detail: reason, request_id: requestId, token_hash: sha256(token), token_expires_at: expiresAt,
      })));
      return {
        env, token, expires_at: expiresAt.toISOString(), request_id: requestId,
        logins: logins.map(({ id, login }) => ({
          id, kind: login.kind, env: envNames(id, login), otp: login.kind !== 'federated' && !!login.totp,
          ...(login.profile ? { profile: login.profile } : {}),
          ...(login.kind === 'website' || login.kind === 'federated' ? { origin: login.origin } : {}),
        })),
      };
    });
    await this.persist();
    return result;
  }

  /**
   * The program holding `token` was issued `loginId` on this host with this key,
   * the token has not expired, and the login is still granted. Each failure is
   * named so the caller records it.
   */
  private async checkGrant(em: EntityManager, caller: VaultCaller, token: string, loginId: string): Promise<GrantCheck> {
    const issued = await em.findOne(PersonalVaultAccessLog, { where: {
      token_hash: sha256(token), login_id: loginId, action: 'issue',
      account_id: caller.accountId, host_id: caller.hostId, key_id: caller.keyId,
    } });
    if (!issued) return { denied: 'grant_invalid', issued: null };
    if (!issued.token_expires_at || issued.token_expires_at.getTime() <= Date.now()) return { denied: 'grant_expired', issued };
    const [row] = await this.grantedQuery(em, caller, [loginId]);
    if (!row) return { denied: 'not_granted', issued };
    return { issued, row, login: readLogin(row) };
  }

  private issuedContext(issued: PersonalVaultAccessLog | null): VaultRequestContext {
    return { sessionId: issued?.session_id, cli: issued?.cli, command: issued?.command };
  }

  /** A one-time code for a login issued to the program holding `token`. */
  async otp(caller: VaultCaller, token: string, loginId: string) {
    const result = await this.ds.transaction(async em => {
      const check = await this.checkGrant(em, caller, token, loginId);
      const context = this.issuedContext(check.issued);
      const refuse = async (detail: string) => {
        await em.insert(PersonalVaultAccessLog, this.agentLog(caller, context, loginId, 'denied',
          { fields: 'otp', detail, request_id: check.issued?.request_id ?? null }));
        return { denied: detail };
      };
      if ('denied' in check) return refuse(check.denied);
      if (check.login.kind === 'federated' || !check.login.totp) return refuse('no_otp');
      const { code, expiresAt } = totpCode(check.login.totp);
      await em.insert(PersonalVaultAccessLog, this.agentLog(caller, context, loginId, 'otp',
        { fields: 'otp', request_id: check.issued.request_id }));
      return { code, expires_at: expiresAt.toISOString() };
    });
    await this.persist();
    return result;
  }

  // ───────── Sign-in help (handoff) ─────────

  private emitHandoffs(events: HandoffEvent[]) {
    const timestamp = new Date().toISOString();
    for (const event of events) activityEvents.emit('vault_handoff', { ...event, timestamp });
  }

  private handoffEvent(row: PersonalVaultHandoff, status: HandoffStatus): HandoffEvent {
    return { user_id: row.user_id, account_id: row.account_id, handoff_id: row.id, login_id: row.login_id, status };
  }

  /** Closes pending requests whose time ran out; returns their events. */
  private async expireHandoffs(em: EntityManager, where: Partial<Pick<PersonalVaultHandoff, 'id' | 'account_id' | 'user_id'>>) {
    const now = new Date();
    const stale = (await em.find(PersonalVaultHandoff, { where: { ...where, status: 'pending' } }))
      .filter(row => row.expires_at.getTime() <= now.getTime());
    if (!stale.length) return [];
    await em.update(PersonalVaultHandoff, { id: In(stale.map(row => row.id)), status: 'pending' }, { status: 'expired', resolved_at: now });
    await em.insert(PersonalVaultAccessLog, stale.map(row => ({
      account_id: row.account_id, user_id: row.user_id, login_id: row.login_id, actor: 'system', action: 'handoff_expired',
      host_id: row.host_id, key_id: row.key_id, session_id: row.session_id, cli: row.cli, command: row.command, request_id: row.request_id,
    })));
    return stale.map(row => this.handoffEvent({ ...row, status: 'expired' }, 'expired'));
  }

  /**
   * The program holding `token` asks its owner to finish a sign-in by hand. The
   * owner is notified; the program polls `handoffStatus` until the owner marks
   * it done or cancels, or it expires. A newer request for the same login from
   * the same program replaces an older pending one.
   */
  async requestHandoff(caller: VaultCaller, input: { token: string; loginId: string; url?: string | null; message?: string | null; timeoutSeconds?: number }) {
    const seconds = Math.min(VAULT_HANDOFF_MAX_SECONDS, Math.max(60, Math.floor(input.timeoutSeconds ?? VAULT_HANDOFF_DEFAULT_SECONDS)));
    const message = oneLine(input.message, 300);
    const events: HandoffEvent[] = [];
    const result = await this.ds.transaction(async em => {
      const check = await this.checkGrant(em, caller, input.token, input.loginId);
      const context = this.issuedContext(check.issued);
      const refuse = async (detail: string) => {
        await em.insert(PersonalVaultAccessLog, this.agentLog(caller, context, input.loginId, 'denied',
          { fields: 'handoff', detail, request_id: check.issued?.request_id ?? null }));
        return { denied: detail };
      };
      if ('denied' in check) return refuse(check.denied);
      events.push(...await this.expireHandoffs(em, { account_id: caller.accountId }));
      const replaced = await em.find(PersonalVaultHandoff, { where: {
        account_id: caller.accountId, login_id: input.loginId, host_id: caller.hostId, key_id: caller.keyId, status: 'pending',
      } });
      if (replaced.length) {
        await em.update(PersonalVaultHandoff, { id: In(replaced.map(row => row.id)) }, { status: 'cancelled', resolved_at: new Date() });
        await em.insert(PersonalVaultAccessLog, replaced.map(row => this.agentLog(caller, context, row.login_id, 'handoff_cancelled',
          { request_id: row.request_id, detail: 'replaced' })));
        events.push(...replaced.map(row => this.handoffEvent(row, 'cancelled')));
      }
      if (await em.countBy(PersonalVaultHandoff, { account_id: caller.accountId, status: 'pending' }) >= VAULT_HANDOFF_PENDING_LIMIT) {
        return refuse('too_many_pending');
      }
      const url = input.url ? vaultBrowserUrl(input.url) : (check.login.kind === 'website' || check.login.kind === 'federated' ? check.login.origin : null);
      const row = await em.save(PersonalVaultHandoff, em.create(PersonalVaultHandoff, {
        account_id: caller.accountId, user_id: check.row.user_id, login_id: input.loginId, host_id: caller.hostId, key_id: caller.keyId,
        request_id: check.issued.request_id, session_id: check.issued.session_id, cli: check.issued.cli, command: check.issued.command,
        url, message, status: 'pending', expires_at: new Date(Date.now() + seconds * 1000), resolved_at: null,
      }));
      await em.insert(PersonalVaultAccessLog, this.agentLog(caller, context, input.loginId, 'handoff',
        { request_id: check.issued.request_id, detail: message }));
      const host = await em.findOne(RuntimeHost, { where: { id: caller.hostId }, select: ['id', 'name'] });
      events.push({ ...this.handoffEvent(row, 'pending'),
        title: `${host?.name ?? 'Runtime Host'}: ${label(check.login)}`, body: message ?? '' });
      return { id: row.id, status: row.status, url: row.url, expires_at: row.expires_at.toISOString() };
    });
    await this.persist();
    this.emitHandoffs(events);
    return result;
  }

  private async callerHandoff(em: EntityManager, caller: VaultCaller, id: string) {
    const row = await em.findOne(PersonalVaultHandoff, { where: { id, account_id: caller.accountId, host_id: caller.hostId, key_id: caller.keyId } });
    if (!row) throw new NotFoundException('vault_handoff_missing');
    return row;
  }

  async handoffStatus(caller: VaultCaller, id: string) {
    const events: HandoffEvent[] = [];
    const result = await this.ds.transaction(async em => {
      await this.callerHandoff(em, caller, id);
      events.push(...await this.expireHandoffs(em, { id }));
      const row = await this.callerHandoff(em, caller, id);
      return { id: row.id, status: row.status, expires_at: row.expires_at.toISOString(), resolved_at: row.resolved_at?.toISOString() ?? null };
    });
    if (events.length) { await this.persist(); this.emitHandoffs(events); }
    return result;
  }

  /** The program stopped waiting (it gave up or was interrupted). */
  async abandonHandoff(caller: VaultCaller, id: string) {
    const events: HandoffEvent[] = [];
    const result = await this.ds.transaction(async em => {
      const row = await this.callerHandoff(em, caller, id);
      if (row.status === 'pending') {
        await em.update(PersonalVaultHandoff, { id: row.id, status: 'pending' }, { status: 'cancelled', resolved_at: new Date() });
        await em.insert(PersonalVaultAccessLog, this.agentLog(caller, { sessionId: row.session_id, cli: row.cli, command: row.command }, row.login_id, 'handoff_cancelled',
          { request_id: row.request_id, detail: 'agent' }));
        events.push(this.handoffEvent(row, 'cancelled'));
        return { id: row.id, status: 'cancelled' };
      }
      return { id: row.id, status: row.status };
    });
    await this.persist();
    this.emitHandoffs(events);
    return result;
  }

  /** The owner's open requests, oldest first. */
  async pendingHandoffs(owner: VaultOwner) {
    const events: HandoffEvent[] = [];
    const result = await withPersonalAccount(this.ds, owner, async em => {
      events.push(...await this.expireHandoffs(em, ownerWhere(owner)));
      const rows = await em.find(PersonalVaultHandoff, { where: { ...ownerWhere(owner), status: 'pending' }, order: { created_at: 'ASC' } });
      const hostIds = [...new Set(rows.map(row => row.host_id))];
      const hosts = hostIds.length ? await em.find(RuntimeHost, { where: { id: In(hostIds), account_id: owner.accountId }, select: ['id', 'name'] }) : [];
      const keyIds = [...new Set(rows.map(row => row.key_id))];
      const keys = keyIds.length ? await em.find(ApiKey, { where: { id: In(keyIds), account_id: owner.accountId }, select: ['id', 'name'] }) : [];
      const hostName = new Map(hosts.map(host => [host.id, host.name]));
      const keyLabel = new Map(keys.map(key => [key.id, runtimeLabel(key.name)]));
      return { handoffs: rows.map(row => ({
        id: row.id, login_id: row.login_id, host: { id: row.host_id, name: hostName.get(row.host_id) ?? null },
        agent: keyLabel.get(row.key_id) ?? null, session_id: row.session_id, cli: row.cli, command: row.command,
        url: row.url, message: row.message, created_at: row.created_at, expires_at: row.expires_at,
      })) };
    }, false);
    // The list is a read; an expiry it found is still written and announced.
    if (events.length) { await this.persist(); this.emitHandoffs(events); }
    return result;
  }

  /** The owner finished the sign-in, or declined. */
  async resolveHandoff(owner: VaultOwner, id: string, outcome: 'done' | 'cancelled') {
    const events: HandoffEvent[] = [];
    const result = await withPersonalAccount(this.ds, owner, async em => {
      events.push(...await this.expireHandoffs(em, { ...ownerWhere(owner), id }));
      const row = await em.findOne(PersonalVaultHandoff, { where: { ...ownerWhere(owner), id } });
      if (!row) throw new NotFoundException('vault_handoff_missing');
      // Already over (the program stopped, it expired, another tab answered): report it.
      // Site-access errors reach the browser without detail, so this is not one.
      if (row.status !== 'pending') return { id: row.id, status: row.status, changed: false };
      await em.update(PersonalVaultHandoff, { id: row.id, status: 'pending' }, { status: outcome, resolved_at: new Date() });
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.login_id, outcome === 'done' ? 'handoff_done' : 'handoff_cancelled',
        { host_id: row.host_id, request_id: row.request_id }));
      events.push(this.handoffEvent(row, outcome));
      return { id: row.id, status: outcome, changed: true };
    });
    this.emitHandoffs(events);
    return result;
  }

  /**
   * The owner opens the login's browser profile on one of their Runtime Hosts to
   * sign in by hand (the first time, or after the provider signed it out). The
   * manager there shows the window; nothing is typed for the owner.
   */
  async openBrowser(owner: VaultOwner, id: string, revision: string, hostId: string) {
    const commands = this.commands;
    if (!commands) throw new ServiceUnavailableException('vault_host_commands_unavailable');
    const prepared = await withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      const login = readLogin(row);
      if (!login.profile) throw new BadRequestException('vault_login_has_no_profile');
      const host = await em.findOne(RuntimeHost, { where: { id: hostId, account_id: owner.accountId, is_active: 1 }, select: ['id', 'name'] });
      if (!host) throw new NotFoundException('vault_host_missing');
      const instance = commands.resolveLiveManagerInstance(host.id);
      if (!instance || instance.account_id !== owner.accountId) return null;
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'open_browser', { host_id: host.id, detail: login.profile }));
      const url = login.kind === 'website' || login.kind === 'federated' ? login.origin : vaultBrowserUrl(login.address);
      return { instance, profile: login.profile, url };
    });
    // No manager is connected for that host; nothing was sent or recorded.
    if (!prepared) return { status: 'offline' };
    const { command_id } = await commands.issue(prepared.instance, 'open_browser_profile',
      { account_id: owner.accountId, login_id: id, profile: prepared.profile, url: prepared.url }, owner.userId);
    const outcome = await commands.waitForOutcome(command_id, OPEN_BROWSER_ACK_MS);
    if (!outcome) return { status: 'sent', command_id };
    return { status: outcome.status === 'ok' ? 'opened' : 'failed', detail: outcome.detail, command_id };
  }

  // ───────── One-time code key proposals ─────────
  // An agent cannot edit a login. It can hand the owner a key to approve: the
  // proposal waits, encrypted, and nothing about the login changes until the
  // owner approves it on the password manager screen (there is no agent or MCP
  // route for that). Approved once, declined, withdrawn or expired, its key is
  // discarded.

  private emitProposals(events: ProposalEvent[]) {
    const timestamp = new Date().toISOString();
    for (const event of events) activityEvents.emit('vault_otp_proposal', { ...event, timestamp });
  }

  private proposalEvent(row: PersonalVaultOtpProposal, status: ProposalStatus): ProposalEvent {
    return { user_id: row.user_id, account_id: row.account_id, proposal_id: row.id, login_id: row.login_id, status };
  }

  private proposalContext(row: PersonalVaultOtpProposal): Partial<LogRow> {
    return { host_id: row.host_id, key_id: row.key_id, session_id: row.session_id, cli: row.cli, request_id: row.id };
  }

  /** Ends pending proposals and discards their keys. `keepHosts` spares the hosts that still have the login. */
  private async closeProposals(em: EntityManager, where: Partial<Pick<PersonalVaultOtpProposal, 'id' | 'account_id' | 'user_id' | 'login_id' | 'host_id' | 'key_id'>>,
    actor: 'owner' | 'agent' | 'system', detail: string | null, keepHosts?: readonly string[]) {
    const now = new Date();
    // The sweep, the owner's screen and the agent's poll can all find the same proposal at once.
    // The row lock makes the later ones wait and then skip it, so it is ended, logged and announced once.
    const rows = (await em.find(PersonalVaultOtpProposal, {
      where: { ...where, status: 'pending' }, order: { id: 'ASC' },
      ...(this.ds.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    }))
      .filter(row => !keepHosts?.includes(row.host_id))
      .filter(row => actor !== 'system' || row.expires_at.getTime() <= now.getTime());
    if (!rows.length) return [];
    const status: ProposalStatus = actor === 'system' ? 'expired' : 'cancelled';
    await em.update(PersonalVaultOtpProposal, { id: In(rows.map(row => row.id)), status: 'pending' }, { status, resolved_at: now, encrypted_data: '' });
    await em.insert(PersonalVaultAccessLog, rows.map(row => ({
      account_id: row.account_id, user_id: actor === 'agent' ? null : row.user_id, login_id: row.login_id, actor,
      action: actor === 'system' ? 'otp_proposal_expired' : 'otp_proposal_cancelled', fields: 'otp', detail, ...this.proposalContext(row),
    })));
    return rows.map(row => this.proposalEvent(row, status));
  }

  /** Closes pending proposals whose time ran out; returns their events. */
  private expireProposals(em: EntityManager, where: Partial<Pick<PersonalVaultOtpProposal, 'id' | 'account_id' | 'user_id'>>) {
    return this.closeProposals(em, where, 'system', null);
  }

  /** Discards expired proposals now, and comes back when the next one runs out. */
  async sweepOtpProposals() {
    if (this.proposalSweep) clearTimeout(this.proposalSweep);
    this.proposalSweep = null;
    try {
      const events: ProposalEvent[] = [];
      const next = await this.ds.transaction(async em => {
        events.push(...await this.expireProposals(em, {}));
        const [soonest] = await em.find(PersonalVaultOtpProposal, { where: { status: 'pending' }, order: { expires_at: 'ASC' }, take: 1 });
        return soonest?.expires_at ?? null;
      });
      if (events.length) { await this.persist(); this.emitProposals(events); }
      if (next) {
        this.proposalSweep = setTimeout(() => { void this.sweepOtpProposals(); }, Math.max(1000, next.getTime() - Date.now() + 1000));
        this.proposalSweep.unref();
      }
    } catch { /* the database is closing or not ready; the next vault read expires them */ }
  }

  /**
   * An agent on a Runtime Host that may use `loginId` proposes a one-time code
   * key for it. The key is stored encrypted and never returned. The answer is
   * what the agent tells the owner: the request and a confirmation code that
   * the owner's screen shows too. A newer proposal from the same host for the
   * same login replaces the one still waiting.
   */
  async proposeOtp(caller: VaultCaller, input: VaultOtpProposalInput) {
    const context: VaultRequestContext = { sessionId: input.sessionId, cli: input.cli };
    const events: ProposalEvent[] = [];
    const result = await this.ds.transaction(async em => {
      events.push(...await this.expireProposals(em, { account_id: caller.accountId }));
      const refuse = async (detail: string) => {
        await em.insert(PersonalVaultAccessLog, this.agentLog(caller, context, input.loginId, 'denied', { fields: 'otp_proposal', detail }));
        return { denied: detail };
      };
      const [row] = await this.grantedQuery(em, caller, [input.loginId]);
      if (!row) return refuse('not_granted');
      const login = readLogin(row);
      // A linked sign-in keeps no password or one-time codes of its own.
      if (login.kind === 'federated') return refuse('no_otp_field');
      const recent = await em.find(PersonalVaultAccessLog, {
        where: { account_id: caller.accountId, host_id: caller.hostId, action: 'otp_proposal' },
        order: { created_at: 'DESC' }, take: VAULT_OTP_PROPOSAL_HOURLY_LIMIT, select: ['id', 'created_at'],
      });
      if (recent.length >= VAULT_OTP_PROPOSAL_HOURLY_LIMIT && recent[recent.length - 1].created_at.getTime() > Date.now() - 3_600_000) {
        return refuse('too_many_requests');
      }
      events.push(...await this.closeProposals(em, { account_id: caller.accountId, login_id: input.loginId, host_id: caller.hostId }, 'agent', 'replaced'));
      if (await em.countBy(PersonalVaultOtpProposal, { account_id: caller.accountId, status: 'pending' }) >= VAULT_OTP_PROPOSAL_PENDING_LIMIT) {
        return refuse('too_many_pending');
      }
      const data: ProposalData = { totp: input.totp, issuer: oneLine(input.issuer, 200) ?? '', account: oneLine(input.account, 320) ?? '', code: confirmationCode() };
      const proposal = await em.save(PersonalVaultOtpProposal, em.create(PersonalVaultOtpProposal, {
        account_id: caller.accountId, user_id: row.user_id, login_id: row.id, host_id: caller.hostId, key_id: caller.keyId,
        session_id: oneLine(input.sessionId, 200), cli: oneLine(input.cli, 64), encrypted_data: encrypt(JSON.stringify(data)),
        status: 'pending', expires_at: new Date(Date.now() + VAULT_OTP_PROPOSAL_TTL_MS), resolved_at: null,
      }));
      await em.insert(PersonalVaultAccessLog, this.agentLog(caller, context, row.id, 'otp_proposal', { fields: 'otp', request_id: proposal.id }));
      const host = await em.findOne(RuntimeHost, { where: { id: caller.hostId }, select: ['id', 'name'] });
      events.push({ ...this.proposalEvent(proposal, 'pending'), title: `${host?.name ?? 'Runtime Host'}: ${label(login)}` });
      return {
        id: proposal.id, status: proposal.status, confirmation_code: data.code, expires_at: proposal.expires_at.toISOString(),
        login: row.id, issuer: data.issuer, account: data.account,
        algorithm: data.totp.algorithm, digits: data.totp.digits, period: data.totp.period, replaces_existing: !!login.totp,
      };
    });
    await this.persist();
    this.emitProposals(events);
    if (!('denied' in result)) void this.sweepOtpProposals();
    return result;
  }

  private async callerProposal(em: EntityManager, caller: VaultCaller, id: string) {
    const row = await em.findOne(PersonalVaultOtpProposal, { where: { id, account_id: caller.accountId, host_id: caller.hostId, key_id: caller.keyId } });
    if (!row) throw new NotFoundException('vault_otp_proposal_missing');
    return row;
  }

  /** What became of a proposal this host key made. */
  async otpProposalStatus(caller: VaultCaller, id: string) {
    const events: ProposalEvent[] = [];
    const result = await this.ds.transaction(async em => {
      await this.callerProposal(em, caller, id);
      events.push(...await this.expireProposals(em, { id }));
      const row = await this.callerProposal(em, caller, id);
      return { id: row.id, status: row.status, expires_at: row.expires_at.toISOString(), resolved_at: row.resolved_at?.toISOString() ?? null };
    });
    if (events.length) { await this.persist(); this.emitProposals(events); }
    return result;
  }

  /** The agent takes its proposal back. */
  async withdrawOtpProposal(caller: VaultCaller, id: string) {
    const events: ProposalEvent[] = [];
    const result = await this.ds.transaction(async em => {
      const row = await this.callerProposal(em, caller, id);
      events.push(...await this.closeProposals(em, { id: row.id, account_id: caller.accountId, host_id: caller.hostId, key_id: caller.keyId }, 'agent', 'agent'));
      return { id: row.id, status: events.length ? 'cancelled' : row.status };
    });
    await this.persist();
    this.emitProposals(events);
    return result;
  }

  /**
   * The owner's waiting proposals, oldest first, each with the confirmation code
   * its agent printed and the code its key produces now, to compare with the
   * owner's own authenticator. The key itself is not sent.
   */
  async pendingOtpProposals(owner: VaultOwner) {
    const events: ProposalEvent[] = [];
    const result = await withPersonalAccount(this.ds, owner, async em => {
      events.push(...await this.expireProposals(em, ownerWhere(owner)));
      const rows = await em.find(PersonalVaultOtpProposal, { where: { ...ownerWhere(owner), status: 'pending' }, order: { created_at: 'ASC' } });
      // `now` lets the screen count a code's remaining seconds on the server's clock.
      if (!rows.length) return { proposals: [], now: new Date() };
      const hosts = await em.find(RuntimeHost, { where: { id: In([...new Set(rows.map(row => row.host_id))]), account_id: owner.accountId }, select: ['id', 'name'] });
      const keys = await em.find(ApiKey, { where: { id: In([...new Set(rows.map(row => row.key_id))]), account_id: owner.accountId }, select: ['id', 'name'] });
      const logins = await em.find(PersonalVaultLogin, { where: { ...ownerWhere(owner), id: In([...new Set(rows.map(row => row.login_id))]) } });
      const hostName = new Map(hosts.map(host => [host.id, host.name]));
      const keyLabel = new Map(keys.map(key => [key.id, runtimeLabel(key.name)]));
      const hasOtp = new Map(logins.map(row => { const login = readLogin(row); return [row.id, login.kind !== 'federated' && !!login.totp] as const; }));
      return { proposals: rows.flatMap(row => {
        // One unreadable row (a changed encryption key) must not hide the others; it expires on its own.
        let data: ProposalData;
        try { data = readProposal(row); } catch { return []; }
        const current = totpCode(data.totp);
        return [{
          id: row.id, login_id: row.login_id, host: { id: row.host_id, name: hostName.get(row.host_id) ?? null },
          agent: keyLabel.get(row.key_id) ?? null, session_id: row.session_id, cli: row.cli,
          issuer: data.issuer, account: data.account, algorithm: data.totp.algorithm, digits: data.totp.digits, period: data.totp.period,
          confirmation_code: data.code, current_code: current.code, current_code_expires_at: current.expiresAt,
          replaces_existing: hasOtp.get(row.login_id) ?? false, created_at: row.created_at, expires_at: row.expires_at,
        }];
      }), now: new Date() };
    }, false);
    // The list is a read; an expiry it found is still written and announced.
    if (events.length) { await this.persist(); this.emitProposals(events); }
    return result;
  }

  /**
   * The owner approves a proposal, which saves its key on the login through the
   * same path as the owner's own edit, or declines it. Either way it is used up.
   */
  async resolveOtpProposal(owner: VaultOwner, id: string, outcome: 'approved' | 'declined') {
    const events: ProposalEvent[] = [];
    const result = await withPersonalAccount(this.ds, owner, async em => {
      events.push(...await this.expireProposals(em, { ...ownerWhere(owner), id }));
      const row = await em.findOne(PersonalVaultOtpProposal, { where: { ...ownerWhere(owner), id },
        ...(this.ds.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
      if (!row) throw new NotFoundException('vault_otp_proposal_missing');
      // Already over (approved in another tab, withdrawn, expired): report it.
      // Site-access errors reach the browser without detail, so this is not one.
      if (row.status !== 'pending') return { id: row.id, status: row.status, changed: false };
      const close = (status: ProposalStatus) =>
        em.update(PersonalVaultOtpProposal, { id: row.id, status: 'pending' }, { status, resolved_at: new Date(), encrypted_data: '' });
      if (outcome === 'declined') {
        await close('declined');
        await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.login_id, 'otp_proposal_declined', { fields: 'otp', ...this.proposalContext(row) }));
        events.push(this.proposalEvent(row, 'declined'));
        return { id: row.id, status: 'declined', changed: true };
      }
      // The proposing host must still have the login when the owner approves.
      const login = await em.findOneBy(PersonalVaultLogin, { ...ownerWhere(owner), id: row.login_id });
      const before = login ? readLogin(login) : null;
      const granted = !!login && await em.countBy(PersonalVaultLoginHost, { login_id: login.id, account_id: owner.accountId, host_id: row.host_id }) > 0
        && await em.countBy(RuntimeHost, { id: row.host_id, account_id: owner.accountId, is_active: 1 }) > 0;
      if (!login || !before || before.kind === 'federated' || !granted) {
        events.push(...await this.closeProposals(em, { id: row.id }, 'owner', login ? 'not_granted' : 'login_removed'));
        return { id: row.id, status: 'cancelled', changed: false };
      }
      const { totp } = readProposal(row);
      await close('approved');
      const source = this.proposalContext(row);
      const { changed } = await this.applyEdit(em, owner, login, before, { ...before, totp }, source, events);
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, login.id, 'otp_proposal_approved', { fields: 'otp', ...source, detail: changed ? null : 'unchanged' }));
      events.push(this.proposalEvent(row, 'approved'));
      return { id: row.id, status: 'approved', changed: true };
    });
    this.emitProposals(events);
    return result;
  }
}
