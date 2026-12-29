import { randomBytes } from 'crypto';

const TTL_MS = 15 * 60_000;

/**
 * What an agent's file transfer may touch: one file to read, or one new file to put into a memo. The ticket goes into a request
 * header, never into an address, and works for a quarter of an hour (docs/memos.md).
 */
export type MemoTicket =
  | { kind: 'read'; accountId: string; fileId: string }
  | { kind: 'add'; accountId: string; memoId: string; name: string; mime: string; userId: string; agent: string };

const tickets = new Map<string, { ticket: MemoTicket; until: number }>();

export function issueMemoTicket(ticket: MemoTicket): { token: string; expires_at: string } {
  const now = Date.now();
  for (const [token, entry] of tickets) if (entry.until <= now) tickets.delete(token);
  const token = randomBytes(24).toString('base64url');
  tickets.set(token, { ticket, until: now + TTL_MS });
  return { token, expires_at: new Date(now + TTL_MS).toISOString() };
}

export function memoTicket<K extends MemoTicket['kind']>(token: unknown, kind: K): Extract<MemoTicket, { kind: K }> | null {
  const entry = typeof token === 'string' ? tickets.get(token) : undefined;
  return entry && entry.until > Date.now() && entry.ticket.kind === kind ? entry.ticket as Extract<MemoTicket, { kind: K }> : null;
}

/** An upload counts once. */
export function spendMemoTicket(token: string): void {
  tickets.delete(token);
}
