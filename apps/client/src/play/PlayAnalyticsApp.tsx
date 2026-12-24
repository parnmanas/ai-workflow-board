import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React from 'react';
import { Route, Routes } from 'react-router-dom';
import { PlayEmpty } from './parts';
import AppsPage from './AppsPage';
import AppPage from './AppPage';

/**
 * Play analytics (docs/play-analytics.md): `/play` lists the games that collect play data, `/play/:appId` shows
 * one game. The list joins every account the signed-in user can open, and a game opens by its own account —
 * the server answers "not found" for one the user cannot see, so nothing here depends on the chosen account.
 *
 * The frame, controls and charts are the Health workspace's (`wl-*` rules and `--wl-*` tokens, which read only
 * shared `--awb-*` values), so both dashboards look and behave alike; `pa-*` adds what only these pages need.
 * Both stylesheets are loaded once by `main.tsx`.
 */
export default function PlayAnalyticsApp() {
  useLocale();
  return <div className="wl-root pa-root">
    <main className="wl-main">
      <Routes>
        <Route index element={<AppsPage />} />
        <Route path=":appId" element={<AppPage />} />
        <Route path="*" element={<div className="wl-page"><PlayEmpty title={t('This play analytics page does not exist')} /></div>} />
      </Routes>
    </main>
  </div>;
}
