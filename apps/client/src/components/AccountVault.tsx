import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { getActiveAccountId } from '../api';
import { useAuth } from '../contexts/AuthContext';
import { t } from '../i18n/core';
import { getApiBase, SERVER_URL_CHANGED_EVENT, SERVER_URL_KEY } from '../serverConfig';
import { Button } from './common/Button';
import { kindLabel, LoginForm } from './VaultLoginForm';
import { VaultActivity, type VaultActivityEntry } from './VaultActivity';
import type { VaultAccountEntry, VaultEntry, VaultScope, VaultTotp, VaultWebsiteEntry } from './personalVaultLogin';
import { hasLegacyVault, legacyVaultBackup, readLegacyLogins } from './legacyVaultImport';
import { triggerBlobDownload } from './chat/utils/attachments';

type SavedLogin = (Omit<VaultWebsiteEntry, 'password' | 'totp'> | Omit<VaultAccountEntry, 'password' | 'totp'>) & { revision: string; hostIds: string[]; otp?: boolean };
interface VaultView { logins: SavedLogin[]; hosts: { id: string; name: string }[] }
type Editor = { mode: 'new'; id: string } | { mode: 'edit'; entry: VaultEntry; revision: string };
class VaultResponseError extends Error {
  constructor(readonly status: number) { super(); }
}

// Names follow the host list's order. Grants to hosts that are no longer active
// stay on the server but are shown once as unavailable.
function grantedHostNames(row: SavedLogin, hosts: VaultView['hosts']) {
  const names = hosts.filter(h => row.hostIds.includes(h.id)).map(h => h.name);
  if (names.length < row.hostIds.length) names.push(t('Unavailable host'));
  return names.join(', ');
}

