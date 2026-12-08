import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useMemo } from 'react';
import { NavLink, Route, Routes } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { MANAGE_INVENTORY } from './logic';
import { workspaceById } from '../modes/registry';
import { InventoryContext, StateView, type InventoryContextValue } from './ui';
import InventoryHomePage from './InventoryHomePage';
import ItemDetailPage from './ItemDetailPage';
import LocationsPage from './LocationsPage';
import { ReservationDetailPage, ReservationsPage } from './ReservationsPage';
import HistoryPage from './HistoryPage';
import ExportPage from './ExportPage';

/**
 * Inventory workspace (docs/inventory.md): `/inventory/*`. Self-contained — App mounts it with one route and
 * the sidebar draws its menu from the workspace registry. On phones, where the sidebar is behind the menu
 * button, the same registry rows show as tabs. The account is the one chosen in the header account menu;
 * switching it remounts every page, so nothing from the previous account stays on screen.
 */
export default function InventoryApp() {
  useLocale();
  const { currentAccountId, availableAccounts, hasPermission } = useAuth();
  const accountId = currentAccountId && availableAccounts.some(a => a.id === currentAccountId) ? currentAccountId : availableAccounts[0]?.id ?? null;
  const canWrite = hasPermission(MANAGE_INVENTORY);
  const value = useMemo<InventoryContextValue | null>(() => accountId ? { accountId, canWrite } : null, [accountId, canWrite]);

  return <div className="inv-root">
    <nav className="inv-nav" aria-label={t('Inventory')}>
      <div className="inv-nav-links">
        {(workspaceById('inventory')?.nav ?? []).map(item => <NavLink key={item.key} to={item.path} end={item.exact}>
          <span aria-hidden="true">{item.icon}</span>{item.label()}
        </NavLink>)}
      </div>
    </nav>
    <main className="inv-main">
      {!value
        ? <StateView kind="denied" title={t('No account to show')} message={t('Inventory belongs to an account. Ask for access to one.')} />
        : <InventoryContext.Provider value={value}>
          <Routes>
            <Route index element={<InventoryHomePage key={value.accountId} />} />
            <Route path="items/:itemId" element={<ItemDetailPage key={value.accountId} />} />
            <Route path="locations" element={<LocationsPage key={value.accountId} />} />
            <Route path="reservations" element={<ReservationsPage key={value.accountId} />} />
            <Route path="reservations/:reservationId" element={<ReservationDetailPage key={value.accountId} />} />
            <Route path="history" element={<HistoryPage key={value.accountId} />} />
            <Route path="export" element={<ExportPage key={value.accountId} />} />
            <Route path="*" element={<StateView kind="empty" title={t('This inventory page does not exist')} />} />
          </Routes>
        </InventoryContext.Provider>}
    </main>
  </div>;
}
