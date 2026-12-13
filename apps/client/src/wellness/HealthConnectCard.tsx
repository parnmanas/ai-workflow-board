import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useCallback, useEffect, useState } from 'react';
import {
  connectNativeHealth, disconnectNativeHealth, isAndroidApp, nativeHealthStatus, onNativeHealthStatus, openNativeHealthSettings, syncNativeHealth,
  type NativeHealthStatus,
} from '../native/androidBridge';
import { getApiBase } from '../serverConfig';
import { wellnessApi } from './api';
import { relativeAge } from './logic';
import type { WellnessConnection } from './types';
import { useWellness } from './ui';

/*
 * Health Connect lives on the phone (docs/wellness.md, docs/android-app.md): this page creates the connection with
 * the owner's session and hands the receive token straight to the AWB Android app, which reads Health Connect and
 * sends to /api/wellness/ingest. The token never appears on screen. In a browser or an older app the card only says
 * where to connect.
 */

const REASON: Record<string, () => string> = {
  not_android_app: () => t('Open this page in the AWB Android app on your phone to connect (Android 14 or later).'),
  app_update_required: () => t('Update the AWB Android app to connect.'),
  android_version: () => t('Health Connect needs Android 14 or later.'),
  health_connect_missing: () => t('This phone does not offer Health Connect.'),
  app_error: () => t('The Android app did not answer. Reopen this page and try again.'),
};

/** Codes the app reports (androidBridge.ts) become sentences; anything else is a generic retry. */
const FAILURE: Record<string, () => string> = {
  permission_denied: () => t('Health Connect permission was not given.'),
  rate_limited: () => t('Health Connect asked the app to wait. It tries again later.'),
  network: () => t('The phone could not reach this server.'),
  rejected: () => t('The server did not accept the records. Try again later.'),
  server_error: () => t('The server did not accept the records. Try again later.'),
  revoked: () => t('This server no longer accepts this phone. Connect again.'),
  health_connect: () => t('Health Connect returned an error. Try again later.'),
  invalid_url: () => t('The app sends only to an https address. Open AWB through its https address and try again.'),
  storage: () => t('The app could not keep the token on this phone.'),
  native_timeout: () => t('Health Connect did not finish in time. Try again.'),
  unknown_type: () => t('Update the AWB Android app to connect.'),
  unavailable: () => t('This phone does not offer Health Connect.'),
};
export const healthConnectFailure = (code: string): string => (FAILURE[code] ?? (() => t('Something went wrong. Try again.')))();

/** The address the app accepts: this server's receive path on the origin the app loaded (HealthLink.java). */
export function nativeIngestUrl(): string {
  return new URL(`${getApiBase()}/wellness/ingest`, window.location.origin).href;
}

/** After the server side of a Health Connect connection is gone, stop this phone too if it was the one sending. */
export async function forgetOnThisPhone(connection: WellnessConnection): Promise<void> {
  if (connection.provider !== 'health_connect' || !connection.device_id || !isAndroidApp()) return;
  const status = await nativeHealthStatus();
  if (status.connected && status.device_id === connection.device_id) await disconnectNativeHealth().catch(() => undefined);
}

export function HealthConnectAction({ connections, onChanged }: { connections: readonly WellnessConnection[]; onChanged(message?: string): void }) {
  useLocale();
  const { accountId } = useWellness();
  const [status, setStatus] = useState<NativeHealthStatus | null>(null);
  const [busy, setBusy] = useState<'' | 'connect' | 'sync'>('');
  const [error, setError] = useState('');
  const refresh = useCallback(() => { void nativeHealthStatus().then(setStatus); }, []);
  useEffect(() => {
    refresh();
    const off = onNativeHealthStatus(next => setStatus(next));
    // Back from the Health Connect screen: permissions may have changed.
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { off(); document.removeEventListener('visibilitychange', onVisible); };
  }, [refresh]);

  if (!status) return null;
  if (!status.available) {
    return <p className="wl-route-status"><span aria-hidden="true">◌ </span>{(REASON[status.unavailable_reason] ?? REASON.app_error)()}</p>;
  }
  const deviceId = status.device_id;
  const mine = connections.find(c => c.provider === 'health_connect' && c.status !== 'disconnected' && !!c.device_id && c.device_id === deviceId);

  const connect = async () => {
    setBusy('connect'); setError('');
    let token = '';
    try {
      token = (await wellnessApi.createReceiver(accountId, 'health_connect', { device_id: deviceId })).ingest_token;
    } catch (failure) {
      setError((failure as Error).message || t('Something went wrong. Try again.'));
      setBusy(''); return;
    }
    try {
      setStatus(await connectNativeHealth(nativeIngestUrl(), token));
      onChanged(t('Connected. This phone sends the last 30 days now, then new records whenever the app opens.'));
    } catch (failure) {
      setError(healthConnectFailure((failure as Error).message));
      onChanged();
    } finally {
      setBusy('');
    }
  };

  if (!status.connected || !mine) {
    return <div className="wl-hc">
      {status.connected_elsewhere && <p className="wl-note" role="note">{t('This phone sends to another AWB server. Connecting here stops that.')}</p>}
      {error && <p className="wl-form-error" role="alert">{error}</p>}
      <div className="wl-inline-actions">
        <button type="button" className="wl-btn" onClick={() => void connect()} disabled={!!busy}>{busy === 'connect' ? t('Waiting for Health Connect…') : t('Connect')}</button>
      </div>
    </div>;
  }

  const sync = async () => {
    setBusy('sync'); setError('');
    try {
      const result = await syncNativeHealth();
      onChanged(t('Sent {w} workouts, {s} nights and {m} measurements.', { w: result.workouts, s: result.sleep, m: result.metrics }));
    } catch (failure) {
      setError(healthConnectFailure((failure as Error).message));
    } finally {
      setBusy(''); refresh();
    }
  };
  const sending = busy === 'sync' || status.syncing;
  const last = sending ? t('Sending records…') : status.last_sync_at ? t('Last sent {age}', { age: relativeAge(status.last_sync_at) }) : t('Nothing sent yet');
  const hint = status.missing.length ? t('{n} kinds of data are not allowed yet.', { n: status.missing.length })
    : !status.background ? t('Sends when the app opens. Allow background reading in Health Connect to send every 6 hours.') : '';
  const problem = error || (FAILURE[status.last_error] ? healthConnectFailure(status.last_error) : '');
  return <div className="wl-hc">
    <p className="wl-route-status"><span aria-hidden="true">✓ </span>{t('This phone sends its records here.')}</p>
    <p className="wl-muted">{hint ? `${last} · ${hint}` : last}</p>
    {problem && <p className="wl-form-error" role="alert">{problem}</p>}
    <div className="wl-inline-actions">
      <button type="button" className="wl-btn" onClick={() => void sync()} disabled={sending}>{sending ? t('Sending records…') : t('Send now')}</button>
      <button type="button" className="wl-btn" onClick={openNativeHealthSettings}>{t('Permissions')}</button>
    </div>
  </div>;
}
