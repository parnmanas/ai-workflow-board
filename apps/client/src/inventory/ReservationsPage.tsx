import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useToast } from '../contexts/ToastContext';
import { inventoryApi } from './api';
import { MoveUseSheet, ReservationActionSheet, ReserveSheet } from './forms';
import { LedgerList } from './LedgerList';
import { formatDateTime, formatDay, formatQuantity, inventoryPaths, isOverdue, localDay, reservationStatus, unitStatus } from './logic';
import type { InventoryItem, InventoryLoan, InventoryReservation } from './types';
import { LoadError, PageHeader, Qty, ReadOnlyNote, Segmented, StateView, Tag, Thumb, useInventory, useLoad } from './ui';

type SheetState = null
  | { kind: 'reserve' }
  | { kind: 'action'; reservation: InventoryReservation; mode: 'use' | 'release' }
  | { kind: 'unit'; item: InventoryItem | { id: string }; action: 'lend' | 'return'; unitId: string };

function ProjectLink({ reservation }: { reservation: Pick<InventoryReservation, 'project_id' | 'project_name'> }) {
  useLocale();
  return <Link className="inv-project-link" to={inventoryPaths.project(reservation.project_id)}>
    <span aria-hidden="true">◆ </span>{reservation.project_name ?? t('Deleted project')}
  </Link>;
}

function NeededBy({ value, active }: { value: string; active: boolean }) {
  useLocale();
  if (!value) return null;
  const late = active && value < localDay();
  return late ? <Tag glyph="!" tone="alert">{t('Needed by {date} · late', { date: formatDay(value) })}</Tag> : <span>{t('needed by {date}', { date: formatDay(value) })}</span>;
}

function ReservationRow({ reservation, canWrite, onAction, onLend }: { reservation: InventoryReservation; canWrite: boolean; onAction(mode: 'use' | 'release'): void; onLend(unitId: string): void }) {
  useLocale();
  const status = reservationStatus(reservation.status);
  const active = reservation.status === 'active';
  const item = reservation.item;
  return <li className="inv-row is-reservation">
    <Thumb photoId={item?.photo_resource_id} name={item?.name ?? '?'} />
    <div className="inv-row-main">
      <Link className="inv-row-title" to={inventoryPaths.reservation(reservation.id)}>{item?.name ?? t('Deleted item')}</Link>
      <span className="inv-row-meta">{[item?.model, item?.sku].filter(Boolean).join(' · ')}</span>
      <span className="inv-row-tags">
        <ProjectLink reservation={reservation} />
        <Tag glyph={status.glyph} tone={active ? 'accent' : 'muted'}>{status.label}</Tag>
        <NeededBy value={reservation.needed_by} active={active} />
        {reservation.units.length > 0 && <span className="inv-mono">{reservation.units.map(u => u.serial).join(', ')}</span>}
      </span>
      {(reservation.requested_by || reservation.note) && <span className="inv-row-meta">{[reservation.requested_by && t('Requested by {name}', { name: reservation.requested_by }), reservation.note].filter(Boolean).join(' · ')}</span>}
    </div>
    <div className="inv-row-qty">
      <Qty label={t('Left')} value={reservation.remaining} unit={item?.unit} emphasis />
      <Qty label={t('Reserved')} value={reservation.quantity} />
      <Qty label={t('Consumed')} value={reservation.consumed_qty} />
    </div>
    {canWrite && active && <div className="inv-row-actions">
      {item?.kind === 'unit'
        ? reservation.units[0] && <button type="button" className="inv-btn" onClick={() => onLend(reservation.units[0].id)}>{t('Lend')}</button>
        : <button type="button" className="inv-btn" onClick={() => onAction('use')}>{t('Use')}</button>}
      <button type="button" className="inv-btn is-quiet" onClick={() => onAction('release')}>{t('Release')}</button>
    </div>}
  </li>;
}

function LoanRow({ loan, canWrite, onReturn }: { loan: InventoryLoan; canWrite: boolean; onReturn(): void }) {
  useLocale();
  const status = unitStatus('lent', isOverdue(loan.due_at));
  return <li className="inv-row is-loan">
    <Thumb photoId={loan.item?.photo_resource_id} name={loan.item?.name ?? '?'} />
    <div className="inv-row-main">
      {loan.item ? <Link className="inv-row-title" to={inventoryPaths.item(loan.item.id)}>{loan.item.name}</Link> : <span className="inv-row-title">{t('Deleted item')}</span>}
      <span className="inv-row-meta">{[loan.item?.model, `#${loan.serial}`].filter(Boolean).join(' · ')}</span>
      <span className="inv-row-tags">
        <Tag glyph={status.glyph} tone={status.tone}>{status.label}</Tag>
        <span>{t('with {name}', { name: loan.borrower })}</span>
        {loan.due_at && <span>{t('due {date}', { date: formatDay(loan.due_at) })}</span>}
        {loan.project_id && <ProjectLink reservation={{ project_id: loan.project_id, project_name: loan.project_name }} />}
      </span>
      {loan.lent_at && <span className="inv-row-meta">{t('Lent {date}', { date: formatDateTime(loan.lent_at) })}</span>}
    </div>
    {canWrite && <div className="inv-row-actions"><button type="button" className="inv-btn" onClick={onReturn}><span aria-hidden="true">↙</span> {t('Return')}</button></div>}
  </li>;
}

