import { getLocaleTag, t } from '../i18n/core';
import type { InventoryItem, InventoryKind, InventoryListItem, LedgerEntry, ReservationStatus, UnitStatus } from './types';

/** App paths. Reservations jump to the dev project with its Inventory tab open. */
export const inventoryPaths = {
  home: '/inventory',
  item: (id: string) => `/inventory/items/${encodeURIComponent(id)}`,
  locations: '/inventory/locations',
  reservations: '/inventory/reservations',
  reservation: (id: string) => `/inventory/reservations/${encodeURIComponent(id)}`,
  history: '/inventory/history',
  export: '/inventory/export',
  project: (id: string) => `/projects?project=${encodeURIComponent(id)}&tab=inventory`,
};

export const MANAGE_INVENTORY = 'inventory.manage';

export function formatQuantity(value: number): string {
  return new Intl.NumberFormat(getLocaleTag()).format(value);
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(getLocaleTag(), { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatDay(value: string | null | undefined): string {
  if (!value) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(getLocaleTag(), { year: 'numeric', month: 'short', day: 'numeric' });
}

export function localDay(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function kindLabel(kind: InventoryKind): string {
  return kind === 'unit' ? t('Equipment (per serial)') : t('Parts (by quantity)');
}

/** Status is never shown by colour alone: every status has a glyph and words. */
export function unitStatus(status: UnitStatus, overdue = false): { label: string; glyph: string; tone: 'ok' | 'out' | 'muted' | 'alert' } {
  if (status === 'lent') return overdue ? { label: t('Lent · overdue'), glyph: '!', tone: 'alert' } : { label: t('Lent out'), glyph: '↗', tone: 'out' };
  if (status === 'retired') return { label: t('Retired'), glyph: '×', tone: 'muted' };
  return { label: t('In stock'), glyph: '✓', tone: 'ok' };
}

export function reservationStatus(status: ReservationStatus): { label: string; glyph: string } {
  if (status === 'fulfilled') return { label: t('Completed'), glyph: '✓' };
  if (status === 'released') return { label: t('Released'), glyph: '↺' };
  return { label: t('In progress'), glyph: '●' };
}

export function isOverdue(dueAt: string | null | undefined, today = localDay()): boolean {
  return !!dueAt && /^\d{4}-\d{2}-\d{2}$/.test(dueAt) && dueAt < today;
}

const LEDGER: Record<string, { label: () => string; glyph: string }> = {
  item_created: { label: () => t('Item added'), glyph: '+' },
  item_updated: { label: () => t('Item edited'), glyph: '✎' },
  item_archived: { label: () => t('Item archived'), glyph: '▣' },
  item_restored: { label: () => t('Item restored'), glyph: '↺' },
  location_created: { label: () => t('Location added'), glyph: '+' },
  location_updated: { label: () => t('Location edited'), glyph: '✎' },
  location_archived: { label: () => t('Location archived'), glyph: '▣' },
  location_restored: { label: () => t('Location restored'), glyph: '↺' },
  receive: { label: () => t('Received'), glyph: '↓' },
  issue: { label: () => t('Used from stock'), glyph: '↑' },
  move_out: { label: () => t('Moved out'), glyph: '→' },
  move_in: { label: () => t('Moved in'), glyph: '←' },
  adjust: { label: () => t('Stocktake'), glyph: '≡' },
  retire: { label: () => t('Retired'), glyph: '×' },
  lend: { label: () => t('Lent out'), glyph: '↗' },
  return: { label: () => t('Returned'), glyph: '↙' },
  reserve: { label: () => t('Reserved'), glyph: '◆' },
  release: { label: () => t('Reservation released'), glyph: '◇' },
  consume: { label: () => t('Used for project'), glyph: '↑' },
};
export function ledgerKind(kind: string): { label: string; glyph: string } {
  const entry = LEDGER[kind];
  return entry ? { label: entry.label(), glyph: entry.glyph } : { label: kind, glyph: '·' };
}

export function signed(value: number): string {
  if (!value) return '0';
  return `${value > 0 ? '+' : '−'}${formatQuantity(Math.abs(value))}`;
}

/** The main stock change of a ledger row, in words: "+5 on hand", "−2 reserved". */
export function ledgerChange(entry: Pick<LedgerEntry, 'on_hand_delta' | 'reserved_delta' | 'lent_delta'>): string[] {
  const parts: string[] = [];
  if (entry.on_hand_delta) parts.push(t('{change} on hand', { change: signed(entry.on_hand_delta) }));
  if (entry.reserved_delta) parts.push(t('{change} reserved', { change: signed(entry.reserved_delta) }));
  if (entry.lent_delta) parts.push(t('{change} lent', { change: signed(entry.lent_delta) }));
  return parts;
}

/** "SH-1 · Shelf 1" and how many more places hold the item. */
export function locationSummary(item: Pick<InventoryListItem, 'locations'>): { primary: string; more: number } {
  const [first, ...rest] = item.locations;
  if (!first) return { primary: '', more: 0 };
  return { primary: `${first.code} · ${first.name}`, more: rest.length };
}

/** Two-letter mark for items without a photo — from the name, not a colour. */
export function monogram(name: string): string {
  const words = name.trim().split(/\s+/).filter(word => /^\p{L}/u.test(word));
  if (words.length > 1) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  const first = words[0] ?? name.replace(/[^\p{L}\p{N}]/gu, '');
  return (first.slice(0, 2) || '?').toUpperCase();
}

export function parsePositiveInt(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000 ? value : null;
}
export function parseCount(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value <= 1_000_000_000 ? value : null;
}

/** Serial numbers, one per line or comma-separated, trimmed, without blanks. */
export function parseSerials(raw: string): string[] {
  return raw.split(/[\n,]/).map(s => s.trim()).filter(Boolean);
}
export function duplicateSerials(serials: string[]): string[] {
  const seen = new Set<string>(); const dup = new Set<string>();
  for (const serial of serials) { if (seen.has(serial)) dup.add(serial); seen.add(serial); }
  return [...dup];
}

/** How much a quick "use" may take: unreserved stock at that location. */
export function usableAt(item: Pick<InventoryItem, 'available'>, atLocation: number): number {
  return Math.max(0, Math.min(item.available, atLocation));
}

/** Client-side filter used while the server search is in flight (same fields as the server). */
export function matchesSearch(item: InventoryListItem, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return [item.name, item.sku, item.model, item.category, ...item.locations.flatMap(l => [l.code, l.name])]
    .some(value => (value || '').toLowerCase().includes(needle));
}
