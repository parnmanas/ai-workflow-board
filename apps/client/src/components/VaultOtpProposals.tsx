import React, { useEffect, useState } from 'react';
import { t } from '../i18n/core';
import { Button } from './common/Button';

// A one-time code (TOTP) key an agent on one of the owner's Runtime Hosts proposed for a login.
// The agent cannot save it. The owner compares two things before approving: the confirmation
// code the agent reported, and the code the proposed key produces now against their own
// authenticator app. The key itself is not sent to this screen.
export interface VaultOtpProposal {
  id: string; login_id: string; host: { id: string; name: string | null }; agent: string | null;
  session_id: string | null; cli: string | null;
  issuer: string; account: string; algorithm: string; digits: number; period: number;
  confirmation_code: string; current_code: string; current_code_expires_at: string;
  replaces_existing: boolean; created_at: string; expires_at: string;
}

/** Seconds until `at` on the server's clock; `skew` is server time minus this device's time. */
const secondsLeft = (at: string, now: number, skew: number) => Math.max(0, Math.ceil((new Date(at).getTime() - (now + skew)) / 1000));

export function VaultOtpProposals({ proposals, labels, skew, disabled, onApprove, onDecline, onStale }: {
  proposals: readonly VaultOtpProposal[];
  labels: Map<string, string>;
  skew: number;
  disabled: boolean;
  onApprove: (proposal: VaultOtpProposal) => void;
  onDecline: (proposal: VaultOtpProposal) => void;
  /** A shown code or a proposal ran out: read the list again. */
  onStale: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!proposals.length) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [proposals.length]);
  const stale = proposals.some(row => secondsLeft(row.current_code_expires_at, now, skew) === 0 || secondsLeft(row.expires_at, now, skew) === 0);
  useEffect(() => { if (stale) onStale(); }, [stale, now, onStale]);
  if (!proposals.length) return null;
  return <section className="personal-vault-proposals" aria-labelledby="vault-proposals-heading">
    <h3 id="vault-proposals-heading">{t('One-time code key to approve')}</h3>
    <p>{t('An agent cannot change a login. It proposed this key; nothing is saved unless you approve it here.')}</p>
    <ul>{proposals.map(row => {
      const host = row.host.name ?? t('Unavailable host');
      const defaults = row.algorithm === 'SHA1' && row.digits === 6 && row.period === 30;
      return <li key={row.id} aria-label={t('One-time code key for {login}', { login: labels.get(row.login_id) ?? t('Removed login') })}>
        <strong>{labels.get(row.login_id) ?? t('Removed login')}</strong>
        <div>{[t('Proposed by an agent on {host}', { host }), row.agent, row.cli].filter(Boolean).join(' · ')}</div>
        <div>{[row.issuer, row.account].filter(Boolean).join(' · ') || t('The key has no account name')}
          {!defaults && ' · ' + t('{algorithm}, {digits} digits, every {period} s', { algorithm: row.algorithm, digits: row.digits, period: row.period })}</div>
        <dl className="personal-vault-proposal-codes">
          <div>
            <dt>{t('Confirmation code')}</dt>
            <dd><code>{row.confirmation_code}</code></dd>
            <dd>{t('Must match the code the agent reported.')}</dd>
          </div>
          <div>
            <dt>{t('Code from this key now')}</dt>
            <dd><code aria-live="off">{row.current_code}</code></dd>
            <dd>{t('Must match your authenticator app. Changes in {seconds} s.', { seconds: secondsLeft(row.current_code_expires_at, now, skew) })}</dd>
          </div>
        </dl>
        {row.replaces_existing && <p role="note">{t('This login already has one-time codes. Approving replaces its key.')}</p>}
        <div className="personal-vault-actions">
          <Button type="button" disabled={disabled} onClick={() => onApprove(row)}>{t('Approve and save key')}</Button>
          <Button type="button" variant="secondary" disabled={disabled} onClick={() => onDecline(row)}>{t('Decline proposal')}</Button>
          <span>{t('Discarded at {time} if not approved.', { time: new Date(row.expires_at).toLocaleTimeString() })}</span>
        </div>
      </li>;
    })}</ul>
  </section>;
}
