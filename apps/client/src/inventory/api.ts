import { apiErrorMessage, type ApiError } from '../api';
import { getApiBase } from '../serverConfig';
import type {
  ExportOptions, GoogleExportResult, InventoryItem, InventoryList, InventoryLoan, InventoryLocation, InventoryReservation, InventoryUnit,
  ItemDetail, LedgerEntry, MovementKind, ReservationDetail, StockLookupMatch, WriteResult,
} from './types';

/**
 * Inventory REST client (docs/inventory.md). Every call names its Account explicitly with X-Account-Id —
 * inventory belongs to one Account and the page may show another than the tab default.
 * Methods live on one object so tests can replace them, like `api`.
 */
function headers(accountId: string, extra: Record<string, string> = {}): Record<string, string> {
  const result: Record<string, string> = { 'Content-Type': 'application/json', 'X-Account-Id': accountId, ...extra };
  try {
    const token = localStorage.getItem('auth_token');
    if (token) result.Authorization = `Bearer ${token}`;
  } catch { /* storage unavailable */ }
  return result;
}

async function failure(res: Response): Promise<never> {
  if (res.status === 401) {
    try { localStorage.removeItem('auth_token'); } catch { /* ignore */ }
    window.dispatchEvent(new Event('auth-expired'));
  }
  const body = await res.json().catch(() => null);
  const error = new Error(apiErrorMessage(res.status, body ?? {}).slice(0, 400)) as ApiError;
  error.status = res.status;
  if (typeof body?.error === 'string') error.code = body.error;
  error.body = body;
  throw error;
}

async function call<T>(accountId: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${getApiBase()}/inventory${path}`, { ...init, headers: headers(accountId, init.headers as Record<string, string> | undefined) });
  if (!res.ok) return failure(res);
  return res.json() as Promise<T>;
}

function query(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : '';
}

/** One key per intended change. A retry of the same submission reuses it (see useSubmission). */
export function newIdempotencyKey(): string {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  return `ui-${random}`;
}

const post = <T,>(accountId: string, path: string, body: unknown) => call<T>(accountId, path, { method: 'POST', body: JSON.stringify(body) });
const patch = <T,>(accountId: string, path: string, body: unknown) => call<T>(accountId, path, { method: 'PATCH', body: JSON.stringify(body) });
const id = encodeURIComponent;

export interface ItemInput {
  sku?: string; name?: string; model?: string; kind?: 'quantity' | 'unit'; unit?: string; category?: string;
  description?: string; photo_resource_id?: string | null; reorder_point?: number; archived?: boolean; revision?: number;
}
export interface MovementInput {
  kind: MovementKind; item_id: string; location_id?: string; to_location_id?: string; quantity?: number;
  counted_quantity?: number; serials?: string[]; unit_ids?: string[]; note?: string;
}
export interface ReservationInput {
  project_id: string; item_id: string; quantity?: number; unit_ids?: string[]; needed_by?: string; requester?: string; note?: string;
}

export const inventoryApi = {
  list: (accountId: string, params: { q?: string; kind?: string; location_id?: string; include_archived?: boolean; limit?: number } = {}) =>
    call<InventoryList>(accountId, `/items${query(params)}`),
  lookup: (accountId: string, q: string, limit = 10) =>
    call<{ query: string; matches: StockLookupMatch[]; truncated: boolean }>(accountId, `/lookup${query({ q, limit })}`),
  item: (accountId: string, itemId: string) => call<ItemDetail>(accountId, `/items/${id(itemId)}`),
  createItem: (accountId: string, key: string, input: ItemInput) =>
    post<WriteResult & { item: InventoryItem }>(accountId, '/items', { ...input, idempotency_key: key }),
  updateItem: (accountId: string, itemId: string, key: string, input: ItemInput & { revision: number }) =>
    patch<WriteResult & { item: InventoryItem }>(accountId, `/items/${id(itemId)}`, { ...input, idempotency_key: key }),
  locations: (accountId: string) => call<{ locations: InventoryLocation[] }>(accountId, '/locations'),
  createLocation: (accountId: string, key: string, input: { code: string; name: string; description?: string }) =>
    post<WriteResult & { location: InventoryLocation }>(accountId, '/locations', { ...input, idempotency_key: key }),
  updateLocation: (accountId: string, locationId: string, key: string, input: { code?: string; name?: string; description?: string; archived?: boolean; revision: number }) =>
    patch<WriteResult & { location: InventoryLocation }>(accountId, `/locations/${id(locationId)}`, { ...input, idempotency_key: key }),
  move: (accountId: string, key: string, input: MovementInput) =>
    post<WriteResult & { item: InventoryItem }>(accountId, '/movements', { ...input, idempotency_key: key }),
  lend: (accountId: string, unitId: string, key: string, input: { borrower: string; due_at?: string; reservation_id?: string; note?: string }) =>
    post<WriteResult & { item: InventoryItem; unit: InventoryUnit }>(accountId, `/units/${id(unitId)}/lend`, { ...input, idempotency_key: key }),
  giveBack: (accountId: string, unitId: string, key: string, input: { location_id: string; note?: string }) =>
    post<WriteResult & { item: InventoryItem; unit: InventoryUnit }>(accountId, `/units/${id(unitId)}/return`, { ...input, idempotency_key: key }),
  reservations: (accountId: string, params: { project_id?: string; item_id?: string; status?: string; limit?: number } = {}) =>
    call<{ reservations: InventoryReservation[] }>(accountId, `/reservations${query(params)}`),
  reservation: (accountId: string, reservationId: string) => call<ReservationDetail>(accountId, `/reservations/${id(reservationId)}`),
  reserve: (accountId: string, key: string, input: ReservationInput) =>
    post<WriteResult & ReservationDetail & { link: string }>(accountId, '/reservations', { ...input, idempotency_key: key }),
  release: (accountId: string, reservationId: string, key: string, input: { quantity?: number; unit_ids?: string[]; note?: string } = {}) =>
    post<WriteResult & ReservationDetail>(accountId, `/reservations/${id(reservationId)}/release`, { ...input, idempotency_key: key }),
  consume: (accountId: string, reservationId: string, key: string, input: { quantity: number; location_id: string; note?: string }) =>
    post<WriteResult & ReservationDetail>(accountId, `/reservations/${id(reservationId)}/consume`, { ...input, idempotency_key: key }),
  loans: (accountId: string) => call<{ loans: InventoryLoan[] }>(accountId, '/loans'),
  history: (accountId: string, params: { item_id?: string; project_id?: string; location_id?: string; reservation_id?: string; limit?: number; offset?: number } = {}) =>
    call<{ entries: LedgerEntry[]; next_offset: number | null }>(accountId, `/history${query(params)}`),
  exportOptions: (accountId: string) => call<ExportOptions>(accountId, '/export/options'),
  exportGoogle: (accountId: string, credentialId?: string) =>
    post<GoogleExportResult>(accountId, '/export/google-sheets', credentialId ? { credential_id: credentialId } : {}),
  /** Downloads the XLSX with the session header (a plain link cannot send it). */
  exportXlsx: async (accountId: string): Promise<{ blob: Blob; filename: string }> => {
    const res = await fetch(`${getApiBase()}/inventory/export/xlsx`, { headers: headers(accountId) });
    if (!res.ok) return failure(res);
    const disposition = res.headers.get('Content-Disposition') || '';
    const filename = /filename="([^"]+)"/.exec(disposition)?.[1] || 'awb-inventory.xlsx';
    return { blob: await res.blob(), filename };
  },
};
