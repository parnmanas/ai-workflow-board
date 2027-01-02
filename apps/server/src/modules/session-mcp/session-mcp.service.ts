import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  MCP_LIMITS,
  McpServerInputError,
  mcpServerDefinition,
  mcpServerDefinitionView,
  mcpServerName,
  type McpServerDefinitionView,
} from '../../common/account-mcp-servers';
import { MANAGER_CAPABILITY_ACCOUNT_MCP } from '../../common/manager-capability-gate';
import { AccountMcpServer } from '../../entities/AccountMcpServer';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { encrypt } from '../../services/encryption.service';
import { LogService } from '../../services/log.service';
import { InstanceRegistryService } from '../agent-manager/instance-registry.service';
import { AgentSessionError, AgentSessionsService } from '../agent-sessions/agent-sessions.service';
import { isUniqueViolation } from '../tickets/ticket-intake-replay';
import { storedMcpDefinition } from './account-mcp-launch';

export interface SessionMcpServerView extends McpServerDefinitionView {
  id: string;
  name: string;
  enabled: boolean;
  /** null = every host. */
  host_ids: string[] | null;
  /** The stored definition cannot be decrypted any more; it has to be entered again. */
  unreadable: boolean;
  updated_at: Date;
}

export interface SessionMcpHost {
  id: string;
  name: string;
  online: boolean;
  /** Whether its Agent Manager hands these servers to sessions. null = unknown while it is offline. */
  supported: boolean | null;
}

/** What one host answered when it connected to a server itself. */
export interface SessionMcpCheck {
  host_id: string;
  host: string;
  status: 'ok' | 'failed' | 'offline' | 'update_needed';
  tools: string[];
  /** Why it failed — `McpCheckResult` in apps/agent-manager/src/lib/mcp-check.ts, or `not_delivered` and the codes of `AgentSessionError`. */
  code: string | null;
  detail: string;
}

const DEFINITION_FIELDS = ['transport', 'url', 'headers', 'command', 'args', 'env'] as const;
const NOTHING: McpServerDefinitionView = { transport: 'http', url: '', headers: [], command: '', args: [], env: [] };

/**
 * The MCP servers of an account (docs/session-mcp-servers.md). Every session and run AWB starts on the
 * account's Runtime Hosts gets them; the manager fetches them with the account's other logins at each start
 * (`GET api/agent-manager/agent-env`), so a change reaches what starts after it.
 */
@Injectable()
export class SessionMcpService {
  constructor(
    @InjectRepository(AccountMcpServer) private readonly servers: Repository<AccountMcpServer>,
    @InjectRepository(RuntimeHost) private readonly hosts: Repository<RuntimeHost>,
    private readonly registry: InstanceRegistryService,
    private readonly sessions: AgentSessionsService,
    private readonly logService: LogService,
  ) {}

  async overview(accountId: string): Promise<{ servers: SessionMcpServerView[]; hosts: SessionMcpHost[] }> {
    const [rows, hosts] = await Promise.all([
      this.servers.find({ where: { account_id: accountId }, order: { name: 'ASC' } }),
      this.hostViews(accountId),
    ]);
    return { servers: rows.map((row) => this.view(row)), hosts };
  }

  async create(accountId: string, body: Record<string, unknown>): Promise<SessionMcpServerView> {
    const name = mcpServerName(body.name);
    const encrypted_data = encrypt(JSON.stringify(mcpServerDefinition(body)));
    const host_ids = await this.hostIds(accountId, body.host_ids);
    if (await this.servers.count({ where: { account_id: accountId } }) >= MCP_LIMITS.servers) {
      throw new McpServerInputError('limit_reached', `An account can have ${MCP_LIMITS.servers} MCP servers.`, 409);
    }
    const row = await this.named(name, () => this.servers.save(this.servers.create({
      account_id: accountId, name, encrypted_data, host_ids, enabled: body.enabled !== false,
    })));
    this.logService.info('SessionMcp', `MCP server ${name} added to account ${accountId.slice(0, 8)}`);
    return this.view(row);
  }

  async update(accountId: string, id: string, body: Record<string, unknown>): Promise<SessionMcpServerView> {
    const row = await this.row(accountId, id);
    const patch: Partial<Pick<AccountMcpServer, 'name' | 'encrypted_data' | 'enabled' | 'host_ids'>> = {};
    if (body.name !== undefined) patch.name = mcpServerName(body.name);
    if (DEFINITION_FIELDS.some((field) => body[field] !== undefined)) {
      const stored = storedMcpDefinition(row);
      const input: Record<string, unknown> = { ...(stored ? mcpServerDefinitionView(stored) : NOTHING) };
      for (const field of DEFINITION_FIELDS) if (body[field] !== undefined) input[field] = body[field];
      patch.encrypted_data = encrypt(JSON.stringify(mcpServerDefinition(input, stored)));
    }
    if (body.enabled !== undefined) patch.enabled = body.enabled === true;
    if (body.host_ids !== undefined) patch.host_ids = await this.hostIds(accountId, body.host_ids);
    if (Object.keys(patch).length) {
      await this.named(patch.name ?? row.name, () => this.servers.update({ id: row.id, account_id: accountId }, patch));
      this.logService.info('SessionMcp', `MCP server ${row.name} of account ${accountId.slice(0, 8)} changed: ${Object.keys(patch).map((key) => (key === 'encrypted_data' ? 'definition' : key)).join(', ')}`);
    }
    return this.view(await this.row(accountId, id));
  }

