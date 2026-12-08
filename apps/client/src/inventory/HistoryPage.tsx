import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { inventoryApi } from './api';
import { LedgerList } from './LedgerList';
import { inventoryPaths } from './logic';
import type { LedgerEntry } from './types';
import { LoadError, PageHeader, StateView, useInventory, useLoad } from './ui';

const PAGE = 50;

export default function HistoryPage() {
  useLocale();
  const { accountId } = useInventory();
  const [params] = useSearchParams();
  const itemId = params.get('item') || undefined;
  const locationId = params.get('location') || undefined;
  const projectId = params.get('project') || undefined;
  const filters = { item_id: itemId, location_id: locationId, project_id: projectId };
  const first = useLoad(() => inventoryApi.history(accountId, { ...filters, limit: PAGE }), [accountId, itemId, locationId, projectId]);
  const [more, setMore] = useState<LedgerEntry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState('');
  useEffect(() => { setMore([]); setNext(first.data?.next_offset ?? null); }, [first.data]);
  const loadMore = async () => {
    if (next === null) return;
    setLoadingMore(true); setMoreError('');
    try {
      const page = await inventoryApi.history(accountId, { ...filters, limit: PAGE, offset: next });
      setMore(current => [...current, ...page.entries]); setNext(page.next_offset);
    } catch (e) { setMoreError((e as Error).message); }
    finally { setLoadingMore(false); }
  };
  const entries = [...(first.data?.entries ?? []), ...more];
  const filterName = itemId ? entries.find(e => e.item_id === itemId)?.item_name : undefined;
  const filtered = !!(itemId || locationId || projectId);

  return <div className="inv-page">
    <PageHeader title={t('Stock history')} description={t('Every change to stock, newest first. History cannot be edited; corrections are new entries.')} />
    {filtered && <p className="inv-filter-note" role="status">
      {filterName ? t('Showing history for {item}.', { item: filterName }) : t('Showing filtered history.')} <Link to={inventoryPaths.history}>{t('Show everything')}</Link>
    </p>}
    {first.error && !first.data ? <LoadError error={first.error} onRetry={first.reload} />
      : !first.data ? <StateView kind="loading" title={t('Loading history…')} />
        : !entries.length ? <StateView kind="empty" title={t('No history yet')} message={t('Receiving, using, moving, lending and reserving stock all appear here.')} />
          : <>
            <LedgerList entries={entries} label={t('Stock history')} />
            {moreError && <p className="inv-form-error" role="alert">{moreError}</p>}
            {next !== null && <button type="button" className="inv-btn inv-load-more" onClick={loadMore} disabled={loadingMore} aria-busy={loadingMore || undefined}>{loadingMore ? t('Loading…') : t('Show older entries')}</button>}
          </>}
  </div>;
}
