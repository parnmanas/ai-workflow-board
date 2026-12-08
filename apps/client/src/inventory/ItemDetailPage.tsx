import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useToast } from '../contexts/ToastContext';
import { inventoryApi } from './api';
import { ItemFormSheet, MoveUseSheet, ReceiveSheet, ReservationActionSheet, ReserveSheet } from './forms';
import { LedgerList } from './LedgerList';
import { formatDay, formatQuantity, inventoryPaths, isOverdue, kindLabel, reservationStatus, unitStatus } from './logic';
import type { InventoryReservation } from './types';
import { FormError, LoadError, PageHeader, Qty, ReadOnlyNote, StateView, Tag, Thumb, useInventory, useLoad, useSubmission } from './ui';

type SheetState = null
  | { kind: 'receive' | 'reserve' | 'edit' }
  | { kind: 'move'; action?: 'issue' | 'move' | 'stocktake' | 'lend' | 'return' | 'retire'; unitId?: string }
  | { kind: 'reservation'; reservation: InventoryReservation; mode: 'use' | 'release' };

export default function ItemDetailPage() {
  useLocale();
  const { itemId = '' } = useParams();
  const { accountId, canWrite } = useInventory();
  const { showToast } = useToast();
  const detail = useLoad(() => inventoryApi.item(accountId, itemId), [accountId, itemId]);
  const [sheet, setSheet] = useState<SheetState>(null);
  const archive = useSubmission();
  const done = (message: string) => () => { setSheet(null); showToast(message, 'success'); detail.reload(); };
  const back = <Link className="inv-back" to={inventoryPaths.home}><span aria-hidden="true">←</span>{t('Items & equipment')}</Link>;

  if (!detail.data) {
    return <div className="inv-page">{back}{detail.error ? <LoadError error={detail.error} onRetry={detail.reload} /> : <StateView kind="loading" title={t('Loading item…')} />}</div>;
  }
  const { item, balances, units, reservations, history } = detail.data;
  const quantityItem = item.kind === 'quantity';
  const idle = !item.qty_on_hand && !item.qty_reserved && !item.qty_lent && !reservations.length;
  const setArchived = async (archived: boolean) => {
    const result = await archive.run(key => inventoryApi.updateItem(accountId, item.id, key, { archived, revision: item.revision }));
    if (result) { showToast(archived ? t('Item archived.') : t('Item restored.'), 'success'); detail.reload(); }
  };

  return <div className="inv-page">
    {back}
    <PageHeader title={item.name} description={[item.model, item.sku, item.category].filter(Boolean).join(' · ')}
      actions={canWrite && !item.archived ? <>
        <button type="button" className="inv-btn is-primary" onClick={() => setSheet({ kind: 'receive' })}><span aria-hidden="true">↓</span> {t('Receive')}</button>
        <button type="button" className="inv-btn" onClick={() => setSheet({ kind: 'move' })}><span aria-hidden="true">⇄</span> {t('Move / use')}</button>
        <button type="button" className="inv-btn" onClick={() => setSheet({ kind: 'reserve' })}><span aria-hidden="true">◆</span> {t('Reserve for a project')}</button>
        <button type="button" className="inv-btn is-quiet" onClick={() => setSheet({ kind: 'edit' })}>{t('Edit')}</button>
      </> : undefined} />
    {!canWrite && <ReadOnlyNote />}
    {item.archived && <div className="inv-banner" role="status">
      <span><span aria-hidden="true">▣ </span>{t('This item is archived. It is hidden from the list and cannot receive stock.')}</span>
      {canWrite && <button type="button" className="inv-btn is-small" onClick={() => setArchived(false)} disabled={archive.busy}>{t('Restore')}</button>}
    </div>}
    <FormError message={archive.error} />

    <section className="inv-hero" aria-label={t('Stock')}>
      <Thumb photoId={item.photo_resource_id} name={item.name} size="lg" />
      <div className="inv-hero-qty">
        <Qty label={t('Available')} value={item.available} unit={item.unit} emphasis tone={item.low_stock ? 'danger' : undefined} />
        <Qty label={t('Reserved')} value={item.qty_reserved} />
        <Qty label={t('On hand')} value={item.qty_on_hand} />
        {(!quantityItem || item.qty_lent > 0) && <Qty label={t('Lent out')} value={item.qty_lent} />}
      </div>
      <div className="inv-hero-tags">
        <Tag tone="neutral">{kindLabel(item.kind)}</Tag>
        {item.low_stock && <Tag glyph="▲" tone="alert">{t('Low stock — at or below {count}', { count: formatQuantity(item.reorder_point) })}</Tag>}
      </div>
    </section>
    {item.description && <p className="inv-description">{item.description}</p>}

    <div className="inv-columns">
      <section className="inv-section" aria-labelledby="inv-where">
        <h2 id="inv-where">{t('Where it is')}</h2>
        {balances.length ? <ul className="inv-simple-list">
          {balances.map(b => <li key={b.location_id}>
            <span><span aria-hidden="true">⌂ </span><strong>{b.code}</strong> · {b.name}{b.archived && <> <Tag tone="muted">{t('Archived')}</Tag></>}</span>
            <span className="inv-simple-qty">{formatQuantity(b.qty_on_hand)} <small>{item.unit}</small></span>
          </li>)}
        </ul> : <p className="inv-muted">{t('Not in stock at any location.')}</p>}
      </section>

      <section className="inv-section" aria-labelledby="inv-reservations">
        <h2 id="inv-reservations">{t('Project reservations')}</h2>
        {reservations.length ? <ul className="inv-simple-list">
          {reservations.map(r => {
            const status = reservationStatus(r.status);
            return <li key={r.id} className="inv-reservation-line">
              <span className="inv-reservation-text">
                <Link to={inventoryPaths.reservation(r.id)}><span aria-hidden="true">{status.glyph} </span>{r.project_name ?? t('Deleted project')}</Link>
                <small>{t('{remaining} of {quantity} left', { remaining: formatQuantity(r.remaining), quantity: formatQuantity(r.quantity) })}{r.needed_by ? ` · ${t('needed by {date}', { date: formatDay(r.needed_by) })}` : ''}{r.units.length ? ` · ${r.units.map(u => u.serial).join(', ')}` : ''}</small>
              </span>
              {canWrite && <span className="inv-inline-actions">
                {quantityItem
                  ? <button type="button" className="inv-btn is-small" onClick={() => setSheet({ kind: 'reservation', reservation: r, mode: 'use' })}>{t('Use')}</button>
                  : r.units[0] && <button type="button" className="inv-btn is-small" onClick={() => setSheet({ kind: 'move', action: 'lend', unitId: r.units[0].id })}>{t('Lend')}</button>}
                <button type="button" className="inv-btn is-small is-quiet" onClick={() => setSheet({ kind: 'reservation', reservation: r, mode: 'release' })}>{t('Release')}</button>
              </span>}
            </li>;
          })}
        </ul> : <p className="inv-muted">{t('No project has reserved this item.')}</p>}
      </section>
    </div>

    {!quantityItem && <section className="inv-section" aria-labelledby="inv-units">
      <h2 id="inv-units">{t('Units')}</h2>
      {units.length ? <ul className="inv-units">
        {units.map(unit => {
          const status = unitStatus(unit.status, isOverdue(unit.due_at));
          const project = reservations.find(r => r.id === unit.reservation_id)?.project_name;
          return <li key={unit.id} className="inv-unit">
            <span className="inv-mono inv-unit-serial">{unit.serial}</span>
            <Tag glyph={status.glyph} tone={status.tone}>{status.label}</Tag>
            <span className="inv-unit-where">
              {unit.status === 'lent' ? <>{unit.borrower}{unit.due_at && <> · {t('due {date}', { date: formatDay(unit.due_at) })}</>}</>
                : unit.status === 'in_stock' ? <><span aria-hidden="true">⌂ </span>{unit.location_code} · {unit.location_name}</> : null}
              {project && <> · <Tag glyph="◆" tone="accent">{t('Reserved for {project}', { project })}</Tag></>}
            </span>
            {canWrite && !item.archived && <span className="inv-inline-actions">
              {unit.status === 'in_stock' && <button type="button" className="inv-btn is-small" onClick={() => setSheet({ kind: 'move', action: 'lend', unitId: unit.id })}>{t('Lend')}</button>}
              {unit.status === 'lent' && <button type="button" className="inv-btn is-small" onClick={() => setSheet({ kind: 'move', action: 'return', unitId: unit.id })}>{t('Return')}</button>}
            </span>}
          </li>;
        })}
      </ul> : <p className="inv-muted">{t('No units yet. Receive stock with serial numbers to add them.')}</p>}
    </section>}

    <section className="inv-section" aria-labelledby="inv-history">
      <div className="inv-section-head">
        <h2 id="inv-history">{t('History')}</h2>
        <Link to={`${inventoryPaths.history}?item=${encodeURIComponent(item.id)}`}>{t('All history')}</Link>
      </div>
      {history.length ? <LedgerList entries={history} showItem={false} label={t('Recent history of {item}', { item: item.name })} /> : <p className="inv-muted">{t('No history yet.')}</p>}
    </section>

    {canWrite && !item.archived && idle && <p className="inv-muted">
      <button type="button" className="inv-btn is-quiet is-small" onClick={() => setArchived(true)} disabled={archive.busy}>{t('Archive item')}</button>{' '}
      {t('Archived items keep their history.')}
    </p>}

    {sheet?.kind === 'receive' && <ReceiveSheet item={item} onClose={() => setSheet(null)} onDone={done(t('Stock received.'))} />}
    {sheet?.kind === 'move' && <MoveUseSheet item={item} initialAction={sheet.action} initialUnitId={sheet.unitId} onClose={() => setSheet(null)} onDone={done(t('Recorded.'))} />}
    {sheet?.kind === 'reserve' && <ReserveSheet item={item} onClose={() => setSheet(null)} onDone={() => { setSheet(null); showToast(t('Reserved.'), 'success'); detail.reload(); }} />}
    {sheet?.kind === 'edit' && <ItemFormSheet item={item} onClose={() => setSheet(null)} onSaved={() => { setSheet(null); showToast(t('Saved.'), 'success'); detail.reload(); }} />}
    {sheet?.kind === 'reservation' && <ReservationActionSheet reservation={sheet.reservation} mode={sheet.mode} onClose={() => setSheet(null)} onDone={done(sheet.mode === 'use' ? t('Recorded.') : t('Reservation released.'))} />}
  </div>;
}
