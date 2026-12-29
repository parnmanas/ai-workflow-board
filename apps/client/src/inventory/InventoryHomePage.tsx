import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useToast } from '../contexts/ToastContext';
import { inventoryApi } from './api';
import { ItemFormSheet, MoveUseSheet, ReceiveSheet } from './forms';
import { formatQuantity, inventoryPaths, kindLabel, locationSummary } from './logic';
import type { InventoryListItem } from './types';
import { LoadError, PageHeader, Qty, ReadOnlyNote, Segmented, StateView, Tag, Thumb, useInventory, useLoad } from './ui';

type SheetState = null | { kind: 'receive' | 'move'; item?: InventoryListItem } | { kind: 'new' };

function ItemRow({ item, canWrite, onReceive, onMove }: { item: InventoryListItem; canWrite: boolean; onReceive(): void; onMove(): void }) {
  useLocale();
  const where = locationSummary(item);
  return <li className="inv-row" data-testid="inventory-row">
    <Thumb photoId={item.photo_resource_id} name={item.name} />
    <div className="inv-row-main">
      <Link className="inv-row-title" to={inventoryPaths.item(item.id)}>{item.name}</Link>
      <span className="inv-row-meta">{[item.model, item.sku].filter(Boolean).join(' · ')}</span>
      <span className="inv-row-tags">
        <span className="inv-row-where">{where.primary
          ? <><span aria-hidden="true">⌂ </span>{where.primary}{where.more > 0 && <span className="inv-muted"> {t('+{count} more', { count: where.more })}</span>}</>
          : <span className="inv-muted">{t('Not in stock')}</span>}</span>
        <Tag tone="neutral">{kindLabel(item.kind)}</Tag>
        {item.low_stock && <Tag glyph="▲" tone="alert">{t('Low stock')}</Tag>}
        {item.qty_lent > 0 && <Tag glyph="↗" tone="out">{t('{count} lent', { count: formatQuantity(item.qty_lent) })}</Tag>}
      </span>
    </div>
    <div className="inv-row-qty">
      <Qty label={t('Available')} value={item.available} unit={item.unit} emphasis tone={item.low_stock ? 'danger' : undefined} />
      <Qty label={t('Reserved')} value={item.qty_reserved} />
      <Qty label={t('On hand')} value={item.qty_on_hand} />
    </div>
    {canWrite && <div className="inv-row-actions">
      <button type="button" className="inv-btn" onClick={onReceive} aria-label={t('Receive {item}', { item: item.name })}><span aria-hidden="true">↓</span> {t('Receive')}</button>
      <button type="button" className="inv-btn" onClick={onMove} aria-label={t('Move or use {item}', { item: item.name })}><span aria-hidden="true">⇄</span> {t('Move / use')}</button>
    </div>}
  </li>;
}

