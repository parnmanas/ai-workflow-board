import React, { useEffect, useState } from 'react';
import { getLocaleTag, t } from '../i18n/core';
import { Button } from './common/Button';

// Payments agents asked to make with a saved card or bank account, and uses of a login marked
// "approve each use". The agent states the amount and the merchant; only the owner's answer on
// this screen releases the details, once. Afterwards the agent reports what came of it, and the
// owner can record it from the statement. No number is sent to this screen.
export interface VaultPayment {
  id: string; login_id: string;
  /** pending | approved | issued | unknown wait for somebody; the rest ended. */
  status: string;
  amount: string; currency: string; merchant: string; purpose: string | null; url: string | null;
  host: { id: string; name: string | null }; agent: string | null; session_id: string | null; cli: string | null;
  created_at: string; expires_at: string; resolved_at: string | null; issued_at: string | null;
  settled_at: string | null; settled_by: string | null; paid: string | null; reference: string | null; note: string | null;
}
export type PaymentAnswer = 'approve' | 'decline' | 'paid' | 'failed';

const OPEN = ['pending', 'approved', 'issued', 'unknown'];
export const isOpenPayment = (payment: Pick<VaultPayment, 'status'>) => OPEN.includes(payment.status);

/** "$12.99" in the reader's language; the plain number and code when the currency is not known here. */
export function paymentAmount(amount: string, currency: string): string {
  try {
    return new Intl.NumberFormat(getLocaleTag(), { style: 'currency', currency }).format(Number(amount));
  } catch { return `${amount} ${currency}`; }
}

export function paymentStatusLabel(status: string): string {
  switch (status) {
    case 'pending': return t('Waiting for your answer');
    case 'approved': return t('Approved, not used yet');
    case 'issued': return t('Details given, no result yet');
    case 'unknown': return t('Result unknown');
    case 'paid': return t('Paid');
    case 'failed': return t('Not paid');
    case 'declined': return t('Declined');
    case 'cancelled': return t('Withdrawn');
    case 'expired': return t('Ran out of time');
    default: return status;
  }
}

const clock = (at: string | null) => at ? new Date(at).toLocaleTimeString(getLocaleTag(), { hour: '2-digit', minute: '2-digit' }) : '';
/** Seconds until `at` on the server's clock; `skew` is server time minus this device's time. */
const secondsLeft = (at: string, now: number, skew: number) => Math.max(0, Math.ceil((new Date(at).getTime() - (now + skew)) / 1000));

/** Payments that wait for the owner, for the agent's program, or for a result. */
export function VaultPaymentRequests({ payments, labels, skew, disabled, messages, onAnswer, onStale }: {
  payments: readonly VaultPayment[];
  /** What the card, account or login is called, by its ID. */
  labels: Map<string, string>;
  skew: number;
  disabled: boolean;
  /** The outcome of the last answer given here. */
  messages: React.ReactNode;
  onAnswer: (payment: VaultPayment, answer: PaymentAnswer) => void;
  /** A request ran out of time: read the list again. */
  onStale: () => void;
}) {
  const open = payments.filter(isOpenPayment);
  const timed = open.filter(row => row.status !== 'unknown');
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!timed.length) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [timed.length]);
  const stale = timed.some(row => secondsLeft(row.expires_at, now, skew) === 0);
  // Asked again every 5 s at most while the server has not moved the request on yet.
  const tick = Math.floor(now / 5000);
  useEffect(() => { if (stale) onStale(); }, [stale, tick, onStale]);
  if (!open.length) return messages ? <section className="personal-vault-payments">{messages}</section> : null;
  return <section className="personal-vault-payments" aria-labelledby="vault-payments-heading">
    <h3 id="vault-payments-heading">{t('Payments to approve')}</h3>
    <p>{t('An agent cannot approve a payment. The amount and the merchant are what the agent stated; the card itself is not limited to them.')}</p>
    <ul>{open.map(row => {
      const host = row.host.name ?? t('Unavailable host');
      const amount = paymentAmount(row.amount, row.currency);
      return <li key={row.id} data-status={row.status} aria-label={t('Payment of {amount} to {merchant}', { amount, merchant: row.merchant })}>
        <div className="personal-vault-payment-sum"><strong>{amount}</strong><span>{row.merchant}</span></div>
        <div>{t('With {method}', { method: labels.get(row.login_id) ?? t('a removed card or login') })}</div>
        <div>{[t('Asked by an agent on {host}', { host }), row.agent, row.cli].filter(Boolean).join(' · ')}</div>
        {row.purpose && <div>{t('For: {purpose}', { purpose: row.purpose })}</div>}
        {row.url && <div>{t('Checkout page: {url}', { url: row.url })}</div>}
        {row.status === 'pending' && <div className="personal-vault-actions">
          <Button type="button" disabled={disabled} onClick={() => onAnswer(row, 'approve')}>{t('Approve payment')}</Button>
          <Button type="button" variant="secondary" disabled={disabled} onClick={() => onAnswer(row, 'decline')}>{t('Decline')}</Button>
          <span>{t('Waits until {time}.', { time: clock(row.expires_at) })}</span>
        </div>}
        {row.status === 'approved' && <div className="personal-vault-actions">
          <span className="personal-vault-badge" data-tone="ok">{t('Approved')}</span>
          <Button type="button" variant="secondary" disabled={disabled} onClick={() => onAnswer(row, 'decline')}>{t('Take back approval')}</Button>
          <span>{t('The agent can use it once, until {time}.', { time: clock(row.expires_at) })}</span>
        </div>}
        {(row.status === 'issued' || row.status === 'unknown') && <>
          <p role="note">{row.status === 'issued'
            ? t('The details were given to the agent’s program at {time}. It has not reported the result yet.', { time: clock(row.issued_at) })
            : t('The details were given to the agent’s program at {time}, and nobody reported the result. Check your statement.', { time: clock(row.issued_at) })}</p>
          <div className="personal-vault-actions">
            <Button type="button" variant="secondary" disabled={disabled} onClick={() => onAnswer(row, 'paid')}>{t('Mark paid')}</Button>
            <Button type="button" variant="secondary" disabled={disabled} onClick={() => onAnswer(row, 'failed')}>{t('Mark not paid')}</Button>
          </div>
        </>}
      </li>;
    })}</ul>
    {messages}
  </section>;
}

