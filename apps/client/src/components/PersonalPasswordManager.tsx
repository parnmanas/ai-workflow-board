import React from 'react';
import { t as translate } from '../i18n/core';
import { tokens } from '../tokens';

export default function PersonalPasswordManager() {
  const links = [
    { href: 'https://vault.bitwarden.com/', label: translate('Open US vault') },
    { href: 'https://vault.bitwarden.eu/', label: translate('Open EU vault') },
    { href: 'https://bitwarden.com/help/auto-fill-browser/', label: translate('Browser extension autofill guide') },
  ];

  return (
    <section aria-labelledby="personal-password-manager" style={{
      marginTop: 12, padding: 16, background: tokens.colors.surfaceCard,
      border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.lg,
    }}>
      <h3 id="personal-password-manager" style={{ margin: 0, fontSize: 14, color: tokens.colors.textPrimary }}>
        {translate('Personal password manager')}
      </h3>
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
  );
}
