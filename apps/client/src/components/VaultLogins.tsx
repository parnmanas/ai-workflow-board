import React, { useLayoutEffect, useRef, useState } from 'react';
import { t } from '../i18n/core';
import { Button } from './common/Button';
import { generateVaultPassword, normalizeVaultOrigin, saveVault, VaultError, type VaultEntry, type VaultSession } from './personalVault.crypto';

interface Props {
  session: VaultSession;
  onSaved: () => void;
  onError: (error: unknown) => void;
}

function LoginForm({ entry, busy, onSave, onCancel }: {
  entry?: VaultEntry;
  busy: boolean;
  onSave: (entry: VaultEntry) => void;
  onCancel: () => void;
}) {
  const origin = useRef<HTMLInputElement>(null);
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
    if (!origin.current || !username.current || !password.current) return;
    let site: string;
    try { site = normalizeVaultOrigin(origin.current.value); }
    catch { setError(t('Enter a domain or HTTPS origin without a path, query or fragment.')); return; }
    setError('');
    const user = username.current.value;
    const secret = password.current.value;
    const sameLogin = entry && entry.origin === site && entry.username === user && entry.password === secret;
    onSave({ id: sameLogin ? entry.id : crypto.randomUUID(), origin: site, username: user, password: secret });
  }
  return (
    <form method="dialog" autoComplete="off" className="personal-vault-form" onSubmit={submit}>
      <fieldset disabled={busy}>
        <legend>{entry ? t('Edit login') : t('Add login')}</legend>
        {entry && <p>{t('Changing this login requires granting agent access again.')}</p>}
        <label>{t('Website domain')}<input ref={origin} defaultValue={entry?.origin} placeholder="example.com" autoCapitalize="none" spellCheck={false} required maxLength={2048} /></label>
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
      <p>{t('Logins are personal by default. Manage agent access separately for each site and action.')}</p>
      {session.entries.length > 0 && <p>{t('Open the saved site address in your browser. To copy its password, choose Edit, then Copy password to clipboard.')}</p>}
      {session.entries.length > 0 && <ul className="personal-vault-list">
        {session.entries.map(entry => <li key={entry.id}>
          <div className="personal-vault-bar">
            <div><strong>{entry.origin}</strong>{entry.username && <div>{entry.username}</div>}</div>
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
