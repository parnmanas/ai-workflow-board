import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError, TemporarilyUnavailableError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest } from '@modelcontextprotocol/sdk/shared/auth.js';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { Between, In, LessThanOrEqual, MoreThan, Not, Repository, type FindOptionsWhere } from 'typeorm';
import { Account } from '../../entities/Account';
import { User } from '../../entities/User';
import { hasPermission, PERMISSIONS } from '../../common/types/permissions';
import { McpOAuthGrant } from '../../entities/McpOAuthGrant';
import { McpOAuthActivity, type McpOAuthOutcome, type McpOAuthRequestedScope } from '../../entities/McpOAuthActivity';
import { AccountAccessService } from '../../services/account-access.service';
import { keyedDigest } from '../../services/encryption.service';
import { flushSqljs } from '../../db';
import { isValidCodeChallenge } from '../auth/oauth-flow';
import { mcpClients, oauthBase } from './mcp-oauth-clients';

const minute = 60000;
const accessMs = 60 * minute;
const refreshIdleMs = 30 * 24 * 60 * minute;
const recentFailureMs = 24 * 60 * minute;
const failureListLimit = 10;
const activityRetentionMs = 7 * recentFailureMs;
const diagnosticsLimit = 25;
const accountScopes = ['awb.read', 'awb.manage', 'awb.keys'];
export const oauthScopes = [...accountScopes, 'offline_access'];
function accountScope(scopes: string[]): string {
  const requested = accountScopes.filter(scope => scopes.includes(scope));
  if (!requested.length || (requested.includes('awb.keys') && !requested.includes('awb.manage')) || scopes.some(scope => !oauthScopes.includes(scope))) {
    throw new InvalidScopeError('Request awb.read or awb.manage. Request awb.keys together with awb.manage.');
  }
  return requested.join(' ');
}
const digest = (v: string) => createHash('sha256').update(v).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const invalid = () => new InvalidGrantError('This authorization has expired or is no longer valid.');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

interface Flow {
  clientId: string; name: string; params: AuthorizationParams; resource: string; scope: string; offline: boolean;
  binding: string; expires: number; userId?: string; email?: string;
}
interface Code { flow: Flow; userId: string; accountId: string; expires: number }

function refreshScope(scopes?: string[]): McpOAuthRequestedScope {
  if (!scopes) return 'omitted';
  return scopes.includes('offline_access') ? 'with_offline_access' : 'without_offline_access';
}

function refreshStatus(version: number) {
  return version === 0 ? 'access_only' : version === 1 ? 'issued' : 'rotated';
}

@Injectable()
export class McpOAuthService implements OAuthServerProvider, OnModuleInit, OnModuleDestroy {
  readonly clientsStore = mcpClients;
  private readonly flows = new Map<string, Flow>();
  private readonly codes = new Map<string, Code>();
  private readonly logger = new Logger(McpOAuthService.name);
  private cleanupTimer?: NodeJS.Timeout;
  private pendingCheckpoint?: symbol;

  constructor(@InjectRepository(McpOAuthGrant) private readonly grants: Repository<McpOAuthGrant>,
    @InjectRepository(Account) private readonly accounts: Repository<Account>, private readonly access: AccountAccessService) {}

  private get activity() { return this.grants.manager.getRepository(McpOAuthActivity); }

  async onModuleInit() {
    await this.pruneActivity();
    this.cleanupTimer = setInterval(() => void this.pruneActivity(), 60 * minute).unref();
  }

  onModuleDestroy() {
    clearInterval(this.cleanupTimer);
  }

  private async pruneActivity() {
    try {
      const deleted = await this.activity.delete({ at: LessThanOrEqual(new Date(Date.now() - activityRetentionMs)) });
      if (deleted.affected) await flushSqljs(this.grants.manager.connection);
    } catch {
      this.logger.warn('Unable to prune MCP OAuth connection history.');
    }
  }

  private async record(row: McpOAuthGrant, outcome: McpOAuthOutcome, requestedScope: McpOAuthRequestedScope | null = null) {
    try {
      await this.activity.insert({ grant_id: row.id, user_id: row.user_id, account_id: row.account_id,
        client_name: row.client_name, outcome, requested_scope: requestedScope, at: new Date(Date.now()) });
    } catch {
      this.logger.warn('Unable to record MCP OAuth connection activity.');
    }
  }

