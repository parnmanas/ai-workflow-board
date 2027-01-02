import { Injectable, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In } from 'typeorm';
import { currencyExponent, formatMinorAmount, MAX_MINOR_AMOUNT, normalizeCurrency } from '../../common/marketing/money';
import { ApiKey, PersonalVaultAccessLog, PersonalVaultLogin, PersonalVaultLoginHost, PersonalVaultPayment, RuntimeHost } from '../../entities';
import { activityEvents } from '../../services/activity.service';
import { persistVault, withPersonalAccount, type VaultOwner } from './personal-account-transaction';
import {
  agentLog, grantedLogin, needsApproval, oneLine, ownerLog, ownerWhere, readLogin, runtimeLabel, vaultLabel,
  type VaultCaller, type VaultLogRow, type VaultRequestContext,
} from './vault-login';

// Payments with a saved card or bank account, and uses of a login its owner
// marked "approve each use" (docs/site-access-security.md).
//
// A host's grant lets its agents ask; it never releases such an item. An agent
// states what it wants to pay (amount, merchant, purpose), the owner approves
// that one request on the password manager screen, and the item's values then
// leave once, for the program that presents the approved request to with-logins.
// The agent reports what came of it; a payment nobody reported on is marked
// "unknown" for the owner to settle. There is no agent or MCP route that
// approves. What the agent states is shown and recorded, not enforced: the card
// itself does not know the approved amount.

// How long the owner has to answer, unless the agent asks for another time.
export const VAULT_PAYMENT_DEFAULT_SECONDS = 30 * 60;
export const VAULT_PAYMENT_MAX_SECONDS = 24 * 3600;
// How long the program has to collect the values of an approved payment.
export const VAULT_PAYMENT_USE_MS = 15 * 60_000;
// How long the agent has to say what came of it before the payment is "unknown".
export const VAULT_PAYMENT_RESULT_MS = 30 * 60_000;
// Requests waiting in one account, and requests one Runtime Host may make in an hour.
export const VAULT_PAYMENT_PENDING_LIMIT = 10;
export const VAULT_PAYMENT_HOURLY_LIMIT = 20;
const PAYMENT_PAGE_LIMIT = 50;
const SWEEP_MS = 60_000;

export type PaymentStatus = 'pending' | 'approved' | 'declined' | 'cancelled' | 'expired' | 'issued' | 'paid' | 'failed' | 'unknown';
// The states with a running clock, and the states after the values left.
const TIMED: PaymentStatus[] = ['pending', 'approved', 'issued'];
const AFTER_ISSUE: PaymentStatus[] = ['issued', 'paid', 'failed', 'unknown'];

export interface PaymentEvent { user_id: string; account_id: string; payment_id: string; login_id: string; status: PaymentStatus; title?: string; body?: string }
type PaymentScope = Partial<Pick<PersonalVaultPayment, 'id' | 'account_id' | 'user_id' | 'login_id' | 'host_id' | 'key_id'>>;

/** What the agent asking for a payment says about it and itself. */
export interface VaultPaymentInput {
  loginId: string; amount: string; currency: string; merchant: string; purpose?: string | null; url?: string | null;
  timeoutSeconds?: number; sessionId?: string | null; cli?: string | null;
}
export interface VaultPaymentResultInput { outcome: 'paid' | 'failed' | 'unknown'; reference?: string | null; amount?: string | null; note?: string | null }

/** "12.99" in USD is 1299; null when the text is not an amount that currency can have. */
export function decimalToMinor(text: string, currency: string): number | null {
  const match = /^(\d{1,13})(?:\.(\d{1,6}))?$/.exec(String(text ?? '').trim());
  if (!match) return null;
  const exponent = currencyExponent(currency), fraction = match[2] ?? '';
  // "1000.50 KRW" names an amount the currency does not have; trailing zeros are only a way of writing it.
  if (/[1-9]/.test(fraction.slice(exponent))) return null;
  const minor = Number(match[1]) * 10 ** exponent + Number(fraction.slice(0, exponent).padEnd(exponent, '0') || 0);
  return Number.isSafeInteger(minor) && minor <= MAX_MINOR_AMOUNT ? minor : null;
}

