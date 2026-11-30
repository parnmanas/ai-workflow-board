import React from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { t as translate } from '../i18n/core';
import { tokens } from '../tokens';
import PageHeader from './PageHeader';

export default function PersonalPasswordManager() {
  const { currentAccountId, availableAccounts } = useAuth();
  if (!availableAccounts.some(account => account.id === currentAccountId)) {
    return <Navigate to="/settings" replace />;
  }

  const title = translate('Personal password manager');
  const links = [
    { href: 'https://vault.bitwarden.com/', label: translate('Open US vault') },
    { href: 'https://vault.bitwarden.eu/', label: translate('Open EU vault') },
    { href: 'https://bitwarden.com/help/auto-fill-browser/', label: translate('Browser extension autofill guide') },
  ];

  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <PageHeader title={title} />
      <section aria-label={title} style={{ padding: 24, overflow: 'auto' }}>
        <ol style={{ paddingInlineStart: 20, margin: '8px 0', fontSize: 13, lineHeight: 1.6, color: tokens.colors.textSecondary }}>
          <li>{translate('Open your regional vault and check which Bitwarden account is signed in. Add or edit a login in your personal vault, including the service’s sign-in address.')}</li>
          <li>{translate('On the service’s sign-in page, check the domain. Open the Bitwarden browser extension and select the matching login to fill it.')}</li>
        </ol>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 20px' }}>
          {links.map(({ href, label }) => (
            <a key={href} href={href} target="_blank" rel="noopener noreferrer"
              style={{ padding: '6px 0', fontSize: 13, color: tokens.colors.accentLight }}>
              {label}
            </a>
          ))}
        </div>
      </section>
    </div>
  );
}