export default function InventoryHomePage() {
  useLocale();
  const { accountId, canWrite } = useInventory();
  const { showToast } = useToast();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState(params.get('q') ?? '');
  const [debounced, setDebounced] = useState(q);
  const kind = (params.get('kind') === 'quantity' || params.get('kind') === 'unit' ? params.get('kind') : 'all') as 'all' | 'quantity' | 'unit';
  const location = params.get('location') ?? '';
  const [sheet, setSheet] = useState<SheetState>(null);
  useEffect(() => {
    if (q === debounced) return; // Nothing was typed: the list has just opened.
    const page = window.location.pathname;
    const timer = setTimeout(() => {
      setDebounced(q);
      // An item or a filter tapped a moment ago is in the address already, but maybe not on the screen yet.
      const { pathname, search } = window.location;
      if (pathname !== page) return;
      const next = new URLSearchParams(search);
      if (q.trim()) next.set('q', q.trim()); else next.delete('q');
      setParams(next, { replace: true });
    }, 250);
    return () => clearTimeout(timer);
  }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = useLoad(() => inventoryApi.list(accountId, { q: debounced.trim() || undefined, kind: kind === 'all' ? undefined : kind, location_id: location || undefined }), [accountId, debounced, kind, location]);
  const setFilter = (key: string, value: string) => setParams(current => { const next = new URLSearchParams(current); if (value) next.set(key, value); else next.delete(key); return next; }, { replace: true });
  const done = (message: string) => () => { setSheet(null); showToast(message, 'success'); list.reload(); };

  const data = list.data;
  const filtered = !!(debounced.trim() || kind !== 'all' || location);
  return <div className="inv-page">
    <PageHeader title={t('Items & equipment')} description={t('What is in stock, where it is, and what is promised to projects.')}
      actions={canWrite ? <>
        {/* On phones the same two actions sit in the bottom thumb bar instead. */}
        <button type="button" className="inv-btn is-primary is-quick" onClick={() => setSheet({ kind: 'receive' })}><span aria-hidden="true">↓</span> {t('Receive')}</button>
        <button type="button" className="inv-btn is-quick" onClick={() => setSheet({ kind: 'move' })}><span aria-hidden="true">⇄</span> {t('Move / use')}</button>
        <button type="button" className="inv-btn is-quiet" onClick={() => setSheet({ kind: 'new' })}><span aria-hidden="true">+</span> {t('New item')}</button>
      </> : undefined} />
    {!canWrite && <ReadOnlyNote />}

    <div className="inv-toolbar" role="search">
      <label className="inv-search">
        <span className="inv-visually-hidden">{t('Search inventory')}</span>
        <span className="inv-search-icon" aria-hidden="true">⌕</span>
        <input type="search" className="inv-input" value={q} onChange={e => setQ(e.target.value)} placeholder={t('Name, model, SKU, serial or location')} />
      </label>
      <Segmented label={t('Item type')} value={kind} onChange={value => setFilter('kind', value === 'all' ? '' : value)} options={[
        { value: 'all', label: t('All') }, { value: 'quantity', label: t('Parts') }, { value: 'unit', label: t('Equipment') },
      ]} />
      {!!data?.locations.length && <label className="inv-filter">
        <span className="inv-visually-hidden">{t('Location')}</span>
        <select className="inv-input" value={location} onChange={e => setFilter('location', e.target.value)}>
          <option value="">{t('All locations')}</option>
          {data.locations.filter(l => !l.archived).map(l => <option key={l.id} value={l.id}>{l.code} · {l.name}</option>)}
        </select>
      </label>}
    </div>

    {data && <dl className="inv-summary">
      <div><dt>{t('Items')}</dt><dd>{formatQuantity(data.summary.items)}</dd></div>
      <div className={data.summary.low_stock ? 'is-alert' : ''}><dt>{data.summary.low_stock > 0 && <span aria-hidden="true">▲ </span>}{t('Low stock')}</dt><dd>{formatQuantity(data.summary.low_stock)}</dd></div>
      <div><dt><Link to={inventoryPaths.reservations}>{t('Active reservations')}</Link></dt><dd>{formatQuantity(data.summary.active_reservations)}</dd></div>
      <div><dt>{t('Units lent out')}</dt><dd>{formatQuantity(data.summary.lent_units)}</dd></div>
    </dl>}

    {list.error && !data ? <LoadError error={list.error} onRetry={list.reload} />
      : !data ? <StateView kind="loading" title={t('Loading inventory…')} />
        : !data.items.length ? (filtered
          ? <StateView kind="empty" title={t('No items match')} message={t('Try a shorter word, or search by model, serial or location code.')} />
          : <StateView kind="empty" title={t('No items yet')}
            message={canWrite ? t('Add a storage location, then add the parts and equipment you keep there.') : t('Nothing has been added to this account\'s inventory.')}
            action={canWrite ? <>
              <Link className="inv-btn" to={inventoryPaths.locations}>{t('Storage locations')}</Link>
              <button type="button" className="inv-btn is-primary" onClick={() => setSheet({ kind: 'new' })}>{t('Add first item')}</button>
            </> : undefined} />)
          : <>
            {list.error && <p className="inv-form-error" role="alert">{list.error.message}</p>}
            <ul className="inv-list" aria-label={t('Items')} aria-busy={list.loading || undefined}>
              {data.items.map(item => <ItemRow key={item.id} item={item} canWrite={canWrite}
                onReceive={() => setSheet({ kind: 'receive', item })} onMove={() => setSheet({ kind: 'move', item })} />)}
            </ul>
            {data.truncated && <p className="inv-muted">{t('Showing the first {count}. Search to narrow the list.', { count: data.items.length })}</p>}
          </>}

    {canWrite && <div className="inv-thumbbar" aria-label={t('Quick actions')} role="group">
      <button type="button" className="inv-btn is-primary" onClick={() => setSheet({ kind: 'receive' })}><span aria-hidden="true">↓</span> {t('Receive')}</button>
      <button type="button" className="inv-btn" onClick={() => setSheet({ kind: 'move' })}><span aria-hidden="true">⇄</span> {t('Move / use')}</button>
    </div>}

    {sheet?.kind === 'receive' && <ReceiveSheet item={sheet.item} onClose={() => setSheet(null)} onDone={done(t('Stock received.'))} />}
    {sheet?.kind === 'move' && <MoveUseSheet item={sheet.item} onClose={() => setSheet(null)} onDone={done(t('Recorded.'))} />}
    {sheet?.kind === 'new' && <ItemFormSheet onClose={() => setSheet(null)} onSaved={() => { setSheet(null); showToast(t('Item added.'), 'success'); list.reload(); }} />}
  </div>;
}
