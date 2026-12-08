import React from 'react';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { EmptyRows, Section, StatusBadge, WorkspacePage } from './WorkspacePage';

/**
 * Inventory workspace template — NOT routed in this branch.
 *
 * feat/inventory-mvp builds the real list on this template (docs/app-modes.md
 * "물품 관리 연결"): light neutral surfaces, amber accent (#9A5400, selection
 * only — never a warning colour), photo, storage location and a large
 * quantity per row, thumb-sized targets on mobile. Low stock is shown with
 * text and an icon, not with amber.
 */

export interface InventoryRow {
  id: string;
  name: string;
  photoUrl?: string | null;
  location: string;
  quantity: number;
  unit?: string;
  reserved?: number;
  /** Below the item's reorder point. */
  low?: boolean;
}

export function InventoryItemRow({ item, onOpen }: { item: InventoryRow; onOpen?: (id: string) => void }) {
  useLocale();
  return (
    <li>
      <button type="button" className="ui-row" onClick={() => onOpen?.(item.id)} style={{ gridTemplateColumns: '48px minmax(0, 1fr) auto' }}>
        {item.photoUrl
          ? <img className="ui-thumb" src={item.photoUrl} alt="" loading="lazy" />
          : (
            <span className="ui-thumb ui-thumb--empty" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 8 12 3 3 8v8l9 5 9-5V8Z" /><path d="m3 8 9 5 9-5M12 13v8" />
              </svg>
            </span>
          )}
        <span style={{ minWidth: 0 }}>
          <span className="ui-row-title" style={{ display: 'block' }}>{item.name}</span>
          <span className="ui-row-meta" style={{ marginTop: 2 }}>
            <span><span aria-hidden="true">⌖ </span>{item.location}</span>
            {!!item.reserved && <span>{translate('Reserved {0}', { 0: item.reserved })}</span>}
          </span>
        </span>
        <span style={{ display: 'grid', justifyItems: 'end', gap: 4 }}>
          <span className="ui-qty" aria-label={translate('Quantity {0}', { 0: item.quantity })}>{item.quantity}<small style={{ fontSize: 12, fontWeight: 600, marginLeft: 2 }}>{item.unit ?? translate('ea')}</small></span>
          {item.low && <StatusBadge tone="alert" label={translate('Low stock')} />}
        </span>
      </button>
    </li>
  );
}

export default function InventoryHomeTemplate({ items, onOpen }: { items: InventoryRow[]; onOpen?: (id: string) => void }) {
  useLocale();
  return (
    <WorkspacePage
      workspace="inventory"
      testId="inventory-home"
      eyebrow={<><span aria-hidden="true">▦</span>{translate('Inventory')}</>}
      title={translate('Inventory home')}
      description={translate('Items with their photo, where they are kept and how many are left.')}
    >
      <Section title={translate('Items')} count={items.length}>
        {items.length === 0
          ? <EmptyRows title={translate('No items yet.')} />
          : <ul className="ui-list">{items.map((item) => <InventoryItemRow key={item.id} item={item} onOpen={onOpen} />)}</ul>}
      </Section>
    </WorkspacePage>
  );
}
