import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { tokens } from '../tokens';
import { relativeTime } from '../utils/time';

type PushStatus = Awaited<ReturnType<typeof api.pushStatus>>;
type Device = Awaited<ReturnType<typeof api.listDevices>>[number];

/**
 * 휴대폰 푸시 알림 — 설정 첫 화면(이 기기 아래). 웹 · 앱 어디서나 보인다: 데스크톱에서도 휴대폰으로 테스트 알림을 보내 볼 수 있다.
 *
 * 서버가 보낼 수 있는지(Firebase 키 · 프로젝트), 내 앱 단말마다 푸시 토큰이 등록됐는지, 테스트 알림 한 번.
 * 키 값은 서버가 돌려주지 않는다. docs/android-app.md "푸시 알림(FCM)".
 */
export default function PhonePushCard() {
  useLocale();
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      const [s, d] = await Promise.all([api.pushStatus(), api.listDevices()]);
      setStatus(s);
      setDevices(d);
      setFailed('');
    } catch (error: any) {
      setFailed(String(error?.message || error));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const sendTest = async () => {
    setBusy(true);
    setResult(null);
    try {
      const r = await api.sendTestPush();
      if (!r.configured) setResult({ ok: false, text: translate('This server has no usable Firebase key, so nothing was sent.') });
      else if (!r.devices) setResult({ ok: false, text: translate('No device can receive push notifications yet. Open the Android app (2.4 or later) and allow notifications.') });
      else setResult({ ok: r.failed === 0, text: translate('Sent to {sent} of {devices} devices.', { sent: r.sent, devices: r.devices }) });
      void load();
    } catch (error: any) {
      setResult({ ok: false, text: translate('Could not send: {error}', { error: String(error?.message || error) }) });
    } finally {
      setBusy(false);
    }
  };

  const statusText = !status
    ? translate('Checking…')
    : status.configured
      ? translate('This server sends push notifications through Firebase project {project}.', { project: status.project_id || '' })
      : status.problem
        ? translate('The stored Firebase key cannot be used: {problem}', { problem: status.problem })
        : translate('This server has no Firebase key, so it sends no push notifications. An admin adds one under Settings → Credentials (Firebase (FCM push)).');

  return (
    <div
      data-testid="phone-push-card"
      style={{
        background: tokens.colors.surfaceCard,
        border: `1px solid ${tokens.colors.border}`,
        borderRadius: tokens.radii.lg,
        padding: 16,
        display: 'flex', flexDirection: 'column', gap: 10,
        maxWidth: 560,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0, flex: '1 1 240px' }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: tokens.colors.textPrimary }}>
            {translate('Phone push notifications')}</div>
          <div style={{ fontSize: 11, color: tokens.colors.textMuted, marginTop: 2, lineHeight: 1.5 }}>
            {translate('Work reports, mentions, approvals and sign-in requests reach the AWB Android app even when it is closed.')}</div>
        </div>
        <button
          type="button"
          onClick={sendTest}
          disabled={busy || !status?.configured}
          style={{
            padding: '8px 14px', borderRadius: tokens.radii.md, fontSize: 12, fontWeight: 700,
            background: tokens.colors.accent, color: '#fff', border: 'none',
            cursor: busy || !status?.configured ? 'not-allowed' : 'pointer',
            opacity: busy || !status?.configured ? 0.6 : 1, flexShrink: 0,
          }}
        >
          {busy ? '…' : translate('Send test notification')}
        </button>
      </div>
      <div
        data-testid="phone-push-status"
        style={{ fontSize: 11, lineHeight: 1.6, color: status && !status.configured ? tokens.colors.warningLight : tokens.colors.textMuted, overflowWrap: 'anywhere' }}
      >
        {failed ? translate('Could not load: {error}', { error: failed }) : statusText}
      </div>
      {devices && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: tokens.colors.textSecondary }}>{translate('Your devices')}</div>
          {devices.length === 0 && (
            <div style={{ fontSize: 11, color: tokens.colors.textMuted }}>{translate('No device has signed in to the Android app yet.')}</div>
          )}
          {devices.map((device) => (
            <div key={device.id} data-testid="phone-push-device" style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 11, flexWrap: 'wrap' }}>
              <span style={{ color: tokens.colors.textPrimary, fontWeight: 600, overflowWrap: 'anywhere' }}>{device.name || device.platform}</span>
              <span style={{ color: tokens.colors.textMuted }}>
                {[device.app_version, device.last_used_at ? relativeTime(device.last_used_at) : ''].filter(Boolean).join(' · ')}
              </span>
              <span style={{ color: device.push ? tokens.colors.successLight : tokens.colors.textMuted, fontWeight: 600 }}>
                {device.push ? translate('Receives push') : translate('No push')}
              </span>
            </div>
          ))}
        </div>
      )}
      {result && (
        <div role="status" style={{ fontSize: 11, color: result.ok ? tokens.colors.successLight : tokens.colors.warningLight }}>{result.text}</div>
      )}
    </div>
  );
}
