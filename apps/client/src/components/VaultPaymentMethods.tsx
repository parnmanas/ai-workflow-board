import React, { useLayoutEffect, useRef, useState } from 'react';
import { t } from '../i18n/core';
import { Button } from './common/Button';
import { ComposerAddMenu } from './common/ComposerAddMenu';
import {
  cardNumberChecks, formatCardExpiry, normalizeBankNumber, normalizeCardNumber, normalizeVaultAccountText, parseCardExpiry,
  type VaultBankEntry, type VaultCardEntry, type VaultPaymentMethodEntry,
} from './personalVaultLogin';

// Payment cards and bank accounts in the password manager. They are saved like logins, but a
// Runtime Host's grant only lets its agents ask: the numbers leave for one payment the owner
// approved on this screen (docs/site-access-security.md).

/** A saved card or account as the list has it: its last four digits, never the number. */
export type SavedCard = Omit<VaultCardEntry, 'number' | 'cvc' | 'pin'>
  & { revision: string; hostIds: string[]; last4: string; brand: string; hasCvc: boolean; hasPin: boolean };
export type SavedBank = Omit<VaultBankEntry, 'number' | 'pin'> & { revision: string; hostIds: string[]; last4: string; hasPin: boolean };
export type SavedPaymentMethod = SavedCard | SavedBank;
/** The open form: `entry` holds the revealed numbers while a saved one is changed. */
export interface PaymentMethodEditor { mode: 'method'; id: string; entry?: VaultPaymentMethodEntry; revision?: string }

export function cardBrandLabel(brand: string): string {
  switch (brand) {
    case 'visa': return 'Visa';
    case 'mastercard': return 'Mastercard';
    case 'amex': return 'American Express';
    case 'jcb': return 'JCB';
    case 'diners': return 'Diners Club';
    case 'discover': return 'Discover';
    case 'unionpay': return 'UnionPay';
    default: return t('Card');
  }
}

/** "Travel card · Visa •••• 4242", for a payment request and the activity list. */
export function paymentMethodLabel(row: SavedPaymentMethod): string {
  return `${row.name} · ${row.kind === 'card' ? cardBrandLabel(row.brand) : row.bank} •••• ${row.last4}`;
}

/** Whether the card's last month has passed. */
export function cardExpired(row: Pick<SavedCard, 'expMonth' | 'expYear'>, now = new Date()): boolean {
  return row.expYear < now.getFullYear() || (row.expYear === now.getFullYear() && row.expMonth < now.getMonth() + 1);
}

const SECRET_HINT = () => t('One of the fields contains a character that cannot be saved. Remove tabs and line breaks.');

