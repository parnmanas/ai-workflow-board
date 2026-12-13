import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useRef, useState } from 'react';
import { wellnessApi } from './api';
import { appName, connectionError, connectionStatus, formatDay, formatNumber, intervalLabel, relativeAge, routeName, SYNC_INTERVALS } from './logic';
import type { AppsResponse, IngestResult, WellnessApp, WellnessConnection, WellnessRoute } from './types';
import { CopyField, Field, FormError, LoadError, PageHeader, Sheet, StateView, Switch, Tag, useLoad, useWellness } from './ui';
import { forgetOnThisPhone, HealthConnectAction } from './HealthConnectCard';

type ApiFailure = Error & { status?: number; code?: string };
/** A fixed connection code becomes a sentence; anything else keeps the server's message. */
function failureText(error: unknown): string {
  const failure = error as ApiFailure;
  const words = failure.code ? connectionError(failure.code) : '';
  return words || failure.message || t('Something went wrong. Try again.');
}

const DATA_LABEL: Record<string, () => string> = {
  workouts: () => t('Workouts'), activity: () => t('Daily activity'), sleep: () => t('Sleep'), heart: () => t('Heart'), body: () => t('Body'),
};

// ─── Sheets ───────────────────────────────────────────────────────────────

function GarminSheet({ route, existing, onClose, onDone }: { route: WellnessRoute; existing: WellnessConnection | undefined; onClose(): void; onDone(message: string): void }) {
  useLocale();
  const { accountId } = useWellness();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!key.trim()) { setError(t('Paste the key first.')); return; }
    setBusy(true); setError('');
    try {
      await wellnessApi.connectKey(accountId, route.id, key.trim());
      setKey('');
      onDone(existing ? t('Key replaced. Collection continues.') : t('Connected. The first collection has started — the past year arrives over the next few minutes.'));
    } catch (failure) { setError(failureText(failure)); }
    finally { setBusy(false); }
  };
  return <Sheet title={existing ? t('Replace the Garmin key') : t('Connect Garmin Connect')} onClose={onClose}
    description={t('Garmin Connect personal API: your own key, read-only, for your own account.')}
    footer={<>
      <button type="button" className="wl-btn" onClick={onClose}>{t('Cancel')}</button>
      <button type="submit" form="wl-garmin-form" className="wl-btn is-primary" disabled={busy}>{busy ? t('Checking the key…') : existing ? t('Replace key') : t('Connect')}</button>
    </>}>
    <form onSubmit={submit} id="wl-garmin-form">
      <ol className="wl-steps">
        <li>{t('Sign in to Garmin Connect on the web and open Personal API Token.')}
          {route.key_url && <> <a href={route.key_url} target="_blank" rel="noopener noreferrer">{t('Open Garmin Connect')}</a></>}</li>
        <li>{t('Create a key and copy it. Garmin shows it once.')}</li>
        <li>{t('Paste it here. AWB checks it with Garmin before saving.')}</li>
      </ol>
      <Field label={t('Personal API key')} hint={t('Stored encrypted and never shown again. Keys expire after at most a year; replace it here when Garmin asks.')} error={error}>
        {props => <input {...props} className="wl-input wl-mono" type="password" autoComplete="off" spellCheck={false} value={key} onChange={event => setKey(event.target.value)} />}
      </Field>
      {!existing && <p className="wl-note" role="note"><span aria-hidden="true">⊘ </span>{t('Agents cannot read this connection until you allow it. Read the Garmin personal API terms first, then turn on agent access in its settings.')}</p>}
      {route.docs_url && <p className="wl-muted"><a href={route.docs_url} target="_blank" rel="noopener noreferrer">{t('Garmin personal API FAQ')}</a></p>}
    </form>
  </Sheet>;
}

