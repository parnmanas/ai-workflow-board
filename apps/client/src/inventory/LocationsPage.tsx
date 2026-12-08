import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { useToast } from '../contexts/ToastContext';
import { inventoryApi } from './api';
import { LocationFormSheet } from './forms';
import { formatQuantity, inventoryPaths } from './logic';
import type { InventoryLocation } from './types';
import { FormError, LoadError, PageHeader, ReadOnlyNote, StateView, Tag, useInventory, useLoad, useSubmission } from './ui';

export default function LocationsPage() {
  useLocale();
  const { accountId, canWrite } = useInventory();
  const { showToast } = useToast();
  const list = useLoad(() => inventoryApi.locations(accountId), [accountId]);
  const [editing, setEditing] = useState<InventoryLocation | 'new' | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const archive = useSubmission();
  const locations = list.data?.locations ?? [];
  const visible = locations.filter(l => showArchived || !l.archived);
  const archivedCount = locations.filter(l => l.archived).length;
  const setArchived = async (location: InventoryLocation, archived: boolean) => {
    const result = await archive.run(key => inventoryApi.updateLocation(accountId, location.id, key, { archived, revision: location.revision }));
    if (result) { showToast(archived ? t('Location archived.') : t('Location restored.'), 'success'); list.reload(); }
  };

  return <div className="inv-page">
    <PageHeader title={t('Storage locations')} description={t('Shelves, cabinets, rooms or vehicles where stock is kept.')}
      actions={canWrite ? <button type="button" className="inv-btn is-primary" onClick={() => setEditing('new')}>{t('New location')}</button> : undefined} />
    {!canWrite && <ReadOnlyNote />}
    <FormError message={archive.error} />
    {list.error && !list.data ? <LoadError error={list.error} onRetry={list.reload} />
      : !list.data ? <StateView kind="loading" title={t('Loading locations…')} />
        : !locations.length ? <StateView kind="empty" title={t('No storage locations yet')}
          message={canWrite ? t('Add the places you keep things, for example "SH-1 · Shelf 1".') : t('Nothing has been added to this account\'s inventory.')}
          action={canWrite ? <button type="button" className="inv-btn is-primary" onClick={() => setEditing('new')}>{t('Add first location')}</button> : undefined} />
          : <>
            <ul className="inv-cards" aria-label={t('Storage locations')}>
              {visible.map(location => <li key={location.id} className={`inv-location${location.archived ? ' is-archived' : ''}`}>
                <div className="inv-location-head">
                  <span className="inv-location-code">{location.code}</span>
                  <strong>{location.name}</strong>
                  {location.archived && <Tag glyph="▣" tone="muted">{t('Archived')}</Tag>}
                </div>
                {location.description && <p className="inv-muted">{location.description}</p>}
                <p className="inv-location-stats">{t('{items} items · {quantity} in stock', { items: formatQuantity(location.item_count ?? 0), quantity: formatQuantity(location.total_quantity ?? 0) })}</p>
                <div className="inv-inline-actions">
                  <Link className="inv-btn is-small" to={`${inventoryPaths.home}?location=${encodeURIComponent(location.id)}`}>{t('View items')}</Link>
                  {canWrite && !location.archived && <button type="button" className="inv-btn is-small is-quiet" onClick={() => setEditing(location)}>{t('Edit')}</button>}
                  {canWrite && !location.archived && !location.item_count && <button type="button" className="inv-btn is-small is-quiet" onClick={() => setArchived(location, true)} disabled={archive.busy}>{t('Archive')}</button>}
                  {canWrite && location.archived && <button type="button" className="inv-btn is-small" onClick={() => setArchived(location, false)} disabled={archive.busy}>{t('Restore')}</button>}
                </div>
              </li>)}
            </ul>
            {archivedCount > 0 && <button type="button" className="inv-btn is-quiet is-small" onClick={() => setShowArchived(v => !v)} aria-pressed={showArchived}>
              {showArchived ? t('Hide archived locations') : t('Show {count} archived', { count: archivedCount })}
            </button>}
          </>}
    {editing && <LocationFormSheet location={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)}
      onSaved={() => { setEditing(null); showToast(t('Saved.'), 'success'); list.reload(); }} />}
  </div>;
}