export function ReservationsPage() {
  useLocale();
  const { accountId, canWrite } = useInventory();
  const { showToast } = useToast();
  const [params, setParams] = useSearchParams();
  const status = (['active', 'fulfilled', 'released', 'all'].includes(params.get('status') ?? '') ? params.get('status') : 'active') as 'active' | 'fulfilled' | 'released' | 'all';
  const reservations = useLoad(() => inventoryApi.reservations(accountId, { status }), [accountId, status]);
  const loans = useLoad(() => inventoryApi.loans(accountId), [accountId]);
  const [sheet, setSheet] = useState<SheetState>(null);
  const done = (message: string) => () => { setSheet(null); showToast(message, 'success'); reservations.reload(); loans.reload(); };

  return <div className="inv-page">
    <PageHeader title={t('Reservations & loans')} description={t('Stock promised to dev projects, and equipment that is out with someone.')}
      actions={canWrite ? <button type="button" className="inv-btn is-primary" onClick={() => setSheet({ kind: 'reserve' })}><span aria-hidden="true">◆</span> {t('Reserve for a project')}</button> : undefined} />
    {!canWrite && <ReadOnlyNote />}

    <section className="inv-section" aria-labelledby="inv-res-heading">
      <div className="inv-section-head">
        <h2 id="inv-res-heading">{t('Project reservations')}</h2>
        <Segmented label={t('Reservation status')} value={status} onChange={value => setParams(value === 'active' ? {} : { status: value }, { replace: true })} options={[
          { value: 'active', label: t('In progress') }, { value: 'fulfilled', label: t('Completed') }, { value: 'released', label: t('Released') }, { value: 'all', label: t('All') },
        ]} />
      </div>
      {reservations.error && !reservations.data ? <LoadError error={reservations.error} onRetry={reservations.reload} />
        : !reservations.data ? <StateView kind="loading" title={t('Loading reservations…')} />
          : !reservations.data.reservations.length ? <StateView kind="empty" title={status === 'active' ? t('No active reservations') : t('Nothing here')}
            message={t('Reserve stock from an item, or from a project\'s Inventory tab.')} />
            : <ul className="inv-list" aria-label={t('Project reservations')}>
              {reservations.data.reservations.map(r => <ReservationRow key={r.id} reservation={r} canWrite={canWrite}
                onAction={mode => setSheet({ kind: 'action', reservation: r, mode })}
                onLend={unitId => setSheet({ kind: 'unit', item: { id: r.item_id }, action: 'lend', unitId })} />)}
            </ul>}
    </section>

    <section className="inv-section" aria-labelledby="inv-loans-heading">
      <h2 id="inv-loans-heading">{t('Equipment lent out')}</h2>
      {loans.error && !loans.data ? <LoadError error={loans.error} onRetry={loans.reload} />
        : !loans.data ? <StateView kind="loading" title={t('Loading loans…')} />
          : !loans.data.loans.length ? <StateView kind="empty" title={t('Nothing is lent out')} message={t('Lend a unit from its item page.')} />
            : <ul className="inv-list" aria-label={t('Equipment lent out')}>
              {loans.data.loans.map(loan => <LoanRow key={loan.id} loan={loan} canWrite={canWrite}
                onReturn={() => setSheet({ kind: 'unit', item: { id: loan.item_id }, action: 'return', unitId: loan.id })} />)}
            </ul>}
    </section>

    {sheet?.kind === 'reserve' && <ReserveSheet onClose={() => setSheet(null)} onDone={() => { setSheet(null); showToast(t('Reserved.'), 'success'); reservations.reload(); }} />}
    {sheet?.kind === 'action' && <ReservationActionSheet reservation={sheet.reservation} mode={sheet.mode} onClose={() => setSheet(null)} onDone={done(sheet.mode === 'use' ? t('Recorded.') : t('Reservation released.'))} />}
    {sheet?.kind === 'unit' && <MoveUseSheet item={sheet.item as InventoryItem} initialAction={sheet.action} initialUnitId={sheet.unitId} onClose={() => setSheet(null)} onDone={done(t('Recorded.'))} />}
  </div>;
}