function PaymentMethodForm({ editor, busy, onSave, onCancel }: {
  editor: PaymentMethodEditor;
  busy: boolean;
  onSave: (entry: VaultPaymentMethodEntry) => void;
  onCancel: () => void;
}) {
  const { entry } = editor;
  const card = entry?.kind === 'card' ? entry : null;
  const account = entry?.kind === 'bank' ? entry : null;
  const [kind, setKind] = useState<VaultPaymentMethodEntry['kind']>(entry?.kind ?? 'card');
  // A long number typed blind invites a typo; a saved one stays covered until asked for.
  const [revealed, setRevealed] = useState(!entry);
  const [error, setError] = useState('');
  // The number the owner was warned about and chose to keep.
  const [kept, setKept] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const holder = useRef<HTMLInputElement>(null);
  const number = useRef<HTMLInputElement>(null);
  const expiry = useRef<HTMLInputElement>(null);
  const cvc = useRef<HTMLInputElement>(null);
  const pin = useRef<HTMLInputElement>(null);
  const bank = useRef<HTMLInputElement>(null);
  const routing = useRef<HTMLInputElement>(null);
  const street = useRef<HTMLInputElement>(null);
  const city = useRef<HTMLInputElement>(null);
  const region = useRef<HTMLInputElement>(null);
  const postal = useRef<HTMLInputElement>(null);
  const country = useRef<HTMLInputElement>(null);
  // The numbers are only ever in their fields, and leave them with the form.
  useLayoutEffect(() => {
    const fields = [number.current, cvc.current, pin.current];
    if (number.current) number.current.value = entry?.kind === kind ? entry.number : '';
    if (cvc.current) cvc.current.value = card?.cvc ?? '';
    if (pin.current) pin.current.value = entry?.kind === kind ? entry.pin ?? '' : '';
    return () => { for (const field of fields) if (field) field.value = ''; };
  }, [entry, kind]);
  // It opens under its row, which can be the last one on the screen.
  useLayoutEffect(() => { form.current?.scrollIntoView?.({ block: 'nearest' }); }, []);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const text = (field: React.RefObject<HTMLInputElement | null>, max: number, required = false) =>
      normalizeVaultAccountText(field.current?.value ?? '', max, required);
    // Optional parts the owner left empty are not saved at all.
    const optional = (fields: Record<string, string>) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value));
    let label: string;
    try { label = text(name, 200, true); }
    catch { setError(t('Enter a name of up to 200 characters.')); return; }
    const secret = (pin.current?.value ?? '').trim();
    if (secret && !/^\d{2,8}$/.test(secret)) {
      setError(kind === 'card' ? t('The card password is 2 to 8 digits.') : t('The account password is 2 to 8 digits.'));
      return;
    }
    const id = entry?.id ?? editor.id;
    if (kind === 'bank') {
      let digits: string;
      try { digits = normalizeBankNumber(number.current?.value ?? ''); }
      catch { setError(t('Enter the account number or IBAN: 4 to 34 letters and digits.')); return; }
      let rest: Record<string, string>, bankName: string;
      try {
        bankName = text(bank, 200, true);
        rest = optional({ holder: text(holder, 200), routing: text(routing, 64) });
      } catch { setError(bank.current?.value.trim() ? SECRET_HINT() : t('Enter the name of the bank.')); return; }
      setError('');
      onSave({ id, kind, name: label, bank: bankName, number: digits, ...rest, ...(secret ? { pin: secret } : {}) } as VaultBankEntry);
      return;
    }
    let digits: string;
    try { digits = normalizeCardNumber(number.current?.value ?? ''); }
    catch { setError(t('Enter the card number: 12 to 19 digits.')); return; }
    let date: { expMonth: number; expYear: number };
    try { date = parseCardExpiry(expiry.current?.value ?? ''); }
    catch { setError(t('Enter the expiry date as MM/YY.')); return; }
    const code = (cvc.current?.value ?? '').trim();
    if (code && !/^\d{3,4}$/.test(code)) { setError(t('The security code is 3 or 4 digits.')); return; }
    let rest: Record<string, string>;
    try {
      rest = optional({ holder: text(holder, 200), street: text(street, 300), city: text(city, 100), region: text(region, 100),
        postal: text(postal, 20), country: text(country, 100) });
    } catch { setError(SECRET_HINT()); return; }
    // Every large card network uses a check digit. A number that fails it is nearly always a typo,
    // so the owner confirms it once.
    if (!cardNumberChecks(digits) && kept !== digits) {
      setKept(digits);
      setError(t('This number does not pass the usual card number check. Look for a typo, or choose Save again to keep it.'));
      return;
    }
    setError('');
    onSave({ id, kind, name: label, number: digits, ...date, ...(code ? { cvc: code } : {}), ...(secret ? { pin: secret } : {}), ...rest } as VaultCardEntry);
  }

  const secretType = revealed ? 'text' : 'password';
  const hasAddress = !!(card?.street || card?.city || card?.region || card?.postal || card?.country);
  return <form ref={form} method="dialog" autoComplete="off" className="personal-vault-form personal-vault-login-panel" onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend>{entry ? (kind === 'card' ? t('Edit card') : t('Edit bank account')) : t('Add card or account')}</legend>
      {!entry && <label>{t('Type')}<select value={kind} onChange={event => { setKind(event.target.value as typeof kind); setError(''); }}>
        <option value="card">{t('Payment card')}</option>
        <option value="bank">{t('Bank account')}</option>
      </select></label>}
      <label>{t('Name')}<input ref={name} defaultValue={entry?.name} placeholder={kind === 'card' ? t('For example: Travel card') : t('For example: Household account')}
        spellCheck={false} required maxLength={200} /></label>
      {kind === 'card' ? <>
        <label>{t('Card number')}<input key="card-number" ref={number} type={secretType} inputMode="numeric" autoComplete="off" spellCheck={false}
          required maxLength={30} onInput={() => setKept('')} /></label>
        <div className="personal-vault-form-row">
          <label>{t('Expiry date (MM/YY)')}<input ref={expiry} defaultValue={card ? formatCardExpiry(card.expMonth, card.expYear) : ''} placeholder="MM/YY"
            inputMode="numeric" autoComplete="off" required maxLength={9} /></label>
          <label>{t('Security code (optional)')}<input ref={cvc} type={secretType} inputMode="numeric" autoComplete="off" maxLength={4} /></label>
        </div>
        <label>{t('Name on the card (optional)')}<input key="card-holder" ref={holder} defaultValue={card?.holder} autoCapitalize="characters" spellCheck={false} maxLength={200} /></label>
        <label>{t('Card password digits (optional)')}<input key="card-pin" ref={pin} type={secretType} inputMode="numeric" autoComplete="off" maxLength={8}
          aria-describedby="vault-card-pin-hint" /></label>
        <p id="vault-card-pin-hint" className="personal-vault-hint">{t('Only where a checkout asks for it, such as the first two digits of the card password.')}</p>
        <details className="personal-vault-more" open={hasAddress || undefined}>
          <summary>{t('Billing address (optional)')}</summary>
          <div className="personal-vault-more-body">
            <label>{t('Street address')}<input ref={street} defaultValue={card?.street} spellCheck={false} maxLength={300} /></label>
            <div className="personal-vault-form-row">
              <label>{t('City')}<input ref={city} defaultValue={card?.city} spellCheck={false} maxLength={100} /></label>
              <label>{t('State or region')}<input ref={region} defaultValue={card?.region} spellCheck={false} maxLength={100} /></label>
            </div>
            <div className="personal-vault-form-row">
              <label>{t('Postal code')}<input ref={postal} defaultValue={card?.postal} spellCheck={false} maxLength={20} /></label>
              <label>{t('Country')}<input ref={country} defaultValue={card?.country} spellCheck={false} maxLength={100} /></label>
            </div>
          </div>
        </details>
      </> : <>
        <label>{t('Bank')}<input ref={bank} defaultValue={account?.bank} spellCheck={false} required maxLength={200} /></label>
        <label>{t('Account number or IBAN')}<input key="bank-number" ref={number} type={secretType} autoComplete="off" autoCapitalize="characters" spellCheck={false}
          required maxLength={50} /></label>
        <label>{t('Account holder (optional)')}<input key="bank-holder" ref={holder} defaultValue={account?.holder} spellCheck={false} maxLength={200} /></label>
        <label>{t('Routing number, sort code or SWIFT (optional)')}<input ref={routing} defaultValue={account?.routing} autoCapitalize="characters" spellCheck={false} maxLength={64} /></label>
        <label>{t('Account password (optional)')}<input key="bank-pin" ref={pin} type={secretType} inputMode="numeric" autoComplete="off" maxLength={8} /></label>
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="personal-vault-actions">
        <Button type="submit">{t('Save')}</Button>
        <Button type="button" variant="secondary" aria-pressed={revealed} onClick={() => setRevealed(!revealed)}>{revealed ? t('Hide numbers') : t('Show numbers')}</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>{t('Cancel')}</Button>
      </div>
    </fieldset>
  </form>;
}