  private prune() {
    for (const [id, f] of this.flows) if (f.expires <= Date.now()) this.flows.delete(id);
    for (const [id, c] of this.codes) if (c.expires <= Date.now()) this.codes.delete(id);
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response) {
    const base = oauthBase();
    if (!base || !isValidCodeChallenge(params.codeChallenge)) throw invalid();
    const resource = base + '/mcp';
    if (params.resource && params.resource.href !== resource) throw new InvalidTargetError('Use the AWB MCP endpoint as the resource.');
    const scopes = params.scopes?.length ? params.scopes : oauthScopes;
    const scope = accountScope(scopes);
    this.prune();
    if (this.flows.size + this.codes.size >= 2048) throw new TemporarilyUnavailableError('Try connecting again later.');
    const id = secret(), binding = secret();
    // Renewal is the owner's choice on the consent screen, whether or not the app asked for
    // offline_access. Apps build the request from a stored tool catalog, and one that left the
    // scope out would otherwise have to be reconnected every hour.
    this.flows.set(id, { clientId: client.client_id, name: client.client_name!, params, resource, scope, offline: true,
      binding, expires: Date.now() + 10 * minute });
    res.cookie('awb_mcp_' + id, binding, { httpOnly: true, secure: base.startsWith('https:'), sameSite: 'lax',
      path: new URL(base + '/api/').pathname, maxAge: 10 * minute });
    res.set('Cache-Control', 'no-store').redirect(base + '/api/auth/oauth/google/start?mcp_request=' + id);
  }

  browserFlow(id: string, req: Request) {
    const flow = this.flows.get(id);
    const binding = (req.headers.cookie || '').split(/;\s*/).find(v => v.startsWith('awb_mcp_' + id + '='))?.split('=')[1];
    if (!flow || flow.expires <= Date.now() || flow.resource !== oauthBase() + '/mcp' || binding !== flow.binding) throw invalid();
    return flow;
  }

  identify(id: string, req: Request, userId: string, email: string) {
    const flow = this.browserFlow(id, req);
    if (flow.userId && flow.userId !== userId) throw invalid();
    flow.userId = userId;
    flow.email = email;
  }

  async choices(id: string, req: Request) {
    const flow = this.browserFlow(id, req);
    if (!flow.userId) throw invalid();
    const ids = await this.access.accessibleIds({ id: flow.userId, role: '' });
    const user = await this.accounts.manager.getRepository(User).findOneBy({ id: flow.userId, status: 'active' });
    const canManageKeys = !!user && hasPermission(user.role, JSON.parse(user.permissions || '[]'), PERMISSIONS.MANAGE_API_KEYS);
    return { flow, canManageKeys, accounts: await this.accounts.find({ where: { id: In(ids) }, select: ['id', 'name'], order: { name: 'ASC' } }) };
  }

  finish(id: string, req: Request, accountId?: string) {
    const flow = this.browserFlow(id, req);
    this.flows.delete(id);
    const dest = new URL(flow.params.redirectUri);
    if (flow.params.state !== undefined) dest.searchParams.set('state', flow.params.state);
    dest.searchParams.set('iss', oauthBase());
    if (accountId && flow.userId) {
      const code = secret();
      this.codes.set(code, { flow, accountId, userId: flow.userId, expires: Date.now() + minute });
      dest.searchParams.set('code', code);
    } else dest.searchParams.set('error', 'access_denied');
    return dest.href;
  }