/** Apple Health through Health Auto Export: a receive address and a token shown once. */
function AppleHealthSheet({ url, existing: current, onClose, onChanged }: { url: string; existing: WellnessConnection | undefined; onClose(): void; onChanged(): void }) {
  useLocale();
  const { accountId } = useWellness();
  // The list reloads after the token is issued; the sheet keeps describing what it was opened for.
  const [existing] = useState(current);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const issue = async () => {
    setBusy(true); setError('');
    try {
      const result = existing ? await wellnessApi.rotateToken(accountId, existing.id) : await wellnessApi.createReceiver(accountId, 'apple_health');
      setToken(result.ingest_token); onChanged();
    } catch (failure) { setError(failureText(failure)); }
    finally { setBusy(false); }
  };
  return <Sheet title={t('Connect Apple Health')} onClose={onClose}
    description={t('Apple Health has no web API. The Health Auto Export app on your iPhone sends its records here on a schedule.')}
    footer={<>
      <button type="button" className="wl-btn" onClick={onClose}>{token ? t('Done') : t('Cancel')}</button>
      {!token && <button type="button" className="wl-btn is-primary" onClick={issue} disabled={busy || !url}>{busy ? t('Creating the token…') : existing ? t('Issue a new token') : t('Create token')}</button>}
    </>}>
    {!url && <p className="wl-form-error" role="alert">{t('This server has no public address yet, so an iPhone cannot reach it. Set the public URL in the server settings first.')}</p>}
    <ol className="wl-steps">
      <li>{t('Install Health Auto Export on the iPhone. Sending on a schedule needs its premium plan.')}</li>
      <li>{existing ? t('Issue a new token below. The previous token stops working at once.') : t('Create the receive token below. It is shown only once.')}</li>
      <li>{t('In Health Auto Export, add an automation of type REST API with the address and header below, format JSON, version 2.')}</li>
      <li>{t('Choose Health Metrics, Workouts and Sleep, aggregated by hour, and a sync interval such as every hour.')}</li>
    </ol>
    {token ? <>
      <CopyField label={t('Address (URL)')} value={url} />
      <CopyField label={t('Header: Authorization')} value={`Bearer ${token}`} secret />
      <p className="wl-note" role="note"><span aria-hidden="true">! </span>{t('Copy the token now. It will not be shown again; if you lose it, issue a new one here.')}</p>
    </> : <FormError message={error} />}
  </Sheet>;
}

function SettingsSheet({ connection, route, onClose, onChanged }: { connection: WellnessConnection; route: WellnessRoute | undefined; onClose(): void; onChanged(message?: string): void }) {
  useLocale();
  const { accountId } = useWellness();
  const [label, setLabel] = useState(connection.label);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const save = async (patch: Parameters<typeof wellnessApi.update>[2], message?: string) => {
    setBusy(true); setError('');
    try { await wellnessApi.update(accountId, connection.id, patch); onChanged(message); }
    catch (failure) { setError(failureText(failure)); }
    finally { setBusy(false); }
  };
  const disconnect = async (purge: boolean) => {
    setBusy(true); setError('');
    try {
      await wellnessApi.disconnect(accountId, connection.id, purge);
      // The server already refuses the token; tell this phone too when it was the one sending.
      void forgetOnThisPhone(connection);
      onChanged(purge ? t('Disconnected and its records deleted.') : t('Disconnected. Its records stay until you delete them.'));
      onClose();
    } catch (failure) { setError(failureText(failure)); }
    finally { setBusy(false); }
  };
  const isKey = connection.kind === 'key';
  const name = routeName(connection.provider, route ? [route] : undefined);
  return <Sheet title={t('{name} settings', { name })} onClose={onClose}>
    <FormError message={error} />
    {connection.kind !== 'file' && <form className="wl-inline-form" onSubmit={event => { event.preventDefault(); void save({ label }, t('Saved.')); }}>
      <Field label={t('Name')}>{props => <input {...props} className="wl-input" value={label} maxLength={80} onChange={event => setLabel(event.target.value)} />}</Field>
      <button type="submit" className="wl-btn" disabled={busy || label === connection.label}>{t('Save')}</button>
    </form>}
    <Switch label={t('Agents can read these records')} checked={connection.agent_access} disabled={busy}
      onChange={next => void save({ agent_access: next }, next ? t('Agents can now read this connection.') : t('Agents can no longer read this connection.'))}
      description={connection.provider === 'garmin'
        ? t('Off by default: the Garmin personal API terms on AI use could not be confirmed. Turn on only after reading them. Health data is never shared outside AWB automatically.')
        : t('AI agents with a key for this account read health data through read-only tools. Off removes this connection from every agent answer, including combined summaries.')} />
    {isKey && <>
      <Switch label={t('Collect automatically')} checked={connection.auto_sync} disabled={busy || connection.status === 'disconnected'}
        onChange={next => void save({ auto_sync: next }, t('Saved.'))} />
      {connection.auto_sync && <Field label={t('How often')}>
        {props => <select {...props} className="wl-input wl-select" value={connection.interval_minutes} disabled={busy}
          onChange={event => void save({ interval_minutes: Number(event.target.value) }, t('Saved.'))}>
          {SYNC_INTERVALS.map(minutes => <option key={minutes} value={minutes}>{intervalLabel(minutes)}</option>)}
        </select>}
      </Field>}
    </>}
    <div className="wl-danger-zone">
      <h3>{t('Disconnect')}</h3>
      <p className="wl-muted">{isKey ? t('Disconnecting deletes the stored key and token. Delete the key in Garmin Connect too if you will not use it again.')
        : connection.kind === 'file' ? t('Imported records stay unless you delete them.')
          : t('Disconnecting stops the receive token at once.')}</p>
      <div className="wl-inline-actions">
        {connection.status !== 'disconnected' && <button type="button" className="wl-btn" disabled={busy} onClick={() => void disconnect(false)}>{t('Disconnect, keep records')}</button>}
        {!confirmDelete
          ? <button type="button" className="wl-btn is-danger" disabled={busy} onClick={() => setConfirmDelete(true)}>{t('Disconnect and delete records')}</button>
          : <button type="button" className="wl-btn is-danger-solid" disabled={busy} onClick={() => void disconnect(true)}>
            {t('Delete {n} records for good', { n: formatNumber(connection.records.workouts + connection.records.sleep + connection.records.metrics) })}</button>}
      </div>
    </div>
  </Sheet>;
}

