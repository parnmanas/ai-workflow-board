import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { tokens, alpha } from '../../tokens';
import { useNotifications } from '../../contexts/NotificationContext';
import { UserChannelsModal } from './UserChannelsModal';
import { useVoiceConfig } from '../../voice/useVoice';
import { NOTIFICATION_SOUNDS, type NotificationSound, notificationSoundClip } from '../../voice/notificationSound';
import { speechPlayer } from '../../voice/speechPlayer';

/**
 * Dropdown panel for browser notification preferences.
 *
 * Mounted in the sidebar alongside the mention inbox. One icon button
 * toggles the panel; inside the user gets:
 *   - Big "Enable browser notifications" CTA when permission === 'default'
 *     (the only state where requestPermission() is legal to call).
 *   - Denied-state messaging with instructions when the user explicitly
 *     blocked — can't un-block programmatically, has to be in site settings.
 *   - Per-source on/off toggles for mentions, chat, tickets, admin, and
 *     the audio cue. Defaults mirror the legacy chat_notify_muted key.
 */
const POPUP_WIDTH = 260;
const POPUP_MARGIN = 8;

/**
 * Where the popup goes, relative to the bell's wrapper: right-aligned to the
 * bell, but pushed back inside the viewport. In the 260px mobile drawer the bell
 * sits mid-header, so plain `right: 0` started the popup off-screen to the left.
 * The height is capped to the room below the bell and the rest scrolls.
 */
export function popupPlacement(anchor: { left: number; right: number; bottom: number }, viewport: { width: number; height: number }) {
  const width = Math.min(POPUP_WIDTH, viewport.width - POPUP_MARGIN * 2);
  const left = Math.min(Math.max(anchor.right - width, POPUP_MARGIN), viewport.width - POPUP_MARGIN - width);
  return {
    left: left - anchor.left,
    width,
    maxHeight: Math.max(160, viewport.height - anchor.bottom - 6 - POPUP_MARGIN),
  };
}

