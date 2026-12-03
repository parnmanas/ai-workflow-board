import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import { Account, ApiKey, PersonalVaultLogin, RuntimeHost, User } from '../../entities';
import type { ResolvedAgentEnv } from '../../common/credential-agent-env';
import { decryptStrict, encrypt, isEncrypted } from '../../services/encryption.service';
import { withPersonalAccount } from './personal-account-transaction';
import type { SiteOwner } from './site-access-protocol';

const cleanText = (max: number) => z.string().trim().max(max).regex(/^[^\u0000-\u001f\u007f]*$/);
const httpsOrigin = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch { return false; }
});
const loginFields = { id: z.string().uuid(), username: z.string().max(1024), password: z.string().min(1).max(4096) };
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

function metadata(row: PersonalVaultLogin, login: Login) {
  const { password, ...fields } = login;
  return { ...fields, id: row.id, revision: row.revision, hostId: row.agent_host_id };
}

function envNames(id: string) {
  const prefix = 'PERSONAL_VAULT_' + id.replace(/-/g, '').toUpperCase();
  return { username: prefix + '_USERNAME', password: prefix + '_PASSWORD' };
}

function usableInEnvironment(login: Login) {
  return !login.username.includes('\0') && !login.password.includes('\0');
}

const ownerWhere = (owner: SiteOwner) => ({ account_id: owner.accountId, user_id: owner.userId });

@Injectable()
export class PersonalVaultService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  list(owner: SiteOwner) {
    return withPersonalAccount(this.ds, owner, async em => {
      const rows = await em.findBy(PersonalVaultLogin, ownerWhere(owner));
      const hosts = await em.find(RuntimeHost, { where: { account_id: owner.accountId, is_active: 1 }, select: ['id', 'name'], order: { name: 'ASC' } });
      return { logins: rows.map(row => metadata(row, readLogin(row))), hosts };
    }, false);
  }

  private async current(em: EntityManager, owner: SiteOwner, id: string, revision: string) {
    const row = await em.findOneBy(PersonalVaultLogin, { ...ownerWhere(owner), id });
    if (!row) throw new NotFoundException('vault_login_missing');
    if (row.revision !== revision) throw new ConflictException('vault_login_changed');
    return row;
  }

  reveal(owner: SiteOwner, id: string, revision: string) {
    return withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      return { password: readLogin(row).password };
    }, false);
  }

  // New logins and browser imports arrive with a stable source ID. Retries and old
  // backups never overwrite edits or grant an agent access.
  add(owner: SiteOwner, entries: Login[]) {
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
      if (insert.length) await em.save(PersonalVaultLogin, insert, { chunk: 80 });
      return { added: insert.length, skipped: entries.length - insert.length };
    });
  }

  update(owner: SiteOwner, id: string, revision: string, login: Login) {
    return withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      const next = { ...login, id: row.source_id };
      if (JSON.stringify(next) !== JSON.stringify(readLogin(row))) {
        await em.update(PersonalVaultLogin, row.id, {
          encrypted_data: encrypt(JSON.stringify(next)), revision: randomUUID(), agent_host_id: null,
        });
      }
      return { saved: true };
    });
  }

  allowHost(owner: SiteOwner, id: string, revision: string, hostId: string | null) {
    return withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      if (hostId && !usableInEnvironment(readLogin(row))) throw new BadRequestException('vault_login_not_usable_in_env');
      if (hostId && !await em.existsBy(RuntimeHost, { id: hostId, account_id: owner.accountId, is_active: 1 })) {
        throw new NotFoundException('vault_host_missing');
      }
      await em.update(PersonalVaultLogin, row.id, { agent_host_id: hostId, revision: randomUUID() });
      return { saved: true };
    });
  }

  remove(owner: SiteOwner, id: string, revision: string) {
    return withPersonalAccount(this.ds, owner, async em => {
      const row = await this.current(em, owner, id, revision);
      await em.delete(PersonalVaultLogin, row.id);
      return { removed: true };
    });
  }

  // The host and key come from authentication. Check the live rows on each read,
  // including MCP sessions that were opened before access was revoked.
  private grantedRows(accountId: string, hostId: string, keyId: string) {
    // A serialized sql.js transaction also keeps a Host from seeing an in-flight grant.
    return this.ds.transaction(em => em.createQueryBuilder(PersonalVaultLogin, 'login')
      .innerJoin(Account, 'account', 'CAST(account.id AS varchar) = login.account_id AND account.owner_user_id = login.user_id AND account.kind = :kind', { kind: 'personal' })
      .innerJoin(User, 'owner', 'CAST(owner.id AS varchar) = login.user_id AND owner.status = :status', { status: 'active' })
      .innerJoin(RuntimeHost, 'host', 'CAST(host.id AS varchar) = login.agent_host_id AND host.account_id = login.account_id AND host.is_active = 1')
      .innerJoin(ApiKey, 'k', 'k.id = :keyId AND k.host_id = login.agent_host_id AND k.account_id = login.account_id AND k.is_active = 1 AND k.scope IN (:...scopes) AND (k.expires_at IS NULL OR k.expires_at > :now)',
        { keyId, scopes: ['write', 'full'], now: new Date() })
      .where('login.account_id = :accountId AND login.agent_host_id = :hostId', { accountId, hostId })
      .orderBy('login.id', 'ASC').getMany());
  }

  async agentMetadata(accountId: string, hostId: string, keyId: string) {
    const rows = await this.grantedRows(accountId, hostId, keyId);
    return rows.map(row => {
      const login = readLogin(row);
      return { id: row.id, kind: login.kind, name: login.kind === 'website' ? login.origin : login.name,
        target: login.kind === 'website' ? login.origin : login.address, env: envNames(row.id) };
    });
  }

  async addAgentEnv(accountId: string, hostId: string, keyId: string, result: ResolvedAgentEnv) {
    for (const row of await this.grantedRows(accountId, hostId, keyId)) {
      const names = envNames(row.id);
      try {
        const login = readLogin(row);
        if (!usableInEnvironment(login)) {
          result.skipped.push({ credential_id: row.id, name: row.id, reason: 'login cannot be passed to a process environment' });
          continue;
        }
        result.env[names.username] = login.username;
        result.env[names.password] = login.password;
        result.sources.push({ credential_id: row.id, name: row.id, scope: 'account', env_names: Object.values(names) });
      } catch {
        result.skipped.push({ credential_id: row.id, name: row.id, reason: 'personal login could not be decrypted' });
      }
    }
  }
}
