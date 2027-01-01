import { type DataSource, In } from 'typeorm';
import { z } from 'zod';
import { flushSqljs } from '../../db';
import { Contact } from '../../entities/Contact';
import { ContactCall } from '../../entities/ContactCall';
import type { ContactConnection } from '../../entities/ContactConnection';
import { nowIn } from './contact-days';
import { phoneKey } from './contact-phones';
import type { ContactView } from './contact-view';

/** Calls and text messages of the owner's own phone (docs/contacts.md). They are found by number: whose it is can change any day. */

const DAY_MS = 86_400_000;
/** A phone whose clock is wrong says anything. Older than this nobody had such a phone. */
const FIRST = Date.UTC(2008, 0, 1);
const ROWS = 200;
const chunks = <T>(items: T[]): T[][] => Array.from({ length: Math.ceil(items.length / ROWS) }, (_, at) => items.slice(at * ROWS, (at + 1) * ROWS));

const number = z.string().max(60), at = z.number().int().min(0).max(8.64e15);
/** Strict: a phone that sends more about a message than its number and time has a fault, and is told so before anything is kept. */
export const sentCalls = z.object({
  version: z.literal(1),
  calls: z.array(z.strictObject({ number, at, seconds: z.number().int().min(0).max(10_000_000), direction: z.enum(['in', 'out', 'missed']) })).max(5000).optional(),
  texts: z.array(z.strictObject({ number, at })).max(5000).optional(),
}).refine(input => input.calls || input.texts);
export type SentCalls = z.output<typeof sentCalls>;

/** Every number of these people, as it is shown: one that the owner took away does not count. */
async function numbersOf(ds: DataSource, accountId: string, states: Contact['state'][]): Promise<Set<string>> {
  const people = await ds.getRepository(Contact).find({ where: { account_id: accountId, state: In(states) }, select: ['id', 'view'] });
  return new Set(people.flatMap(person => ((JSON.parse(person.view) as Partial<ContactView>).phones ?? []).map(phone => phoneKey(phone.value))).filter(Boolean));
}

/** Keeps what is about people in the contacts and not known yet; answers how many that were. */
export async function storeCalls(ds: DataSource, { account_id, id: connection_id }: ContactConnection, zone: string, { calls = [], texts = [] }: SentCalls): Promise<number> {
  const known = await numbersOf(ds, account_id, ['active']);
  const rows = [
    ...calls.map(({ direction: way, ...call }) => ({ ...call, kind: 'call' as const, way, seconds: way === 'missed' ? 0 : call.seconds })), ...texts.map(text => ({ ...text, kind: 'text' as const, way: '' as const, seconds: 0 })),
  ].flatMap(({ number, at, ...call }) => {
    const number_key = phoneKey(number);
    if (!known.has(number_key) || at < FIRST || at > Date.now() + DAY_MS) return [];
    const moment = new Date(at).toISOString();
    return [{ ...call, account_id, connection_id, number_key, at: moment, day: nowIn(zone, moment).day }];
  });
  if (!rows.length) return 0;
  const added = await ds.transaction(async manager => {
    const before = await manager.countBy(ContactCall, { account_id });
    for (const part of chunks(rows)) await manager.createQueryBuilder().insert().into(ContactCall).values(part).orIgnore().updateEntity(false).execute();
    return await manager.countBy(ContactCall, { account_id }) - before;
  });
  if (added) await flushSqljs(ds);
  return added;
}

/** The calls of one day with somebody, or the messages. */
export interface CallDay { day: string; kind: 'call' | 'text'; /** The last one. */ at: string; count: number; /** Of calls: all of them together, and how many nobody took. */ seconds: number; missed: number }

export async function callDays(ds: DataSource, accountId: string, phones: string[]): Promise<CallDay[]> {
  const keys = [...new Set(phones.map(phoneKey).filter(Boolean))];
  if (!keys.length) return [];
  const rows = await ds.getRepository(ContactCall).createQueryBuilder('c').select('c.day', 'day').addSelect('c.kind', 'kind').addSelect('MAX(c.at)', 'at').addSelect('COUNT(*)', 'count').addSelect('SUM(c.seconds)', 'seconds')
    .addSelect("SUM(CASE WHEN c.kind = 'call' AND c.seconds = 0 THEN 1 ELSE 0 END)", 'missed')
    .where('c.account_id = :accountId AND c.number_key IN (:...keys)', { accountId, keys }).groupBy('c.day').addGroupBy('c.kind').getRawMany();
  return rows.map(({ day, kind, at, count, seconds, missed }) => ({ day, kind, at, count: Number(count), seconds: Number(seconds), missed: Number(missed) }));
}

/** What is about a number that nobody in the contacts has any more goes, when somebody is deleted for good and every hour. */
export async function forgetCalls(ds: DataSource, accountId?: string): Promise<void> {
  const calls = ds.getRepository(ContactCall);
  const query = calls.createQueryBuilder('c').select('c.account_id', 'account').addSelect('c.number_key', 'number').groupBy('c.account_id').addGroupBy('c.number_key');
  if (accountId) query.where('c.account_id = :accountId', { accountId });
  const kept = new Map<string, string[]>();
  for (const { account, number } of await query.getRawMany<{ account: string; number: string }>()) kept.set(account, [...kept.get(account) ?? [], number]);
  for (const [account_id, numbers] of kept) {
    const known = await numbersOf(ds, account_id, ['active', 'trash']);
    for (const part of chunks(numbers.filter(number => !known.has(number)))) await calls.delete({ account_id, number_key: In(part) });
  }
}
