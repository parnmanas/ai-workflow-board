import { BadRequestException, ConflictException, Injectable, NotFoundException, type OnModuleDestroy, type OnModuleInit, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In } from 'typeorm';
import { z } from 'zod';
import { ApiKey, PersonalVaultAccessLog, PersonalVaultHandoff, PersonalVaultLogin, PersonalVaultLoginHost, PersonalVaultOtpProposal, RuntimeHost } from '../../entities';
import { activityEvents } from '../../services/activity.service';
import { decryptStrict, encrypt, isEncrypted } from '../../services/encryption.service';
import { AgentManagerCommandService } from '../agent-manager/agent-manager-command.service';
import { persistVault, withPersonalAccount, type VaultOwner } from './personal-account-transaction';
import { totpCode, totpInput, type TotpConfig } from './totp';
import {
  agentLog, cardBrand, grantedLogins, isPaymentMethod, keepsOtp, needsApproval, oneLine, ownerLog, ownerWhere, profileOf, readLogin, runtimeLabel, totpOf,
  vaultLabel as label,
  type VaultCaller, type VaultLogin as Login, type VaultLogRow as LogRow, type VaultRequestContext,
} from './vault-login';
import { claimPayments, closePayments, emitPayments, type PaymentEvent } from './vault-payments';

// `hostNames` names the Runtime Host a `host` password belongs to. Its `name` and
// `address` are filled in like an account's, so an older open page can list it.
// A card or bank account is listed by its last four digits; its number stays out.
function metadata(row: PersonalVaultLogin, login: Login, hostIds: string[], hostNames: ReadonlyMap<string, string>) {
  const saved = { id: row.id, revision: row.revision, hostIds, otp: !!totpOf(login) };
  if (login.kind === 'federated') return { ...login, ...saved };
  if (login.kind === 'host') {
    return { kind: login.kind, username: login.username, ...saved, host: login.id, name: hostNames.get(login.id) ?? '', address: '',
      sudo: row.sudo_state, sudoCheckedAt: row.sudo_checked_at };
  }
  if (login.kind === 'card') {
    const { number, cvc, pin, ...fields } = login;
    return { ...fields, ...saved, last4: number.slice(-4), brand: cardBrand(number), hasCvc: !!cvc, hasPin: !!pin };
  }
  if (login.kind === 'bank') {
    const { number, pin, ...fields } = login;
    return { ...fields, ...saved, last4: number.slice(-4), hasPin: !!pin };
  }
  const { password, totp, ...fields } = login;
  return { ...fields, ...saved };
}

const siteOf = (login: Login) => login.kind === 'website' || login.kind === 'federated' ? login.origin : null;
function target(login: Login) {
  if (login.kind === 'host' || isPaymentMethod(login)) return '';
  return 'address' in login ? login.address : login.origin;
}
// An edit may turn a website login into a VPN account, but not a login into a card
// or a host's sudo password: what a host's grant means differs between them.
const family = (login: Login) => login.kind === 'host' ? 'host' : isPaymentMethod(login) ? 'payment' : 'login';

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

const two = (value: number) => String(value).padStart(2, '0');

/**
 * What a login puts in its program's environment: the field's name, the end of
 * its variable's name, and the value. Parts the owner left empty are left out.
 */
function envFields(login: Login): Array<[field: string, suffix: string, value: string]> {
  const filled = (entries: Array<[string, string, string | undefined]>) =>
    entries.filter((entry): entry is [string, string, string] => !!entry[2]);
  switch (login.kind) {
    case 'federated': return [['account', 'ACCOUNT', login.account]];
    case 'card': return filled([
      ['number', 'CARD_NUMBER', login.number], ['exp_month', 'CARD_EXP_MONTH', two(login.expMonth)], ['exp_year', 'CARD_EXP_YEAR', String(login.expYear)],
      ['cvc', 'CARD_CVC', login.cvc], ['holder', 'CARD_HOLDER', login.holder], ['pin', 'CARD_PIN', login.pin],
      ['street', 'BILLING_STREET', login.street], ['city', 'BILLING_CITY', login.city], ['region', 'BILLING_REGION', login.region],
      ['postal', 'BILLING_POSTAL', login.postal], ['country', 'BILLING_COUNTRY', login.country],
    ]);
    case 'bank': return filled([
      ['bank', 'BANK_NAME', login.bank], ['number', 'BANK_NUMBER', login.number], ['holder', 'BANK_HOLDER', login.holder],
      ['routing', 'BANK_ROUTING', login.routing], ['pin', 'BANK_PIN', login.pin],
    ]);
    default: return [['username', 'USERNAME', login.username], ['password', 'PASSWORD', login.password]];
  }
}

