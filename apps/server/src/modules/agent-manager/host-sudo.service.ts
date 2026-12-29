import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { PersonalVaultAccessLog, PersonalVaultLogin, RuntimeHost } from '../../entities';
import { LogService } from '../../services/log.service';
import { persistVault, withPersonalAccount, type VaultOwner } from '../site-access/personal-account-transaction';
import { agentLog, grantedLogins, oneLine, ownerLog, ownerWhere, readLogin, type VaultCaller, type VaultRequestContext } from '../site-access/vault-login';
import { AgentManagerCommandService } from './agent-manager-command.service';
import type { InstanceRecord } from './instance-registry.service';
import { PrivilegedCommandService, type PrivilegedCommandRequest, type SavedSudoLogin } from './privileged-command.service';
import { SudoTicketService, type SudoTicketScope } from './sudo-ticket.service';

/** What sudo on the host said about a password. */
export type SudoState = 'ok' | 'bad_password' | 'not_permitted' | 'no_sudo';
/** How an agent's request for a root command started. */
export type AgentSudoStart = 'started' | 'not_saved' | 'not_allowed' | 'rejected';

/** The whole command line is recorded, up to this many characters; a longer one says how much is missing. */
const COMMAND_LOG_CHARS = 4000;
/** How long the owner's check waits for the host. sudo itself takes ~2 s to refuse a password. */
const CHECK_WAIT_MS = 25_000;

// A refusal, in the words of sudo 1.9 and of sudo-rs (Ubuntu 25.10 and later).
// Managers up to 1.6.402 do not know the sudo-rs ones and report `command_failed`.
const REJECTED = /incorrect password attempt|Sorry, try again|no password was provided|a password is required|Authentication failed|Authentication required but not attempted|incorrect authentication attempts/i;
const FORBIDDEN = /is not allowed to execute|is not in the sudoers file|may not run|I'm afraid I can't do that/i;
// Every line sudo itself prints about a password; anything else came from the command.
const SUDO_LINE = /^(sudo: .*|\[sudo[^\]]*\].*|Sorry, .*|\S+ is not in the sudoers file\..*|This incident has been reported.*)$/i;

interface SudoResult { ok: boolean; output: string; failure: string | null }

/**
 * What a finished run says about the password. A command can print the same
 * words (reading an authentication log as root), so a refusal counts only when
 * nothing but sudo spoke; `silent` says the command prints nothing itself.
 * Null: the run does not tell.
 */
export function sudoStateOf(result: SudoResult, silent = false): SudoState | null {
  if (result.ok) return 'ok';
  if (result.failure === 'no_sudo') return 'no_sudo';
  if (!['bad_password', 'not_permitted', 'command_failed'].includes(result.failure ?? '')) return null;
  const lines = result.output.split('\n').map(line => line.trim()).filter(Boolean);
  if (!silent && !lines.every(line => SUDO_LINE.test(line))) return null;
  if (REJECTED.test(result.output)) return 'bad_password';
  if (FORBIDDEN.test(result.output)) return 'not_permitted';
  // Another language: the manager knew the words.
  return silent && result.failure !== 'command_failed' ? result.failure as SudoState : null;
}

const printsNothing = (request: PrivilegedCommandRequest) => request.command === 'true' && !request.args.length;

/** As typed in a shell, so the script in `bash -c '…'` reads as the one argument it is. */
const shellWord = (word: string) => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.split("'").join(`'\\''`)}'`;

function commandLine(request: Pick<PrivilegedCommandRequest, 'command' | 'args'>): string {
  const line = [request.command, ...request.args].map(shellWord).join(' ').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ');
  return line.length <= COMMAND_LOG_CHARS ? line : `${line.slice(0, COMMAND_LOG_CHARS)}… (+${line.length - COMMAND_LOG_CHARS})`;
}

/**
 * Root commands on a Runtime Host, whoever supplies the sudo password: the owner
 * typing it, the owner choosing the one saved in the password manager, or an
 * agent the owner allowed to use the saved one. All three end in `dispatch`, so
 * the password always travels as a one-time ticket and the host always fetches
 * the exact argv from here.
 *
 * Every use of a saved password is written to the password manager's activity
 * before the password leaves, like any other login (vault-login.ts).
 */
