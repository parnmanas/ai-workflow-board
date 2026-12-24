import React, { useState } from 'react';
import { getLocaleTag, t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { useAuth } from '../contexts/AuthContext';
import { playApi } from './api';
import { formatCount } from './logic';
import type { PlayAppInfo } from './types';
import type { PlayAnalysis } from './analysis.types';

type Action = 'delete' | 'team' | 'player';

function InstallActions({ appId, changed }: { appId: string; changed(): void }) {
  useLocale();
  const [install, setInstall] = useState('');
  const [action, setAction] = useState<Action | null>(null);
  const [status, setStatus] = useState<'idle' | 'sending' | 'failed' | 'done'>('idle');
  const busy = status === 'sending';
  const valid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(install);
  const send = async () => {
    if (busy || !valid || !action) return;
    setStatus('sending');
    try {
      if (action === 'delete') await playApi.deleteInstall(appId, install);
      else await playApi.markInternal(appId, install, action === 'team');
      setInstall('');
      setAction(null);
      setStatus('done');
      changed();
    } catch {
      setStatus('failed');
    }
  };
  const labels = { team: t('Mark as team'), player: t('Mark as player'), delete: t('Delete play records') };
  return <section className="wl-card pa-actions">
    <h2>{t('Manage an install')}</h2>
    <label className="wl-field">{t('Full install ID')}
      <input className="wl-input wl-mono" type="text" autoComplete="off" spellCheck={false} disabled={busy} value={install}
        onChange={event => { setAction(null); setStatus('idle'); setInstall(event.target.value.trim()); }} />
    </label>
    {action ? <>
      <p className="wl-note">{action === 'delete' ? t('This permanently removes the play records for this install. Anonymous totals can remain.')
        : t('This changes how past and future sessions for this install are counted.')}</p>
      <div className="wl-filter-row">
        <button type="button" className="wl-btn" disabled={busy} onClick={() => { setAction(null); setStatus('idle'); }}>{t('Cancel')}</button>
        <button type="button" className={`wl-btn ${action === 'delete' ? 'is-danger-solid' : 'is-primary'}`} disabled={busy} onClick={send}>
          {t('Confirm · {action}', { action: labels[action] })}
        </button>
      </div>
    </> : <div className="wl-filter-row">
      {(['team', 'player', 'delete'] as const).map(key =>
        <button key={key} type="button" className={`wl-btn ${key === 'delete' ? 'is-danger' : ''}`} disabled={!valid}
          onClick={() => setAction(key)}>{labels[key]}</button>)}
    </div>}
    {status === 'done' && <p role="status" className="wl-notice">{t('Install updated.')}</p>}
    {status === 'failed' && <p role="alert" className="wl-form-error">{t('Could not update this install. Check the game and the full ID.')}</p>}
  </section>;
}

export default function Settings({ app, data, changed }: { app: PlayAppInfo; data: PlayAnalysis; changed(): void }) {
  useLocale();
  const { user, availableAccounts } = useAuth();
  const owner = !!user && availableAccounts.some(account => account.id === app.account_id && account.owner_user_id === user.id);
  if (!owner) return <p className="wl-note">{t('Only the account owner can manage this game.')}</p>;
  const days = (n: number) => t('{n} days', { n: formatCount(n) });
  const missing = data.sections.filter(section => section.source === 'observed');
  const facts = [
    [t('Collection'), app.enabled ? t('On') : t('Off')],
    [t('Consent'), app.consent_mode],
    [t('Privacy contact'), app.privacy_contact || '—'],
    [t('Raw events'), days(app.raw_retention_days)],
    [t('Sessions and visits'), days(app.detail_retention_days)],
    [t('Return window'), days(app.churn_days)],
    [t('Section catalog'), formatCount(data.catalog_size)],
    [t('Catalog updated'), app.catalog_at ? new Date(app.catalog_at).toLocaleString(getLocaleTag()) : '—'],
    [t('Dropped events'), formatCount(data.dropped)],
  ];
  return <div className="wl-stack" data-testid="play-settings">
    <dl className="wl-stats is-wide pa-facts">{facts.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
    {missing.length > 0 && <details><summary>{t('Missing from the catalog ({n})', { n: formatCount(missing.length) })}</summary>
      <ul>{missing.map(section => <li key={section.section_id} className="wl-mono">{section.section_id}</li>)}</ul></details>}
    <p className="wl-source-summary">{t('To change collection settings or issue and revoke keys, use an AWB session on your Runtime Host.')}</p>
    <InstallActions appId={app.id} changed={changed} />
  </div>;
}
