import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/ToastContext';
import { useArtifactPanel } from '../../contexts/ArtifactPanelContext';
import { setThemePreference, useThemePreference, type ThemePreference } from '../../design/theme';
import { useNativeServerLabel } from '../../native/AndroidAppBridge';
import { changeNativeServer } from '../../native/androidBridge';
import { WakeMenuItem } from '../../voice/WakeToggle';

/**
 * Account menu in the header: who is signed in, which account new work runs
 * under, this device's theme and language, Settings and Security, and
 * signing out. AWB has no in-app account picker (docs/ownership.md); a
 * different person signs out and signs in, and the Android app switches
 * servers here.
 */
export default function AccountMenu() {
  useLocale();
  const { user, availableAccounts, currentAccountId, logout, hasPermission } = useAuth();
  const { muted, toggleMute } = useToast();
  const { open: artifactOpen, toggleArtifact } = useArtifactPanel();
  const nativeServer = useNativeServerLabel();
  const theme = useThemePreference();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const account = availableAccounts.find((a) => a.id === currentAccountId) ?? null;

  useEffect(() => {
    if (!open) return;
    panelRef.current?.querySelector<HTMLElement>('button, a, select')?.focus();
    const onDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); triggerRef.current?.focus(); }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!user) return null;
  const go = (path: string) => { setOpen(false); navigate(path); };
  const themes: Array<[ThemePreference, string]> = [['system', translate('System')], ['light', translate('Light')], ['dark', translate('Dark')]];

  return (
    <div style={{ position: 'relative', display: 'flex' }}>
      <button
        ref={triggerRef}
        type="button"
        className="awb-hbtn awb-hbtn--plain"
        data-testid="account-menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={translate('Account menu — {0}', { 0: user.name || translate('User') })}
        onClick={() => setOpen((v) => !v)}
        style={{ padding: 2 }}
      >
        <span className="awb-avatar" aria-hidden="true">{user.name?.[0]?.toUpperCase() || '?'}</span>
      </button>
      {open && (
        <div ref={panelRef} className="awb-popover" role="dialog" aria-label={translate('Account menu')}>
          <div className="awb-menu-who">
            <strong>{user.name || translate('User')}</strong>
            <span>{(user.role || '').toUpperCase()}{nativeServer ? ` · ${nativeServer}` : ''}</span>
            {account && <span>{translate('New work is created in: {0}', { 0: account.name })}</span>}
          </div>
          <div className="awb-menu-sep" aria-hidden="true" />
          <div className="awb-menu-label">{translate('Theme')}</div>
          <div className="awb-segmented" role="group" aria-label={translate('Theme')}>
            {themes.map(([value, label]) => (
              <button key={value} type="button" aria-pressed={theme === value} onClick={() => setThemePreference(value)}>{label}</button>
            ))}
          </div>
          <div className="awb-menu-sep" aria-hidden="true" />
          <button type="button" className="awb-menu-item" onClick={() => go('/settings')}><span aria-hidden="true">⚙</span>{translate('Settings')}</button>
          <button type="button" className="awb-menu-item" onClick={() => go('/settings/security')}><span aria-hidden="true">🔒</span>{translate('Security')}</button>
          {/* Chat and memos leave the header below 431px so every header target stays 44px wide. */}
          <button type="button" className="awb-menu-item awb-xs-only" onClick={() => go('/chat')}><span aria-hidden="true">💬</span>{translate('Chat')}</button>
          <button type="button" className="awb-menu-item awb-xs-only" onClick={() => go('/memo')}><span aria-hidden="true">📝</span>{translate('Memo')}</button>
          {(hasPermission('voice.use') || hasPermission('voice.call')) && (
            <button type="button" className="awb-menu-item awb-mobile-only" onClick={() => go('/voice')}><span aria-hidden="true">☎</span>{translate('Voice assistant')}</button>
          )}
          <WakeMenuItem />
          <button type="button" className="awb-menu-item awb-mobile-only" onClick={toggleMute} aria-pressed={muted}>
            <span aria-hidden="true">{muted ? '🔇' : '🔊'}</span>{muted ? translate('Unmute notification sound') : translate('Mute notification sound')}
          </button>
          <button type="button" className="awb-menu-item awb-mobile-only" onClick={() => { setOpen(false); toggleArtifact(); }} aria-pressed={artifactOpen}>
            <span aria-hidden="true">◫</span>{translate('Artifact 패널')}
          </button>
          <div className="awb-menu-sep" aria-hidden="true" />
          {nativeServer !== null && (
            <button type="button" className="awb-menu-item" onClick={() => { setOpen(false); changeNativeServer(); }}>
              <span aria-hidden="true">⇄</span>{translate('서버 전환 · 관리 (현재 {0})', { 0: nativeServer })}
            </button>
          )}
          <button type="button" className="awb-menu-item" title={translate('Sign out, then sign in as another user')} onClick={async () => { setOpen(false); await logout(); }}>
            <span aria-hidden="true">→</span>{translate('Logout')}
          </button>
        </div>
      )}
    </div>
  );
}