  async remove(accountId: string, id: string): Promise<void> {
    const row = await this.row(accountId, id);
    await this.servers.delete({ id: row.id, account_id: accountId });
    this.logService.info('SessionMcp', `MCP server ${row.name} removed from account ${accountId.slice(0, 8)}`);
  }

  /** Every host that gets this server connects to it, as a session there would. Nothing is stored. */
  async check(accountId: string, userId: string, id: string): Promise<{ hosts: SessionMcpCheck[] }> {
    const row = await this.row(accountId, id);
    if (!row.enabled) throw new McpServerInputError('turned_off', 'Turn this MCP server on to check it.', 409);
    const hosts = (await this.hostViews(accountId)).filter((host) => !row.host_ids || row.host_ids.includes(host.id));
    return { hosts: await Promise.all(hosts.map((host) => this.checkOn(accountId, userId, host, id))) };
  }

  private async checkOn(accountId: string, userId: string, host: SessionMcpHost, id: string): Promise<SessionMcpCheck> {
    const answer = (status: SessionMcpCheck['status'], rest: Partial<SessionMcpCheck> = {}): SessionMcpCheck =>
      ({ host_id: host.id, host: host.name, status, tools: [], code: null, detail: '', ...rest });
    if (!host.online) return answer('offline');
    if (!host.supported) return answer('update_needed');
    try {
      const raw = await this.sessions.checkMcpServers(accountId, userId, host.id, [id]);
      const result = Array.isArray((raw as any)?.servers) ? (raw as any).servers.find((entry: any) => entry?.id === id) : null;
      if (result?.ok === true) {
        const tools = Array.isArray(result.tools) ? result.tools.filter((tool: unknown) => typeof tool === 'string') : [];
        return answer('ok', { tools: tools.slice(0, 500).map((tool: string) => tool.slice(0, 200)) });
      }
      return answer('failed', { code: String(result?.code || 'not_delivered').slice(0, 40), detail: String(result?.detail || '').slice(0, 300) });
    } catch (error: any) {
      const code = error instanceof AgentSessionError ? error.code : 'manager_error';
      if (code === 'host_offline') return answer('offline');
      if (code === 'update_manager') return answer('update_needed');
      this.logService.warn('SessionMcp', `MCP check failed on ${host.name}: ${error?.message ?? error}`);
      return answer('failed', { code, detail: String(error?.message || '').slice(0, 300) });
    }
  }

  private view(row: AccountMcpServer): SessionMcpServerView {
    const definition = storedMcpDefinition(row);
    return {
      id: row.id, name: row.name, enabled: row.enabled, host_ids: row.host_ids ?? null,
      ...(definition ? mcpServerDefinitionView(definition) : NOTHING),
      unreadable: !definition, updated_at: row.updated_at,
    };
  }

  private async row(accountId: string, id: string): Promise<AccountMcpServer> {
    const row = /^[0-9a-f-]{36}$/i.test(id) ? await this.servers.findOneBy({ id, account_id: accountId }) : null;
    if (!row) throw new McpServerInputError('not_found', 'This MCP server is no longer there.', 404);
    return row;
  }

  private async named<T>(name: string, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      throw new McpServerInputError('name_taken', `There is already an MCP server named ${name}.`, 409);
    }
  }

  private async hostIds(accountId: string, raw: unknown): Promise<string[] | null> {
    if (raw === undefined || raw === null) return null;
    const ids = Array.isArray(raw) ? [...new Set(raw)] : [];
    if (!ids.length) throw new McpServerInputError('hosts_required', 'Choose at least one Runtime Host.');
    const own = new Set((await this.hosts.find({ where: { account_id: accountId, is_active: 1 }, select: ['id'] })).map((host) => host.id));
    if (ids.some((id) => typeof id !== 'string' || !own.has(id))) {
      throw new McpServerInputError('host_unknown', 'One of the chosen Runtime Hosts is not in this account.');
    }
    return ids as string[];
  }

  private async hostViews(accountId: string): Promise<SessionMcpHost[]> {
    const rows = await this.hosts.find({ where: { account_id: accountId, is_active: 1 } });
    const live = this.registry.list().filter((record) => record.mode === 'manager' && record.account_id === accountId);
    return rows.map((row) => {
      const records = live.filter((record) => record.agent_id === row.id);
      return {
        id: row.id,
        name: row.name || row.hostname || row.id.slice(0, 8),
        online: records.length > 0,
        supported: records.length ? records.every((record) => record.manager_capabilities?.includes(MANAGER_CAPABILITY_ACCOUNT_MCP)) : null,
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }
}
