import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useEffect, useMemo, useRef } from 'react';
import { NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { workspaceById } from '../modes/registry';
import { StateView, WellnessContext, type WellnessContextValue } from './ui';
import SummaryPage from './SummaryPage';
import TrendsPage from './TrendsPage';
import { WorkoutDetailPage, WorkoutsPage } from './WorkoutsPage';
import AppsPage from './AppsPage';

/**
 * Health workspace (docs/wellness.md): `/wellness/*`. AWB does not track health itself — it gathers what the
 * apps you already use record (Garmin, Samsung Health through Health Connect, Apple Health, exported files).
 * Health data opens to the account owner only: the server checks it on every request, and this screen says
 * so up front when the chosen account belongs to someone else. Switching account remounts every page.
 */
export default function WellnessApp() {
  useLocale();
  const { user, currentAccountId, availableAccounts } = useAuth();
  const account = availableAccounts.find(a => a.id === currentAccountId) ?? availableAccounts[0] ?? null;
  // The account list may not carry owner ids (older servers); then the server's answer decides.
  const notOwner = !!account && !!user && account.owner_user_id !== undefined && account.owner_user_id !== user.id;
  const value = useMemo<WellnessContextValue | null>(() => account && !notOwner ? { accountId: account.id } : null, [account, notOwner]);
  // On a phone the page tabs scroll sideways; keep the current one in view (sideways only, the page stays put).
  const strip = useRef<HTMLDivElement>(null);
  const { pathname } = useLocation();
  useEffect(() => {
    const links = strip.current;
    const current = links?.querySelector<HTMLElement>('a.active');
    if (!links || !current || links.scrollWidth <= links.clientWidth) return;
    const box = links.getBoundingClientRect(); const tab = current.getBoundingClientRect();
    if (tab.left < box.left) links.scrollLeft -= box.left - tab.left + 8;
    else if (tab.right > box.right) links.scrollLeft += tab.right - box.right + 8;
  }, [pathname]);

  return <div className="wl-root">
    <nav className="wl-nav" aria-label={t('Health')}>
      <div className="wl-nav-links" ref={strip}>
        {(workspaceById('wellness')?.nav ?? []).map(item => <NavLink key={item.key} to={item.path} end={item.exact}>
          <span aria-hidden="true">{item.icon}</span>{item.label()}
        </NavLink>)}
      </div>
    </nav>
    <main className="wl-main">
      {!account
        ? <div className="wl-page"><StateView kind="denied" title={t('No account to show')} message={t('Health data belongs to an account you own.')} /></div>
        : !value
          ? <div className="wl-page"><StateView kind="denied" title={t('Only the account owner can see health data')}
              message={t('{account} belongs to someone else. Choose your own account in the header account menu.', { account: account.name })} /></div>
          : <WellnessContext.Provider value={value}>
            <Routes>
              <Route index element={<SummaryPage key={value.accountId} />} />
              <Route path="trends" element={<TrendsPage key={value.accountId} />} />
              <Route path="workouts" element={<WorkoutsPage key={value.accountId} />} />
              <Route path="workouts/:workoutId" element={<WorkoutDetailPage key={value.accountId} />} />
              <Route path="apps" element={<AppsPage key={value.accountId} />} />
              <Route path="*" element={<div className="wl-page"><StateView kind="empty" title={t('This health page does not exist')} /></div>} />
            </Routes>
          </WellnessContext.Provider>}
    </main>
  </div>;
}
