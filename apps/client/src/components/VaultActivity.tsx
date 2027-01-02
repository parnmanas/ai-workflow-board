import React, { useEffect, useState } from 'react';
import { getLocaleTag, t } from '../i18n/core';
import { Button } from './common/Button';

export interface VaultActivityEntry {
  id: string; at: string; actor: 'agent' | 'owner' | 'system' | string; action: string; fields: string[];
  login_id: string | null; request_id: string | null;
  host: { id: string; name: string | null } | null; agent: string | null;
  session_id: string | null; cli: string | null; command: string | null; detail: string | null;
  hosts?: (string | null)[];
}

const FIELD_LABELS: Record<string, () => string> = {
  username: () => t('username'), password: () => t('password'), otp: () => t('one-time code'),
  origin: () => t('website'), name: () => t('name'), address: () => t('address'), kind: () => t('type'),
  account: () => t('account'), profile: () => t('browser profile'), provider: () => t('provider'), providerLogin: () => t('provider account login'),
  ask: () => t('approval of each use'),
  // A card or a bank account. The two halves of an expiry date and the parts of an address read as one thing.
  number: () => t('number'), cvc: () => t('security code'), pin: () => t('password digits'), holder: () => t('holder name'),
  exp_month: () => t('expiry date'), exp_year: () => t('expiry date'), expMonth: () => t('expiry date'), expYear: () => t('expiry date'),
  street: () => t('billing address'), city: () => t('billing address'), region: () => t('billing address'), postal: () => t('billing address'),
  country: () => t('billing address'), bank: () => t('bank'), routing: () => t('routing number'),
};
const REFUSALS: Record<string, () => string> = {
  not_granted: () => t('this host is not allowed'),
  not_usable_in_env: () => t('the login cannot be passed to a process'),
  grant_invalid: () => t('not issued to this login program'),
  grant_expired: () => t('the login program’s permission expired'),
  no_otp: () => t('no one-time codes are set'),
  too_many_pending: () => t('too many sign-in requests are waiting'),
  no_otp_field: () => t('this kind of login keeps no one-time codes'),
  too_many_requests: () => t('too many proposals from this host in the last hour'),
};
// Why a card, an account or an approve-each-use login was not released, or a payment request not taken.
const PAYMENT_REFUSALS: Record<string, () => string> = {
  not_granted: () => t('this host is not allowed'),
  payment_required: () => t('no approved payment was presented'),
  payment_not_approved: () => t('you had not approved the payment yet'),
  payment_declined: () => t('you declined the payment'),
  payment_cancelled: () => t('the payment request had ended'),
  payment_expired: () => t('the payment request ran out of time'),
  payment_used: () => t('the approval was already used'),
  payment_mismatch: () => t('the approval was for something else'),
  no_approval_needed: () => t('this login needs no approval'),
  invalid_payment: () => t('the amount, currency or merchant was not valid'),
  too_many_requests: () => t('too many payment requests from this host in the last hour'),
  too_many_pending: () => t('too many payment requests are waiting'),
  payment_not_used: () => t('the details were never released'),
  already_settled: () => t('the result was already recorded'),
};
// Why a payment request ended without the owner's answer.
const PAYMENT_ENDINGS: Record<string, () => string> = {
  agent: () => t('The agent withdrew its payment request'),
  not_granted: () => t('A payment request ended because its host may no longer ask'),
  login_removed: () => t('A payment request ended because the card, account or login was removed'),
  no_approval_needed: () => t('A payment request ended because this login no longer needs approval'),
};
const PAYMENT_OUTCOMES: Record<string, () => string> = {
  paid: () => t('paid'), failed: () => t('not paid'), unknown: () => t('unknown'),
};
// Why a one-time code key proposal ended without the owner's answer.
const PROPOSAL_ENDINGS: Record<string, () => string> = {
  replaced: () => t('A newer proposal replaced this one-time code key proposal'),
  agent: () => t('The agent withdrew its one-time code key proposal'),
  not_granted: () => t('A one-time code key proposal ended because its host lost this login'),
  login_removed: () => t('A one-time code key proposal ended because the login was removed'),
};

function fieldList(fields: string[]) {
  return [...new Set(fields.map(field => FIELD_LABELS[field]?.() ?? field))].join(', ');
}

