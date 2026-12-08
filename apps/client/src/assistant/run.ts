import { t as translate } from '../i18n/core';
import type { BusinessCompany, BusinessDetail, BusinessTask, BusinessTaskInput } from '../business.types';
import { ticketPath } from '../utils/ticketPath';
import type { StockLookupMatch } from '../inventory/types';
import { businessTaskInput, intakeMarker, intakeTitle, reservationInput, stockQueries, stockRequest, ticketInput, type IntakeResult } from './intake';

/**
 * Calls the owning workspace's existing API for an intake request. The API
 * object is injected so tests can stand in for the server. Every failure is
 * reported as a result card; nothing is retried behind the user's back.
 */

export interface IntakeApi {
  createTicket: (accountId: string, data: ReturnType<typeof ticketInput>) => Promise<{ id: string; title: string; account_id?: string; replayed?: boolean }>;
  getBusinessCompany: (id: string) => Promise<BusinessDetail>;
  saveBusinessTask: (companyId: string, taskId: string | null, input: BusinessTaskInput & { revision: number }) => Promise<BusinessTask>;
  /** Inventory's read-only stock search (GET /api/inventory/lookup). */
  lookupStock: (accountId: string, q: string, limit?: number) => Promise<{ query: string; matches: StockLookupMatch[]; truncated: boolean }>;
  /** Inventory's idempotent reservation (POST /api/inventory/reservations); `key` is the idempotency key. */
  reserveStock: (accountId: string, key: string, input: ReturnType<typeof reservationInput>) => Promise<{
    replayed: boolean; link: string;
    reservation: { id: string; quantity: number; project_id: string };
    item: { name: string; unit: string; available: number };
  }>;
}

type ApiError = { status?: number; message?: string };

function statusOf(err: unknown): number | undefined {
  return (err as ApiError | null)?.status;
}

function messageOf(err: unknown): string {
  return (err as ApiError | null)?.message || translate('문제가 발생했습니다');
}

export function businessTaskPath(companyId: string, task: Pick<BusinessTask, 'id' | 'stage'>): string {
  return `/business/operations?company=${encodeURIComponent(companyId)}&stage=${encodeURIComponent(task.stage)}&task=${encodeURIComponent(task.id)}`;
}

export async function createDevTicket(
  api: IntakeApi,
  input: { text: string; key: string; accountId: string; project: { id: string; name: string; account_id?: string } | null },
): Promise<IntakeResult> {
  const base = { key: input.key, kind: 'dev.ticket' as const, workspace: 'dev' as const, title: intakeTitle(input.text) };
  const owner = input.project?.account_id || input.accountId;
  try {
    const ticket = await api.createTicket(owner, ticketInput(input.text, input.key, input.project?.id ?? null));
    const where = input.project ? translate('Dev · {0} ticket', { 0: input.project.name }) : translate('Dev · ticket');
    return {
      ...base,
      title: ticket.title || base.title,
      status: ticket.replayed ? 'replayed' : 'created',
      path: ticketPath(owner, ticket.id),
      message: ticket.replayed
        ? translate('{0} already existed from this request; nothing new was created.', { 0: where })
        : translate('Created in {0}.', { 0: where }),
    };
  } catch (err) {
    const status = statusOf(err);
    if (status === 403) return { ...base, status: 'denied', path: null, message: translate('Your role cannot create tickets here. Nothing was created.') };
    if (status === 409) return { ...base, status: 'failed', path: null, message: translate('This request was already used for different work. Start a new request.') };
    return { ...base, status: 'failed', path: null, message: translate('The ticket was not created: {0}. Retrying is safe — it will not make a second ticket.', { 0: messageOf(err) }) };
  }
}

function findByMarker(detail: BusinessDetail, key: string): BusinessTask | null {
  const marker = intakeMarker(key);
  return detail.tasks.find((t) => (t.notes || '').includes(marker)) ?? null;
}

/**
 * Business task through the company's own revision check. A retry first
 * looks for the task this request already made (its marker is in the notes);
 * a stale revision re-reads the company once before trying again.
 */
export async function createBusinessTask(
  api: IntakeApi,
  input: { text: string; key: string; company: Pick<BusinessCompany, 'id' | 'name'> },
  today = new Date(),
): Promise<IntakeResult> {
  const base = { key: input.key, kind: 'business.task' as const, workspace: 'business' as const, title: intakeTitle(input.text) };
  const done = (task: BusinessTask, replayed: boolean): IntakeResult => ({
    ...base,
    title: task.title,
    status: replayed ? 'replayed' : 'created',
    path: businessTaskPath(input.company.id, task),
    message: replayed
      ? translate('This task already existed in {0}; nothing new was created.', { 0: input.company.name })
      : translate('Created as a task in {0}.', { 0: input.company.name }),
  });
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const detail = await api.getBusinessCompany(input.company.id);
      const existing = findByMarker(detail, input.key);
      if (existing) return done(existing, true);
      try {
        const task = await api.saveBusinessTask(input.company.id, null, { ...businessTaskInput(input.text, input.key, today), revision: detail.company.revision });
        return done(task, false);
      } catch (err) {
        if (statusOf(err) === 409 && attempt === 0) continue;
        throw err;
      }
    }
    return { ...base, status: 'failed', path: null, message: translate('The company changed while saving. Try again.') };
  } catch (err) {
    const status = statusOf(err);
    if (status === 403) return { ...base, status: 'denied', path: null, message: translate('Your role cannot add tasks to this company. Nothing was created.') };
    if (status === 404) return { ...base, status: 'failed', path: null, message: translate('That company is not available to you.') };
    return { ...base, status: 'failed', path: null, message: translate('The task was not created: {0}. Retrying is safe — it will not make a second task.', { 0: messageOf(err) }) };
  }
}