// ─── Rows & cards ─────────────────────────────────────────────────────────

function ConnectionRow({ connection, routes, apps, onSettings, onSynced }: {
  connection: WellnessConnection; routes: WellnessRoute[]; apps: WellnessApp[]; onSettings(): void; onSynced(message: string): void;
}) {
  useLocale();
  const { accountId } = useWellness();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const status = connectionStatus(connection);
  const route = routes.find(r => r.id === connection.provider);
  const records = connection.records;
  const sync = async () => {
    setBusy(true); setError('');
    try {
      const result = await wellnessApi.sync(accountId, connection.id);
      const got = t('Received {w} workouts, {s} nights and {m} measurements.', { w: result.result.workouts, s: result.result.sleep, m: result.result.metrics });
      onSynced(result.more ? `${got} ${t('The rest follows in a few minutes.')}` : got);
    } catch (failure) { setError(failureText(failure)); onSynced(''); }
    finally { setBusy(false); }
  };
  const problem = connection.status === 'error' || connection.last_error === 'rate_limited' ? connectionError(connection.last_error) : '';
  return <li className="wl-connection" data-testid={`wl-connection-${connection.provider}`}>
    <div className="wl-connection-main">
      <div className="wl-connection-title">
        <strong>{routeName(connection.provider, routes)}</strong>
        {connection.label && connection.label !== route?.name && <span className="wl-muted">{connection.label}</span>}
      </div>
      <div className="wl-connection-tags">
        <Tag tone={status.tone} glyph={status.glyph}>{status.label}</Tag>
        <Tag tone={connection.agent_access ? 'neutral' : 'off'} glyph={connection.agent_access ? '✓' : '⊘'}>{connection.agent_access ? t('Agents can read') : t('Closed to agents')}</Tag>
      </div>
      <p className="wl-connection-meta">
        {connection.synced_at ? t('Last received {age}', { age: relativeAge(connection.synced_at) }) : t('Nothing received yet')}
        {' · '}{t('{w} workouts · {s} nights · {m} measurements', { w: formatNumber(records.workouts), s: formatNumber(records.sleep), m: formatNumber(records.metrics) })}
        {connection.latest_date && <> {' · '}{t('latest {date}', { date: formatDay(connection.latest_date, { month: 'short', day: 'numeric' }) })}</>}
      </p>
      {connection.source_apps.length > 0 && <p className="wl-connection-apps">{t('Apps: {apps}', { apps: connection.source_apps.map(id => appName(id, apps)).join(' · ') })}</p>}
      {problem && <p className={connection.status === 'error' ? 'wl-form-error' : 'wl-note'} role={connection.status === 'error' ? 'alert' : undefined}>{problem}</p>}
      {error && <p className="wl-form-error" role="alert">{error}</p>}
    </div>
    <div className="wl-connection-actions">
      {connection.kind === 'key' && connection.ready && <button type="button" className="wl-btn" onClick={sync} disabled={busy}>{busy ? t('Collecting…') : t('Collect now')}</button>}
      <button type="button" className="wl-btn" onClick={onSettings}>{t('Settings')}</button>
    </div>
  </li>;
}

