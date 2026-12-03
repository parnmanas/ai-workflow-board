import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, getActiveAccountId } from '../api';
import { useAuth } from '../contexts/AuthContext';
import { t } from '../i18n/core';
import { SERVER_URL_CHANGED_EVENT, SERVER_URL_KEY } from '../serverConfig';
import { Button } from './common/Button';
import { triggerBlobDownload } from './chat/utils/attachments';
import SiteAccessSettings from './SiteAccessSettings';
import VaultLogins from './VaultLogins';
import {
  createVault, exportVaultBackup, hasVault, lockVault, MIN_VAULT_PASSPHRASE_LENGTH, restoreVaultBackup, unlockVault, VaultError,
  vaultStorageKey, type VaultSession,
} from './personalVault.crypto';

const idleMs = 5 * 60 * 1000;
const newPassphrasePattern = String.raw`[\s\S]{${MIN_VAULT_PASSPHRASE_LENGTH},}`;
type Mode = 'create' | 'unlock' | 'restore';

function issueMessage(error: unknown): string {
  const code = error instanceof VaultError ? error.code : '';
  switch (code) {
    case 'unsupported': return t('This browser needs HTTPS, Web Crypto and Web Locks to open a vault.');
    case 'unlock': case 'corrupt': return t('The passphrase, vault or backup could not be verified for this account.');
    case 'exists': case 'missing': case 'conflict': case 'locked': return t('The vault changed. Check its current state and unlock it again.');
    case 'invalid': return t('Check the vault input and try again.');
    default: return t('The vault could not be read or saved. Check browser storage and available space.');
  }
}

