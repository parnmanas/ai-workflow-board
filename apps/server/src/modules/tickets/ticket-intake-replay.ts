/**
 * Assistant intake idempotency (docs/app-modes.md "비서 접수 · 재시도").
 *
 * The Assistant sends `operational_dedupe_key: "intake:<uuid>"` with a ticket
 * it files. The existing unique index on that column already stops a second
 * row; this turns the retry into "here is the ticket you already made"
 * instead of a 500 — but only for the same account and the same person.
 * Anyone else gets 409 and learns nothing about the existing ticket.
 * Other dedupe keys (outreach, marketing feedback) keep their behaviour.
 */
export const INTAKE_KEY_PATTERN = /^intake:[A-Za-z0-9-]{8,80}$/;

export function intakeKeyOf(body: unknown): string | null {
  const key = (body as { operational_dedupe_key?: unknown } | null)?.operational_dedupe_key;
  return typeof key === 'string' && INTAKE_KEY_PATTERN.test(key) ? key : null;
}

export function isUniqueViolation(error: unknown): boolean {
  const value = error as { code?: string; errno?: number; message?: string; driverError?: { code?: string; errno?: number; message?: string } } | null;
  const driver = value?.driverError;
  const code = driver?.code ?? value?.code;
  const message = driver?.message ?? value?.message ?? '';
  return code === '23505' || code === 'SQLITE_CONSTRAINT_UNIQUE' || /unique constraint failed|UNIQUE constraint/i.test(message);
}

export type IntakeReplay = 'replay' | 'conflict';

/** Replay only to the account and person that made the ticket. */
export function intakeReplayDecision(
  existing: { account_id: string; created_by_id: string | null | undefined },
  accountId: string,
  actorId: string,
): IntakeReplay {
  return !!actorId && existing.account_id === accountId && existing.created_by_id === actorId ? 'replay' : 'conflict';
}