/** `method`: the entry is about a card or a bank account, not a login. */
export function describeVaultActivity(entry: VaultActivityEntry, method = false): string {
  const host = entry.host?.name ?? t('Unavailable host');
  switch (entry.action) {
    case 'issue': return t('Issued {fields} to an agent', { fields: fieldList(entry.fields) });
    case 'otp': return t('Issued a one-time code to an agent');
    case 'payment_request': return t('An agent asked you to approve a payment');
    case 'payment_approved': return t('You approved the payment an agent on {host} asked for', { host });
    case 'payment_declined': return entry.detail === 'after_approval'
      ? t('You took back your approval of the payment an agent on {host} asked for', { host })
      : t('You declined the payment an agent on {host} asked for', { host });
    case 'payment_expired': return entry.detail === 'unused'
      ? t('An approved payment was not used in time; the approval is gone') : t('Nobody answered the payment request in time');
    case 'payment_cancelled': return PAYMENT_ENDINGS[entry.detail ?? '']?.() ?? t('A payment request ended');
    case 'payment_unknown': return t('The agent did not report what came of a payment after it received the details');
    case 'payment_result': return t('The agent reported the payment as {outcome}', { outcome: PAYMENT_OUTCOMES[entry.detail ?? '']?.() ?? (entry.detail || t('unknown')) });
    case 'payment_settled': return t('You recorded the payment as {outcome}', { outcome: PAYMENT_OUTCOMES[entry.detail ?? '']?.() ?? (entry.detail || t('unknown')) });
    case 'denied': {
      if (entry.fields.includes('payment') || entry.fields.includes('payment_result')) {
        const reason = PAYMENT_REFUSALS[entry.detail ?? '']?.() ?? (entry.detail || t('unknown reason'));
        return entry.fields.includes('payment_result') ? t('Refused an agent’s payment report: {reason}', { reason })
          : ['not_granted', 'no_approval_needed', 'invalid_payment', 'too_many_requests', 'too_many_pending'].includes(entry.detail ?? '')
            ? t('Refused an agent’s payment request: {reason}', { reason })
            : t('Released nothing to an agent: {reason}', { reason });
      }
      if (entry.fields.includes('otp_proposal')) {
        return t('Refused an agent’s one-time code key proposal: {reason}', { reason: entry.detail === 'too_many_pending'
          ? t('too many proposals are waiting') : REFUSALS[entry.detail ?? '']?.() ?? (entry.detail || t('unknown reason')) });
      }
      return entry.fields.includes('handoff')
        ? t('Refused an agent’s sign-in help request: {reason}', { reason: REFUSALS[entry.detail ?? '']?.() ?? (entry.detail || t('unknown reason')) })
        : t('Refused an agent request: {reason}', { reason: REFUSALS[entry.detail ?? '']?.() ?? (entry.detail || t('unknown reason')) });
    }
    case 'otp_proposal': return t('An agent proposed a one-time code key for you to approve');
    case 'otp_proposal_approved': return entry.detail === 'unchanged'
      ? t('You approved a proposed one-time code key; it was already the saved key')
      : t('You approved the one-time code key an agent on {host} proposed', { host: entry.host?.name ?? t('Unavailable host') });
    case 'otp_proposal_declined': return t('You declined the one-time code key an agent on {host} proposed', { host: entry.host?.name ?? t('Unavailable host') });
    case 'otp_proposal_expired': return t('Nobody approved the proposed one-time code key in time; it was discarded');
    case 'otp_proposal_cancelled': return PROPOSAL_ENDINGS[entry.detail ?? '']?.() ?? t('A one-time code key proposal ended');
    case 'handoff': return entry.detail ? t('An agent asked you to finish the sign-in: {message}', { message: entry.detail }) : t('An agent asked you to finish the sign-in');
    case 'handoff_done': return t('You finished the sign-in an agent asked for');
    case 'handoff_cancelled':
      if (entry.actor === 'owner') return t('You declined an agent’s sign-in request');
      return entry.detail === 'replaced' ? t('A newer sign-in request replaced this one') : t('The agent stopped waiting for the sign-in');
    case 'handoff_expired': return t('Nobody answered the sign-in request in time');
    case 'sudo': return entry.actor === 'agent' ? t('An agent ran a root command')
      : t('You ran a root command on {host} with this password', { host: entry.host?.name ?? t('Unavailable host') });
    case 'sudo_check': return t('You checked this password on {host}', { host: entry.host?.name ?? t('Unavailable host') });
    case 'sudo_rejected': return t('sudo on {host} refused this password', { host: entry.host?.name ?? t('Unavailable host') });
    case 'open_browser': return t('You opened the sign-in window on {host}', { host: entry.host?.name ?? t('Unavailable host') });
    case 'reveal': return method || entry.fields.includes('number') ? t('You opened this card or account') : t('You opened this login');
    case 'create': return method ? t('You saved this card or account') : t('You saved this login');
    case 'edit': {
      let changed = entry.fields.length ? t('You changed {fields}', { fields: fieldList(entry.fields) })
        : method ? t('You edited this card or account') : t('You edited this login');
      // An approved proposal is saved as the owner's edit and names the host it came from.
      if (entry.request_id && entry.host) changed += ' · ' + t('from a key an agent on {host} proposed', { host: entry.host.name ?? t('Unavailable host') });
      if (entry.detail === 'hosts_kept') return changed + ' · ' + t('agent access kept');
      if (entry.detail === 'hosts_cleared:not_usable_in_env') return changed + ' · ' + t('agent access removed because the login cannot be passed to a program');
      return changed;
    }
    case 'access': {
      const hosts = (entry.hosts ?? []).map(name => name ?? t('Unavailable host'));
      if (method) return hosts.length ? t('You let agents on {hosts} ask to pay with it', { hosts: hosts.join(', ') }) : t('You set this card or account to owner only');
      return hosts.length ? t('You allowed agents on {hosts}', { hosts: hosts.join(', ') }) : t('You set this login to owner only');
    }
    case 'remove': return method ? t('You removed this card or account') : t('You removed this login');
    default: return entry.action;
  }
}

