/** Inventory API shapes (docs/inventory.md). Field names match the server responses. */

export type InventoryKind = 'quantity' | 'unit';
export type UnitStatus = 'in_stock' | 'lent' | 'retired';
export type ReservationStatus = 'active' | 'fulfilled' | 'released';
export type MovementKind = 'receive' | 'issue' | 'move' | 'stocktake' | 'retire';

export interface InventoryItem {
  id: string;
  account_id: string;
  sku: string;
  name: string;
  model: string;
  kind: InventoryKind;
  unit: string;
  category: string;
  description: string;
  photo_resource_id: string | null;
  reorder_point: number;
  qty_on_hand: number;
  qty_reserved: number;
  qty_lent: number;
  available: number;
  low_stock: boolean;
  archived: boolean;
  revision: number;
  stock_version: number;
  created_at: string | null;
  updated_at: string | null;
  link: string;
}

export interface ItemLocationStock { location_id: string; code: string; name: string; qty_on_hand: number }
export interface InventoryListItem extends InventoryItem { locations: ItemLocationStock[] }

export interface InventoryLocation {
  id: string;
  account_id: string;
  code: string;
  name: string;
  description: string;
  archived: boolean;
  revision: number;
  created_at: string | null;
  updated_at: string | null;
  item_count?: number;
  total_quantity?: number;
}

export interface InventorySummary { items: number; low_stock: number; active_reservations: number; lent_units: number }
export interface InventoryList {
  account_id: string;
  items: InventoryListItem[];
  locations: InventoryLocation[];
  summary: InventorySummary;
  truncated: boolean;
}

export interface InventoryUnit {
  id: string;
  item_id: string;
  serial: string;
  status: UnitStatus;
  location_id: string | null;
  reservation_id: string | null;
  borrower: string;
  lent_at: string | null;
  due_at: string | null;
  updated_at: string | null;
  location_code?: string;
  location_name?: string;
}

export interface InventoryReservation {
  id: string;
  account_id: string;
  project_id: string;
  item_id: string;
  quantity: number;
  remaining: number;
  consumed_qty: number;
  released_qty: number;
  status: ReservationStatus;
  needed_by: string;
  note: string;
  requested_by: string;
  created_by: string;
  closed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  link: string;
  project_name: string | null;
  item?: Pick<InventoryItem, 'id' | 'sku' | 'name' | 'model' | 'kind' | 'unit' | 'photo_resource_id'> | null;
  units: Array<{ id: string; serial: string; location_id?: string | null }>;
}

export interface InventoryLoan extends InventoryUnit {
  item: Pick<InventoryItem, 'id' | 'sku' | 'name' | 'model' | 'photo_resource_id'> | null;
  project_id: string | null;
  project_name: string | null;
}

export interface LedgerEntry {
  id: string;
  operation_id: string;
  line: number;
  kind: string;
  item_id: string | null;
  item_seq: number | null;
  location_id: string | null;
  unit_id: string | null;
  reservation_id: string | null;
  project_id: string | null;
  on_hand_delta: number;
  reserved_delta: number;
  lent_delta: number;
  location_on_hand_after: number | null;
  item_on_hand_after: number | null;
  item_reserved_after: number | null;
  counted_qty: number | null;
  counterparty: string;
  note: string;
  actor_type: string;
  actor_id: string;
  actor_name: string;
  created_at: string | null;
  item_sku?: string | null;
  item_name?: string | null;
  item_unit?: string | null;
  location_code?: string | null;
  location_name?: string | null;
  unit_serial?: string | null;
  project_name?: string | null;
}

export interface ItemDetail {
  item: InventoryItem;
  balances: Array<ItemLocationStock & { archived: boolean }>;
  units: InventoryUnit[];
  reservations: InventoryReservation[];
  history: LedgerEntry[];
}

export interface WriteResult {
  replayed: boolean;
  operation_id: string;
  result_ref: string | null;
  entries: LedgerEntry[];
}

export interface ReservationDetail { reservation: InventoryReservation; item: InventoryItem }
export interface ExportOptions { formats: string[]; google: { connected: boolean; credentials: Array<{ id: string; name: string }> } }
export interface GoogleExportResult { spreadsheet_id: string; url: string; sheets: Array<{ name: string; rows: number }> }

export interface StockLookupMatch {
  item_id: string; sku: string; name: string; model: string; kind: InventoryKind; unit: string;
  available: number; reserved: number; on_hand: number; lent: number; low_stock: boolean;
  locations: Array<{ location_id: string; code: string; name: string; on_hand: number }>;
  link: string;
}