export function NotificationSettingsPanel() {
  useLocale();
  const { prefs, setPref, notificationPermission, requestNotificationPermission } = useNotifications();
  const voiceConfig = useVoiceConfig();
  const [open, setOpen] = useState(false);
  const [channelsModalOpen, setChannelsModalOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<ReturnType<typeof popupPlacement> | null>(null);
  // Measured before paint so the popup never flashes at the clipped spot.
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const anchor = wrapRef.current?.getBoundingClientRect();
      if (anchor) setPlace(popupPlacement(anchor, { width: window.innerWidth, height: window.innerHeight }));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open]);
  const hasNotificationAPI = typeof window !== 'undefined' && 'Notification' in window;
  const permission = notificationPermission;

  const buttonHasAttention = hasNotificationAPI && permission === 'default';

  const rowStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '8px 0',
    fontSize: 12,
    color: tokens.colors.textSecondary,
  };

  return (
    <div ref={wrapRef} style={{ position: 'relative' }}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-label={translate('Notification settings')}
        title={
          !hasNotificationAPI
            ? translate('Browser does not support notifications')
            : permission === 'granted'
              ? translate('Notification settings')
              : permission === 'denied'
                ? translate('Notifications blocked in browser settings')
                : translate('Enable browser notifications')
        }
        style={{
          width: 28,
          height: 28,
          borderRadius: tokens.radii.md,
          background: buttonHasAttention
            ? `${alpha(tokens.colors.accent, 0x20)}`
            : 'transparent',
          border: `1px solid ${buttonHasAttention ? tokens.colors.accent : tokens.colors.border}`,
          color: buttonHasAttention
            ? tokens.colors.accentLight
            : permission === 'denied'
              ? tokens.colors.dangerLight
              : tokens.colors.textMuted,
          cursor: hasNotificationAPI ? 'pointer' : 'not-allowed',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 13,
          padding: 0,
        }}
      >
        {/* bell glyph — uses hair-thin unicode so we stay icon-font-free */}
        {'\u{1F514}'}
      </button>
      {open && (
        <div
          style={{
            position: 'absolute',
            top: '100%',
            marginTop: 6,
            ...(place
              ? { left: place.left, width: place.width, maxHeight: place.maxHeight, overflowY: 'auto' as const }
              : { right: 0, width: POPUP_WIDTH }),
            boxSizing: 'border-box',
            background: tokens.colors.surfaceCard,
            border: `1px solid ${tokens.colors.border}`,
            borderRadius: tokens.radii.md,
            boxShadow: tokens.shadows.overlay,
            padding: '10px 12px',
            zIndex: 1000,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div style={{ fontSize: 12, fontWeight: 700, color: tokens.colors.textPrimary, marginBottom: 6 }}>
            {translate('Notifications')}</div>
          {!hasNotificationAPI ? (
            <div style={{ fontSize: 11, color: tokens.colors.textMuted, lineHeight: 1.5 }}>
              {translate('This browser does not expose the Notification API. Only in-app toasts and audio will work.')}</div>
          ) : permission === 'default' ? (
            <button
              onClick={async () => {
                await requestNotificationPermission();
              }}
              style={{
                width: '100%',
                padding: '6px 10px',
                fontSize: 12,
                fontWeight: 600,
                background: tokens.colors.accent,
                color: '#fff',
                border: 'none',
                borderRadius: tokens.radii.md,
                cursor: 'pointer',
                marginBottom: 8,
              }}
            >
              {translate('Enable browser notifications')}</button>
          ) : permission === 'denied' ? (
            <div
              style={{
                fontSize: 11,
                color: tokens.colors.dangerLight,
                background: `${alpha(tokens.colors.dangerBg, 0x30)}`,
                border: `1px solid ${tokens.colors.dangerBg}`,
                borderRadius: tokens.radii.sm,
                padding: '6px 8px',
                lineHeight: 1.5,
                marginBottom: 8,
              }}
            >
              {translate('Browser notifications are blocked. Re-enable them in your browser\'s site settings, then reload.')}</div>
          ) : (
            <div
              style={{
                fontSize: 11,
                color: tokens.colors.successLight,
                marginBottom: 8,
              }}
            >
              {translate('Browser notifications enabled.')}</div>
          )}

          <div style={{ borderTop: `1px solid ${tokens.colors.border}`, margin: '6px 0' }} />
          <div style={{ fontSize: 10, fontWeight: 700, color: tokens.colors.borderStrong, textTransform: 'uppercase', marginBottom: 4 }}>
            {translate('When notified')}</div>
          <Toggle label={translate('메일 수신 · 답장 확인')} checked={prefs.mail} onChange={(v) => setPref('mail', v)} rowStyle={rowStyle} />
          <Toggle label={translate('Mentions')} checked={prefs.mentions} onChange={(v) => setPref('mentions', v)} rowStyle={rowStyle} />
          <Toggle label={translate('Chat messages')} checked={prefs.chat} onChange={(v) => setPref('chat', v)} rowStyle={rowStyle} />
          <Toggle label={translate('Ticket comments')} checked={prefs.tickets} onChange={(v) => setPref('tickets', v)} rowStyle={rowStyle} />
          <Toggle label={translate('Reports')} checked={prefs.reports} onChange={(v) => setPref('reports', v)} rowStyle={rowStyle} />
          <Toggle label={translate('Admin (pending users, agent errors)')} checked={prefs.admin} onChange={(v) => setPref('admin', v)} rowStyle={rowStyle} />
          <div style={{ borderTop: `1px solid ${tokens.colors.border}`, margin: '6px 0' }} />
          <Toggle label={translate('Audio cue')} checked={prefs.audio} onChange={(v) => setPref('audio', v)} rowStyle={rowStyle} />
          {voiceConfig && (
            <>
              <Toggle label={translate('Work updates (sound, details on request)')} checked={prefs.voice} onChange={(v) => setPref('voice', v)} rowStyle={rowStyle} />
              <Toggle label={translate('Open operator and microphone on notification')} checked={prefs.listenAfterWorkSound} onChange={(v) => setPref('listenAfterWorkSound', v)} rowStyle={rowStyle} />
              <label style={rowStyle}>{translate('Work update sound')}<select value={prefs.workSound} onChange={(e) => setPref('workSound', e.target.value as NotificationSound)}>
                  {NOTIFICATION_SOUNDS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                </select>
              </label>
              <button onClick={() => { speechPlayer.unlock(); speechPlayer.enqueueClip(async () => notificationSoundClip(prefs.workSound), 'sound-preview'); }}>{translate('Preview sound')}</button>
            </>
          )}
          <div style={{ borderTop: `1px solid ${tokens.colors.border}`, margin: '8px 0 6px' }} />
          <button
            onClick={() => { setOpen(false); setChannelsModalOpen(true); }}
            style={{
              width: '100%',
              padding: '6px 10px',
              fontSize: 11,
              fontWeight: 600,
              background: 'transparent',
              color: tokens.colors.textPrimary,
              border: `1px solid ${tokens.colors.border}`,
              borderRadius: tokens.radii.sm,
              cursor: 'pointer',
              textAlign: 'left',
            }}
          >
            {translate('External channels (Discord / Slack / Telegram)…')}</button>
        </div>
      )}
      <UserChannelsModal isOpen={channelsModalOpen} onClose={() => setChannelsModalOpen(false)} />
    </div>
  );
}

function Toggle({
  label,
  checked,
  onChange,
  rowStyle,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  rowStyle: React.CSSProperties;
}) {
  useLocale();
  return (
    <label style={{ ...rowStyle, cursor: 'pointer' }}>
      <span>{label}</span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ accentColor: tokens.colors.accent }}
      />
    </label>
  );
}