/** 1299 in USD is "12.99", for the screen to format in the reader's language. */
export function minorToDecimal(minor: number, currency: string): string {
  const exponent = currencyExponent(currency);
  if (!exponent) return String(minor);
  const text = String(minor).padStart(exponent + 1, '0');
  return text.slice(0, -exponent) + '.' + text.slice(-exponent);
}

function currencyOf(value: unknown): string | null {
  try { return normalizeCurrency(value); } catch { return null; }
}

export function emitPayments(events: readonly PaymentEvent[]) {
  const timestamp = new Date().toISOString();
  for (const event of events) activityEvents.emit('vault_payment', { ...event, timestamp });
}

const eventOf = (row: PersonalVaultPayment, status: PaymentStatus): PaymentEvent =>
  ({ user_id: row.user_id, account_id: row.account_id, payment_id: row.id, login_id: row.login_id, status });

const requester = (row: PersonalVaultPayment): Partial<VaultLogRow> =>
  ({ host_id: row.host_id, key_id: row.key_id, session_id: row.session_id, cli: row.cli, request_id: row.id });

// The sweep, the owner's screen, the agent's poll and a with-logins request can all
// reach the same payment at once. The row lock makes the later ones wait and then
// see what the first one did; sql.js runs one transaction at a time.
const rowLock = (em: EntityManager) => em.connection.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {};

/**
 * Moves on what ran out of time: an unanswered request and an unused approval
 * expire, and a payment whose agent never said what came of it becomes "unknown".
 */
export async function expirePayments(em: EntityManager, where: PaymentScope): Promise<PaymentEvent[]> {
  const now = new Date();
  const rows = (await em.find(PersonalVaultPayment, { where: { ...where, status: In(TIMED) }, order: { id: 'ASC' }, ...rowLock(em) }))
    .filter(row => row.expires_at.getTime() <= now.getTime());
  const events: PaymentEvent[] = [];
  for (const row of rows) {
    const silent = row.status === 'issued';
    await em.update(PersonalVaultPayment, { id: row.id, status: row.status },
      silent ? { status: 'unknown', settled_at: now, settled_by: 'system' } : { status: 'expired', resolved_at: now });
    await em.insert(PersonalVaultAccessLog, {
      account_id: row.account_id, user_id: row.user_id, login_id: row.login_id, actor: 'system',
      action: silent ? 'payment_unknown' : 'payment_expired', detail: row.status === 'approved' ? 'unused' : null, ...requester(row),
    });
    events.push(eventOf(row, silent ? 'unknown' : 'expired'));
  }
  return events;
}

/** Ends requests whose values have not left yet. `keepHosts` spares the hosts that still have the item. */
export async function closePayments(em: EntityManager, where: PaymentScope, actor: 'owner' | 'agent', detail: string,
  keepHosts?: readonly string[]): Promise<PaymentEvent[]> {
  const rows = (await em.find(PersonalVaultPayment, { where: { ...where, status: In(['pending', 'approved']) }, order: { id: 'ASC' }, ...rowLock(em) }))
    .filter(row => !keepHosts?.includes(row.host_id));
  if (!rows.length) return [];
  await em.update(PersonalVaultPayment, { id: In(rows.map(row => row.id)), status: In(['pending', 'approved']) }, { status: 'cancelled', resolved_at: new Date() });
  await em.insert(PersonalVaultAccessLog, rows.map(row => ({
    account_id: row.account_id, user_id: actor === 'agent' ? null : row.user_id, login_id: row.login_id, actor,
    action: 'payment_cancelled', detail, ...requester(row),
  })));
  return rows.map(row => eventOf(row, 'cancelled'));
}

const REFUSED_BY_STATUS: Record<string, string> = {
  pending: 'payment_not_approved', declined: 'payment_declined', cancelled: 'payment_cancelled', expired: 'payment_expired',
  issued: 'payment_used', paid: 'payment_used', failed: 'payment_used', unknown: 'payment_used',
};