export function ReservationDetailPage() {
  useLocale();
  const { reservationId = '' } = useParams();
  const { accountId, canWrite } = useInventory();
  const { showToast } = useToast();
  const detail = useLoad(() => inventoryApi.reservation(accountId, reservationId), [accountId, reservationId]);
  const history = useLoad(() => inventoryApi.history(accountId, { reservation_id: reservationId, limit: 50 }), [accountId, reservationId]);
  const [sheet, setSheet] = useState<SheetState>(null);
  const done = (message: string) => () => { setSheet(null); showToast(message, 'success'); detail.reload(); history.reload(); };
  const back = <Link className="inv-back" to={inventoryPaths.reservations}><span aria-hidden="true">←</span>{t('Reservations & loans')}</Link>;
  if (!detail.data) return <div className="inv-page">{back}{detail.error ? <LoadError error={detail.error} onRetry={detail.reload} /> : <StateView kind="loading" title={t('Loading reservation…')} />}</div>;
  const { reservation, item } = detail.data;
  const status = reservationStatus(reservation.status);
  const active = reservation.status === 'active';
  return <div className="inv-page">
    {back}
    <PageHeader title={t('{item} for {project}', { item: item.name, project: reservation.project_name ?? t('Deleted project') })}
      description={[item.model, item.sku].filter(Boolean).join(' · ')}
      actions={canWrite && active ? <>
        {item.kind === 'unit'
          ? reservation.units[0] && <button type="button" className="inv-btn is-primary" onClick={() => setSheet({ kind: 'unit', item, action: 'lend', unitId: reservation.units[0].id })}>{t('Lend')}</button>
          : <button type="button" className="inv-btn is-primary" onClick={() => setSheet({ kind: 'action', reservation, mode: 'use' })}>{t('Use')}</button>}
        <button type="button" className="inv-btn" onClick={() => setSheet({ kind: 'action', reservation, mode: 'release' })}>{t('Release')}</button>
      </> : undefined} />
    {!canWrite && <ReadOnlyNote />}
    <section className="inv-hero" aria-label={t('Reservation')}>
      <Thumb photoId={item.photo_resource_id} name={item.name} size="lg" />
      <div className="inv-hero-qty">
        <Qty label={t('Left')} value={reservation.remaining} unit={item.unit} emphasis />
        <Qty label={t('Reserved')} value={reservation.quantity} />
        <Qty label={t('Consumed')} value={reservation.consumed_qty} />
        <Qty label={t('Released')} value={reservation.released_qty} />
      </div>
      <div className="inv-hero-tags">
        <Tag glyph={status.glyph} tone={active ? 'accent' : 'muted'}>{status.label}</Tag>
        <NeededBy value={reservation.needed_by} active={active} />
      </div>
    </section>
    <dl className="inv-facts">
      <div><dt>{t('Project')}</dt><dd><ProjectLink reservation={reservation} /></dd></div>
      <div><dt>{t('Item')}</dt><dd><Link to={inventoryPaths.item(item.id)}>{item.name}</Link> · {t('{count} available now', { count: formatQuantity(item.available) })}</dd></div>
      {reservation.requested_by && <div><dt>{t('Requested by')}</dt><dd>{reservation.requested_by}</dd></div>}
      <div><dt>{t('Recorded by')}</dt><dd>{reservation.created_by} · {formatDateTime(reservation.created_at)}</dd></div>
      {reservation.closed_at && <div><dt>{t('Closed on')}</dt><dd>{formatDateTime(reservation.closed_at)}</dd></div>}
      {reservation.units.length > 0 && <div><dt>{t('Units')}</dt><dd className="inv-mono">{reservation.units.map(u => u.serial).join(', ')}</dd></div>}
      {reservation.note && <div><dt>{t('Note')}</dt><dd>{reservation.note}</dd></div>}
    </dl>
    <section className="inv-section" aria-labelledby="inv-res-history">
      <h2 id="inv-res-history">{t('History')}</h2>
      {history.data?.entries.length ? <LedgerList entries={history.data.entries} label={t('Reservation history')} /> : <p className="inv-muted">{history.loading ? t('Loading…') : t('No history yet.')}</p>}
    </section>
    {sheet?.kind === 'action' && <ReservationActionSheet reservation={sheet.reservation} mode={sheet.mode} onClose={() => setSheet(null)} onDone={done(sheet.mode === 'use' ? t('Recorded.') : t('Reservation released.'))} />}
    {sheet?.kind === 'unit' && <MoveUseSheet item={sheet.item as InventoryItem} initialAction={sheet.action} initialUnitId={sheet.unitId} onClose={() => setSheet(null)} onDone={done(t('Recorded.'))} />}
  </div>;
}