const envPrefix = (id: string) => 'PERSONAL_VAULT_' + id.replace(/-/g, '').toUpperCase() + '_';

// PROFILE_DIR is filled in by the manager on the host; the server never knows the path.
function envNames(id: string, login: Login): Record<string, string> {
  const names = Object.fromEntries(envFields(login).map(([field, suffix]) => [field, envPrefix(id) + suffix]));
  if (profileOf(login)) names.profile_dir = envPrefix(id) + 'PROFILE_DIR';
  return names;
}

function issuedFields(login: Login) {
  return [...envFields(login).map(([field]) => field), ...(profileOf(login) ? ['profile'] : [])].join(',');
}

function usableInEnvironment(login: Login) {
  return envFields(login).every(([, , value]) => !value.includes('\0'));
}

// What the agent is told about an item whose every use the owner approves.
function approvalSteps(id: string) {
  return {
    approval: 'each_use',
    request_command: `awb-agent-manager vault-pay request --login ${id} --amount <number> --currency <ISO code> --merchant <who is paid> --purpose <what for> [--url <https checkout page>] [--wait]`,
    run: `awb-agent-manager with-logins --login ${id} --payment <approved request id> -- <command>`,
    result_command: 'awb-agent-manager vault-pay result --request <request id> --outcome <paid|failed|unknown> [--reference <order number>]',
  };
}

