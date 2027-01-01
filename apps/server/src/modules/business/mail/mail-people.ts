import { Brackets, type DataSource } from 'typeorm';
import { BusinessCompany } from '../../../entities/BusinessCompany';
import { BusinessMailMessage } from '../../../entities/BusinessMailMessage';
import { decryptStrict, keyedDigest } from '../../../services/encryption.service';
import { mailRecordWhere, resolveMailScope } from '../company-scope';
import type { MailContent } from './mail.types';

/**
 * Mail exchanged with somebody, for their card among the contacts (docs/contacts.md). Mail is encrypted at rest, so each row
 * carries keyed digests of the addresses on its other side: finding a person's mail opens none of the others.
 */
const partyKey = (accountId: string, address: string) => keyedDigest('business-mail-party', `${accountId}\n${address.trim().toLowerCase()}`).slice(0, 40);

/** Who sent what came in, and who got what went out. Mail nobody can read has nobody on its other side. */
export function mailParties(accountId: string, direction: BusinessMailMessage['direction'], content: MailContent | null, collected: Date): Pick<BusinessMailMessage, 'party_keys' | 'mailed_at'> {
  const addresses = (!content ? [] : direction === 'inbound' ? [content.from, content.reply_to] : content.to).filter((address): address is string => !!address);
  // The sender wrote the date. One in the future would stay on top of everything.
  const written = Date.parse(content?.date ?? '');
  const at = written > 0 && written < +collected + 86_400_000 ? new Date(written) : collected;
  return { party_keys: ['', ...new Set(addresses.map(address => partyKey(accountId, address))), ''].join('\n'), mailed_at: at.toISOString() };
}

export interface MailWith { id: string; company_id: string | null; direction: BusinessMailMessage['direction']; at: string; subject: string }

/** The newest mail with any of these addresses, in every company whose mailboxes this user may open, and how much there is. */
export async function mailWith(ds: DataSource, accountId: string, userId: string, addresses: string[], limit: number): Promise<{ mail: MailWith[]; total: number }> {
  const keys = [...new Set(addresses.map(address => partyKey(accountId, address)))];
  if (!keys.length) return { mail: [], total: 0 };
  const companies = await ds.getRepository(BusinessCompany).find({ where: { account_id: accountId }, select: ['id'] });
  const found: MailWith[] = [];
  let total = 0;
  for (const company of companies.length ? companies.map(({ id }) => id) : [undefined]) {
    const scope = await resolveMailScope(ds, [accountId], userId, company);
    const [rows, count] = await ds.getRepository(BusinessMailMessage).createQueryBuilder('m').select(['m.id', 'm.direction', 'm.mailed_at', 'm.encrypted_data']).where(mailRecordWhere(scope))
      // Not what is still being sent, nor what nobody knows to have arrived.
      .andWhere('m.status IN (:...done)', { done: ['received', 'accepted'] })
      .andWhere(new Brackets(any => keys.forEach((key, at) => any.orWhere(`m.party_keys LIKE :party${at}`, { [`party${at}`]: `%\n${key}\n%` }))))
      .orderBy('m.mailed_at', 'DESC').addOrderBy('m.id', 'DESC').take(limit).getManyAndCount();
    total += count;
    found.push(...rows.map(row => ({ id: row.id, company_id: scope.companyId, direction: row.direction, at: row.mailed_at, subject: subjectOf(row) })));
  }
  return { mail: found.sort((a, b) => a.at < b.at ? 1 : -1).slice(0, limit), total };
}

/** Mail that can no longer be opened is still mail that was exchanged. */
function subjectOf({ encrypted_data }: BusinessMailMessage): string {
  try { return (JSON.parse(decryptStrict(encrypted_data)) as MailContent).subject ?? ''; } catch { return ''; }
}
