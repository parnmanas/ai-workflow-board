import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from '../i18n/core';
import { Button } from './common/Button';
import { CameraCapture } from './camera/CameraCapture';
import { decodeQrImage } from './camera/qrDecode';
import { OtpQrError, otpKeyUri, parseOtpQr, type OtpQrAccount, type OtpQrProblem } from './otpQr';
import {
  generateVaultPassword, normalizeVaultAccountText, normalizeVaultOrigin, parseVaultTotp, suggestVaultProfile, VAULT_ACCOUNT_KINDS,
  VAULT_PROFILE_NAME, VAULT_PROVIDERS, vaultTotpCode, type VaultEntry, type VaultProvider, type VaultTotp,
} from './personalVaultLogin';

type Kind = VaultEntry['kind'];
const KINDS: readonly Kind[] = ['website', 'federated', ...VAULT_ACCOUNT_KINDS];
export function kindLabel(kind: Kind): string {
  switch (kind) {
    case 'vpn': return t('VPN');
    case 'app': return t('Application');
    case 'directory': return t('Company directory (LDAP)');
    case 'federated': return t('Linked sign-in (Google and others)');
    default: return t('Website');
  }
}
export function providerLabel(provider: VaultProvider): string {
  switch (provider) {
    case 'google': return 'Google';
    case 'apple': return 'Apple';
    case 'microsoft': return 'Microsoft';
    case 'kakao': return t('Kakao');
    case 'naver': return t('Naver');
    case 'github': return 'GitHub';
    default: return t('Other');
  }
}
export function otpQrProblemText(problem: OtpQrProblem): string {
  switch (problem) {
    case 'not_otp': return t('This QR code is not an authenticator setup code. Scan the code the site shows when you turn on an authenticator app.');
    case 'hotp': return t('This code is counter-based (HOTP). The password manager keeps only time-based (TOTP) codes.');
    case 'unsupported': return t('This code uses settings the password manager cannot keep: SHA-1, SHA-256 or SHA-512, 6–8 digits, a 15–300 second period and a key of at least 16 characters.');
    default: return t('This authenticator QR code is damaged or incomplete. Scan it again, or enter the setup key instead.');
  }
}
export function otpAccountLabel(account: Pick<OtpQrAccount, 'issuer' | 'account'>): string {
  return [account.issuer, account.account].filter(Boolean).join(' · ') || t('Unnamed account');
}

const PROFILE_HINT = () => t('Use up to 63 lowercase letters, digits and hyphens for the browser profile, starting with a letter or digit.');