function FileImport({ onImported }: { onImported(): void }) {
  useLocale();
  const { accountId } = useWellness();
  const input = useRef<HTMLInputElement>(null);
  const [results, setResults] = useState<Array<{ name: string; ok: boolean; text: string }>>([]);
  const [busy, setBusy] = useState(false);
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true); setResults([]);
    const out: Array<{ name: string; ok: boolean; text: string }> = [];
    for (const file of Array.from(files).slice(0, 50)) {
      try {
        const result: IngestResult = await wellnessApi.importFile(accountId, file);
        out.push({ name: file.name, ok: true, text: t('{n} workouts', { n: result.workouts }) });
      } catch (failure) { out.push({ name: file.name, ok: false, text: failureText(failure) }); }
      setResults([...out]);
    }
    setBusy(false);
    if (input.current) input.current.value = '';
    if (out.some(r => r.ok)) onImported();
  };
  return <>
    <input ref={input} type="file" className="wl-visually-hidden" accept=".gpx,.tcx,.fit,.gz" multiple onChange={event => void upload(event.target.files)} tabIndex={-1} aria-hidden="true" />
    <button type="button" className="wl-btn" onClick={() => input.current?.click()} disabled={busy}>{busy ? t('Importing files…') : t('Choose files')}</button>
    {results.length > 0 && <ul className="wl-import-results" aria-live="polite">
      {results.map((result, index) => <li key={index} className={result.ok ? 'is-ok' : 'is-alert'}>
        <span aria-hidden="true">{result.ok ? '✓' : '!'}</span><span className="wl-import-name">{result.name}</span><span>{result.text}</span>
      </li>)}
    </ul>}
  </>;
}

function RouteCard({ route, title, description, children, data }: { route: string; title: string; description: string; children?: React.ReactNode; data: string[] }) {
  return <li className="wl-route-card" data-testid={`wl-route-${route}`}>
    <div className="wl-route-card-text">
      <h3>{title}</h3>
      <p>{description}</p>
      <p className="wl-route-data">{data.map(key => DATA_LABEL[key]?.() ?? key).join(' · ')}</p>
    </div>
    {children && <div className="wl-route-card-action">{children}</div>}
  </li>;
}

function viaText(app: WellnessApp, apps: readonly WellnessApp[], routes: readonly WellnessRoute[]): Array<{ key: string; text: string }> {
  return app.routes.map(r => {
    const parts = [r.route === 'file' ? t('File') : routeName(r.route, routes)];
    if (r.via) parts.push(t('via {app}', { app: appName(r.via, apps) }));
    if (r.partial) parts.push(t('partial'));
    return { key: `${r.route}-${r.via ?? ''}`, text: parts.join(' · ') };
  });
}

// ─── Page ─────────────────────────────────────────────────────────────────