function who(entry: VaultActivityEntry): string {
  if (entry.actor !== 'agent') return '';
  const parts = [entry.agent, entry.host?.name ?? (entry.host ? t('Unavailable host') : null), entry.cli,
    entry.session_id ? t('session {id}', { id: entry.session_id.slice(0, 8) }) : null, entry.action === 'sudo' ? null : entry.command].filter(Boolean);
  return parts.join(' · ');
}

/** Newest first. `labels` names the logins still saved; others show as removed. `methods` are the IDs of cards and bank accounts. */
export function VaultActivity({ load, loginId, labels, methods, onClose }: {
  load: (loginId?: string) => Promise<{ entries: VaultActivityEntry[] }>;
  loginId?: string;
  labels: Map<string, string>;
  methods?: ReadonlySet<string>;
  onClose: () => void;
}) {
  const [entries, setEntries] = useState<VaultActivityEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setEntries(null); setFailed(false);
    load(loginId).then(result => { if (live) setEntries(result.entries); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [load, loginId]);
  return <section className="personal-vault-activity" aria-label={t('Login activity')}>
    <div className="personal-vault-bar">
      <h3>{!loginId ? t('Login activity') : methods?.has(loginId) ? t('Activity for this card or account') : t('Activity for this login')}</h3>
      <Button type="button" variant="secondary" onClick={onClose}>{t('Close')}</Button>
    </div>
    <p>{t('Every login, one-time code, payment request and root command an agent uses, every refused request and your own changes are recorded here. Values are never recorded.')}</p>
    {failed && <p role="alert">{t('Could not load the activity.')}</p>}
    {entries && !entries.length && <p>{t('No activity yet.')}</p>}
    {entries && entries.length > 0 && <ol className="personal-vault-activity-list">{entries.map(entry => <li key={entry.id} data-action={entry.action}>
      <time dateTime={entry.at}>{new Date(entry.at).toLocaleString(getLocaleTag())}</time>
      {!loginId && <strong>{entry.login_id ? labels.get(entry.login_id) ?? t('Removed login') : t('Unknown login')}</strong>}
      <span>{describeVaultActivity(entry, !!entry.login_id && !!methods?.has(entry.login_id))}</span>
      {/* What ran as root is the point of the entry, so it is shown whole. */}
      {entry.action === 'sudo' && entry.command && <code>{entry.command}</code>}
      {who(entry) && <span className="personal-vault-activity-who">{who(entry)}</span>}
      {['issue', 'sudo'].includes(entry.action) && entry.detail && <span className="personal-vault-activity-who">{t('Reason: {reason}', { reason: entry.detail })}</span>}
    </li>)}</ol>}
  </section>;
}