// ─── Inventory ───────────────────────────────────────────────────────────────

/**
 * Searches the phrase, then its words, until something matches (stockQueries). Read-only: the lookup
 * endpoint records nothing.
 */
export async function findStock(api: IntakeApi, accountId: string, phrase: string): Promise<{ query: string; matches: StockLookupMatch[]; truncated: boolean }> {
  for (const q of stockQueries(phrase)) {
    const found = await api.lookupStock(accountId, q, 10);
    if (found.matches.length) return { query: q, matches: found.matches, truncated: found.truncated };
  }
  return { query: phrase.trim(), matches: [], truncated: false };
}

/** One item's stock in words — read aloud as well as shown, so status is words, not colour. */
export function stockLine(m: Pick<StockLookupMatch, 'name' | 'unit' | 'available' | 'reserved' | 'on_hand' | 'low_stock'>): string {
  const line = translate('{0}: {1} {2} available, {3} reserved, {4} on hand', { 0: m.name, 1: m.available, 2: m.unit, 3: m.reserved, 4: m.on_hand });
  return m.low_stock ? `${line} (${translate('Low stock')})` : line;
}

const listPath = (q: string) => `/inventory?q=${encodeURIComponent(q)}`;

/** "How many motors are in stock?" — answered from Inventory, nothing is recorded. */
export async function lookupInventory(api: IntakeApi, input: { text: string; key: string; accountId: string }): Promise<IntakeResult> {
  const base = { key: input.key, kind: 'inventory.lookup' as const, workspace: 'inventory' as const, title: intakeTitle(input.text) };
  const { item } = stockRequest(input.text);
  if (!item) return { ...base, status: 'choose', path: null, message: translate('Which item? Add its name, model or SKU — for example “How many M3 bolts are in stock?”') };
  try {
    const found = await findStock(api, input.accountId, item);
    if (found.matches.length === 0) return { ...base, status: 'answered', path: listPath(item), message: translate('No item matches “{0}” in Inventory.', { 0: item }) };
    if (found.matches.length === 1) return { ...base, status: 'answered', path: found.matches[0].link, message: `${stockLine(found.matches[0])}.` };
    const shown = found.matches.slice(0, 5).map(stockLine).join('; ');
    const count = found.truncated ? `${found.matches.length}+` : String(found.matches.length);
    return { ...base, status: 'answered', path: listPath(found.query), message: `${translate('{0} items match “{1}”:', { 0: count, 1: found.query })} ${shown}${found.matches.length > 5 ? '; …' : '.'}` };
  } catch (err) {
    if (statusOf(err) === 403) return { ...base, status: 'denied', path: null, message: translate('You cannot read this account’s inventory.') };
    return { ...base, status: 'failed', path: null, message: translate('The stock check failed: {0}. Nothing was changed.', { 0: messageOf(err) }) };
  }
}

/**
 * Reserves stock for a project through Inventory's own service. The caller settles project, item and quantity
 * first (asking when any is unclear). The request key is the idempotency key: a retry returns the same
 * reservation, and the server's available-stock guard decides — this never moves stock.
 */
export async function reserveInventory(
  api: IntakeApi,
  input: { text: string; key: string; accountId: string; project: { id: string; name: string }; item: Pick<StockLookupMatch, 'item_id' | 'name' | 'unit' | 'available'>; quantity: number },
): Promise<IntakeResult> {
  const base = { key: input.key, kind: 'inventory.reserve' as const, workspace: 'inventory' as const, title: intakeTitle(input.text) };
  const what = `${input.item.name} × ${input.quantity} ${input.item.unit}`.trim();
  try {
    const result = await api.reserveStock(input.accountId, input.key, reservationInput(input.text, input.key, { projectId: input.project.id, itemId: input.item.item_id, quantity: input.quantity }));
    const left = translate('{0} {1} still available.', { 0: result.item.available, 1: result.item.unit || input.item.unit });
    return {
      ...base,
      title: `${what} → ${input.project.name}`,
      status: result.replayed ? 'replayed' : 'created',
      path: result.link,
      message: result.replayed
        ? translate('This request already reserved {0} for {1}; nothing new was reserved.', { 0: what, 1: input.project.name })
        : `${translate('Reserved {0} for {1}.', { 0: what, 1: input.project.name })} ${left}`,
    };
  } catch (err) {
    const status = statusOf(err);
    if (status === 403) return { ...base, status: 'denied', path: null, message: translate('Your role cannot reserve stock. Nothing was reserved.') };
    if (status === 404) return { ...base, status: 'failed', path: null, message: translate('That item or project is not in this account. Nothing was reserved.') };
    if (status === 409 && /idempotency_key/.test(messageOf(err))) return { ...base, status: 'failed', path: null, message: translate('This request was already used for different work. Start a new request.') };
    // Inventory's available-stock guard (CHECK + conditional update) — the server decides, not this card.
    if (status === 409 && /가용 수량이 부족|not enough|insufficient/i.test(messageOf(err))) return { ...base, status: 'failed', path: null, message: translate('Not enough available stock for {0} ({1} available when checked). Nothing was reserved.', { 0: what, 1: input.item.available }) };
    if (status === 409) return { ...base, status: 'failed', path: null, message: translate('Not reserved: {0}', { 0: messageOf(err) }) };
    return { ...base, status: 'failed', path: null, message: translate('The reservation was not made: {0}. Retrying is safe — it will not reserve twice.', { 0: messageOf(err) }) };
  }
}