  private code(client: OAuthClientInformationFull, code: string) {
    const entry = this.codes.get(code);
    if (!entry || entry.expires <= Date.now() || entry.flow.clientId !== client.client_id || entry.flow.resource !== oauthBase() + '/mcp') throw invalid();
    return entry;
  }
  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string) { return this.code(client, code).flow.params.codeChallenge; }

  private async owner(userId: string, accountId: string) {
    return (await this.access.usersWithAccess(accountId)).some(u => u.id === userId);
  }

  private async checkpoint(changed = true) {
    const ds = this.grants.manager.connection;
    if (ds.options.type !== 'sqljs') return;
    // A retried revocation can match zero rows after a failed disk write.
    // Only acknowledge it once that deletion (and any earlier changes) is durable.
    if (changed) this.pendingCheckpoint = Symbol();
    const pending = this.pendingCheckpoint;
    if (!pending) return;
    const saved = await flushSqljs(ds, true).catch(() => false);
    if (!saved) throw new TemporarilyUnavailableError('Unable to persist the connection change.');
    if (this.pendingCheckpoint === pending) this.pendingCheckpoint = undefined;
  }

  private async removeGrant(criteria: FindOptionsWhere<McpOAuthGrant>, row: McpOAuthGrant, outcome: McpOAuthOutcome, scope: McpOAuthRequestedScope | null = null) {
    const removed = await this.grants.delete(criteria);
    if (removed.affected) await this.record(row, outcome, scope);
    await this.checkpoint(!!removed.affected);
    return !!removed.affected;
  }

  private async retireReplayedGrant(row: McpOAuthGrant, usedVersion: number, scope: McpOAuthRequestedScope) {
    const now = new Date(Date.now());
    // A lost rotation race can also mean someone disconnected the app or the
    // grant expired. Only record a replay if we remove a live, changed version.
    const replay = await this.removeGrant({ id: row.id, refresh_version: Not(usedVersion), expires_at: MoreThan(now) }, row, 'refresh_reused', scope);
    if (!replay) {
      await this.removeGrant({ id: row.id, expires_at: LessThanOrEqual(now) }, row, 'refresh_expired', scope);
    }
  }

  private refreshToken(row: McpOAuthGrant) {
    const tag = keyedDigest('mcp-oauth-refresh', JSON.stringify([row.id, row.client_id, row.resource, row.refresh_version]));
    return 'awbr_' + row.id + '.' + row.refresh_version + '.' + tag;
  }
  private tokenSet(row: McpOAuthGrant, accessToken: string) {
    return { token_type: 'Bearer', access_token: accessToken, expires_in: Math.max(0, Math.floor((row.access_expires_at.getTime() - Date.now()) / 1000)),
      scope: row.scope + (row.refresh_version ? ' offline_access' : ''), ...(row.refresh_version ? { refresh_token: this.refreshToken(row) } : {}) };
  }
  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL) {
    const entry = this.code(client, code);
    if (redirectUri !== entry.flow.params.redirectUri || (resource && entry.flow.resource !== resource.href)) throw invalid();
    this.codes.delete(code); // Consume before any async work, also for simultaneous exchanges.
    if (!await this.owner(entry.userId, entry.accountId)) throw invalid();
    const token = 'awbo_' + secret();
    const now = Date.now();
    const row = this.grants.create({ id: randomUUID(), user_id: entry.userId, account_id: entry.accountId,
      client_id: client.client_id, client_name: entry.flow.name, resource: entry.flow.resource, scope: entry.flow.scope, access_hash: digest(token),
      access_expires_at: new Date(now + accessMs), expires_at: new Date(now + (entry.flow.offline ? refreshIdleMs : accessMs)),
      renewable: entry.flow.offline, refresh_version: entry.flow.offline ? 1 : 0 });
    await this.grants.insert(row);
    await this.record(row, 'issued');
    await this.checkpoint();
    return this.tokenSet(row, token);
  }

  private async signedRefreshGrant(client: OAuthClientInformationFull, token: string) {
    const match = /^awbr_([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.([1-9]\d{0,9})\.([a-f0-9]{64})$/.exec(token);
    if (!match) return;
    const row = await this.grants.findOneBy({ id: match[1], client_id: client.client_id });
    if (!row || row.resource !== oauthBase() + '/mcp') return;
    const version = Number(match[2]);
    const expected = this.refreshToken({ ...row, refresh_version: version });
    if (!same(token, expected)) return;
    return { row, version };
  }

  private async refreshGrant(match: { row: McpOAuthGrant; version: number } | undefined, scope: McpOAuthRequestedScope | null) {
    if (!match) return;
    const { row, version } = match;
    if (row.expires_at.getTime() <= Date.now()) {
      await this.removeGrant({ id: row.id, expires_at: LessThanOrEqual(new Date(Date.now())) }, row, scope ? 'refresh_expired' : 'revoked', scope);
      return;
    }
    if (version !== row.refresh_version) {
      if (scope) await this.retireReplayedGrant(row, version, scope);
      else await this.removeGrant({ id: row.id }, row, 'revoked');
      return;
    }
    return row;
  }
  async exchangeRefreshToken(client: OAuthClientInformationFull, token: string, scopes?: string[], resource?: URL) {
    const scope = refreshScope(scopes);
    const match = await this.signedRefreshGrant(client, token);
    let requested: string | undefined;
    try {
      requested = scopes ? accountScope(scopes) : undefined;
      if (resource && resource.href !== oauthBase() + '/mcp') throw new InvalidTargetError('Invalid resource.');
    } catch (error) {
      if (match) await this.recordRejectedRefresh(match.row, error instanceof InvalidTargetError ? 'invalid_target' : 'invalid_scope', scope);
      throw error;
    }
    const row = await this.refreshGrant(match, scope);
    if (!row) throw invalid();
    if (!await this.owner(row.user_id, row.account_id)) {
      await this.removeGrant({ id: row.id }, row, 'access_removed', scope);
      throw invalid();
    }
    if (requested && requested.split(' ').some(item => !row.scope.split(' ').includes(item))) {
      await this.recordRejectedRefresh(row, 'invalid_scope', scope);
      throw new InvalidScopeError('Reconnect and approve additional access in AWB.');
    }
    const accessToken = 'awbo_' + secret();
    const now = new Date(Date.now());
    // Clients may send only their tool's account scopes on every refresh.
    // The owner's consent determines whether this grant has a sliding or fixed deadline.
    const familyDeadline = row.renewable ? now.getTime() + refreshIdleMs : row.expires_at.getTime();
    const accessDeadline = Math.min(now.getTime() + accessMs, familyDeadline);
    const next = {
      access_hash: digest(accessToken), access_expires_at: new Date(accessDeadline),
      expires_at: new Date(familyDeadline),
      scope: requested ?? row.scope, refresh_version: row.refresh_version + 1,
    };
    // Extend the deadline only in the same conditional write that consumes
    // the current version. An expired or disconnected family cannot restart.
    const changed = await this.grants.update({ id: row.id, refresh_version: row.refresh_version, expires_at: MoreThan(now) }, next);
    if (changed.affected !== 1) {
      // Two requests may both read the current token before either rotates it.
      // Reuse retires the family even when it is detected by the atomic update.
      await this.retireReplayedGrant(row, row.refresh_version, scope);
      throw invalid();
    }
    await this.record(row, 'refreshed', scope);
    await this.checkpoint();
    return this.tokenSet(Object.assign(row, next), accessToken);
  }

  private async recordRejectedRefresh(row: McpOAuthGrant, outcome: 'invalid_scope' | 'invalid_target', scope: McpOAuthRequestedScope) {
    await this.record(row, outcome, scope);
    try {
      await flushSqljs(this.grants.manager.connection);
    } catch {
      this.logger.warn('Unable to persist MCP OAuth failure history.');
    }
  }

  async verifyAccessToken(token: string) {
    const row = /^awbo_[\w-]{43}$/.test(token) ? await this.grants.findOneBy({ access_hash: digest(token) }) : null;
    if (row && row.resource === oauthBase() + '/mcp' && row.access_expires_at.getTime() <= Date.now()) {
      await this.recordExpiredAccess(row);
      throw new InvalidTokenError('Expired or revoked AWB connection.');
    }
    if (!row || row.resource !== oauthBase() + '/mcp' || row.expires_at.getTime() <= Date.now()
        || !await this.owner(row.user_id, row.account_id)) throw new InvalidTokenError('Expired or revoked AWB connection.');
    return { token, clientId: row.client_id, scopes: row.scope.split(' '), resource: new URL(row.resource), expiresAt: row.access_expires_at.getTime() / 1000,
      extra: { accountId: row.account_id, userId: row.user_id, grantId: row.id, clientName: row.client_name } };
  }

  private async recordExpiredAccess(row: McpOAuthGrant) {
    try {
      const version = { grant_id: row.id, observed_access_version: row.refresh_version };
      if (await this.activity.existsBy(version)) return;
      // Multiple hosts can hit the same expiry simultaneously. The unique index
      // admits the first observation of this token version across server restarts.
      await this.activity.createQueryBuilder().insert().values({ ...version, user_id: row.user_id, account_id: row.account_id,
        client_name: row.client_name, outcome: 'access_expired', requested_scope: null, at: new Date(Date.now()) }).orIgnore().execute();
      await flushSqljs(this.grants.manager.connection);
    } catch {
      this.logger.warn('Unable to record expired MCP OAuth access.');
    }
  }
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest) {
    if (request.token.startsWith('awbr_')) {
      const row = await this.refreshGrant(await this.signedRefreshGrant(client, request.token), null);
      if (row) await this.removeGrant({ id: row.id }, row, 'revoked');
      else await this.checkpoint(false);
    } else await this.revokeMatching({ client_id: client.client_id, access_hash: digest(request.token) });
  }

  private async revokeMatching(criteria: FindOptionsWhere<McpOAuthGrant>) {
    const row = await this.grants.findOneBy(criteria);
    if (row) await this.removeGrant(criteria, row, 'revoked');
    else await this.checkpoint(false);
  }
  async list(user_id: string, account_id: string) {
    if (!user_id || !account_id) return { connections: [], recent_failures: [] };
    const now = new Date(Date.now());
    const cutoff = now.getTime() - recentFailureMs;
    const [active, expired, replays] = await Promise.all([
      this.grants.find({
        select: ['id', 'client_name', 'scope', 'expires_at', 'renewable', 'refresh_version'],
        where: { user_id, account_id, expires_at: MoreThan(now) }, order: { created_at: 'DESC' },
      }),
      this.grants.find({
        select: ['client_name', 'expires_at'], take: failureListLimit, order: { expires_at: 'DESC' },
        where: { user_id, account_id, refresh_version: 0, expires_at: Between(new Date(cutoff + 1), now) },
      }),
      this.activity.find({
        select: ['client_name', 'at'], take: failureListLimit, order: { at: 'DESC' },
        where: { user_id, account_id, outcome: 'refresh_reused', at: Between(new Date(cutoff + 1), now) },
      }),
    ]);
    const connections = active.map(({ refresh_version, ...connection }) => ({
      ...connection, refresh_status: refreshStatus(refresh_version),
    }));
    const recent_failures = [
      ...replays.map(({ client_name, at }) => ({ client_name, at, reason: 'refresh_reused' })),
      ...expired.map(({ client_name, expires_at }) => ({ client_name, at: expires_at, reason: 'access_expired_without_refresh' })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, failureListLimit);
    return { connections, recent_failures };
  }

  async diagnostics(user_id: string, account_id: string) {
    if (!user_id || !account_id || !await this.owner(user_id, account_id)) return { connections: [], events: [] };
    const now = new Date(Date.now());
    const cutoff = new Date(now.getTime() - activityRetentionMs);
    const [rows, events] = await Promise.all([
      this.grants.find({
        where: { user_id, account_id, expires_at: MoreThan(cutoff) },
        select: ['id', 'client_name', 'scope', 'created_at', 'access_expires_at', 'expires_at', 'renewable', 'refresh_version'],
        order: { created_at: 'DESC', id: 'DESC' }, take: diagnosticsLimit,
      }),
      this.activity.find({
        where: { user_id, account_id, at: Between(cutoff, now) },
        select: ['grant_id', 'client_name', 'at', 'outcome', 'requested_scope'],
        order: { at: 'DESC', id: 'DESC' }, take: diagnosticsLimit,
      }),
    ]);
    return {
      connections: rows.map(({ id, client_name, scope, created_at, access_expires_at, expires_at, renewable, refresh_version }) =>
        ({ id, client_name, scope, created_at, access_expires_at, expires_at, renewable, refresh_status: refreshStatus(refresh_version) })),
      events: events.map(({ grant_id, client_name, at, outcome, requested_scope }) => ({ grant_id, client_name, at, outcome, requested_scope })),
    };
  }

  async disconnect(id: string, user_id: string, account_id: string) {
    if (user_id && account_id && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) {
      await this.revokeMatching({ id, user_id, account_id });
    }
  }
}