/** Payments that ended, newest first. The owner can correct what an agent reported. */
export function VaultPaymentHistory({ payments, labels, disabled, onAnswer, onClose }: {
  payments: readonly VaultPayment[];
  labels: Map<string, string>;
  disabled: boolean;
  onAnswer: (payment: VaultPayment, answer: PaymentAnswer) => void;
  onClose: () => void;
}) {
  const ended = payments.filter(row => !isOpenPayment(row));
  return <section className="personal-vault-activity" aria-label={t('Payment history')}>
    <div className="personal-vault-bar">
      <h3>{t('Payment history')}</h3>
      <Button type="button" variant="secondary" onClick={onClose}>{t('Close')}</Button>
    </div>
    <p>{t('The latest requests that ended. “Paid” and “Not paid” are what the agent reported or what you recorded; AWB does not see the charge itself.')}</p>
    {!ended.length && <p>{t('No payment has ended yet.')}</p>}
    {ended.length > 0 && <ol className="personal-vault-activity-list">{ended.map(row => <li key={row.id} data-status={row.status}>
      <time dateTime={row.created_at}>{new Date(row.created_at).toLocaleString(getLocaleTag())}</time>
      <strong>{paymentAmount(row.amount, row.currency)} · {row.merchant}</strong>
      <span>
        <span className="personal-vault-badge" data-tone={row.status === 'paid' ? 'ok' : row.status === 'failed' ? 'bad' : undefined}>{paymentStatusLabel(row.status)}</span>
        {' '}{labels.get(row.login_id) ?? t('a removed card or login')}
      </span>
      {row.purpose && <span>{t('For: {purpose}', { purpose: row.purpose })}</span>}
      {row.status === 'paid' && row.paid !== null && row.paid !== row.amount
        && <span>{t('Charged {amount}', { amount: paymentAmount(row.paid, row.currency) })}</span>}
      {(row.reference || row.note) && <span>{[row.reference && t('Reference {reference}', { reference: row.reference }), row.note].filter(Boolean).join(' · ')}</span>}
      <span className="personal-vault-activity-who">{[row.host.name ?? t('Unavailable host'), row.agent, row.cli,
        row.settled_by === 'owner' ? t('recorded by you') : row.settled_by === 'agent' ? t('reported by the agent') : null].filter(Boolean).join(' · ')}</span>
      {(row.status === 'paid' || row.status === 'failed') && <div className="personal-vault-actions">
        <Button type="button" variant="secondary" disabled={disabled} onClick={() => onAnswer(row, row.status === 'paid' ? 'failed' : 'paid')}>
          {row.status === 'paid' ? t('Mark not paid') : t('Mark paid')}</Button>
      </div>}
    </li>)}</ol>}
  </section>;
}