export default function AccountVault({ userId, accountId }: VaultScope) {
  const { token } = useAuth();
  const base = getApiBase();
  const [view, setView] = useState<VaultView | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [remove, setRemove] = useState<string | null>(null);
  const [access, setAccess] = useState<SavedLogin | null>(null);
  // undefined: closed; '': every login; an ID: that login.
  const [activity, setActivity] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [changed, setChanged] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  const running = useRef(false);
  const phrase = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const hasLocal = (() => { try { return hasLegacyVault({ userId, accountId }); } catch { return false; } })();

  const request = useCallback(async <T,>(path: string, body?: object): Promise<T> => {
    const signal = lifetime.current?.signal;
    const current = () => signal && !signal.aborted && token && token === localStorage.getItem('auth_token')
      && accountId === getActiveAccountId() && base === getApiBase();
    if (!current()) throw new VaultResponseError(403);
    const url = new URL(base + '/site-access/vault' + path, location.origin);
    if (!window.isSecureContext || (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new VaultResponseError(0);
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token, 'X-Account-Id': accountId, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal,
    });
    if (!response.ok) throw new VaultResponseError(response.status);
    const result: T = await response.json();
    if (!current()) throw new VaultResponseError(403);
    return result;
  }, [token, accountId, base]);

  const refresh = useCallback(async () => {
    const next = await request<Omit<VaultView, 'logins'> & { logins: (SavedLogin & { hostId?: string | null })[] }>('');
    // A server from before multi-host grants reports a single `hostId`.
    setView({ ...next, logins: next.logins.map(({ hostId, ...row }) => ({ ...row, hostIds: row.hostIds ?? (hostId ? [hostId] : []) })) });
  }, [request]);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    running.current = false;
    setChanged(false); setBusy(false); setView(null); setEditor(null); setAccess(null); setRemove(null); setActivity(undefined);
    setProblem(''); setNotice('');
    const clearSecret = () => { setEditor(null); if (phrase.current) phrase.current.value = ''; };
    const invalidate = () => { controller.abort(); clearSecret(); setChanged(true); setView(null); };
    const storage = (event: StorageEvent) => {
      if (event.key === null || ['auth_token', SERVER_URL_KEY].includes(event.key)) invalidate();
    };
    const hidden = () => { if (document.hidden) clearSecret(); };
    window.addEventListener('storage', storage);
    window.addEventListener(SERVER_URL_CHANGED_EVENT, invalidate);
    window.addEventListener('pagehide', clearSecret);
    document.addEventListener('visibilitychange', hidden);
    void refresh().catch(() => { if (!controller.signal.aborted) setProblem(t('Could not load the AWB vault.')); });
    return () => {
      controller.abort();
      window.removeEventListener('storage', storage);
      window.removeEventListener(SERVER_URL_CHANGED_EVENT, invalidate);
      window.removeEventListener('pagehide', clearSecret);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [refresh]);

  async function act(operation: () => Promise<void>) {
    const signal = lifetime.current?.signal;
    if (running.current || !signal || signal.aborted) return;
    running.current = true; setBusy(true); setProblem(''); setNotice('');
    try { await operation(); }
    catch (error) {
      if (signal.aborted) return;
      if (error instanceof VaultResponseError && [404, 409].includes(error.status)) {
        setEditor(null); setRemove(null); setAccess(null);
        setProblem(t('This login changed. Review the latest version and try again.'));
        await refresh().catch(() => setView(null));
      } else if (error instanceof VaultResponseError && error.status === 400 && access) {
        setProblem(t('This login cannot be passed to an agent process.'));
      } else setProblem(t('Could not complete the vault request. Check the connection and try again.'));
    } finally { if (!signal.aborted) { running.current = false; setBusy(false); } }
  }
  async function edit(row: SavedLogin) {
    const { password, totp } = await request<{ password: string; totp?: VaultTotp }>('/logins/' + row.id + '/reveal', { revision: row.revision });
    const { hostIds, revision, otp, ...fields } = row;
    if (!document.hidden) setEditor({ mode: 'edit', entry: { ...fields, password, ...(totp ? { totp } : {}) } as VaultEntry, revision });
  }
  const loadActivity = useCallback((loginId?: string) =>
    request<{ entries: VaultActivityEntry[] }>('/logs' + (loginId ? '?login=' + encodeURIComponent(loginId) : '')), [request]);
  const labels = new Map((view?.logins ?? []).map(row => [row.id, row.kind === 'website' ? row.origin : row.name] as [string, string]));
  async function save(entry: VaultEntry) {
    if (editor?.mode === 'edit') await request('/logins/' + editor.entry.id + '/edit', { entry, revision: editor.revision });
    else if (editor?.mode === 'new') await request('/logins', { entries: [{ ...entry, id: editor.id }] });
    setEditor(null); await refresh();
  }
  function downloadLegacyBackup() {
    try {
      const snapshot = legacyVaultBackup({ userId, accountId });
      triggerBlobDownload(new Blob([snapshot], { type: 'application/json' }), 'awb-encrypted-vault.json');
    } catch { setProblem(t('Could not read the original encrypted backup.')); }
  }
  async function importLogins(event: React.FormEvent) {
    event.preventDefault();
    const selected = file.current?.files?.[0];
    if (!phrase.current || (!selected && !hasLocal)) return;
    if (selected && selected.size > 720000) { setProblem(t('Choose an AWB encrypted backup of 720 kB or less.')); return; }
    const passphrase = phrase.current.value;
    phrase.current.value = '';
    await act(async () => {
      let entries: readonly VaultEntry[];
      try { entries = await readLegacyLogins({ userId, accountId }, passphrase, selected ? await selected.text() : undefined); }
      catch { setProblem(t('The passphrase, vault or backup could not be verified for this account.')); return; }
      const result = entries.length ? await request<{ added: number; skipped: number }>('/logins', { entries }) : { added: 0, skipped: 0 };
      if (file.current) file.current.value = '';
      await refresh();
      setNotice(t('Imported {added} logins. Already saved: {skipped}.', result));
    });
  }
  const active = !!editor || !!access || !!remove || busy;
  return <section className="personal-vault-card" aria-labelledby="account-vault-heading">
    <div className="personal-vault-bar">
      <h2 id="account-vault-heading">{t('AWB account vault')}</h2>
      {view && !editor && <div className="personal-vault-actions">
        <Button type="button" variant="secondary" disabled={active} onClick={() => void act(refresh)}>{t('Refresh')}</Button>
        <Button type="button" variant="secondary" aria-pressed={activity === ''} onClick={() => setActivity(activity === '' ? undefined : '')}>{t('Login activity')}</Button>
        <Button type="button" disabled={active} onClick={() => { setEditor({ mode: 'new', id: crypto.randomUUID() }); setNotice(''); }}>{t('Add login')}</Button>
      </div>}
    </div>
    {changed ? <p role="alert">{t('Your AWB account or server changed. Reload this page to open its vault.')}</p> : <>
      <p>{t('AWB encrypts your saved logins on the server. You can open them from any device signed in to this personal account.')}</p>
      {view && <>
        {activity === '' && <VaultActivity load={loadActivity} labels={labels} onClose={() => setActivity(undefined)} />}
        {!view.logins.length && !editor && <p>{t('Choose Add login to save a website, VPN, application or company directory account and its password.')}</p>}
        {view.logins.length > 0 && <ul className="personal-vault-list">{view.logins.map(row => <li key={row.id}>
          <div className="personal-vault-bar">
            <div><strong>{row.kind === 'website' ? row.origin : row.name}</strong>
              {row.kind !== 'website' && <div>{kindLabel(row.kind)}{row.address && ' · ' + row.address}</div>}
              {row.username && <div>{row.username}</div>}
              {row.otp && <div>{t('One-time codes set')}</div>}
              <div>{row.hostIds.length ? t('Agent access on {hosts}', { hosts: grantedHostNames(row, view.hosts) }) : t('Owner only')}</div>
            </div>
            <div className="personal-vault-actions">
              <Button type="button" variant="secondary" disabled={active} onClick={() => void act(() => edit(row))}>{t('Edit')}</Button>
              <Button type="button" variant="secondary" disabled={active} onClick={() => setAccess(row)}>{t('Agent access')}</Button>
              <Button type="button" variant="secondary" aria-pressed={activity === row.id} onClick={() => setActivity(activity === row.id ? undefined : row.id)}>{t('Login activity')}</Button>
              <Button type="button" variant="secondary" disabled={active} onClick={() => setRemove(row.id)}>{t('Remove')}</Button>
            </div>
          </div>
          {activity === row.id && <VaultActivity load={loadActivity} loginId={row.id} labels={labels} onClose={() => setActivity(undefined)} />}
          {remove === row.id && <div className="personal-vault-actions">
            <span>{t('Remove this saved login?')}</span>
            <Button type="button" variant="danger" disabled={busy} onClick={() => void act(async () => {
              await request('/logins/' + row.id + '/remove', { revision: row.revision }); setRemove(null); await refresh();
            })}>{t('Delete')}</Button>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => setRemove(null)}>{t('Cancel')}</Button>
          </div>}
          {access?.id === row.id && <form method="dialog" className="personal-vault-form" onSubmit={event => {
            event.preventDefault();
            const hostIds = new FormData(event.currentTarget).getAll('host').map(String);
            void act(async () => {
              await request('/logins/' + row.id + '/host', { revision: access.revision, hostIds });
              setAccess(null); await refresh();
            });
          }}>
            <fieldset disabled={busy}>
              <fieldset className="personal-vault-hosts">
                <legend>{t('Allow agents on these Runtime Hosts')}</legend>
                {view.hosts.map(h => <label key={h.id} className="personal-vault-host">
                  <input type="checkbox" name="host" value={h.id} defaultChecked={row.hostIds.includes(h.id)} />{h.name}
                </label>)}
                {!view.hosts.length && <p>{t('This personal account has no active Runtime Host.')}</p>}
              </fieldset>
              <p>{t('With no host selected, only the owner can use this login.')}</p>
              <p>{t('Agents on the selected hosts request this login each time a login program needs it, including running sessions. Each login, one-time code and refused request is recorded in Login activity.')}</p>
              <div className="personal-vault-actions"><Button type="submit">{t('Save')}</Button>
                <Button type="button" variant="secondary" onClick={() => setAccess(null)}>{t('Cancel')}</Button></div>
            </fieldset>
          </form>}
        </li>)}</ul>}
        {editor && <>
          {editor.mode === 'edit' && !!view.logins.find(r => r.id === editor.entry.id)?.hostIds.length && <p>{t('Editing this login resets its agent access.')}</p>}
          <LoginForm key={editor.mode === 'edit' ? editor.entry.id : editor.id} entry={editor.mode === 'edit' ? editor.entry : undefined} busy={busy} onSave={entry => void act(() => save(entry))} onCancel={() => setEditor(null)} />
        </>}
      </>}
      {(view || hasLocal) && <details className="personal-vault-import">
        <summary>{t('Import from a browser vault or encrypted backup')}</summary>
        <p>{t('Keep the original browser data or encrypted backup until you verify the imported logins in AWB. Imported logins start with owner-only access.')}</p>
        {hasLocal && <Button type="button" variant="secondary" disabled={active} onClick={downloadLegacyBackup}>{t('Download encrypted backup')}</Button>}
        {view && <form method="dialog" autoComplete="off" className="personal-vault-form" onSubmit={event => void importLogins(event)}>
          <fieldset disabled={active}>
            <p>{hasLocal ? t('Enter the passphrase for this browser vault, or select an encrypted backup.') : t('Choose an encrypted backup from this AWB account and enter its original passphrase.')}</p>
            <label>{t('AWB encrypted backup')}<input ref={file} type="file" accept=".json,application/json" required={!hasLocal} /></label>
            <label>{t('Vault passphrase')}<input ref={phrase} type="password" maxLength={1024} required autoComplete="off" /></label>
            <Button type="submit">{t('Import logins into AWB')}</Button>
          </fieldset>
        </form>}
      </details>}
      {problem && <p role="alert">{problem} {!view && <Button type="button" variant="secondary" disabled={busy} onClick={() => void act(refresh)}>{t('Refresh')}</Button>}</p>}
      {notice && <p role="status">{notice}</p>}
    </>}
  </section>;
}