export default function AppsPage() {
  useLocale();
  const { accountId } = useWellness();
  const loaded = useLoad(() => wellnessApi.apps(accountId), [accountId]);
  const [sheet, setSheet] = useState<{ kind: 'garmin' | 'apple' } | { kind: 'settings'; id: string } | null>(null);
  const [notice, setNotice] = useState('');
  const data: AppsResponse | null = loaded.data;
  if (loaded.error && !data) return <div className="wl-page"><PageHeader title={t('Connected apps')} /><LoadError error={loaded.error} onRetry={loaded.reload} /></div>;
  if (!data) return <div className="wl-page"><PageHeader title={t('Connected apps')} /><StateView kind="loading" title={t('Loading health data…')} /></div>;
  const route = (id: string) => data.routes.find(r => r.id === id);
  const active = data.connections.filter(c => c.status !== 'disconnected');
  const shown = data.connections.filter(c => c.status !== 'disconnected' || c.records.workouts + c.records.sleep + c.records.metrics > 0);
  const garmin = active.find(c => c.provider === 'garmin');
  const apple = active.find(c => c.provider === 'apple_health');
  const settingsFor = sheet?.kind === 'settings' ? data.connections.find(c => c.id === sheet.id) : undefined;
  const changed = (message?: string) => { if (message !== undefined) setNotice(message); loaded.reload(); };

  return <div className="wl-page" data-testid="wellness-apps">
    <PageHeader title={t('Connected apps')}
      description={t('Health gathers records from the apps you already use. Keys and tokens are stored encrypted, and only you, the account owner, can see the records.')} />
    {notice && <p className="wl-notice" role="status">{notice}</p>}

    <section className="wl-section" aria-labelledby="wl-mine-title">
      <div className="wl-section-head"><h2 id="wl-mine-title">{t('Your connections')}</h2></div>
      {shown.length
        ? <ul className="wl-list">{shown.map(connection => <ConnectionRow key={connection.id} connection={connection} routes={data.routes} apps={data.apps}
          onSettings={() => setSheet({ kind: 'settings', id: connection.id })} onSynced={message => changed(message)} />)}</ul>
        : <p className="wl-muted">{t('No connections yet. Add one below.')}</p>}
    </section>

    <section className="wl-section" aria-labelledby="wl-add-title">
      <div className="wl-section-head"><h2 id="wl-add-title">{t('Add a connection')}</h2></div>
      <ul className="wl-route-grid">
        {route('garmin') && <RouteCard route="garmin" title="Garmin Connect" data={route('garmin')!.data}
          description={t('Direct, with your Garmin personal API key. Workouts, daily activity, sleep, heart and body data.')}>
          <button type="button" className={`wl-btn${garmin ? '' : ' is-primary'}`} onClick={() => setSheet({ kind: 'garmin' })}>{garmin ? t('Replace key') : t('Connect')}</button>
        </RouteCard>}
        {route('health_connect') && <RouteCard route="health_connect" title={t('Health Connect (Android)')} data={route('health_connect')!.data}
          description={t('Samsung Health, Fitbit, Oura, Withings and other Android apps that write to Health Connect. The AWB Android app reads it on your phone.')}>
          <HealthConnectAction connections={data.connections} onChanged={changed} />
        </RouteCard>}
        {route('apple_health') && <RouteCard route="apple_health" title={t('Apple Health (iPhone)')} data={route('apple_health')!.data}
          description={t('Apple Watch, iPhone and apps that write to Apple Health, such as Nike Run Club, sent by the Health Auto Export app.')}>
          <button type="button" className="wl-btn" onClick={() => setSheet({ kind: 'apple' })}>{apple ? t('New token') : t('Connect')}</button>
        </RouteCard>}
        <RouteCard route="file" title={t('Import files')} data={['workouts']}
          description={t('GPX, TCX or FIT files exported from Strava, Garmin, Polar, COROS, Suunto, Wahoo or Zwift (.gz too). The file is not kept.')}>
          <FileImport onImported={() => changed(t('Imported.'))} />
        </RouteCard>
      </ul>
    </section>

    <section className="wl-section" aria-labelledby="wl-catalog-title">
      <div className="wl-section-head"><h2 id="wl-catalog-title">{t('How each app arrives')}</h2></div>
      <ul className="wl-app-grid">
        {data.apps.map(app => <li key={app.id} className="wl-app-row">
          <strong>{app.name}</strong>
          <span className="wl-app-routes">{viaText(app, data.apps, data.routes).map(item => <span key={item.key} className="wl-chip">{item.text}</span>)}</span>
        </li>)}
      </ul>
      <p className="wl-footnote">{t('Strava is not connected through its API: the Strava API policy forbids using its data in AI applications. Strava workouts arrive through Health Connect (time, distance and calories) and exported files.')}</p>
    </section>

    {sheet?.kind === 'garmin' && route('garmin') && <GarminSheet route={route('garmin')!} existing={garmin} onClose={() => setSheet(null)}
      onDone={message => { setSheet(null); changed(message); }} />}
    {sheet?.kind === 'apple' && <AppleHealthSheet url={data.health_auto_export_url} existing={apple} onClose={() => setSheet(null)} onChanged={() => loaded.reload()} />}
    {settingsFor && <SettingsSheet connection={settingsFor} route={route(settingsFor.provider)} onClose={() => setSheet(null)} onChanged={message => changed(message)} />}
  </div>;
}