export function LoginForm({ entry, busy, onSave, onCancel, providerLogins = [] }: {
  entry?: VaultEntry;
  busy: boolean;
  onSave: (entry: VaultEntry) => void;
  onCancel: () => void;
  /** Saved password logins the owner can name as a linked sign-in's provider account. */
  providerLogins?: { id: string; label: string }[];
}) {
  const [kind, setKind] = useState<Kind>(entry?.kind ?? 'website');
  const federated = entry?.kind === 'federated' ? entry : null;
  const passwordEntry = entry && entry.kind !== 'federated' ? entry : null;
  const [provider, setProvider] = useState<VaultProvider>(federated?.provider ?? 'google');
  const [account, setAccount] = useState(federated?.account ?? '');
  // Follows the provider and account until the owner types a name of their own.
  const [profileName, setProfileName] = useState<string | null>(federated?.profile ?? null);
  const providerLogin = useRef<HTMLSelectElement>(null);
  const profileField = useRef<HTMLInputElement>(null);
  const origin = useRef<HTMLInputElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  // A payment or finance account: the owner approves each use, and it keeps no browser profile.
  const [ask, setAsk] = useState(passwordEntry?.ask === true);
  // One-time codes: the saved key (until removed) or a newly entered one.
  const totpField = useRef<HTMLInputElement>(null);
  const [kept, setKept] = useState<VaultTotp | null>(passwordEntry?.totp ?? null);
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
  // QR codes: scanned with the camera or read from a screenshot, never uploaded.
  const [scanning, setScanning] = useState(false);
  const [qrNotice, setQrNotice] = useState<{ text: string; problem: boolean } | null>(null);
  const [qrChoices, setQrChoices] = useState<OtpQrAccount[] | null>(null);
  const [qrChoice, setQrChoice] = useState(0);
  const qrImage = useRef<HTMLInputElement>(null);
  function applyQrAccount(account: OtpQrAccount) {
    if (!account.totp) return;
    const link = otpKeyUri(account, account.totp);
    if (totpField.current) totpField.current.value = link;
    readTotp(link);
    if (account.account && username.current && !username.current.value) username.current.value = account.account;
    setQrChoices(null);
    setQrNotice({ text: t('Read one-time codes for {name}. Check that the current code below matches before saving.', { name: otpAccountLabel(account) }), problem: false });
  }
  /** A message to keep scanning, or null once the QR code was used. */
  function takeQrText(text: string): string | null {
    let accounts: OtpQrAccount[];
    try { accounts = parseOtpQr(text); }
    catch (error) { return otpQrProblemText(error instanceof OtpQrError ? error.problem : 'invalid'); }
    const usable = accounts.filter(account => account.totp);
    if (!usable.length) return otpQrProblemText(accounts[0].problem ?? 'invalid');
    if (accounts.length === 1) { applyQrAccount(accounts[0]); return null; }
    setQrChoices(accounts);
    setQrChoice(accounts.indexOf(usable[0]));
    setQrNotice(null);
    return null;
  }
  async function readQrImage(file: File | null | undefined) {
    if (!file) return;
    setQrNotice(null);
    try {
      const text = await decodeQrImage(file);
      const problem = text ? takeQrText(text) : t('No QR code was found in that image. Crop closer to the code and try again.');
      if (problem) setQrNotice({ text: problem, problem: true });
    } catch { setQrNotice({ text: t('That image could not be read. Try a PNG or JPEG.'), problem: true }); }
  }
  function readTotp(text: string) {
    if (!text.trim()) { setTyped(null); setTypedInvalid(false); return; }
    try { setTyped(parseVaultTotp(text)); setTypedInvalid(false); }
    catch { setTyped(null); setTypedInvalid(true); }
  }
  useLayoutEffect(() => {
    const field = password.current;
    if (!field) return;
    field.value = passwordEntry?.password ?? '';
    return () => { field.value = ''; };
    // The field remounts when the kind leaves and returns from a linked sign-in.
  }, [entry, kind === 'federated']);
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
    if (kind === 'federated') {
      let site: string;
      try { site = normalizeVaultOrigin(origin.current?.value ?? ''); }
      catch { setError(t('Enter a domain or HTTPS origin without a path, query or fragment.')); return; }
      let who: string;
      try { who = normalizeVaultAccountText(account, 320, true); }
      catch { setError(t('Enter the account you sign in with, up to 320 characters.')); return; }
      const profile = (profileName ?? suggestVaultProfile(provider, who)).trim();
      if (!VAULT_PROFILE_NAME.test(profile)) { setError(PROFILE_HINT()); return; }
      const linked = providerLogin.current?.value || '';
      setError('');
      onSave({ id: entry?.id ?? crypto.randomUUID(), kind, origin: site, provider, account: who, profile, ...(linked ? { providerLogin: linked } : {}) });
      return;
    }
    if (!username.current || !password.current) return;
    const user = username.current.value;
    const secret = password.current.value;
    if (typedInvalid) { setError(t('Enter a setup key of at least 16 letters A–Z and digits 2–7, or an otpauth://totp/ link.')); return; }
    const profileText = ask ? '' : (profileField.current?.value ?? '').trim();
    if (profileText && !VAULT_PROFILE_NAME.test(profileText)) { setError(PROFILE_HINT()); return; }
    const extra = { ...(totp ? { totp } : {}), ...(profileText ? { profile: profileText } : {}), ...(ask ? { ask: true as const } : {}) };
    if (kind === 'website') {
      let site: string;
      try { site = normalizeVaultOrigin(origin.current?.value ?? ''); }
      catch { setError(t('Enter a domain or HTTPS origin without a path, query or fragment.')); return; }
      setError('');
      onSave({ id: entry?.id ?? crypto.randomUUID(), kind, origin: site, username: user, password: secret, ...extra });
      return;
    }
    let label: string;
    let where: string;
    try {
      label = normalizeVaultAccountText(name.current?.value ?? '', 200, true);
      where = normalizeVaultAccountText(address.current?.value ?? '', 2048, false);
    } catch { setError(t('Enter a name of up to 200 characters and an address of up to 2,048 characters.')); return; }
    setError('');
    onSave({ id: entry?.id ?? crypto.randomUUID(), kind, name: label, address: where, username: user, password: secret, ...extra });
  }
  const suggested = suggestVaultProfile(provider, account.trim());
  return (
    <form method="dialog" autoComplete="off" className="personal-vault-form" onSubmit={submit}>
      <fieldset disabled={busy}>
        <legend>{entry ? t('Edit login') : t('Add login')}</legend>
        <label>{t('Type')}<select value={kind} onChange={event => { setKind(event.target.value as Kind); setError(''); }}>
          {KINDS.map(value => <option key={value} value={value}>{kindLabel(value)}</option>)}
        </select></label>
        {kind === 'website' || kind === 'federated'
          ? <label>{t('Website domain')}<input key="origin" ref={origin} defaultValue={entry?.kind === 'website' || entry?.kind === 'federated' ? entry.origin : ''} placeholder="example.com" autoCapitalize="none" spellCheck={false} required maxLength={2048} /></label>
          : <>
            <label>{t('Name')}<input key="name" ref={name} defaultValue={entry && entry.kind !== 'website' && entry.kind !== 'federated' ? entry.name : ''} spellCheck={false} required maxLength={200} /></label>
            <label>{t('Server or address (optional)')}<input key="address" ref={address} defaultValue={entry && entry.kind !== 'website' && entry.kind !== 'federated' ? entry.address : ''} autoCapitalize="none" spellCheck={false} maxLength={2048} /></label>
          </>}
        {kind === 'federated' ? <>
          <label>{t('Sign in with')}<select value={provider} onChange={event => setProvider(event.target.value as VaultProvider)}>
            {VAULT_PROVIDERS.map(value => <option key={value} value={value}>{providerLabel(value)}</option>)}
          </select></label>
          <label>{t('Account')}<input value={account} onChange={event => setAccount(event.target.value)} placeholder="name@gmail.com" autoCapitalize="none" spellCheck={false} required maxLength={320} /></label>
          <label>{t('Browser profile')}<input value={profileName ?? suggested} onChange={event => setProfileName(event.target.value)} autoCapitalize="none" spellCheck={false} required maxLength={63} /></label>
          <p>{t('Each Runtime Host keeps this profile’s signed-in session. Sites that use the same account can share one profile, so you sign in to the provider once per host. Open the sign-in window after saving.')}</p>
          <label>{t('Provider account login (optional)')}<select ref={providerLogin} defaultValue={federated?.providerLogin ?? ''}>
            <option value="">{t('None — only you sign in again')}</option>
            {providerLogins.map(login => <option key={login.id} value={login.id}>{login.label}</option>)}
          </select></label>
          <p>{t('When the provider asks again, an agent with this login too can sign in with its password and one-time codes; otherwise it asks you.')}</p>
        </> : <>
        <label>{t('Username')}<input ref={username} defaultValue={passwordEntry?.username} autoCapitalize="none" spellCheck={false} maxLength={1024} /></label>
        <label>{t('Password')}<input ref={password} type={revealed ? 'text' : 'password'} onInput={() => setCopied(false)} spellCheck={false} autoCapitalize="none" required maxLength={4096} /></label>
        <div className="personal-vault-actions">
          <Button type="button" variant="secondary" aria-pressed={revealed} onClick={() => setRevealed(!revealed)}>{revealed ? t('Hide password') : t('Show password')}</Button>
          <Button type="button" variant="secondary" onClick={() => { if (password.current) password.current.value = generateVaultPassword(); setCopied(false); }}>{t('Generate password')}</Button>
          <Button type="button" variant="secondary" onClick={() => void copyPassword()}>{t('Copy password to clipboard')}</Button>
        </div>
        {copied && <span role="status">{t('Password copied to the system clipboard.')}</span>}
        <div className="personal-vault-choice">
          <label className="personal-vault-host"><input type="checkbox" checked={ask} onChange={event => setAsk(event.target.checked)} aria-describedby="vault-login-ask-hint" />{t('Ask me before each use')}</label>
          <p id="vault-login-ask-hint" className="personal-vault-hint">{t('For payment and finance accounts such as PayPal, a bank or a broker. An agent states what it wants to pay and receives the password only after you approve that request.')}</p>
        </div>
        {ask ? passwordEntry?.profile && <p role="note">{t('Saving takes the browser profile off this login, because a signed-in session kept on a host could be used without asking. A session already saved on a host stays until you sign out of the site there or delete that profile.')}</p> : <>
          <label>{t('Browser profile (optional)')}<input key={'profile-' + kind} ref={profileField} defaultValue={passwordEntry?.profile ?? ''} autoCapitalize="none" spellCheck={false} maxLength={63} /></label>
          <p>{t('Keeps this site’s signed-in session on each Runtime Host between runs. Logins with the same profile share it.')}</p>
        </>}
        <fieldset className="personal-vault-otp">
          <legend>{t('One-time codes (TOTP)')}</legend>
          {kept && !typed && <p>{t('One-time codes are set for this login.')}</p>}
          <label>{kept ? t('Replace setup key (optional)') : t('Setup key or otpauth:// link (optional)')}
            <input ref={totpField} type="password" autoComplete="off" spellCheck={false} autoCapitalize="none" maxLength={2048}
              onInput={event => { setQrNotice(null); readTotp(event.currentTarget.value); }}
              onPaste={event => {
                const image = [...event.clipboardData.items].find(item => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile();
                if (!image) return;
                event.preventDefault();
                void readQrImage(image);
              }} /></label>
          <div className="personal-vault-actions">
            <Button type="button" variant="secondary" onClick={() => { setQrNotice(null); setQrChoices(null); setScanning(true); }}>{t('Scan QR code')}</Button>
            <Button type="button" variant="secondary" onClick={() => qrImage.current?.click()}>{t('Read QR image')}</Button>
            <input ref={qrImage} type="file" accept="image/*" hidden aria-label={t('Read QR image')}
              onChange={event => { void readQrImage(event.target.files?.[0]); event.target.value = ''; }} />
          </div>
          {qrChoices && <div className="personal-vault-otp-choices" role="group" aria-label={t('Accounts in this QR code')}>
            <p>{t('This QR code holds {count} accounts. Choose the one for this login.', { count: qrChoices.length })}</p>
            {qrChoices.map((account, index) => <label key={index} className="personal-vault-otp-choice">
              <input type="radio" name="otp-qr-account" checked={qrChoice === index} disabled={!account.totp} onChange={() => setQrChoice(index)} />
              <span>{otpAccountLabel(account)}{account.problem && <small> — {account.problem === 'hotp' ? t('counter-based (HOTP), not supported') : t('settings not supported')}</small>}</span>
            </label>)}
            <div className="personal-vault-actions">
              <Button type="button" disabled={!qrChoices[qrChoice]?.totp} onClick={() => applyQrAccount(qrChoices[qrChoice])}>{t('Use this account')}</Button>
              <Button type="button" variant="secondary" onClick={() => setQrChoices(null)}>{t('Cancel')}</Button>
            </div>
          </div>}
          {qrNotice && <p role={qrNotice.problem ? 'alert' : 'status'}>{qrNotice.text}</p>}
          {scanning && <CameraCapture mode="scan" title={t('Scan QR code')}
            hint={t('Point the camera at the QR code the site shows for an authenticator app, or at a Google Authenticator export code. It is read on this device and not uploaded.')}
            onClose={() => setScanning(false)}
            onScan={text => { const problem = takeQrText(text); if (problem === null) setScanning(false); return problem; }} />}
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
        </>}
        {error && <p role="alert">{error}</p>}
        <div className="personal-vault-actions">
          <Button type="submit">{t('Save')}</Button>
          <Button type="button" variant="secondary" onClick={onCancel}>{t('Cancel')}</Button>
        </div>
      </fieldset>
    </form>
  );
}