/** The owner's cards and bank accounts, and the form that adds or changes one. */
export function VaultPaymentMethods({ methods, editor, busy, disabled, historyOpen, accessNames, isOpen, panels, messages, history, ...on }: {
  methods: SavedPaymentMethod[];
  editor: PaymentMethodEditor | null;
  busy: boolean;
  /** Another form or panel on the page is open. */
  disabled: boolean;
  historyOpen: boolean;
  accessNames: (row: SavedPaymentMethod) => string;
  /** The panels every saved login has: activity, removal, agent access. */
  isOpen: (row: SavedPaymentMethod) => boolean;
  panels: (row: SavedPaymentMethod) => React.ReactNode;
  /** The outcome of the last action in this section. */
  messages: React.ReactNode;
  /** Past payments, while the owner has them open. */
  history: React.ReactNode;
  onAdd: () => void;
  onEdit: (row: SavedPaymentMethod) => void;
  onSave: (entry: VaultPaymentMethodEntry) => void;
  onCancel: () => void;
  onAccess: (row: SavedPaymentMethod) => void;
  onActivity: (row: SavedPaymentMethod) => void;
  onRemove: (row: SavedPaymentMethod) => void;
  onHistory: () => void;
}) {
  const [help, setHelp] = useState(false);
  // An edited card opens inside its own row; a new one opens above the list.
  const editingId = editor?.entry && methods.some(row => row.id === editor.id) ? editor.id : null;
  const formNode = editor && <PaymentMethodForm key={editor.id} editor={editor} busy={busy} onSave={on.onSave} onCancel={on.onCancel} />;
  return <section className="personal-vault-card" aria-labelledby="vault-methods-heading">
    <div className="personal-vault-bar">
      <div className="personal-vault-title">
        <h2 id="vault-methods-heading">{t('Cards and bank accounts')}</h2>
        <button type="button" className="personal-vault-help" aria-expanded={help} aria-controls="vault-methods-help"
          aria-label={t('About cards and bank accounts')} onClick={() => setHelp(!help)}>?</button>
      </div>
      <div className="personal-vault-actions">
        <Button type="button" variant="secondary" aria-pressed={historyOpen} onClick={on.onHistory}>{t('Payment history')}</Button>
        {!editor && <Button type="button" disabled={disabled} onClick={on.onAdd}>{t('Add card or account')}</Button>}
      </div>
    </div>
    <p>{t('For payments an agent makes for you. Nothing is released until you approve that payment here.')}</p>
    <p id="vault-methods-help" hidden={!help}>{t('AWB encrypts the number, the security code and the passwords on the server. Agents on the hosts you allow can only ask: you see the amount and the merchant, and each approval releases the details once. The card itself does not know the approved amount, so for a firm limit use a card with its own limit, such as a virtual or prepaid card.')}</p>
    {history}
    {editor && !editingId && formNode}
    {!methods.length && !editor && <p className="personal-vault-empty">{t('Choose Add card or account to save a payment card or a bank account.')}</p>}
    {methods.length > 0 && <div className="personal-vault-logins"><div className="personal-vault-table">
      <div className="personal-vault-table-head" aria-hidden="true">
        <span>{t('Card or account')}</span><span>{t('Number')}</span><span>{t('Details')}</span><span>{t('Agent access')}</span><span />
      </div>
      <ul className="personal-vault-list" aria-label={t('Cards and bank accounts')}>{methods.map(row => {
        const open = editingId === row.id || isOpen(row);
        const expired = row.kind === 'card' && cardExpired(row);
        return <li key={row.id} className={open ? 'personal-vault-login is-open' : 'personal-vault-login'}>
          <div className="personal-vault-login-name">
            <span className="personal-vault-avatar" data-kind={row.kind} aria-hidden="true">{(Array.from(row.name)[0] ?? '?').toUpperCase()}</span>
            <div><strong>{row.name}</strong><small>{row.kind === 'card' ? cardBrandLabel(row.brand) : row.bank}</small></div>
          </div>
          <dl className="personal-vault-field">
            <dt>{t('Number')}</dt>
            <dd className="personal-vault-digits"><span aria-hidden="true">•••• </span><span className="personal-vault-sr">{t('ends in')} </span>{row.last4}</dd>
          </dl>
          <dl className="personal-vault-field">
            <dt>{t('Details')}</dt>
            <dd className="personal-vault-badges">
              {row.kind === 'card' && <span className="personal-vault-badge" data-tone={expired ? 'bad' : undefined}>{expired
                ? t('Expired {date}', { date: formatCardExpiry(row.expMonth, row.expYear) })
                : t('Expires {date}', { date: formatCardExpiry(row.expMonth, row.expYear) })}</span>}
              {row.kind === 'card' && row.hasCvc && <span className="personal-vault-badge" data-tone="ok">{t('Security code saved')}</span>}
              {row.kind === 'bank' && (row.holder ? <span>{row.holder}</span> : <span className="personal-vault-muted">{t('No holder name')}</span>)}
            </dd>
          </dl>
          <dl className="personal-vault-field">
            <dt>{t('Agent access')}</dt>
            <dd>{row.hostIds.length ? <>{accessNames(row)} <span className="personal-vault-muted">({t('asks each time')})</span></> : <span className="personal-vault-muted">{t('Owner only')}</span>}</dd>
          </dl>
          <div className="personal-vault-actions personal-vault-login-actions">
            <Button type="button" variant="secondary" disabled={disabled} onClick={() => on.onEdit(row)}>{t('Edit')}</Button>
            <Button type="button" variant="secondary" disabled={disabled} onClick={() => on.onAccess(row)}>{t('Agent access')}</Button>
            <ComposerAddMenu glyph="⋯" returnFocus label={t('More actions for {login}', { login: row.name })} items={[
              { id: 'activity', icon: '🕘', label: t('Login activity'), onSelect: () => on.onActivity(row) },
              { id: 'remove', icon: '🗑', label: t('Remove'), danger: true, disabled, onSelect: () => on.onRemove(row) },
            ]} />
          </div>
          {editingId === row.id && formNode}
          {panels(row)}
        </li>;
      })}</ul>
    </div></div>}
    {messages}
  </section>;
}
