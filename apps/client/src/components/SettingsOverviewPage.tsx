import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import LanguageSelect from './LanguageSelect';
import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { tokens, alpha } from '../tokens';
import PageHeader from './PageHeader';
import ServerConfigField, { PwaInstallButton } from './ServerConfigField';
import AndroidVoiceCard from './AndroidVoiceCard';
import PhonePushCard from './PhonePushCard';
import ApkDownloadButton from './ApkDownloadButton';
import { PermissionNotice } from './common/PermissionNotice';
import { visibleSettingsGroups } from '../modes/settingsMap';
import { setThemePreference, useThemePreference, type ThemePreference } from '../design/theme';

type HubArea = 'security' | 'connections' | 'admin';

const HUB_INTRO: Record<HubArea, () => string> = {
  security: () => translate('Personal passwords, account/team/project credentials and API keys are separate screens with their existing owners and role permissions. Workspaces only show which credential is assigned and link here — never a secret value.'),
  connections: () => translate('Channels, MCP connections and Claude profiles are shared by every workspace. A business connector a company uses is managed in Business; its credential is kept here.'),
  admin: () => translate('Instance-wide administration. Only admins see these screens; each still checks its own permission.'),
};

/**
 * Common settings — the same from every workspace (docs/app-modes.md).
 * Without `area`: the overview (this device, then every group). With `area`:
 * the hub for Security, Connections or Admin system. Groups and screens come
 * from src/modes/settingsMap.ts; each screen keeps its own route and checks.
 */
export default function SettingsOverviewPage({ area }: { area?: HubArea } = {}) {
  useLocale();
  const { hasPermission } = useAuth();
  const navigate = useNavigate();
  const theme = useThemePreference();
  const allGroups = visibleSettingsGroups(hasPermission);
  const hub = area ? allGroups.find((g) => g.area === area) ?? null : null;
  const denied = !!area && !hub;
  const visibleGroups = (area ? (hub ? [hub] : []) : allGroups).map((group) => ({
    title: group.title(),
    description: area ? HUB_INTRO[area]() : group.description(),
    items: group.items.map((item) => ({ title: item.title(), description: item.description(), path: item.path, icon: item.icon })),
  }));
  const pageTitle = hub ? hub.title() : translate('Settings');
  const pageDescription = hub
    ? hub.description()
    : translate('Common to every workspace: this device, security, connections, account defaults and system administration');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <PageHeader title={pageTitle} description={pageDescription} />
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0, padding: 24 }}>
        <div style={{ maxWidth: 1040, display: 'flex', flexDirection: 'column', gap: 28 }}>
          {denied && <PermissionNotice message={translate('Only admins can open this settings group.')} />}
          {/* PWA 기기 설정 — 계정 소유와 무관한 이 단말만의 선택 */}
          {!area && <section aria-labelledby="settings-device">
            <h2
              id="settings-device"
              style={{ margin: 0, fontSize: 15, fontWeight: 700, color: tokens.colors.textPrimary }}
            >
              {translate('Device')}</h2>
            <p style={{ margin: '4px 0 12px', fontSize: 12, color: tokens.colors.textMuted }}>
              {translate('Language, server connection and app installation for this browser. Language changes also apply to other tabs on this site.')}</p>
            <div style={{
              background: tokens.colors.surfaceCard,
              border: `1px solid ${tokens.colors.border}`,
              borderRadius: tokens.radii.lg,
              padding: 16,
              display: 'flex', flexDirection: 'column', gap: 12,
              maxWidth: 560,
            }}>
              <LanguageSelect />
              <div role="group" aria-label={translate('Theme')} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, color: tokens.colors.textSecondary }}>
                <span>{translate('Theme')}</span>
                {([['system', translate('System')], ['light', translate('Light')], ['dark', translate('Dark')]] as Array<[ThemePreference, string]>).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className="ui-chip"
                    aria-pressed={theme === value}
                    onClick={() => setThemePreference(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <ServerConfigField />
              <div style={{
                borderTop: `1px solid ${tokens.colors.border}`,
                paddingTop: 12, display: 'flex', alignItems: 'center', gap: 12,
              }}>
                <PwaInstallButton />
                <span style={{ fontSize: 11, color: tokens.colors.textMuted, lineHeight: 1.5 }}>
                  {translate('Turn on notifications from the bell in the header and voice support from OPERATORS 👂. The microphone stops when the screen turns off; keep a wake-listening device on a charger.')}</span>
              </div>
              <div style={{
                borderTop: `1px solid ${tokens.colors.border}`,
                paddingTop: 12,
              }}>
                <ApkDownloadButton />
              </div>
            </div>
            <AndroidVoiceCard />
            <PhonePushCard />
          </section>}
          {visibleGroups.map((group, groupIndex) => (
            <section key={group.title} aria-labelledby={`settings-group-${groupIndex}`}>
              <h2
                id={`settings-group-${groupIndex}`}
                style={{ margin: 0, fontSize: 15, fontWeight: 700, color: tokens.colors.textPrimary }}
              >
                {group.title}
              </h2>
              <p style={{ margin: '4px 0 12px', fontSize: 12, color: tokens.colors.textMuted }}>
                {group.description}
              </p>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
                  gap: 12,
                }}
              >
                {group.items.map((item) => (
                  <button
                    key={item.path}
                    type="button"
                    onClick={() => navigate(item.path)}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 12,
                      minHeight: 96,
                      padding: 16,
                      textAlign: 'left',
                      background: tokens.colors.surfaceCard,
                      border: `1px solid ${tokens.colors.border}`,
                      borderRadius: tokens.radii.lg,
                      color: tokens.colors.textPrimary,
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                    }}
                    onMouseEnter={(event) => {
                      event.currentTarget.style.borderColor = tokens.colors.borderStrong;
                      event.currentTarget.style.background = tokens.colors.surfaceHover;
                    }}
                    onMouseLeave={(event) => {
                      event.currentTarget.style.borderColor = tokens.colors.border;
                      event.currentTarget.style.background = tokens.colors.surfaceCard;
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: tokens.radii.md,
                        background: `${alpha(tokens.colors.accent, 0x20)}`,
                        color: tokens.colors.accentLight,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: 13,
                        fontWeight: 700,
                        flexShrink: 0,
                      }}
                    >
                      {item.icon}
                    </span>
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: 'block', fontSize: 13, fontWeight: 700 }}>
                        {item.title}
                      </span>
                      <span
                        style={{
                          display: 'block',
                          marginTop: 4,
                          fontSize: 12,
                          lineHeight: 1.45,
                          color: tokens.colors.textMuted,
                        }}
                      >
                        {item.description}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
