import React from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { t as translate } from '../i18n/core';
import PageHeader from './PageHeader';
import AccountVault from './AccountVault';
import PersonalVaultPanel from './PersonalVaultPanel';
import './personalVault.css';

export default function PersonalPasswordManager({ agentAccess = false }: { agentAccess?: boolean }) {
  const [params] = useSearchParams();
  const deviceLogins = agentAccess && params.get('view') === 'logins';
  const { user, currentAccountId, availableAccounts } = useAuth();
  const account = availableAccounts.find(account => account.id === currentAccountId);
  if (!user?.id || !account) return <Navigate to="/settings" replace />;

  const owner = account.kind === 'personal' && account.owner_user_id === user.id;
  let panel = <p>{translate('Switch to your personal account to use the password manager.')}</p>;
  if (owner && agentAccess) {
    panel = <>
      <nav className="personal-vault-actions">
        <Link to="/settings/password-manager">{translate('Manage server logins and host access')}</Link>
        <Link to={deviceLogins ? '/settings/agent-site-access' : '/settings/agent-site-access?view=logins'}>
          {deviceLogins ? translate('Agent site access') : translate('Device vault for one-use approvals')}
        </Link>
      </nav>
      <PersonalVaultPanel key={JSON.stringify([user.id, account.id, deviceLogins])} userId={user.id} accountId={account.id} agentAccess={!deviceLogins} />
    </>;
  } else if (owner) {
    panel = <AccountVault key={JSON.stringify([user.id, account.id])} userId={user.id} accountId={account.id} />;
  }
  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <PageHeader title={agentAccess ? translate('Agent site access') : translate('Personal password manager')} />
      <div className="personal-vault-page">
        <div className="personal-vault-stack">
          {panel}
        </div>
      </div>
    </div>
  );
}
