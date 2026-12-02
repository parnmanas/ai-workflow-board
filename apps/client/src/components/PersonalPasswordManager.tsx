import React from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { t as translate } from '../i18n/core';
import PageHeader from './PageHeader';
import PersonalVaultPanel from './PersonalVaultPanel';
import './personalVault.css';

export default function PersonalPasswordManager() {
  const { user, currentAccountId, availableAccounts } = useAuth();
  const account = availableAccounts.find(account => account.id === currentAccountId);
  if (!user?.id || !account) return <Navigate to="/settings" replace />;

  const links = [
    { href: 'https://vault.bitwarden.com/', label: translate('Open US vault') },
    { href: 'https://vault.bitwarden.eu/', label: translate('Open EU vault') },
    { href: 'https://bitwarden.com/help/auto-fill-browser/', label: translate('Browser extension autofill guide') },
  ];

  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <PageHeader title={translate('Personal password manager')} />
      <div className="personal-vault-page">
        <div className="personal-vault-stack">
          {account.kind === 'personal' && account.owner_user_id === user.id
            ? <PersonalVaultPanel key={JSON.stringify([user.id, account.id])} userId={user.id} accountId={account.id} />
            : <p>{translate('Switch to your personal account to use the on-device vault.')}</p>}
          <section aria-labelledby="bitwarden-heading" className="personal-vault-card">
            <h2 id="bitwarden-heading">Bitwarden</h2>
            <ol className="personal-vault-guide">
              <li>{translate('Open your regional vault and check which Bitwarden account is signed in. Add or edit a login in your personal vault, including the service’s sign-in address.')}</li>
              <li>{translate('On the service’s sign-in page, check the domain. Open the Bitwarden browser extension and select the matching login to fill it.')}</li>
            </ol>
            <div className="personal-vault-links">
              {links.map(({ href, label }) => (
                <a key={href} href={href} target="_blank" rel="noopener noreferrer">{label}</a>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
