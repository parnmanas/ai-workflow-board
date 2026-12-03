import React, { useLayoutEffect, useRef, useState } from 'react';
import { t } from '../i18n/core';
import { Button } from './common/Button';
import {
  generateVaultPassword, normalizeVaultAccountText, normalizeVaultOrigin, saveVault, VAULT_ACCOUNT_KINDS, VaultError,
  type VaultEntry, type VaultSession,
} from './personalVault.crypto';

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

interface Props {
  session: VaultSession;
  onSaved: () => void;
  onError: (error: unknown) => void;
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
    // A change to where or as whom the login is used gets a new identifier,
    // so nothing bound to the previous login carries over.
    const sameSecret = entry?.kind === kind && entry.username === user && entry.password === secret;
    if (kind === 'website') {
      let site: string;
      try { site = normalizeVaultOrigin(origin.current?.value ?? ''); }
      catch { setError(t('Enter a domain or HTTPS origin without a path, query or fragment.')); return; }
      setError('');
      const same = sameSecret && entry.kind === 'website' && entry.origin === site;
      onSave({ id: same ? entry.id : crypto.randomUUID(), kind, origin: site, username: user, password: secret });
      return;
    }
    let label: string;
    let where: string;
    try {
      label = normalizeVaultAccountText(name.current?.value ?? '', 200, true);
      where = normalizeVaultAccountText(address.current?.value ?? '', 2048, false);
    } catch { setError(t('Enter a name of up to 200 characters and an address of up to 2,048 characters.')); return; }
    setError('');
    const same = sameSecret && entry.kind !== 'website' && entry.address === where;
    onSave({ id: same ? entry.id : crypto.randomUUID(), kind, name: label, address: where, username: user, password: secret });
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
        {error && <p role="alert">{error}</p>}
        <div className="personal-vault-actions">
          <Button type="submit">{t('Save')}</Button>
          <Button type="button" variant="secondary" onClick={onCancel}>{t('Cancel')}</Button>
        </div>
      </fieldset>
    </form>
  );
}

export default function VaultLogins({ session, onSaved, onError }: Props) {
  const [editor, setEditor] = useState<string | null>(null);
  const [remove, setRemove] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [notice, setNotice] = useState('');
  const editing = session.entries.find(entry => entry.id === editor);

  async function save(entries: readonly VaultEntry[]) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setNotice('');
    try {
      await saveVault(session, entries);
      setEditor(null);
      setRemove(null);
      onSaved();
    } catch (error) {
      if (error instanceof VaultError && error.code === 'invalid') setNotice(t('This login exceeds the vault size limit.'));
      else onError(error);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="vault-logins">
      <div className="personal-vault-bar">
        <h3 id="vault-logins">{t('Saved logins')}</h3>
        {!editor && <Button type="button" variant="secondary" disabled={busy} onClick={() => { setEditor('new'); setRemove(null); setNotice(''); }}>{t('Add login')}</Button>}
      </div>
      {!editor && session.entries.length === 0 && <p>{t('Choose Add login to save a website, VPN, application or company directory account and its password.')}</p>}
      {session.entries.length > 0 && <p>{t('To copy a password, choose Edit, then Copy password to clipboard. Paste it where you sign in: the saved site, the VPN client, the application or the company sign-in page.')}</p>}
      {session.entries.length > 0 && <ul className="personal-vault-list">
        {session.entries.map(entry => <li key={entry.id}>
          <div className="personal-vault-bar">
            <div>
              <strong>{entry.kind === 'website' ? entry.origin : entry.name}</strong>
              {entry.kind !== 'website' && <div>{kindLabel(entry.kind)}{entry.address && ' · ' + entry.address}</div>}
              {entry.username && <div>{entry.username}</div>}
            </div>
            <div className="personal-vault-actions">
              <Button type="button" variant="secondary" disabled={busy || editor !== null} onClick={() => { setEditor(entry.id); setRemove(null); setNotice(''); }}>{t('Edit')}</Button>
              <Button type="button" variant="secondary" disabled={busy || editor !== null} onClick={() => { setRemove(entry.id); setNotice(''); }}>{t('Remove')}</Button>
            </div>
          </div>
          {remove === entry.id && <div className="personal-vault-actions">
            <span>{t('Remove this saved login?')}</span>
            <Button type="button" variant="danger" disabled={busy} onClick={() => void save(session.entries.filter(row => row.id !== entry.id))}>{t('Delete')}</Button>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => setRemove(null)}>{t('Cancel')}</Button>
          </div>}
        </li>)}
      </ul>}
      {editor && <LoginForm key={editor} entry={editing} busy={busy} onCancel={() => { setEditor(null); setNotice(''); }} onSave={next => {
        const entries = editing ? session.entries.map(row => row.id === editing.id ? next : row) : [...session.entries, next];
        void save(entries);
      }} />}
      {notice && <p role="alert">{notice}</p>}
    </section>
  );
}
