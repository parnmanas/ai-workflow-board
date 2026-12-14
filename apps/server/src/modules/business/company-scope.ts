import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, In, IsNull, Not, Raw } from 'typeorm';
import { z } from 'zod';
import { flushSqljs } from '../../db';
import { BusinessCompany } from '../../entities/BusinessCompany';
import { BusinessMailConnection } from '../../entities/BusinessMailConnection';
import { SystemSetting } from '../../entities/SystemSetting';

const preferenceKey = (userId: string) => `business.company.${userId}`;

/** Resolve inside the caller's ownership boundary. Writers lock the company against deletion. */
export async function requireCompany(manager: EntityManager, id: unknown, accounts: string[], lock = false) {
  if (!accounts.length || !z.string().uuid().safeParse(id).success) throw new BadRequestException('회사를 선택하세요.');
  const company = await manager.getRepository(BusinessCompany).findOne({
    where: { id: id as string, account_id: In(accounts) },
    ...(lock && manager.connection.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {}),
  });
  if (!company) throw new NotFoundException('회사를 찾을 수 없습니다.');
  return company;
}

// Marketing also supports standalone, Account-level callers without Business access.
export async function campaignWhere(manager: EntityManager, accounts: string[], companyId?: unknown) {
  if (companyId === undefined) return { account_id: In(accounts) };
  const company = await requireCompany(manager, companyId, accounts);
  return { account_id: company.account_id, id: In(company.campaign_ids) };
}

export async function selectedCompany(ds: DataSource, accounts: string[], userId: string) {
  const saved = await ds.getRepository(SystemSetting).findOneBy({ key: preferenceKey(userId) });
  if (!saved || !z.string().uuid().safeParse(saved.value).success) return null;
  return ds.getRepository(BusinessCompany).findOne({
    where: { id: saved.value, account_id: In(accounts) }, select: ['id', 'account_id'],
  });
}

export async function selectCompany(ds: DataSource, accounts: string[], userId: string, id: unknown) {
  await ds.transaction(async manager => {
    const company = await requireCompany(manager, id, accounts, true);
    await manager.getRepository(SystemSetting).upsert({ key: preferenceKey(userId), value: company.id }, ['key']);
  });
  await flushSqljs(ds);
  return { company_id: id };
}

export interface MailScope { accounts: string[]; companyId: string | null }
/** Legacy internal callers without a company can only see unassigned mail. */
export type MailAccess = MailScope | string[];
export function mailboxScope(access: MailAccess): MailScope {
  return Array.isArray(access) ? { accounts: access, companyId: null } : access;
}
export function connectionScope(row: Pick<BusinessMailConnection, 'account_id' | 'company_id'>): MailScope {
  return { accounts: [row.account_id], companyId: row.company_id };
}

export async function resolveMailScope(ds: DataSource, accounts: string[], userId: string, companyId?: unknown): Promise<MailScope> {
  const company = companyId !== undefined && companyId !== null
    ? await requireCompany(ds.manager, companyId, accounts)
    : await selectedCompany(ds, accounts, userId);
  if (company) return { accounts: [company.account_id], companyId: company.id };
  // Older automation clients have no selector. Never merge mailboxes of distinct companies.
  const bound = await ds.getRepository(BusinessMailConnection).createQueryBuilder('c')
    .select('c.company_id', 'id').distinct(true).where({ account_id: In(accounts), company_id: Not(IsNull()) }).limit(2).getRawMany();
  if (bound.length === 1) {
    const only = await requireCompany(ds.manager, bound[0].id, accounts);
    return { accounts: [only.account_id], companyId: only.id };
  }
  if (bound.length > 1) throw new BadRequestException('company_id로 회사를 선택하세요.');
  // With companies but no assigned connections expose an empty inbox, never unassigned content.
  const first = await ds.getRepository(BusinessCompany).findOne({ where: { account_id: In(accounts) }, order: { created_at: 'ASC' } });
  return first ? { accounts: [first.account_id], companyId: first.id } : { accounts, companyId: null };
}

export function mailboxWhere(access: MailAccess) {
  const { accounts, companyId } = mailboxScope(access);
  return { account_id: In(accounts), company_id: companyId ?? IsNull() };
}

// A saved login is available to its existing companies or for first use. Keep old shared
// credentials usable by their own mailboxes while excluding unrelated names from the picker.
export function mailCredentialWhere(scope: MailScope) {
  const same = scope.companyId ? 'c.company_id = :credentialCompany' : 'c.company_id IS NULL';
  return {
    account_id: In(scope.accounts), provider: 'mail', agent_env: false,
    id: Raw(column => `(NOT EXISTS (SELECT 1 FROM business_mail_connections c WHERE c.credential_id = CAST(${column} AS varchar))
      OR EXISTS (SELECT 1 FROM business_mail_connections c WHERE c.credential_id = CAST(${column} AS varchar) AND ${same}))`,
      { credentialCompany: scope.companyId }),
  };
}

/** Apply to messages AND reply jobs, including secondary conversation lookups. UUID PKs, varchar references. */
export function mailRecordWhere(access: MailAccess) {
  const { accounts, companyId } = mailboxScope(access);
  if (!accounts.length) return { account_id: In<string>([]), connection_id: In<string>([]) };
  const clause = companyId ? 'mb.company_id = :mailCompany' : 'mb.company_id IS NULL';
  return {
    account_id: In(accounts),
    connection_id: Raw(column => `${column} IN (SELECT CAST(mb.id AS varchar) FROM business_mail_connections mb
      WHERE mb.account_id IN (:...mailOwners) AND ${clause})`, { mailOwners: accounts, mailCompany: companyId }),
  };
}
