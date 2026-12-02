import React from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { t as translate } from '../i18n/core';
import PageHeader from './PageHeader';
import PersonalVaultPanel from './PersonalVaultPanel';
import './personalVault.css';

export default function PersonalPasswordManager({ agentAccess = false }: { agentAccess?: boolean }) {
  const { user, currentAccountId, availableAccounts } = useAuth();
  const account = availableAccounts.find(account => account.id === currentAccountId);
  if (!user?.id || !account) return <Navigate to="/settings" replace />;

  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <PageHeader title={agentAccess ? translate('Agent site access') : translate('Personal password manager')} />
      <div className="personal-vault-page">
        <div className="personal-vault-stack">
          {account.kind === 'personal' && account.owner_user_id === user.id
            ? <PersonalVaultPanel key={JSON.stringify([user.id, account.id, agentAccess])} userId={user.id} accountId={account.id} agentAccess={agentAccess} />
            : <p>{translate('Switch to your personal account to use the on-device vault.')}</p>}
        </div>
      </div>
    </div>
  );
}