/**
 * A with-logins request presents approved payments, one for each login that
 * needs its owner's approval (`gated`). `refused` says why a login gets nothing;
 * `stray` are presented payments that belong to none of them. When both are
 * empty every payment was marked used, inside the caller's transaction and
 * before any value leaves, so one approval releases the values once.
 */
export async function claimPayments(em: EntityManager, caller: VaultCaller, gated: readonly string[], paymentIds: readonly string[], requestId: string) {
  const events = await expirePayments(em, { account_id: caller.accountId });
  const ids = [...new Set(paymentIds)];
  const rows = ids.length ? await em.find(PersonalVaultPayment, {
    where: { id: In(ids), account_id: caller.accountId, host_id: caller.hostId, key_id: caller.keyId }, order: { created_at: 'DESC' }, ...rowLock(em),
  }) : [];
  const refused = new Map<string, string>();
  const claimed: PersonalVaultPayment[] = [];
  for (const id of gated) {
    const own = rows.filter(row => row.login_id === id);
    const approved = own.find(row => row.status === 'approved');
    if (approved) claimed.push(approved);
    else refused.set(id, own.length ? REFUSED_BY_STATUS[own[0].status] ?? 'payment_not_approved' : 'payment_required');
  }
  // A payment for a login this request does not ask for, or one of another host or key.
  const stray = ids.filter(id => !rows.some(row => row.id === id && gated.includes(row.login_id)))
    .map(id => ({ id, loginId: rows.find(row => row.id === id)?.login_id ?? null }));
  if (refused.size || stray.length) return { refused, stray, events };
  const now = new Date();
  for (const row of claimed) {
    await em.update(PersonalVaultPayment, { id: row.id, status: 'approved' },
      { status: 'issued', issued_at: now, issue_request_id: requestId, expires_at: new Date(now.getTime() + VAULT_PAYMENT_RESULT_MS) });
    events.push(eventOf(row, 'issued'));
  }
  return { refused, stray, events };
}

