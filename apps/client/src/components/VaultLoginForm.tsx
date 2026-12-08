import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from '../i18n/core';
import { Button } from './common/Button';
import {
  generateVaultPassword, normalizeVaultAccountText, normalizeVaultOrigin, parseVaultTotp, VAULT_ACCOUNT_KINDS, vaultTotpCode,
  type VaultEntry, type VaultTotp,
} from './personalVaultLogin';

type Kind = VaultEntry['kind'];
const KINDS: readonly Kind[] = ['website', ...VAULT_ACCOUNT_KINDS];
export function kindLabel(kind: Kind): string {
  switch (kind) {
    case 'vpn': return t('VPN');
    case 'app': return t('Application');
    case 'directory': return t('Company directory (LDAP)');
    default: return t('Website');
  }
}

export function LoginForm({ entry, busy, onSave, onCancel }: {
  entry?: VaultEntry;
  busy: boolean;
  onSave: (entry: VaultEntry) => void;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<Kind>(entry?.kind ?? 'website');
  const origin = useRef<HTMLInputElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  // One-time codes: the saved key (until removed) or a newly entered one.
  const totpField = useRef<HTMLInputElement>(null);
  const [kept, setKept] = useState<VaultTotp | null>(entry?.totp ?? null);
  const [typed, setTyped] = useState<VaultTotp | null>(null);
  const [typedInvalid, setTypedInvalid] = useState(false);
  const [preview, setPreview] = useState<{ code: string; expiresAt: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const totp = typed ?? kept;
  useEffect(() => {
    setPreview(null);
    if (!totp) return;
    let live = true;
    const tick = () => {
      setNow(Date.now());
      void vaultTotpCode(totp).then(next => { if (live) setPreview(next); }).catch(() => { if (live) setPreview(null); });
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => { live = false; window.clearInterval(timer); };
  }, [totp]);
  function readTotp(text: string) {
    if (!text.trim()) { setTyped(null); setTypedInvalid(false); return; }
    try { setTyped(parseVaultTotp(text)); setTypedInvalid(false); }
    catch { setTyped(null); setTypedInvalid(true); }
  }
  useLayoutEffect(() => {
    const field = password.current;
    if (!field) return;
    field.value = entry?.password ?? '';
    return () => { field.value = ''; };
  }, [entry]);
  async function copyPassword() {
    try {
      if (!password.current?.value) return;
      await navigator.clipboard.writeText(password.current.value);
      setCopied(true);
      setError('');
    } catch { setError(t('Clipboard unavailable. Reveal the password to copy it manually.')); }
  }
  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!username.current || !password.current) return;
    const user = username.current.value;
    const secret = password.current.value;
    if (typedInvalid) { setError(t('Enter a setup key of at least 16 letters A–Z and digits 2–7, or an otpauth://totp/ link.')); return; }
    const otp = totp ? { totp } : {};
    if (kind === 'website') {
      let site: string;
      try { site = normalizeVaultOrigin(origin.current?.value ?? ''); }
      catch { setError(t('Enter a domain or HTTPS origin without a path, query or fragment.')); return; }
      setError('');
      onSave({ id: entry?.id ?? crypto.randomUUID(), kind, origin: site, username: user, password: secret, ...otp });
      return;
    }
    let label: string;
    let where: string;
    try {
      label = normalizeVaultAccountText(name.current?.value ?? '', 200, true);
      where = normalizeVaultAccountText(address.current?.value ?? '', 2048, false);
    } catch { setError(t('Enter a name of up to 200 characters and an address of up to 2,048 characters.')); return; }
    setError('');
    onSave({ id: entry?.id ?? crypto.randomUUID(), kind, name: label, address: where, username: user, password: secret, ...otp });
  }
  return (
    <form method="dialog" autoComplete="off" className="personal-vault-form" onSubmit={submit}>
      <fieldset disabled={busy}>
        <legend>{entry ? t('Edit login') : t('Add login')}</legend>
        <label>{t('Type')}<select value={kind} onChange={event => { setKind(event.target.value as Kind); setError(''); }}>
          {KINDS.map(value => <option key={value} value={value}>{kindLabel(value)}</option>)}
        </select></label>
        {kind === 'website'
          ? <label>{t('Website domain')}<input key="origin" ref={origin} defaultValue={entry?.kind === 'website' ? entry.origin : ''} placeholder="example.com" autoCapitalize="none" spellCheck={false} required maxLength={2048} /></label>
          : <>
            <label>{t('Name')}<input key="name" ref={name} defaultValue={entry && entry.kind !== 'website' ? entry.name : ''} spellCheck={false} required maxLength={200} /></label>
            <label>{t('Server or address (optional)')}<input key="address" ref={address} defaultValue={entry && entry.kind !== 'website' ? entry.address : ''} autoCapitalize="none" spellCheck={false} maxLength={2048} /></label>
          </>}
        <label>{t('Username')}<input ref={username} defaultValue={entry?.username} autoCapitalize="none" spellCheck={false} maxLength={1024} /></label>
        <label>{t('Password')}<input ref={password} type={revealed ? 'text' : 'password'} onInput={() => setCopied(false)} spellCheck={false} autoCapitalize="none" required maxLength={4096} /></label>
        <div className="personal-vault-actions">
          <Button type="button" variant="secondary" aria-pressed={revealed} onClick={() => setRevealed(!revealed)}>{revealed ? t('Hide password') : t('Show password')}</Button>
          <Button type="button" variant="secondary" onClick={() => { if (password.current) password.current.value = generateVaultPassword(); setCopied(false); }}>{t('Generate password')}</Button>
          <Button type="button" variant="secondary" onClick={() => void copyPassword()}>{t('Copy password to clipboard')}</Button>
        </div>
        {copied && <span role="status">{t('Password copied to the system clipboard.')}</span>}
        <fieldset className="personal-vault-otp">
          <legend>{t('One-time codes (TOTP)')}</legend>
          {kept && !typed && <p>{t('One-time codes are set for this login.')}</p>}
          <label>{kept ? t('Replace setup key (optional)') : t('Setup key or otpauth:// link (optional)')}
            <input ref={totpField} type="password" autoComplete="off" spellCheck={false} autoCapitalize="none" maxLength={2048}
              onInput={event => readTotp(event.currentTarget.value)} /></label>
          <p>{t('Use the setup key a site shows when you turn on an authenticator app, often under “Can’t scan the QR code?”. Agents receive only the current code, and every code is recorded in Login activity.')}</p>
          {typedInvalid && <p role="alert">{t('Enter a setup key of at least 16 letters A–Z and digits 2–7, or an otpauth://totp/ link.')}</p>}
          {totp && preview && <p>{t('Current code {code}, {seconds}s left. Check that it matches your authenticator app or the site before saving.', {
            code: preview.code.replace(/^(\d{3,4})(\d{3,4})$/, '$1 $2'), seconds: Math.max(0, Math.ceil((preview.expiresAt - now) / 1000)),
          })}</p>}
          {kept && <div className="personal-vault-actions">
            <Button type="button" variant="secondary" onClick={() => {
              setKept(null); setTyped(null); setTypedInvalid(false);
              if (totpField.current) totpField.current.value = '';
            }}>{t('Remove one-time codes')}</Button>
          </div>}
        </fieldset>
        {error && <p role="alert">{error}</p>}
        <div className="personal-vault-actions">
          <Button type="submit">{t('Save')}</Button>
          <Button type="button" variant="secondary" onClick={onCancel}>{t('Cancel')}</Button>
        </div>
      </fieldset>
    </form>
  );
}
