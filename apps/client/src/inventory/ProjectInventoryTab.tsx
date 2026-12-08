import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import { inventoryApi } from './api';
import { ReserveSheet } from './forms';
import { formatDay, formatQuantity, inventoryPaths, isOverdue, MANAGE_INVENTORY, unitStatus } from './logic';
import { InventoryContext, LoadError, StateView, Tag, Thumb, useLoad, type InventoryContextValue } from './ui';

/**
 * Dev ↔ Inventory: the project's reservations and the equipment lent for it, with a shortcut to reserve
 * more. Items stay owned by the project's Account; the project is only referenced.
 */
export default function ProjectInventoryTab({ projectId, accountId }: { projectId: string; accountId: string }) {
  useLocale();
  const { hasPermission } = useAuth();
  const { showToast } = useToast();
  const canWrite = hasPermission(MANAGE_INVENTORY);
  const reservations = useLoad(() => inventoryApi.reservations(accountId, { project_id: projectId, status: 'active' }), [accountId, projectId]);
  const loans = useLoad(() => inventoryApi.loans(accountId), [accountId]);
  const [reserving, setReserving] = useState(false);
  const context = useMemo<InventoryContextValue>(() => ({ accountId, canWrite }), [accountId, canWrite]);
  const projectLoans = (loans.data?.loans ?? []).filter(loan => loan.project_id === projectId);

  return <InventoryContext.Provider value={context}>
    <div className="inv-root inv-embedded" data-testid="project-inventory">
      <div className="inv-section-head">
        <p className="inv-muted">{t('Stock reserved for this project stays in Inventory and cannot be used by anything else.')}</p>
        {canWrite && <button type="button" className="inv-btn is-primary" onClick={() => setReserving(true)}><span aria-hidden="true">◆</span> {t('Reserve stock')}</button>}
      </div>
      {reservations.error && !reservations.data ? <LoadError error={reservations.error} onRetry={reservations.reload} />
        : !reservations.data ? <StateView kind="loading" title={t('Loading reservations…')} />
          : !reservations.data.reservations.length ? <StateView kind="empty" title={t('Nothing reserved for this project')}
            message={canWrite ? t('Reserve parts or equipment so they are kept for this work.') : t('Ask someone with the Manage Inventory permission to reserve stock.')} />
            : <ul className="inv-list" aria-label={t('Reservations for this project')}>
              {reservations.data.reservations.map(r => <li key={r.id} className="inv-row is-compact">
                <Thumb photoId={r.item?.photo_resource_id} name={r.item?.name ?? '?'} size="sm" />
                <div className="inv-row-main">
                  <Link className="inv-row-title" to={inventoryPaths.reservation(r.id)}>{r.item?.name ?? t('Deleted item')}</Link>
                  <span className="inv-row-meta">{[r.item?.model, r.item?.sku, r.units.map(u => u.serial).join(', ')].filter(Boolean).join(' · ')}</span>
                  {(r.needed_by || r.requested_by) && <span className="inv-row-meta">{[r.needed_by && t('needed by {date}', { date: formatDay(r.needed_by) }), r.requested_by && t('Requested by {name}', { name: r.requested_by })].filter(Boolean).join(' · ')}</span>}
                </div>
                <div className="inv-row-qty is-inline">
                  <span className="inv-qty is-primary"><span className="inv-qty-label">{t('Left')}</span><span className="inv-qty-value">{formatQuantity(r.remaining)}<small> / {formatQuantity(r.quantity)}</small></span></span>
                </div>
              </li>)}
            </ul>}
      {projectLoans.length > 0 && <section className="inv-section" aria-labelledby="inv-project-loans">
        <h3 id="inv-project-loans">{t('Equipment lent for this project')}</h3>
        <ul className="inv-simple-list">
          {projectLoans.map(loan => {
            const status = unitStatus('lent', isOverdue(loan.due_at));
            return <li key={loan.id}>
              <span>{loan.item ? <Link to={inventoryPaths.item(loan.item.id)}>{loan.item.name}</Link> : t('Deleted item')} <span className="inv-mono">#{loan.serial}</span></span>
              <span><Tag glyph={status.glyph} tone={status.tone}>{status.label}</Tag> {t('with {name}', { name: loan.borrower })}</span>
            </li>;
          })}
        </ul>
      </section>}
      <p><Link to={`${inventoryPaths.reservations}`}>{t('Open Inventory')}</Link></p>
      {reserving && <ReserveSheet projectId={projectId} onClose={() => setReserving(false)}
        onDone={() => { setReserving(false); showToast(t('Reserved.'), 'success'); reservations.reload(); }} />}
    </div>
  </InventoryContext.Provider>;
}
