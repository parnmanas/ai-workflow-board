import React from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { t as translate } from '../i18n/core';
import PageHeader from './PageHeader';
import AccountVault from './AccountVault';
import './personalVault.css';

export default function PersonalPasswordManager() {
  const { user, currentAccountId, availableAccounts } = useAuth();
  const account = availableAccounts.find(account => account.id === currentAccountId);
  if (!user?.id || !account) return <Navigate to="/settings" replace />;

  const owner = account.kind === 'personal' && account.owner_user_id === user.id;
  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <PageHeader title={translate('Personal password manager')} />
      <div className="personal-vault-page">
        <div className="personal-vault-stack">
          {owner
            ? <AccountVault key={JSON.stringify([user.id, account.id])} userId={user.id} accountId={account.id} />
            : <p>{translate('Switch to your personal account to use the password manager.')}</p>}
        </div>
      </div>
    </div>
  );
}