export default function PersonalVaultPanel({ userId, accountId, agentAccess }: { userId: string; accountId: string; agentAccess: boolean }) {
  const { token } = useAuth();
  const scope = useMemo(() => ({ userId, accountId }), [userId, accountId]);
  const [present, setPresent] = useState<boolean | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [session, setSession] = useState<VaultSession | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [changedAccount, setChangedAccount] = useState(false);
  const [, setRevision] = useState(0);
  const passphrase = useRef<HTMLInputElement>(null);
  const repeated = useRef<HTMLInputElement>(null);
  const backup = useRef<HTMLInputElement>(null);
  const active = useRef<VaultSession | null>(null);
  const epoch = useRef(0);
  const mounted = useRef(false);
  const opening = useRef(false);

  const clearPassphrase = useCallback(() => {
    if (passphrase.current) passphrase.current.value = '';
    if (repeated.current) repeated.current.value = '';
  }, []);
  const discard = useCallback(() => {
    epoch.current += 1;
    if (active.current) lockVault(active.current);
    active.current = null;
    opening.current = false;
    clearPassphrase();
  }, [clearPassphrase]);
  const refresh = useCallback(() => {
    try { setPresent(hasVault(scope)); }
    catch (error) { setPresent(null); setMessage(issueMessage(error)); }
  }, [scope]);
  const lock = useCallback(() => {
    discard();
    setSession(null);
    setMode(null);
    setBusy(false);
    setMessage('');
    refresh();
  }, [discard, refresh]);

  function lockEveryTab() {
    lock();
    try {
      const notice = 'awb.lock.' + vaultStorageKey(scope);
      localStorage.setItem(notice, crypto.randomUUID());
      localStorage.removeItem(notice);
    } catch {
      setMessage(t('Vault locked here. Lock any other open vault tabs manually.'));
    }
  }

  useLayoutEffect(() => {
    mounted.current = true;
    lock();
    const key = vaultStorageKey(scope);
    const loseFocus = () => {
      if (active.current || opening.current) lock();
      else clearPassphrase();
    };
    const hidden = () => { if (document.hidden) loseFocus(); };
    const accountChanged = () => { lock(); setChangedAccount(true); };
    const changed = (event: StorageEvent) => {
      if (event.key === null || ['auth_token', 'currentAccountId', SERVER_URL_KEY].includes(event.key)) accountChanged();
      else if (event.key === key || (event.key === 'awb.lock.' + key && event.newValue !== null)) lock();
    };
    window.addEventListener('blur', loseFocus);
    window.addEventListener('pagehide', loseFocus);
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('storage', changed);
    window.addEventListener(SERVER_URL_CHANGED_EVENT, accountChanged);
    return () => {
      mounted.current = false;
      discard();
      window.removeEventListener('blur', loseFocus);
      window.removeEventListener('pagehide', loseFocus);
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('storage', changed);
      window.removeEventListener(SERVER_URL_CHANGED_EVENT, accountChanged);
    };
  }, [scope, token, lock, discard, clearPassphrase]);

  useEffect(() => {
    if (!session) return;
    let deadline = Date.now() + idleMs;
    let timer = window.setTimeout(lock, idleMs);
    function activity(event: Event) {
      if (!event.isTrusted) return;
      if (Date.now() >= deadline) {
        event.preventDefault();
        event.stopImmediatePropagation();
        lock();
        return;
      }
      deadline = Date.now() + idleMs;
      window.clearTimeout(timer);
      timer = window.setTimeout(lock, idleMs);
    }
    window.addEventListener('pointerdown', activity, true);
    window.addEventListener('keydown', activity, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointerdown', activity, true);
      window.removeEventListener('keydown', activity, true);
    };
  }, [session, lock]);

  async function open(event: React.FormEvent<HTMLFormElement>, action: Mode) {
    event.preventDefault();
    if (opening.current || changedAccount || document.hidden) return;
    const phrase = passphrase.current?.value ?? '';
    if (action === 'create' && phrase !== repeated.current?.value) {
      setMessage(t('The two passphrases must match.'));
      return;
    }
    const file = backup.current?.files?.[0];
    if (action === 'restore' && (!file || file.size > 720_000)) {
      setMessage(t('Choose an AWB encrypted backup of 720 kB or less.'));
      return;
    }
    const attempt = ++epoch.current;
    opening.current = true;
    setBusy(true);
    setMessage('');
    clearPassphrase();
    try {
      const key = vaultStorageKey(scope);
      const current = () => attempt === epoch.current && mounted.current && !document.hidden
        && !!token && localStorage.getItem('auth_token') === token && getActiveAccountId() === accountId
        && vaultStorageKey(scope) === key;
      const profile = current()
        ? await api.getMe({ cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000) }).catch(() => null)
        : null;
      if (!current() || profile?.id !== userId || profile.status !== 'active' || !Array.isArray(profile.accounts)
          || !profile.accounts.some((account: { id?: string; kind?: string; owner_user_id?: string } | null) =>
            account?.id === accountId && account.kind === 'personal' && account.owner_user_id === userId)) {
        if (attempt === epoch.current) setMessage(t('Connect to AWB and sign in as the personal account owner to open this vault.'));
        return;
      }
      let opened: VaultSession;
      if (action === 'restore' && file) {
        const encrypted = await file.text();
        if (!current()) return;
        opened = await restoreVaultBackup(scope, encrypted, phrase);
      } else if (action === 'create') opened = await createVault(scope, phrase);
      else opened = await unlockVault(scope, phrase);
      if (!current()) {
        lockVault(opened);
        if (mounted.current) refresh();
        return;
      }
      active.current = opened;
      setSession(opened);
      setPresent(true);
      setMode(null);
    } catch (error) {
      if (attempt === epoch.current) { setMessage(issueMessage(error)); refresh(); }
    } finally {
      if (attempt === epoch.current) { opening.current = false; setBusy(false); }
    }
  }

  function downloadBackup() {
    try {
      const blob = new Blob([exportVaultBackup(scope)], { type: 'application/json' });
      triggerBlobDownload(blob, 'awb-encrypted-vault.json');
    } catch (error) { setMessage(issueMessage(error)); }
  }

  const formMode = present ? 'unlock' : mode;
  return (
    <section className="personal-vault-card" aria-labelledby="local-vault-heading">
      <div className="personal-vault-bar">
        <h2 id="local-vault-heading">{t('On-device vault')}</h2>
        {session && <Button type="button" variant="secondary" onClick={lockEveryTab}>{t('Lock vault')}</Button>}
      </div>
      {changedAccount ? <p role="alert">{t('Your AWB account or server changed. Reload this page to open its vault.')}</p> : session ? <>
        <p>{t('The vault locks when you leave this page or window, or after five minutes of inactivity.')}</p>
        {agentAccess ? <SiteAccessSettings scope={scope} session={session} /> : <>
          <VaultLogins session={session} onSaved={() => { if (active.current === session) setRevision(value => value + 1); }}
            onError={error => { if (active.current === session) { lock(); setMessage(issueMessage(error)); } }} />
          <div className="personal-vault-actions" style={{ marginTop: 16 }}>
            <Button type="button" variant="secondary" onClick={downloadBackup}>{t('Download encrypted backup')}</Button>
          </div>
        </>}
      </> : agentAccess && present === false ? <p><Link to="/settings/agent-site-access?view=logins">{t('Set up local vault')}</Link></p> : present !== null && <>
        <p>{t('Logins are encrypted in this browser for your AWB account. Keep an encrypted backup before clearing browser data or changing devices.')}</p>
        {!present && formMode !== 'restore' && <p id="vault-passphrase-help">{t('Use a unique vault passphrase of at least {0} characters. If you forget it, AWB cannot recover your logins, even from a backup.', { 0: MIN_VAULT_PASSPHRASE_LENGTH })}</p>}
        {!formMode ? <div className="personal-vault-actions">
          <Button type="button" onClick={() => { setMessage(''); setMode('create'); }}>{t('Set up local vault')}</Button>
          <Button type="button" variant="secondary" onClick={() => { setMessage(''); setMode('restore'); }}>{t('Restore encrypted backup')}</Button>
        </div> : <form key={formMode} method="dialog" autoComplete="off" className="personal-vault-form" onSubmit={event => void open(event, formMode)}>
          <fieldset disabled={busy}>
            {formMode === 'restore' && <>
              <p>{t('Restore a backup saved with this AWB server and account. Enter the original vault passphrase.')}</p>
              <label>{t('AWB encrypted backup')}<input ref={backup} type="file" accept=".json,application/json" required /></label>
            </>}
            <label>{t('Vault passphrase')}<input ref={passphrase} type="password" autoComplete="off" required minLength={MIN_VAULT_PASSPHRASE_LENGTH} maxLength={1024}
              pattern={formMode === 'create' ? newPassphrasePattern : undefined} aria-describedby={formMode === 'create' ? 'vault-passphrase-help' : undefined} /></label>
            {formMode === 'create' && <label>{t('Confirm vault passphrase')}<input ref={repeated} type="password" autoComplete="off" required minLength={MIN_VAULT_PASSPHRASE_LENGTH}
              maxLength={1024} pattern={newPassphrasePattern} aria-describedby="vault-passphrase-help" /></label>}
            <div className="personal-vault-actions">
              <Button type="submit">{formMode === 'unlock' ? t('Unlock vault') : formMode === 'restore' ? t('Restore encrypted backup') : t('Activate vault')}</Button>
              {formMode !== 'unlock' && <Button type="button" variant="secondary" onClick={() => { clearPassphrase(); setMode(null); setMessage(''); }}>{t('Cancel')}</Button>}
            </div>
          </fieldset>
        </form>}
      </>}
      {message && <p role="alert">{message}</p>}
    </section>
  );
}
