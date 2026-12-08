import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React from 'react';
import { Link } from 'react-router-dom';
import { formatDateTime, formatQuantity, inventoryPaths, ledgerChange, ledgerKind } from './logic';
import type { LedgerEntry } from './types';

/** Append-only stock history, newest first. Each row: what, which item/where, the change, who and when. */
export function LedgerList({ entries, showItem = true, label }: { entries: LedgerEntry[]; showItem?: boolean; label: string }) {
  useLocale();
  return <ol className="inv-ledger" aria-label={label}>
    {entries.map(entry => {
      const kind = ledgerKind(entry.kind);
      const change = ledgerChange(entry);
      const where = entry.location_code ? `${entry.location_code} · ${entry.location_name}` : '';
      return <li key={entry.id} className="inv-ledger-row">
        <span className={`inv-ledger-glyph${entry.on_hand_delta < 0 ? ' is-out' : entry.on_hand_delta > 0 ? ' is-in' : ''}`} aria-hidden="true">{kind.glyph}</span>
        <div className="inv-ledger-main">
          <span className="inv-ledger-title">
            <strong>{kind.label}</strong>
            {showItem && entry.item_id && entry.item_name && <> · <Link to={inventoryPaths.item(entry.item_id)}>{entry.item_name}</Link></>}
            {entry.unit_serial && <span className="inv-mono"> #{entry.unit_serial}</span>}
          </span>
          <span className="inv-ledger-meta">
            {where && <span><span aria-hidden="true">⌂ </span>{where}</span>}
            {entry.project_id && <span><span aria-hidden="true">◆ </span><Link to={inventoryPaths.project(entry.project_id)}>{entry.project_name ?? t('Deleted project')}</Link></span>}
            {entry.counterparty && <span>{entry.kind === 'return' ? t('from {name}', { name: entry.counterparty }) : t('to {name}', { name: entry.counterparty })}</span>}
            {entry.counted_qty !== null && entry.counted_qty !== undefined && <span>{t('counted {count}', { count: formatQuantity(entry.counted_qty) })}</span>}
            {entry.note && <span className="inv-ledger-note">“{entry.note}”</span>}
          </span>
          <span className="inv-ledger-by">{entry.actor_name || entry.actor_id}{entry.actor_type === 'agent' ? ` · ${t('AI agent')}` : ''} · <time dateTime={entry.created_at ?? undefined}>{formatDateTime(entry.created_at)}</time></span>
        </div>
        <div className="inv-ledger-change">
          {change.map(part => <span key={part}>{part}</span>)}
          {entry.location_on_hand_after !== null && entry.location_code && <small>{t('{count} now here', { count: formatQuantity(entry.location_on_hand_after) })}</small>}
        </div>
      </li>;
    })}
  </ol>;
}
