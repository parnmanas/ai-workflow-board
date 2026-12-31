import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { useAuth } from '../../contexts/AuthContext';
import { NotificationMuteButton } from '../../contexts/ToastContext';
import { useWorkspace } from '../../modes/WorkspaceContext';
import { ArtifactToggleButton } from '../ArtifactPanel';
import { MentionInboxBadge } from '../common/MentionInboxBadge';
import { NotificationSettingsPanel } from '../common/NotificationSettingsPanel';
import WakeToggle from '../../voice/WakeToggle';
import WorkspaceSwitcher from './WorkspaceSwitcher';
import AccountMenu from './AccountMenu';
import CommandPalette from './CommandPalette';

/**
 * Fixed header in every workspace (docs/app-modes.md "프레임"): workspace
 * switcher with the current workspace's name, common command/search, the
 * Assistant, Chat and Voice shortcuts, the voice support switch, mentions and
 * notifications, Settings and Security, and the account menu. On mobile the less frequent actions
 * move into the account menu; every target stays at least 44px.
 */
export default function AppHeader({
  drawerMode,
  drawerOpen,
  onOpenDrawer,
}: {
  drawerMode: boolean;
  drawerOpen: boolean;
  onOpenDrawer: () => void;
}) {
  useLocale();
  const { currentAccountId, hasPermission } = useAuth();
  const { workspace, switchTo } = useWorkspace();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [commandOpen, setCommandOpen] = useState(false);
  const canVoice = hasPermission('voice.use') || hasPermission('voice.call');

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const current = (path: string) => (pathname === path || pathname.startsWith(`${path}/`) ? 'page' : undefined);

  return (
    <header className="awb-appheader" data-testid="app-header" data-workspace={workspace.id}>
      {drawerMode && (
        <button
          type="button"
          className="awb-hbtn awb-hbtn--plain"
          onClick={onOpenDrawer}
          aria-label={translate('Open navigation')}
          aria-expanded={drawerOpen}
        >
          <span aria-hidden="true" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={{ width: 20, height: 2, background: 'currentColor', borderRadius: 1 }} />
            <span style={{ width: 20, height: 2, background: 'currentColor', borderRadius: 1 }} />
            <span style={{ width: 20, height: 2, background: 'currentColor', borderRadius: 1 }} />
          </span>
        </button>
      )}
      {!drawerMode && (
        <button
          type="button"
          className="awb-brand"
          onClick={() => switchTo(workspace.id, { home: true })}
          aria-label={translate('{0} home', { 0: workspace.title() })}
          title={translate('{0} home', { 0: workspace.title() })}
        >
          W
        </button>
      )}
      <WorkspaceSwitcher />
      <button
        type="button"
        className={drawerMode ? 'awb-hbtn' : 'awb-cmd-trigger'}
        onClick={() => setCommandOpen(true)}
        aria-label={translate('Search screens or type a request')}
        aria-keyshortcuts="Control+K Meta+K"
      >
        <span aria-hidden="true" className="awb-hbtn-icon">⌕</span>
        {!drawerMode && <span className="awb-cmd-text">{translate('Go to or ask…')}</span>}
        {!drawerMode && <kbd>Ctrl K</kbd>}
      </button>
      <div className="awb-appheader-spacer" />
      <div className="awb-appheader-actions" role="group" aria-label={translate('Common actions')}>
        <button type="button" className="awb-hbtn" aria-current={current('/assistant')} onClick={() => navigate('/assistant')} title={translate('Assistant')} aria-label={translate('Assistant')}>
          <span aria-hidden="true" className="awb-hbtn-icon">✦</span>
          <span className="awb-hbtn-text">{translate('Assistant')}</span>
        </button>
        <button type="button" className="awb-hbtn awb-hide-xs" aria-current={current('/chat')} onClick={() => navigate('/chat')} title={translate('Chat')} aria-label={translate('Chat')}>
          <span aria-hidden="true" className="awb-hbtn-icon">💬</span>
        </button>
        <button type="button" className="awb-hbtn awb-hide-xs" aria-current={current('/memo')} onClick={() => navigate('/memo')} title={translate('Memo')} aria-label={translate('Memo')}>
          <span aria-hidden="true" className="awb-hbtn-icon">📝</span>
        </button>
        {canVoice && (
          <button type="button" className="awb-hbtn awb-desktop-only" aria-current={current('/voice')} onClick={() => navigate('/voice')} title={translate('Voice assistant')} aria-label={translate('Voice assistant')}>
            <span aria-hidden="true" className="awb-hbtn-icon">☎</span>
          </button>
        )}
        <WakeToggle />
        <MentionInboxBadge accountId={currentAccountId} />
        <span className="awb-desktop-only" style={{ display: 'contents' }}><NotificationSettingsPanel /></span>
        {!drawerMode && <NotificationMuteButton />}
        {!drawerMode && <ArtifactToggleButton />}
        <button type="button" className="awb-hbtn awb-desktop-only" aria-current={current('/settings/security')} onClick={() => navigate('/settings/security')} title={translate('Security')} aria-label={translate('Security')}>
          <span aria-hidden="true" className="awb-hbtn-icon">🔒</span>
        </button>
        <button type="button" className="awb-hbtn awb-desktop-only" aria-current={pathname === '/settings' ? 'page' : undefined} onClick={() => navigate('/settings')} title={translate('Settings')} aria-label={translate('Settings')}>
          <span aria-hidden="true" className="awb-hbtn-icon">⚙</span>
        </button>
        <AccountMenu />
      </div>
      <CommandPalette open={commandOpen} onClose={() => setCommandOpen(false)} />
    </header>
  );
}
