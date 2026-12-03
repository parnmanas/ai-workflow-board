import { Injectable, type OnModuleDestroy } from '@nestjs/common';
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
const replayHistoryLimit = 256;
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
interface ReplayEvent { user_id: string; account_id: string; client_name: string; at: Date }

@Injectable()
export class McpOAuthService implements OAuthServerProvider, OnModuleDestroy {
  readonly clientsStore = mcpClients;
  private readonly flows = new Map<string, Flow>();
  private readonly codes = new Map<string, Code>();
  private readonly recentReplays = new Map<ReplayEvent, NodeJS.Timeout>();
  private pendingCheckpoint?: symbol;

  constructor(@InjectRepository(McpOAuthGrant) private readonly grants: Repository<McpOAuthGrant>,
    @InjectRepository(Account) private readonly accounts: Repository<Account>, private readonly access: AccountAccessService) {}

  onModuleDestroy() {
    for (const timer of this.recentReplays.values()) clearTimeout(timer);
    this.recentReplays.clear();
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

  private async removeGrant(criteria: FindOptionsWhere<McpOAuthGrant>) {
    const removed = await this.grants.delete(criteria);
    await this.checkpoint(!!removed.affected);
    return !!removed.affected;
  }

  private async retireReplayedGrant(row: McpOAuthGrant, usedVersion: number) {
    const now = new Date(Date.now());
    // A lost rotation race can also mean someone disconnected the app or the
    // grant expired. Only record a replay if we remove a live, changed version.
    const replay = await this.removeGrant({ id: row.id, refresh_version: Not(usedVersion), expires_at: MoreThan(now) });
    if (!replay) {
      await this.removeGrant({ id: row.id, expires_at: LessThanOrEqual(now) });
      return;
    }
    if (this.recentReplays.size >= replayHistoryLimit) {
      const oldest = this.recentReplays.keys().next().value!;
      clearTimeout(this.recentReplays.get(oldest));
      this.recentReplays.delete(oldest);
    }
    const event = { user_id: row.user_id, account_id: row.account_id, client_name: row.client_name, at: now };
    const timer = setTimeout(() => this.recentReplays.delete(event), recentFailureMs).unref();
    this.recentReplays.set(event, timer);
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
    await this.checkpoint();
    return this.tokenSet(row, token);
  }

  private async refreshGrant(client: OAuthClientInformationFull, token: string, operation: 'refresh' | 'revoke') {
    const match = /^awbr_([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.([1-9]\d{0,9})\.([a-f0-9]{64})$/.exec(token);
    if (!match) return;
    const row = await this.grants.findOneBy({ id: match[1], client_id: client.client_id });
    if (!row || row.resource !== oauthBase() + '/mcp') return;
    const version = Number(match[2]);
    const expected = this.refreshToken({ ...row, refresh_version: version });
    if (!same(token, expected)) return;
    if (row.expires_at.getTime() <= Date.now()) {
      await this.removeGrant({ id: row.id });
      return;
    }
    if (version !== row.refresh_version) {
      if (operation === 'refresh') await this.retireReplayedGrant(row, version);
      else await this.removeGrant({ id: row.id });
      return;
    }
    return row;
  }
  async exchangeRefreshToken(client: OAuthClientInformationFull, token: string, scopes?: string[], resource?: URL) {
    const requested = scopes ? accountScope(scopes) : undefined;
    if (resource && resource.href !== oauthBase() + '/mcp') throw new InvalidTargetError('Invalid resource.');
    const row = await this.refreshGrant(client, token, 'refresh');
    if (!row) throw invalid();
    if (!await this.owner(row.user_id, row.account_id)) {
      await this.removeGrant({ id: row.id });
      throw invalid();
    }
    if (requested && requested.split(' ').some(scope => !row.scope.split(' ').includes(scope))) {
      throw new InvalidScopeError('Reconnect and approve additional access in AWB.');
    }
    const accessToken = 'awbo_' + secret();
    const now = new Date(Date.now());
    const keepOffline = !scopes || scopes.includes('offline_access');
    const renewable = row.renewable && keepOffline;
    const familyDeadline = renewable ? now.getTime() + refreshIdleMs : row.expires_at.getTime();
    const accessDeadline = Math.min(now.getTime() + accessMs, familyDeadline);
    const next = {
      access_hash: digest(accessToken), access_expires_at: new Date(accessDeadline),
      expires_at: new Date(keepOffline ? familyDeadline : accessDeadline), renewable,
      scope: requested ?? row.scope, refresh_version: keepOffline ? row.refresh_version + 1 : 0,
    };
    // Extend the deadline only in the same conditional write that consumes
    // the current version. An expired or disconnected family cannot restart.
    const changed = await this.grants.update({ id: row.id, refresh_version: row.refresh_version, expires_at: MoreThan(now) }, next);
    if (changed.affected !== 1) {
      // Two requests may both read the current token before either rotates it.
      // Reuse retires the family even when it is detected by the atomic update.
      await this.retireReplayedGrant(row, row.refresh_version);
      throw invalid();
    }
    await this.checkpoint();
    return this.tokenSet(Object.assign(row, next), accessToken);
  }

  async verifyAccessToken(token: string) {
    const row = /^awbo_[\w-]{43}$/.test(token) ? await this.grants.findOneBy({ access_hash: digest(token) }) : null;
    if (!row || row.resource !== oauthBase() + '/mcp' || row.access_expires_at.getTime() <= Date.now() || row.expires_at.getTime() <= Date.now()
        || !await this.owner(row.user_id, row.account_id)) throw new InvalidTokenError('Expired or revoked AWB connection.');
    return { token, clientId: row.client_id, scopes: row.scope.split(' '), resource: new URL(row.resource), expiresAt: row.access_expires_at.getTime() / 1000,
      extra: { accountId: row.account_id, userId: row.user_id, grantId: row.id, clientName: row.client_name } };
  }
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest) {
    if (request.token.startsWith('awbr_')) {
      const row = await this.refreshGrant(client, request.token, 'revoke');
      if (row) await this.removeGrant({ id: row.id });
      else await this.checkpoint(false);
    } else await this.removeGrant({ client_id: client.client_id, access_hash: digest(request.token) });
  }
  async list(user_id: string, account_id: string) {
    if (!user_id || !account_id) return { connections: [], recent_failures: [] };
    const now = new Date(Date.now());
    const cutoff = now.getTime() - recentFailureMs;
    const [active, expired] = await Promise.all([
      this.grants.find({
        select: ['id', 'client_name', 'scope', 'expires_at', 'renewable', 'refresh_version'],
        where: { user_id, account_id, expires_at: MoreThan(now) }, order: { created_at: 'DESC' },
      }),
      this.grants.find({
        select: ['client_name', 'expires_at'], take: failureListLimit, order: { expires_at: 'DESC' },
        where: { user_id, account_id, refresh_version: 0, expires_at: Between(new Date(cutoff + 1), now) },
      }),
    ]);
    const connections = active.map(({ refresh_version, ...connection }) => ({
      ...connection, refresh_status: refresh_version === 0 ? 'access_only' : refresh_version === 1 ? 'issued' : 'rotated',
    }));
    const replays = [...this.recentReplays.keys()].filter(event => event.user_id === user_id && event.account_id === account_id &&
      event.at.getTime() > cutoff && event.at <= now);
    const recent_failures = [
      ...replays.map(({ client_name, at }) => ({ client_name, at, reason: 'refresh_reused' })),
      ...expired.map(({ client_name, expires_at }) => ({ client_name, at: expires_at, reason: 'access_expired_without_refresh' })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, failureListLimit);
    return { connections, recent_failures };
  }
  async disconnect(id: string, user_id: string, account_id: string) {
    if (user_id && account_id && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) {
      await this.removeGrant({ id, user_id, account_id });
    }
  }
}