/** An https URL without credentials, for the owner's browser window. */
export function vaultBrowserUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function changedFields(before: Login, after: Login): string {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)].filter(key => key !== 'id'));
  return [...keys].filter(key => JSON.stringify((before as any)[key]) !== JSON.stringify((after as any)[key]))
    .map(key => key === 'totp' ? 'otp' : key).sort().join(',');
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
/** What ended while a login was changed: proposals and payment requests of hosts that lost it. */
interface Closed { proposals: ProposalEvent[]; payments: PaymentEvent[] }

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
      const hosts = await em.find(RuntimeHost, { where: { account_id: owner.accountId }, select: ['id', 'name', 'is_active'], order: { name: 'ASC' } });
      const names = new Map(hosts.map(host => [host.id, host.name]));
      const granted = new Map<string, string[]>();
      const grants = await em.find(PersonalVaultLoginHost, { where: { account_id: owner.accountId }, order: { host_id: 'ASC' } });
      for (const grant of grants) granted.set(grant.login_id, [...granted.get(grant.login_id) ?? [], grant.host_id]);
      return {
        logins: rows.map(row => metadata(row, readLogin(row), granted.get(row.id) ?? [], names)),
        // `platform` comes from the manager while it is connected: Windows has no sudo.
        hosts: hosts.filter(host => host.is_active).map(host => ({
          id: host.id, name: host.name, platform: this.commands?.resolveLiveManagerInstance(host.id)?.platform ?? null,
        })),
      };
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
      if (isPaymentMethod(login)) {
        const secret = { number: login.number, ...(login.kind === 'card' && login.cvc ? { cvc: login.cvc } : {}), ...(login.pin ? { pin: login.pin } : {}) };
        await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'reveal', { fields: Object.keys(secret).join(',') }));
        return secret;
      }
      const totp = totpOf(login);
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'reveal', { fields: totp ? 'password,otp' : 'password' }));
      return { password: login.password, ...(totp ? { totp } : {}) };
    });
  }

  // New logins and browser imports arrive with a stable source ID. Retries and old
  // backups never overwrite edits or grant an agent access. Only a host's own
  // password can name the hosts whose agents may use it (`hostIds`) as it is saved.
  add(owner: VaultOwner, entries: Login[], hostIds: readonly string[] = []) {
    if (hostIds.length && (entries.length !== 1 || entries[0].kind !== 'host')) throw new BadRequestException('vault_hosts_not_allowed');
    return withPersonalAccount(this.ds, owner, async em => {
      const owned = entries.filter(login => login.kind === 'host').map(login => login.id);
      await this.requireHosts(em, owner, owned);
      const scope = ownerWhere(owner);
      const existing = await em.find(PersonalVaultLogin, { where: scope, select: ['source_id'] });
      const known = new Set(existing.map(row => row.source_id));
      const insert: Omit<PersonalVaultLogin, 'id'>[] = [];
      for (const login of entries) {
        if (known.has(login.id)) continue;
        known.add(login.id);
        if (known.size > 1000) throw new BadRequestException('vault_login_limit');
        insert.push({ ...scope, source_id: login.id, revision: randomUUID(), agent_host_id: null,
          encrypted_data: encrypt(JSON.stringify(login)), sudo_state: null, sudo_checked_at: null });
      }
      // Chunked saves also respect SQLite's bind parameter limit. One account transaction
      // covers the entire import, including failures partway through.
      if (insert.length) {
        const saved = await em.save(PersonalVaultLogin, insert, { chunk: 80 });
        await em.save(PersonalVaultAccessLog, saved.map(row => ownerLog(owner, row.id, 'create')), { chunk: 80 });
        if (hostIds.length) await this.allowHosts(em, owner, saved[0].id, hostIds);
      }
      return { added: insert.length, skipped: entries.length - insert.length };
    });
  }

  /** Every ID is an active Runtime Host of this account. */
  private async requireHosts(em: EntityManager, owner: VaultOwner, hostIds: readonly string[]) {
    const wanted = [...new Set(hostIds)];
    if (wanted.length && await em.countBy(RuntimeHost, { id: In(wanted), account_id: owner.accountId, is_active: 1 }) !== wanted.length) {
      throw new NotFoundException('vault_host_missing');
    }
  }

  /** Replaces the hosts whose agents may use the login, and records the new set. */
  private async allowHosts(em: EntityManager, owner: VaultOwner, loginId: string, hostIds: readonly string[]) {
    const wanted = [...new Set(hostIds)].sort();
    if (wanted.length > VAULT_LOGIN_HOST_LIMIT) throw new BadRequestException('vault_host_limit');
    await this.requireHosts(em, owner, wanted);
    await em.delete(PersonalVaultLoginHost, { login_id: loginId });
    if (wanted.length) {
      await em.insert(PersonalVaultLoginHost, wanted.map(host_id => ({ login_id: loginId, account_id: owner.accountId, host_id })));
    }
    await em.insert(PersonalVaultAccessLog, ownerLog(owner, loginId, 'access', { detail: wanted.join(',') }));
    return wanted;
  }

  /**
   * Saves a changed login; the owner's edit form and an approved proposal both
   * end here. Editing keeps the hosts the owner allowed: only setHosts changes
   * them. The one exception is a login no process can receive any more; its
   * grants are cleared and the edit record says why. `source` names the Runtime
   * Host whose proposal the owner approved.
   */
  private async applyEdit(em: EntityManager, owner: VaultOwner, row: PersonalVaultLogin, before: Login, next: Login,
    source: Partial<LogRow> = {}, closed: Closed = { proposals: [], payments: [] }) {
    if (JSON.stringify(next) === JSON.stringify(before)) return { changed: false, cleared: false };
    // A host's sudo password stays one; root commands on that host look it up by the host.
    // A card or bank account stays one too: a host's grant releases a login, never those.
    if (family(next) !== family(before)) throw new BadRequestException('vault_login_kind_fixed');
    const hosts = await em.countBy(PersonalVaultLoginHost, { login_id: row.id });
    const cleared = hosts > 0 && !usableInEnvironment(next);
    if (cleared) {
      await em.delete(PersonalVaultLoginHost, { login_id: row.id });
      closed.proposals.push(...await this.closeProposals(em, { login_id: row.id }, 'owner', 'not_granted'));
      closed.payments.push(...await closePayments(em, { login_id: row.id }, 'owner', 'not_granted'));
    } else if (needsApproval(before) && !needsApproval(next)) {
      // The mark was taken off: the login is released on the host's grant again, so nothing waits for an answer.
      closed.payments.push(...await closePayments(em, { login_id: row.id }, 'owner', 'no_approval_needed'));
    }
    await em.update(PersonalVaultLogin, row.id, {
      encrypted_data: encrypt(JSON.stringify(next)), revision: randomUUID(), agent_host_id: null,
      // Nobody has tried the new password yet.
      sudo_state: null, sudo_checked_at: null,
    });
    await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'edit', {
      ...source, fields: changedFields(before, next),
      detail: cleared ? VAULT_EDIT_HOSTS_CLEARED : hosts ? VAULT_EDIT_HOSTS_KEPT : null,
    }));
    return { changed: true, cleared };
  }

  private emitClosed(closed: Closed) {
    this.emitProposals(closed.proposals);
    emitPayments(closed.payments);
  }

  async update(owner: VaultOwner, id: string, revision: string, login: Login) {
    const closed: Closed = { proposals: [], payments: [] };
    const result = await withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      const { cleared } = await this.applyEdit(em, owner, row, readLogin(row), { ...login, id: row.source_id }, {}, closed);
      return cleared ? { saved: true, hostsCleared: 'not_usable_in_env' as const } : { saved: true };
    });
    this.emitClosed(closed);
    return result;
  }

  // Replaces the whole set of Runtime Hosts whose agents may request this login.
  // An empty set means owner only.
  async setHosts(owner: VaultOwner, id: string, revision: string, hostIds: readonly string[]) {
    const closed: Closed = { proposals: [], payments: [] };
    const result = await withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      if (hostIds.length && !usableInEnvironment(readLogin(row))) throw new BadRequestException('vault_login_not_usable_in_env');
      const wanted = await this.allowHosts(em, owner, row.id, hostIds);
      await em.update(PersonalVaultLogin, row.id, { agent_host_id: null, revision: randomUUID() });
      // A host that lost the login can no longer have a key or a payment approved for it.
      closed.proposals.push(...await this.closeProposals(em, { login_id: row.id }, 'owner', 'not_granted', wanted));
      closed.payments.push(...await closePayments(em, { login_id: row.id }, 'owner', 'not_granted', wanted));
      return { saved: true };
    });
    this.emitClosed(closed);
    return result;
  }

  async remove(owner: VaultOwner, id: string, revision: string) {
    const closed: Closed = { proposals: [], payments: [] };
    const result = await withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      closed.proposals.push(...await this.closeProposals(em, { login_id: row.id }, 'owner', 'login_removed'));
      closed.payments.push(...await closePayments(em, { login_id: row.id }, 'owner', 'login_removed'));
      await em.delete(PersonalVaultLoginHost, { login_id: row.id });
      await em.delete(PersonalVaultLogin, row.id);
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'remove'));
      return { removed: true };
    });
    this.emitClosed(closed);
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

  private grantedQuery(em: EntityManager, caller: VaultCaller, ids?: readonly string[]) {
    const query = grantedLogins(em, caller);
    if (ids) query.andWhere('CAST(login.id AS varchar) IN (:...ids)', { ids: ids.length ? [...ids] : [''] });
    return query.orderBy('login.id', 'ASC').getMany();
  }

  async agentMetadata(accountId: string, hostId: string, keyId: string) {
    // A serialized sql.js transaction also keeps a Host from seeing an in-flight grant.
    const { logins, hosts } = await this.ds.transaction(async em => {
      const rows = await this.grantedQuery(em, { accountId, hostId, keyId });
      const logins = rows.map(row => ({ row, login: readLogin(row) }));
      const ids = logins.flatMap(({ login }) => login.kind === 'host' ? [login.id] : []);
      const hosts = ids.length ? await em.find(RuntimeHost, { where: { id: In(ids), account_id: accountId }, select: ['id', 'name', 'hostname'] }) : [];
      return { logins, hosts: new Map(hosts.map(host => [host.id, host])) };
    });
    // A login its owner approves each use of is asked for by itself, never brought along.
    const granted = new Set(logins.filter(({ login }) => !needsApproval(login)).map(({ row }) => row.id));
    return logins.map(({ row, login }) => {
      if (login.kind === 'host') {
        const host = hosts.get(login.id), here = login.id === hostId;
        return { id: row.id, kind: login.kind, name: host?.name ?? '', target: host?.hostname || host?.name || '', this_host: here,
          env: envNames(row.id, login), otp: false, run: `awb-agent-manager with-logins --login ${row.id} -- <command>`,
          use: here ? 'Run a root command here with request_privileged_command; it uses this password without showing it to you.'
            : 'The sudo password of another host: the <command> signs in there (ssh) and writes the password env value to `sudo -S` on its stdin, never on a command line.' };
      }
      // A card or bank account is named by its last digits. Its values come only
      // with a payment the owner approved.
      if (login.kind === 'card') {
        return { id: row.id, kind: login.kind, name: login.name, target: '', brand: cardBrand(login.number), last4: login.number.slice(-4),
          expires: two(login.expMonth) + '/' + login.expYear, env: envNames(row.id, login), otp: false, ...approvalSteps(row.id) };
      }
      if (login.kind === 'bank') {
        return { id: row.id, kind: login.kind, name: login.name, target: '', bank: login.bank, last4: login.number.slice(-4),
          env: envNames(row.id, login), otp: false, ...approvalSteps(row.id) };
      }
      const totp = !!totpOf(login), profile = profileOf(login);
      // A linked sign-in's provider login rides along when this host may use it too,
      // so a program can sign in to the provider again by itself.
      const provider = login.kind === 'federated' && login.providerLogin && granted.has(login.providerLogin) ? login.providerLogin : null;
      return { id: row.id, kind: login.kind, name: label(login), target: target(login), env: envNames(row.id, login), otp: totp,
        ...(login.kind === 'federated' ? { provider: login.provider, provider_login: provider } : {}),
        ...(profile ? { profile, handoff_command: `awb-agent-manager vault-handoff --login ${row.id} --message <what the owner should do>` } : {}),
        run: `awb-agent-manager with-logins --login ${row.id}${provider ? ` --login ${provider}` : ''} -- <command>`,
        // A payment or finance account: the owner approves each use before its password leaves.
        ...(needsApproval(login) ? approvalSteps(row.id) : {}),
        ...(totp ? { otp_command: `awb-agent-manager vault-otp --login ${row.id}` } : {}),
        // The agent never saves a key itself: this hands one to the owner to approve.
        ...(keepsOtp(login) ? { otp_propose_command: `awb-agent-manager vault-propose-otp --login ${row.id} --qr <image file>` } : {}) };
    });
  }

  /**
   * One login program asks for the logins it needs. Each granted login is
   * recorded before any value leaves; if one is not granted, nothing is issued
   * and the refusal is recorded. A card, a bank account and a login marked
   * "approve each use" also need a payment their owner approved (`paymentIds`),
   * which is used up here. The returned token lets that same program ask for
   * one-time codes, and for its owner's help, until it expires.
   */
  async issue(caller: VaultCaller, loginIds: readonly string[], context: VaultRequestContext, paymentIds: readonly string[] = []) {
    const ids = [...new Set(loginIds)];
    const requestId = randomUUID();
    const reason = oneLine(context.reason, 300);
    const payments: PaymentEvent[] = [];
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
        const reasons = Object.fromEntries(denied.map(id => [id, byId.has(id) ? 'not_usable_in_env' : 'not_granted']));
        await em.insert(PersonalVaultAccessLog, denied.map(id => agentLog(caller, context, id, 'denied', { request_id: requestId, detail: reasons[id] })));
        return { denied, reasons };
      }
      const gated = logins.filter(({ login }) => needsApproval(login)).map(({ id }) => id);
      if (gated.length || paymentIds.length) {
        const claim = await claimPayments(em, caller, gated, paymentIds, requestId);
        payments.push(...claim.events);
        if (claim.refused.size || claim.stray.length) {
          await em.insert(PersonalVaultAccessLog, [
            ...[...claim.refused].map(([id, detail]) => agentLog(caller, context, id, 'denied', { request_id: requestId, fields: 'payment', detail })),
            ...claim.stray.map(({ loginId }) => agentLog(caller, context, loginId, 'denied', { request_id: requestId, fields: 'payment', detail: 'payment_mismatch' })),
          ]);
          return { denied: [...claim.refused.keys()], reasons: Object.fromEntries(claim.refused), payments: claim.stray.map(({ id }) => id) };
        }
      }
      const token = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + VAULT_GRANT_TTL_MS);
      const env: Record<string, string> = {};
      for (const { id, login } of logins) {
        for (const [, suffix, value] of envFields(login)) env[envPrefix(id) + suffix] = value;
      }
      await em.insert(PersonalVaultAccessLog, logins.map(({ id, login }) => agentLog(caller, context, id, 'issue', {
        fields: issuedFields(login), detail: reason, request_id: requestId, token_hash: sha256(token), token_expires_at: expiresAt,
      })));
      return {
        env, token, expires_at: expiresAt.toISOString(), request_id: requestId,
        logins: logins.map(({ id, login }) => ({
          id, kind: login.kind, env: envNames(id, login), otp: !!totpOf(login),
          ...(profileOf(login) ? { profile: profileOf(login) } : {}),
          ...(siteOf(login) ? { origin: siteOf(login) } : {}),
        })),
      };
    });
    await persistVault(this.ds);
    emitPayments(payments);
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
        await em.insert(PersonalVaultAccessLog, agentLog(caller, context, loginId, 'denied',
          { fields: 'otp', detail, request_id: check.issued?.request_id ?? null }));
        return { denied: detail };
      };
      if ('denied' in check) return refuse(check.denied);
      const totp = totpOf(check.login);
      if (!totp) return refuse('no_otp');
      const { code, expiresAt } = totpCode(totp);
      await em.insert(PersonalVaultAccessLog, agentLog(caller, context, loginId, 'otp',
        { fields: 'otp', request_id: check.issued.request_id }));
      return { code, expires_at: expiresAt.toISOString() };
    });
    await persistVault(this.ds);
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
        await em.insert(PersonalVaultAccessLog, agentLog(caller, context, input.loginId, 'denied',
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
        await em.insert(PersonalVaultAccessLog, replaced.map(row => agentLog(caller, context, row.login_id, 'handoff_cancelled',
          { request_id: row.request_id, detail: 'replaced' })));
        events.push(...replaced.map(row => this.handoffEvent(row, 'cancelled')));
      }
      if (await em.countBy(PersonalVaultHandoff, { account_id: caller.accountId, status: 'pending' }) >= VAULT_HANDOFF_PENDING_LIMIT) {
        return refuse('too_many_pending');
      }
      const url = input.url ? vaultBrowserUrl(input.url) : siteOf(check.login);
      const row = await em.save(PersonalVaultHandoff, em.create(PersonalVaultHandoff, {
        account_id: caller.accountId, user_id: check.row.user_id, login_id: input.loginId, host_id: caller.hostId, key_id: caller.keyId,
        request_id: check.issued.request_id, session_id: check.issued.session_id, cli: check.issued.cli, command: check.issued.command,
        url, message, status: 'pending', expires_at: new Date(Date.now() + seconds * 1000), resolved_at: null,
      }));
      await em.insert(PersonalVaultAccessLog, agentLog(caller, context, input.loginId, 'handoff',
        { request_id: check.issued.request_id, detail: message }));
      const host = await em.findOne(RuntimeHost, { where: { id: caller.hostId }, select: ['id', 'name'] });
      events.push({ ...this.handoffEvent(row, 'pending'),
        title: `${host?.name ?? 'Runtime Host'}: ${label(check.login)}`, body: message ?? '' });
      return { id: row.id, status: row.status, url: row.url, expires_at: row.expires_at.toISOString() };
    });
    await persistVault(this.ds);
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
    if (events.length) { await persistVault(this.ds); this.emitHandoffs(events); }
    return result;
  }

  /** The program stopped waiting (it gave up or was interrupted). */
  async abandonHandoff(caller: VaultCaller, id: string) {
    const events: HandoffEvent[] = [];
    const result = await this.ds.transaction(async em => {
      const row = await this.callerHandoff(em, caller, id);
      if (row.status === 'pending') {
        await em.update(PersonalVaultHandoff, { id: row.id, status: 'pending' }, { status: 'cancelled', resolved_at: new Date() });
        await em.insert(PersonalVaultAccessLog, agentLog(caller, { sessionId: row.session_id, cli: row.cli, command: row.command }, row.login_id, 'handoff_cancelled',
          { request_id: row.request_id, detail: 'agent' }));
        events.push(this.handoffEvent(row, 'cancelled'));
        return { id: row.id, status: 'cancelled' };
      }
      return { id: row.id, status: row.status };
    });
    await persistVault(this.ds);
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
    if (events.length) { await persistVault(this.ds); this.emitHandoffs(events); }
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
      const login = readLogin(row), profile = profileOf(login);
      if (!profile) throw new BadRequestException('vault_login_has_no_profile');
      const host = await em.findOne(RuntimeHost, { where: { id: hostId, account_id: owner.accountId, is_active: 1 }, select: ['id', 'name'] });
      if (!host) throw new NotFoundException('vault_host_missing');
      const instance = commands.resolveLiveManagerInstance(host.id);
      if (!instance || instance.account_id !== owner.accountId) return null;
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.id, 'open_browser', { host_id: host.id, detail: profile }));
      return { instance, profile, url: siteOf(login) ?? vaultBrowserUrl(target(login)) };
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
      if (events.length) { await persistVault(this.ds); this.emitProposals(events); }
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
        await em.insert(PersonalVaultAccessLog, agentLog(caller, context, input.loginId, 'denied', { fields: 'otp_proposal', detail }));
        return { denied: detail };
      };
      const [row] = await this.grantedQuery(em, caller, [input.loginId]);
      if (!row) return refuse('not_granted');
      const login = readLogin(row);
      // A linked sign-in and a host's sudo password have no one-time codes of their own.
      if (!keepsOtp(login)) return refuse('no_otp_field');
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
      await em.insert(PersonalVaultAccessLog, agentLog(caller, context, row.id, 'otp_proposal', { fields: 'otp', request_id: proposal.id }));
      const host = await em.findOne(RuntimeHost, { where: { id: caller.hostId }, select: ['id', 'name'] });
      events.push({ ...this.proposalEvent(proposal, 'pending'), title: `${host?.name ?? 'Runtime Host'}: ${label(login)}` });
      return {
        id: proposal.id, status: proposal.status, confirmation_code: data.code, expires_at: proposal.expires_at.toISOString(),
        login: row.id, issuer: data.issuer, account: data.account,
        algorithm: data.totp.algorithm, digits: data.totp.digits, period: data.totp.period, replaces_existing: !!totpOf(login),
      };
    });
    await persistVault(this.ds);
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
    if (events.length) { await persistVault(this.ds); this.emitProposals(events); }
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
    await persistVault(this.ds);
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
      const hasOtp = new Map(logins.map(row => [row.id, !!totpOf(readLogin(row))] as const));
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
    if (events.length) { await persistVault(this.ds); this.emitProposals(events); }
    return result;
  }

  /**
   * The owner approves a proposal, which saves its key on the login through the
   * same path as the owner's own edit, or declines it. Either way it is used up.
   */
  async resolveOtpProposal(owner: VaultOwner, id: string, outcome: 'approved' | 'declined') {
    const events: ProposalEvent[] = [];
    const payments: PaymentEvent[] = [];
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
      if (!login || !before || !keepsOtp(before) || !granted) {
        events.push(...await this.closeProposals(em, { id: row.id }, 'owner', login ? 'not_granted' : 'login_removed'));
        return { id: row.id, status: 'cancelled', changed: false };
      }
      const { totp } = readProposal(row);
      await close('approved');
      const source = this.proposalContext(row);
      const { changed } = await this.applyEdit(em, owner, login, before, { ...before, totp }, source, { proposals: events, payments });
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, login.id, 'otp_proposal_approved', { fields: 'otp', ...source, detail: changed ? null : 'unchanged' }));
      events.push(this.proposalEvent(row, 'approved'));
      return { id: row.id, status: 'approved', changed: true };
    });
    this.emitClosed({ proposals: events, payments });
    return result;
  }
}