@Injectable()
export class HostSudoService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly commands: AgentManagerCommandService,
    private readonly privileged: PrivilegedCommandService,
    private readonly tickets: SudoTicketService,
    private readonly logService: LogService,
  ) {}

  /** Approves `request` and sends it to its host; null when it is no longer waiting. */
  async dispatch(inst: InstanceRecord, request: PrivilegedCommandRequest, password: string, decidedBy: string, saved: SavedSudoLogin | null = null) {
    const approved = this.privileged.approve(request.request_id, decidedBy, saved);
    if (!approved) return null;
    // 티켓 scope 를 이 요청에 못 박는다 — 티켓 id 가 새도 다른 명령에 못 쓴다.
    const ticket = this.tickets.mint({
      instance_id: inst.instance_id,
      agent_id: inst.agent_id,
      scope: { kind: 'privileged_command', request_id: approved.request_id },
      password,
      issued_by: decidedBy,
    });
    // args 에 명령을 싣지 않는다. 매니저는 승인된 정본을 다시 받아 간다.
    const issued = await this.commands.issue(inst, 'run_privileged_command',
      { request_id: approved.request_id, sudo_ticket: ticket.ticket_id }, decidedBy);
    this.logService.info('AgentManager', `Root command started — ${approved.command} (by=${approved.agent_name || approved.session_id}, host=${approved.hostname})`, {
      request_id: approved.request_id, agent_id: approved.agent_id, instance_id: approved.instance_id,
      approved_by: decidedBy, saved_login: saved?.id ?? null,
    });
    return issued;
  }

  /**
   * Runs an agent's request at once when the owner saved this host's sudo
   * password and allowed agents here to use it. Otherwise nothing happens and
   * the request keeps waiting for the owner; the result says why.
   */
  async startForAgent(inst: InstanceRecord, request: PrivilegedCommandRequest, caller: VaultCaller, context: VaultRequestContext): Promise<AgentSudoStart> {
    if (inst.account_id !== caller.accountId || request.host_id !== caller.hostId) return 'not_allowed';
    const found = await this.ds.transaction(async em => {
      const row = await grantedLogins(em, caller).andWhere('login.source_id = :host', { host: caller.hostId }).getOne();
      const login = row && readLogin(row);
      if (!row || login?.kind !== 'host') {
        return await em.countBy(PersonalVaultLogin, { account_id: caller.accountId, source_id: caller.hostId }) ? 'not_allowed' as const : 'not_saved' as const;
      }
      // Asking again with a password sudo refused can lock the account on the host.
      if (row.sudo_state === 'bad_password') return 'rejected' as const;
      await em.insert(PersonalVaultAccessLog, agentLog(caller, context, row.id, 'sudo', {
        fields: 'password', command: commandLine(request), detail: oneLine(request.reason, 300), request_id: request.request_id,
      }));
      return { password: login.password, saved: { id: row.id, encrypted_data: row.encrypted_data } };
    });
    if (typeof found === 'string') return found;
    await persistVault(this.ds);
    return await this.dispatch(inst, request, found.password, 'saved_password', found.saved) ? 'started' : 'not_allowed';
  }

  /** The owner's saved password for one host, recorded as used by the owner. Null: none saved, or sudo refused it. */
  private take(owner: VaultOwner, hostId: string, command: string, requestId: string | null = null) {
    return withPersonalAccount(this.ds, owner, async em => {
      const row = await em.findOneBy(PersonalVaultLogin, { ...ownerWhere(owner), source_id: hostId });
      const login = row && readLogin(row);
      if (!row || login?.kind !== 'host' || row.sudo_state === 'bad_password') return null;
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'sudo', { fields: 'password', host_id: hostId, command, request_id: requestId }));
      return { password: login.password, saved: { id: row.id, encrypted_data: row.encrypted_data } };
    });
  }

  /** The owner approves a waiting request with the saved password. */
  async approveWithSaved(owner: VaultOwner, inst: InstanceRecord, request: PrivilegedCommandRequest) {
    const found = await this.take(owner, request.host_id ?? '', commandLine(request), request.request_id);
    if (!found) throw new NotFoundException('no saved sudo password for this host');
    return this.dispatch(inst, request, found.password, owner.userId, found.saved);
  }

  /** A one-time ticket made from the saved password, for the owner's own CLI update. An agent's command goes through `approveWithSaved`. */
  async mintWithSaved(owner: VaultOwner, inst: InstanceRecord, scope: Extract<SudoTicketScope, { kind: 'cli_update' }>) {
    const found = await this.take(owner, inst.host_id ?? inst.agent_id, commandLine({ command: 'update', args: [scope.bin] }));
    if (!found) throw new NotFoundException('no saved sudo password for this host');
    return this.tickets.mint({ instance_id: inst.instance_id, agent_id: inst.agent_id, scope, password: found.password, issued_by: owner.userId });
  }

  /** The hosts this person can approve with a saved password. */
  async savedHosts(userId: string, accountIds: readonly string[]): Promise<Set<string>> {
    if (!accountIds.length) return new Set();
    const rows = await this.ds.getRepository(PersonalVaultLogin).createQueryBuilder('login')
      .innerJoin(RuntimeHost, 'host', 'CAST(host.id AS varchar) = login.source_id AND host.account_id = login.account_id AND host.is_active = 1')
      .where('login.user_id = :userId AND login.account_id IN (:...accountIds)', { userId, accountIds: [...accountIds] })
      .andWhere("(login.sudo_state IS NULL OR login.sudo_state <> 'bad_password')")
      .getMany();
    return new Set(rows.map(row => row.source_id));
  }

  /**
   * The owner tries the saved password: sudo on that host runs `true`. The
   * answer is kept on the login (`finish`), so the list and the agents see it.
   */
  async check(owner: VaultOwner, loginId: string, revision: string): Promise<{ status: SudoState | 'offline' | 'unknown'; detail?: string }> {
    const prepared = await withPersonalAccount(this.ds, owner, async em => {
      const row = await em.findOneBy(PersonalVaultLogin, { ...ownerWhere(owner), id: loginId });
      if (!row) throw new NotFoundException('vault_login_missing');
      if (row.revision !== revision) throw new ConflictException('vault_login_changed');
      const login = readLogin(row);
      if (login.kind !== 'host') throw new BadRequestException('vault_login_not_host');
      const inst = this.commands.resolveLiveManagerInstance(login.id);
      if (!inst || inst.account_id !== owner.accountId) return null;
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'sudo_check', { fields: 'password', host_id: login.id }));
      return { inst, hostId: login.id, password: login.password, saved: { id: row.id, encrypted_data: row.encrypted_data } };
    });
    // No manager is connected for that host; nothing was sent or recorded.
    if (!prepared) return { status: 'offline' };
    const { inst, hostId, password, saved } = prepared;
    const created = this.privileged.create({
      account_id: owner.accountId, agent_id: `owner:${owner.userId}`, agent_name: 'password manager', instance_id: inst.instance_id,
      host_id: hostId, hostname: inst.hostname, command: 'true', args: [], cwd: null, reason: 'check the saved sudo password',
    });
    if (!created.ok) return { status: 'unknown' };
    await this.dispatch(inst, created.request, password, owner.userId, saved);
    const ended = await this.privileged.waitForEnd(created.request.request_id, CHECK_WAIT_MS);
    if (ended?.status !== 'done' || ended.ok === null) return { status: 'unknown' };
    const state = sudoStateOf({ ok: ended.ok, output: ended.output, failure: ended.failure }, true);
    return state ? { status: state } : { status: 'unknown', detail: oneLine(ended.output, 300) ?? ended.failure ?? undefined };
  }

  /**
   * The host's result. When it came from a saved password, that password never
   * shows in the output, and what sudo said about it is kept on the login:
   * after a refusal agents stop using it until the owner saves another.
   */
  async finish(requestId: string, instanceId: string, result: SudoResult) {
    const request = this.privileged.get(requestId);
    const saved = request?.instance_id === instanceId ? request.saved_login : null;
    if (!request || !saved) return this.privileged.complete(requestId, instanceId, result);
    const login = readLogin(saved);
    // With a NOPASSWD rule, managers up to 1.6.402 leave the password on the command's stdin.
    const secret = login.kind === 'host' ? login.password : '';
    const output = secret.length >= 4 ? result.output.split(secret).join('***') : result.output;
    const state = sudoStateOf(result, printsNothing(request));
    if (state) await this.remember(request, saved, state);
    // Not sudo's words after all: the command ran and printed them.
    const failure = state && state !== 'ok' ? state : result.failure === 'bad_password' ? 'command_failed' : result.failure;
    return this.privileged.complete(requestId, instanceId, { ...result, output, failure });
  }

  private async remember(request: PrivilegedCommandRequest, saved: SavedSudoLogin, state: SudoState) {
    await this.ds.transaction(async em => {
      // The same stored password only: an edit since the run started is a new one.
      const row = await em.findOneBy(PersonalVaultLogin, saved);
      if (!row) return;
      await em.update(PersonalVaultLogin, saved, { sudo_state: state, sudo_checked_at: new Date() });
      if (state === 'bad_password' && row.sudo_state !== state) {
        await em.insert(PersonalVaultAccessLog, {
          account_id: row.account_id, user_id: row.user_id, login_id: row.id, actor: 'system', action: 'sudo_rejected',
          host_id: request.host_id ?? null, request_id: request.request_id,
        });
      }
    });
    await persistVault(this.ds);
  }
}
