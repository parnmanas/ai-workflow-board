import { EntityManager } from 'typeorm';
import { z } from 'zod';
import { Account, ApiKey, PersonalVaultAccessLog, PersonalVaultLogin, PersonalVaultLoginHost, RuntimeHost, User } from '../../entities';
import { decryptStrict, isEncrypted } from '../../services/encryption.service';
import type { VaultOwner } from './personal-account-transaction';
import { totpInput, type TotpConfig } from './totp';

// What a saved login is, who may use it, and how a use is recorded. The password
// manager (personal-vault.service) and root commands on a Runtime Host
// (agent-manager/host-sudo.service) share this file, so both read a login, check
// a host's grant and log it the same way.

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
  // The password `sudo` asks for on one Runtime Host: the login password of the
  // account its manager runs as. `id` is that host's id, so a host has at most
  // one, and it never moves to another host. sudo reads one line.
  z.object({
    id: z.string().uuid(), kind: z.literal('host'), username: cleanText(256),
    password: z.string().min(1).max(4096).regex(/^[^\0\r\n]*$/),
  }).strict(),
]);
export type VaultLogin = z.infer<typeof vaultLoginInput>;

export function readLogin(row: Pick<PersonalVaultLogin, 'encrypted_data'>): VaultLogin {
  if (!isEncrypted(row.encrypted_data)) throw new Error('Invalid stored login');
  return vaultLoginInput.parse(JSON.parse(decryptStrict(row.encrypted_data)));
}

export const totpOf = (login: VaultLogin): TotpConfig | undefined => 'totp' in login ? login.totp : undefined;
export const profileOf = (login: VaultLogin): string | undefined => 'profile' in login ? login.profile : undefined;
/** Whether this kind of login has a field for one-time codes at all. */
export const keepsOtp = (login: VaultLogin): login is Exclude<VaultLogin, { kind: 'federated' | 'host' }> =>
  login.kind !== 'federated' && login.kind !== 'host';

export const oneLine = (value: unknown, max: number) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) || null;

/** `runtime:<label>:<key>` is how a Runtime Host names the key of one of its runtimes. */
export function runtimeLabel(name: string | null | undefined): string | null {
  return /^runtime:(.*):rt-[0-9a-f]{16}$/.exec(name || '')?.[1] || null;
}

export const ownerWhere = (owner: VaultOwner) => ({ account_id: owner.accountId, user_id: owner.userId });

/** The authenticated Runtime Host key asking for a login. */
export interface VaultCaller { accountId: string; hostId: string; keyId: string }
/** What the caller says about itself — recorded for the owner, never trusted for access. */
export interface VaultRequestContext { sessionId?: string | null; cli?: string | null; command?: string | null; reason?: string | null }

export type VaultLogRow = Pick<PersonalVaultAccessLog, 'account_id' | 'login_id' | 'actor' | 'action'>
  & Partial<Omit<PersonalVaultAccessLog, 'id' | 'created_at'>>;

export function ownerLog(owner: VaultOwner, login_id: string, action: string, extra: Partial<VaultLogRow> = {}): VaultLogRow {
  return { account_id: owner.accountId, user_id: owner.userId, login_id, actor: 'owner', action, ...extra };
}

export function agentLog(caller: VaultCaller, context: VaultRequestContext, login_id: string, action: string, extra: Partial<VaultLogRow> = {}): VaultLogRow {
  return {
    account_id: caller.accountId, login_id, actor: 'agent', action, host_id: caller.hostId, key_id: caller.keyId,
    session_id: oneLine(context.sessionId, 200), cli: oneLine(context.cli, 64), command: oneLine(context.command, 300), ...extra,
  };
}

// The host and key come from authentication. Check the live rows on each read,
// including MCP sessions that were opened before access was revoked.
// The authenticated host must be one of the login's granted hosts, and the key
// must be bound to that same host.
export function grantedLogins(em: EntityManager, caller: VaultCaller) {
  return em.createQueryBuilder(PersonalVaultLogin, 'login')
    .innerJoin(PersonalVaultLoginHost, 'allowed', 'allowed.login_id = CAST(login.id AS varchar) AND allowed.account_id = login.account_id AND allowed.host_id = :hostId', { hostId: caller.hostId })
    .innerJoin(Account, 'account', 'CAST(account.id AS varchar) = login.account_id AND account.owner_user_id = login.user_id AND account.kind = :kind', { kind: 'personal' })
    .innerJoin(User, 'owner', 'CAST(owner.id AS varchar) = login.user_id AND owner.status = :status', { status: 'active' })
    .innerJoin(RuntimeHost, 'host', 'CAST(host.id AS varchar) = allowed.host_id AND host.account_id = login.account_id AND host.is_active = 1')
    .innerJoin(ApiKey, 'k', 'k.id = :keyId AND k.host_id = allowed.host_id AND k.account_id = login.account_id AND k.is_active = 1 AND k.scope IN (:...scopes) AND (k.expires_at IS NULL OR k.expires_at > :now)',
      { keyId: caller.keyId, scopes: ['write', 'full'], now: new Date() })
    .where('login.account_id = :accountId', { accountId: caller.accountId });
}