@Injectable()
export class VaultPaymentService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  // Requests also expire when somebody reads them. The timer is for the ones nobody
  // is looking at: their owner's screen and the waiting agent hear of it within a minute.
  onModuleInit() {
    this.timer = setInterval(() => { void this.sweep(); }, SWEEP_MS);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async sweep() {
    try {
      const events = await this.ds.transaction(em => expirePayments(em, {}));
      if (events.length) { await persistVault(this.ds); emitPayments(events); }
    } catch { /* the database is closing or not ready; the next read expires them */ }
  }

  private agentView(row: PersonalVaultPayment) {
    return {
      id: row.id, status: row.status, login: row.login_id, amount: minorToDecimal(row.amount_minor, row.currency), currency: row.currency,
      merchant: row.merchant, expires_at: row.expires_at.toISOString(), resolved_at: row.resolved_at?.toISOString() ?? null,
      issued_at: row.issued_at?.toISOString() ?? null, settled_at: row.settled_at?.toISOString() ?? null,
    };
  }

  /**
   * An agent on a Runtime Host that may ask for `loginId` states a payment. The
   * owner is notified; nothing is released until the owner approves it.
   */
  async request(caller: VaultCaller, input: VaultPaymentInput) {
    const context: VaultRequestContext = { sessionId: input.sessionId, cli: input.cli };
    const events: PaymentEvent[] = [];
    const result = await this.ds.transaction(async em => {
      events.push(...await expirePayments(em, { account_id: caller.accountId }));
      const refuse = async (detail: string) => {
        await em.insert(PersonalVaultAccessLog, agentLog(caller, context, input.loginId, 'denied', { fields: 'payment', detail }));
        return { denied: detail };
      };
      const row = await grantedLogin(em, caller, input.loginId);
      if (!row) return refuse('not_granted');
      const login = readLogin(row);
      // A login without the mark is issued on the host's grant; there is nothing to approve.
      if (!needsApproval(login)) return refuse('no_approval_needed');
      const currency = currencyOf(input.currency);
      const amount = currency ? decimalToMinor(input.amount, currency) : null;
      const merchant = oneLine(input.merchant, 200);
      if (!currency || amount === null || !merchant) return refuse('invalid_payment');
      const recent = await em.find(PersonalVaultAccessLog, {
        where: { account_id: caller.accountId, host_id: caller.hostId, action: 'payment_request' },
        order: { created_at: 'DESC' }, take: VAULT_PAYMENT_HOURLY_LIMIT, select: ['id', 'created_at'],
      });
      if (recent.length >= VAULT_PAYMENT_HOURLY_LIMIT && recent[recent.length - 1].created_at.getTime() > Date.now() - 3_600_000) {
        return refuse('too_many_requests');
      }
      if (await em.countBy(PersonalVaultPayment, { account_id: caller.accountId, status: 'pending' }) >= VAULT_PAYMENT_PENDING_LIMIT) {
        return refuse('too_many_pending');
      }
      const seconds = Math.min(VAULT_PAYMENT_MAX_SECONDS, Math.max(60, Math.floor(input.timeoutSeconds ?? VAULT_PAYMENT_DEFAULT_SECONDS)));
      const payment = await em.save(PersonalVaultPayment, em.create(PersonalVaultPayment, {
        account_id: caller.accountId, user_id: row.user_id, login_id: row.id, host_id: caller.hostId, key_id: caller.keyId,
        session_id: oneLine(input.sessionId, 200), cli: oneLine(input.cli, 64),
        amount_minor: amount, currency, merchant, purpose: oneLine(input.purpose, 300), url: input.url ?? null,
        status: 'pending', expires_at: new Date(Date.now() + seconds * 1000),
        resolved_at: null, issued_at: null, issue_request_id: null, settled_at: null, settled_by: null, paid_minor: null, reference: null, note: null,
      }));
      await em.insert(PersonalVaultAccessLog, agentLog(caller, context, row.id, 'payment_request', { request_id: payment.id }));
      const host = await em.findOne(RuntimeHost, { where: { id: caller.hostId }, select: ['id', 'name'] });
      events.push({ ...eventOf(payment, 'pending'), title: `${host?.name ?? 'Runtime Host'}: ${vaultLabel(login)}`,
        body: `${formatMinorAmount(amount, currency)} · ${merchant}` });
      return this.agentView(payment);
    });
    await persistVault(this.ds);
    emitPayments(events);
    return result;
  }

  private async callerPayment(em: EntityManager, caller: VaultCaller, id: string) {
    const row = await em.findOne(PersonalVaultPayment, { where: { id, account_id: caller.accountId, host_id: caller.hostId, key_id: caller.keyId }, ...rowLock(em) });
    if (!row) throw new NotFoundException('vault_payment_missing');
    return row;
  }

  /** What became of a payment this host key asked for. */
  async status(caller: VaultCaller, id: string) {
    const events: PaymentEvent[] = [];
    const result = await this.ds.transaction(async em => {
      await this.callerPayment(em, caller, id);
      events.push(...await expirePayments(em, { id }));
      return this.agentView(await this.callerPayment(em, caller, id));
    });
    if (events.length) { await persistVault(this.ds); emitPayments(events); }
    return result;
  }

  /** The agent takes its request back, before the values left. */
  async cancel(caller: VaultCaller, id: string) {
    const events: PaymentEvent[] = [];
    const result = await this.ds.transaction(async em => {
      const row = await this.callerPayment(em, caller, id);
      events.push(...await closePayments(em, { id: row.id, account_id: caller.accountId, host_id: caller.hostId, key_id: caller.keyId }, 'agent', 'agent'));
      return this.agentView(await this.callerPayment(em, caller, id));
    });
    await persistVault(this.ds);
    emitPayments(events);
    return result;
  }

  /**
   * The agent says what came of a payment whose values it received: paid, not
   * paid, or that it cannot tell. The owner's own record, once made, stands.
   */
  async result(caller: VaultCaller, id: string, input: VaultPaymentResultInput) {
    const events: PaymentEvent[] = [];
    const result = await this.ds.transaction(async em => {
      await this.callerPayment(em, caller, id);
      events.push(...await expirePayments(em, { id }));
      const row = await this.callerPayment(em, caller, id);
      const context: VaultRequestContext = { sessionId: row.session_id, cli: row.cli };
      const refuse = async (detail: string) => {
        await em.insert(PersonalVaultAccessLog, agentLog(caller, context, row.login_id, 'denied', { fields: 'payment_result', detail, request_id: row.id }));
        return { denied: detail };
      };
      if (!AFTER_ISSUE.includes(row.status as PaymentStatus)) return refuse('payment_not_used');
      if (row.settled_by === 'owner' || row.status === 'paid' || row.status === 'failed') return refuse('already_settled');
      const paid = input.outcome === 'paid' && input.amount ? decimalToMinor(input.amount, row.currency) : null;
      if (input.outcome === 'paid' && input.amount && paid === null) return refuse('invalid_payment');
      await em.update(PersonalVaultPayment, { id: row.id, status: row.status }, {
        status: input.outcome, settled_at: new Date(), settled_by: 'agent', paid_minor: paid,
        reference: oneLine(input.reference, 200), note: oneLine(input.note, 300),
      });
      await em.insert(PersonalVaultAccessLog, agentLog(caller, context, row.login_id, 'payment_result', { request_id: row.id, detail: input.outcome }));
      events.push(eventOf(row, input.outcome));
      return this.agentView(await this.callerPayment(em, caller, id));
    });
    await persistVault(this.ds);
    emitPayments(events);
    return result;
  }

  /**
   * The owner's payments: what waits for an answer or a result first, oldest
   * first, then the latest that ended. Labels of cards and logins come from
   * the vault list the screen already has.
   */
  async list(owner: VaultOwner) {
    const events: PaymentEvent[] = [];
    const result = await withPersonalAccount(this.ds, owner, async em => {
      events.push(...await expirePayments(em, ownerWhere(owner)));
      const open = await em.find(PersonalVaultPayment, {
        where: { ...ownerWhere(owner), status: In(['pending', 'approved', 'issued', 'unknown']) }, order: { created_at: 'ASC' }, take: 200,
      });
      const ended = await em.find(PersonalVaultPayment, {
        where: { ...ownerWhere(owner), status: In(['declined', 'cancelled', 'expired', 'paid', 'failed']) }, order: { created_at: 'DESC' }, take: PAYMENT_PAGE_LIMIT,
      });
      const rows = [...open, ...ended];
      // `now` lets the screen count remaining time on the server's clock.
      if (!rows.length) return { payments: [], now: new Date() };
      const hosts = await em.find(RuntimeHost, { where: { id: In([...new Set(rows.map(row => row.host_id))]), account_id: owner.accountId }, select: ['id', 'name'] });
      const keys = await em.find(ApiKey, { where: { id: In([...new Set(rows.map(row => row.key_id))]), account_id: owner.accountId }, select: ['id', 'name'] });
      const hostName = new Map(hosts.map(host => [host.id, host.name]));
      const keyLabel = new Map(keys.map(key => [key.id, runtimeLabel(key.name)]));
      return { payments: rows.map(row => ({
        id: row.id, login_id: row.login_id, status: row.status,
        amount: minorToDecimal(row.amount_minor, row.currency), currency: row.currency, merchant: row.merchant, purpose: row.purpose, url: row.url,
        host: { id: row.host_id, name: hostName.get(row.host_id) ?? null }, agent: keyLabel.get(row.key_id) ?? null,
        session_id: row.session_id, cli: row.cli, created_at: row.created_at, expires_at: row.expires_at,
        resolved_at: row.resolved_at, issued_at: row.issued_at, settled_at: row.settled_at, settled_by: row.settled_by,
        paid: row.paid_minor === null || row.paid_minor === undefined ? null : minorToDecimal(row.paid_minor, row.currency),
        reference: row.reference, note: row.note,
      })), now: new Date() };
    }, false);
    // The list is a read; an expiry it found is still written and announced.
    if (events.length) { await persistVault(this.ds); emitPayments(events); }
    return result;
  }

  private async ownerPayment(em: EntityManager, owner: VaultOwner, id: string) {
    const row = await em.findOne(PersonalVaultPayment, { where: { ...ownerWhere(owner), id }, ...rowLock(em) });
    if (!row) throw new NotFoundException('vault_payment_missing');
    return row;
  }

  /**
   * The owner approves one request, which lets its program collect the values
   * once, or declines it. Declining also takes back an approval the program has
   * not used yet.
   */
  async resolve(owner: VaultOwner, id: string, outcome: 'approved' | 'declined') {
    const events: PaymentEvent[] = [];
    const result = await withPersonalAccount(this.ds, owner, async em => {
      events.push(...await expirePayments(em, { ...ownerWhere(owner), id }));
      const row = await this.ownerPayment(em, owner, id);
      if (outcome === 'declined' && (row.status === 'pending' || row.status === 'approved')) {
        await em.update(PersonalVaultPayment, { id: row.id, status: row.status }, { status: 'declined', resolved_at: new Date() });
        await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.login_id, 'payment_declined',
          { ...requester(row), detail: row.status === 'approved' ? 'after_approval' : null }));
        events.push(eventOf(row, 'declined'));
        return { id: row.id, status: 'declined', changed: true };
      }
      // Already over (answered in another tab, withdrawn, expired, used): report it.
      // Site-access errors reach the browser without detail, so this is not one.
      if (row.status !== 'pending') return { id: row.id, status: row.status, changed: false };
      // The asking host must still have the item, and the item must still need an approval.
      const login = await em.findOneBy(PersonalVaultLogin, { ...ownerWhere(owner), id: row.login_id });
      const granted = !!login && await em.countBy(PersonalVaultLoginHost, { login_id: login.id, account_id: owner.accountId, host_id: row.host_id }) > 0
        && await em.countBy(RuntimeHost, { id: row.host_id, account_id: owner.accountId, is_active: 1 }) > 0;
      if (!login || !granted || !needsApproval(readLogin(login))) {
        events.push(...await closePayments(em, { id: row.id }, 'owner', !login ? 'login_removed' : granted ? 'no_approval_needed' : 'not_granted'));
        return { id: row.id, status: 'cancelled', changed: false };
      }
      const now = new Date();
      await em.update(PersonalVaultPayment, { id: row.id, status: 'pending' },
        { status: 'approved', resolved_at: now, expires_at: new Date(now.getTime() + VAULT_PAYMENT_USE_MS) });
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.login_id, 'payment_approved', requester(row)));
      events.push(eventOf(row, 'approved'));
      return { id: row.id, status: 'approved', changed: true };
    });
    emitPayments(events);
    return result;
  }

  /**
   * The owner records what came of a payment whose values left, from the card
   * statement or the merchant: paid or not paid. This stands over the agent's report.
   */
  async settle(owner: VaultOwner, id: string, outcome: 'paid' | 'failed') {
    const events: PaymentEvent[] = [];
    const result = await withPersonalAccount(this.ds, owner, async em => {
      events.push(...await expirePayments(em, { ...ownerWhere(owner), id }));
      const row = await this.ownerPayment(em, owner, id);
      if (!AFTER_ISSUE.includes(row.status as PaymentStatus)) return { id: row.id, status: row.status, changed: false };
      await em.update(PersonalVaultPayment, { id: row.id }, { status: outcome, settled_at: new Date(), settled_by: 'owner' });
      await em.insert(PersonalVaultAccessLog, ownerLog(owner, row.login_id, 'payment_settled', { ...requester(row), detail: outcome }));
      events.push(eventOf(row, outcome));
      return { id: row.id, status: outcome, changed: true };
    });
    emitPayments(events);
    return result;
  }
}
