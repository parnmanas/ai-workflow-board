import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { getActiveAccountId } from '../api';
import { useAuth } from '../contexts/AuthContext';
import { useBoardStreamEvent } from '../contexts/BoardStreamContext';
import { unwrapStreamEvent } from '../contexts/NotificationContext';
import { t } from '../i18n/core';
import { getApiBase, SERVER_URL_CHANGED_EVENT, SERVER_URL_KEY } from '../serverConfig';
import { Button } from './common/Button';
import { ComposerAddMenu } from './common/ComposerAddMenu';
import { kindLabel, LoginForm, providerLabel } from './VaultLoginForm';
import { hostPasswordLabel, sudoCheckText, VaultHostPasswords, type HostPasswordEditor, type SavedHostPassword, type SudoCheck, type VaultHost, type VaultHostEntry } from './VaultHostPasswords';
import { VaultActivity, type VaultActivityEntry } from './VaultActivity';
import { VaultOtpProposals, type VaultOtpProposal } from './VaultOtpProposals';
import { paymentMethodLabel, VaultPaymentMethods, type PaymentMethodEditor, type SavedPaymentMethod } from './VaultPaymentMethods';
import { VaultPaymentHistory, VaultPaymentRequests, type PaymentAnswer, type VaultPayment } from './VaultPayments';
import {
  vaultLoginLabel, type VaultAccountEntry, type VaultEntry, type VaultFederatedEntry, type VaultPaymentMethodEntry, type VaultScope, type VaultTotp,
  type VaultWebsiteEntry,
} from './personalVaultLogin';
import { hasLegacyVault, legacyVaultBackup, readLegacyLogins } from './legacyVaultImport';
import { triggerBlobDownload } from './chat/utils/attachments';

type SavedLogin = (Omit<VaultWebsiteEntry, 'password' | 'totp'> | Omit<VaultAccountEntry, 'password' | 'totp'> | VaultFederatedEntry)
  & { revision: string; hostIds: string[]; otp?: boolean };
type SavedRow = SavedLogin | SavedHostPassword | SavedPaymentMethod;
interface VaultView { logins: SavedLogin[]; methods: SavedPaymentMethod[]; hostPasswords: SavedHostPassword[]; hosts: VaultHost[] }
type Editor = { mode: 'new'; id: string } | { mode: 'edit'; entry: VaultEntry; revision: string } | HostPasswordEditor | PaymentMethodEditor;
const isMethod = (row: SavedRow): row is SavedPaymentMethod => row.kind === 'card' || row.kind === 'bank';
/** The owner approves each use: a card, a bank account, or a login marked so. */
const asksEachTime = (row: SavedRow) => isMethod(row) || ((row.kind === 'website' || row.kind === 'vpn' || row.kind === 'app' || row.kind === 'directory') && row.ask === true);
// Where the outcome of an action shows when it is not the logins: in the section it belongs to.
const ABOUT_METHODS = 'methods', ABOUT_PAYMENTS = 'payments';
// A login program waiting for the owner to finish a sign-in on a Runtime Host.
interface Handoff {
  id: string; login_id: string; host: { id: string; name: string | null }; agent: string | null;
  session_id: string | null; cli: string | null; command: string | null; url: string | null; message: string | null;
  created_at: string; expires_at: string;
}
class VaultResponseError extends Error {
  constructor(readonly status: number) { super(); }
}

// Names follow the host list's order. Grants to hosts that are no longer active
// stay on the server but are shown once as unavailable.
function grantedHostNames(row: SavedRow, hosts: VaultHost[]) {
  const names = hosts.filter(h => row.hostIds.includes(h.id)).map(h => h.name);
  if (names.length < row.hostIds.length) names.push(t('Unavailable host'));
  return names.join(', ');
}

// A login's name in the list: the site's host (every saved site is HTTPS, so the scheme
// adds nothing), or the account's own name.
function loginTitle(row: SavedLogin) {
  if (row.kind !== 'website' && row.kind !== 'federated') return row.name;
  try { return new URL(row.origin).host; } catch { return row.origin; }
}

// The line under a login's name: its kind and address, or the provider it signs in with.
function loginDetail(row: SavedLogin): React.ReactNode {
  if (row.kind === 'federated') return t('Signs in with {provider}', { provider: providerLabel(row.provider) });
  if (row.kind === 'website' || !row.address) return kindLabel(row.kind);
  return <>{kindLabel(row.kind)} · {breakable(row.address)}</>;
}

// The first letter of the host or name stands in for an icon; no favicon is fetched for a saved login.
function loginInitial(row: SavedLogin) {
  const text = loginTitle(row).replace(/^www\./, '').replace(/^[^\p{L}\p{N}]+/u, '');
  return (Array.from(text)[0] ?? '?').toUpperCase();
}

// A host or e-mail address in a narrow column wraps after a dot or @ rather than mid-word.
// <wbr> adds no characters, so copied text stays the same.
function breakable(text: string) {
  const parts: React.ReactNode[] = [];
  let start = 0;
  for (let i = 0; i < text.length - 1; i += 1) {
    if (text[i] !== '.' && text[i] !== '@') continue;
    parts.push(text.slice(start, i + 1), <wbr key={i} />);
    start = i + 1;
  }
  parts.push(text.slice(start));
  return parts;
}

export default function AccountVault({ userId, accountId }: VaultScope) {
  const { token } = useAuth();
  const base = getApiBase();
  const [view, setView] = useState<VaultView | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [remove, setRemove] = useState<string | null>(null);
  const [access, setAccess] = useState<SavedRow | null>(null);
  // undefined: closed; '': every login; an ID: that login.
  const [activity, setActivity] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [handoffs, setHandoffs] = useState<Handoff[]>([]);
  // One-time code keys agents proposed, and how far the server's clock is ahead of this device's.
  const [proposals, setProposals] = useState<{ rows: VaultOtpProposal[]; skew: number }>({ rows: [], skew: 0 });
  const loadingProposals = useRef(false);
  // Payments agents asked for, open ones first, and the same clock difference.
  const [payments, setPayments] = useState<{ rows: VaultPayment[]; skew: number }>({ rows: [], skew: 0 });
  const loadingPayments = useRef(false);
  const [history, setHistory] = useState(false);
  // The login whose sign-in window the owner is about to open, and on which host.
  const [opening, setOpening] = useState<SavedLogin | null>(null);
  // The host password being tried on its host now.
  const [checking, setChecking] = useState<string | null>(null);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  // The host whose row shows the outcome, or the section (cards, payments); every other outcome shows below the logins.
  const [aboutHost, setAboutHost] = useState<string | null>(null);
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
    const next = await request<{ logins: (SavedRow & { hostId?: string | null })[]; hosts: VaultHost[] }>('');
    // A server from before multi-host grants reports a single `hostId`.
    const rows = next.logins.map(({ hostId, ...row }) => ({ ...row, hostIds: row.hostIds ?? (hostId ? [hostId] : []) }) as SavedRow);
    const hostPasswords = rows.filter((row): row is SavedHostPassword => row.kind === 'host');
    // Cards and accounts are listed by name, so the list reads the same after every change.
    setView({ hosts: next.hosts, hostPasswords, methods: rows.filter(isMethod).sort((a, b) => a.name.localeCompare(b.name)),
      logins: rows.filter((row): row is SavedLogin => row.kind !== 'host' && !isMethod(row)) });
    return hostPasswords;
  }, [request]);
  const loadHandoffs = useCallback(async () => {
    // A server without sign-in help answers 404; there is nothing to show then.
    const next = await request<{ handoffs: Handoff[] }>('/handoffs').catch(error => {
      if (error instanceof VaultResponseError && error.status === 404) return { handoffs: [] };
      throw error;
    });
    setHandoffs(Array.isArray(next?.handoffs) ? next.handoffs : []);
  }, [request]);
  useBoardStreamEvent('vault_handoff', () => { void loadHandoffs().catch(() => undefined); });
  const loadProposals = useCallback(async () => {
    if (loadingProposals.current) return;
    loadingProposals.current = true;
    try {
      // A server without proposals answers 404; there is nothing to show then.
      const next = await request<{ proposals: VaultOtpProposal[]; now?: string }>('/otp-proposals').catch(error => {
        if (error instanceof VaultResponseError && error.status === 404) return { proposals: [] as VaultOtpProposal[], now: undefined };
        throw error;
      });
      const serverNow = next?.now ? new Date(next.now).getTime() : NaN;
      setProposals({ rows: Array.isArray(next?.proposals) ? next.proposals : [], skew: Number.isFinite(serverNow) ? serverNow - Date.now() : 0 });
    } finally { loadingProposals.current = false; }
  }, [request]);
  const reloadProposals = useCallback(() => { void loadProposals().catch(() => undefined); }, [loadProposals]);
  // An approval in another tab changes the login too.
  useBoardStreamEvent('vault_otp_proposal', (frame: any) => {
    reloadProposals();
    if (unwrapStreamEvent(frame)?.status === 'approved') void refresh().catch(() => undefined);
  });
  const loadPayments = useCallback(async () => {
    if (loadingPayments.current) return;
    loadingPayments.current = true;
    try {
      // A server without payments answers 404; there is nothing to show then.
      const next = await request<{ payments: VaultPayment[]; now?: string }>('/payments').catch(error => {
        if (error instanceof VaultResponseError && error.status === 404) return { payments: [] as VaultPayment[], now: undefined };
        throw error;
      });
      const serverNow = next?.now ? new Date(next.now).getTime() : NaN;
      setPayments({ rows: Array.isArray(next?.payments) ? next.payments : [], skew: Number.isFinite(serverNow) ? serverNow - Date.now() : 0 });
    } finally { loadingPayments.current = false; }
  }, [request]);
  const reloadPayments = useCallback(() => { void loadPayments().catch(() => undefined); }, [loadPayments]);
  // Asked, answered in another tab, used by the agent's program, or reported on.
  useBoardStreamEvent('vault_payment', reloadPayments);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    running.current = false;
    setChanged(false); setBusy(false); setView(null); setEditor(null); setAccess(null); setRemove(null); setActivity(undefined);
    setHandoffs([]); setOpening(null); setProposals({ rows: [], skew: 0 }); loadingProposals.current = false;
    setPayments({ rows: [], skew: 0 }); loadingPayments.current = false; setHistory(false);
    setProblem(''); setNotice(''); setAboutHost(null); setChecking(null);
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
    void loadHandoffs().catch(() => undefined);
    void loadProposals().catch(() => undefined);
    void loadPayments().catch(() => undefined);
    return () => {
      controller.abort();
      window.removeEventListener('storage', storage);
      window.removeEventListener(SERVER_URL_CHANGED_EVENT, invalidate);
      window.removeEventListener('pagehide', clearSecret);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [refresh, loadHandoffs, loadProposals, loadPayments]);

  async function act(operation: () => Promise<unknown>, hostId: string | null = null) {
    const signal = lifetime.current?.signal;
    if (running.current || !signal || signal.aborted) return;
    running.current = true; setBusy(true); setProblem(''); setNotice(''); setAboutHost(hostId);
    try { await operation(); }
    catch (error) {
      if (signal.aborted) return;
      if (error instanceof VaultResponseError && [404, 409].includes(error.status)) {
        setEditor(null); setRemove(null); setAccess(null); setOpening(null);
        setProblem(hostId === ABOUT_METHODS ? t('This card or account changed. Review the latest version and try again.')
          : hostId === ABOUT_PAYMENTS ? t('That payment request is no longer there.')
          : t('This login changed. Review the latest version and try again.'));
        await refresh().catch(() => setView(null));
        if (hostId === ABOUT_PAYMENTS) await loadPayments().catch(() => undefined);
      } else if (error instanceof VaultResponseError && error.status === 400 && access) {
        setProblem(t('This login cannot be passed to an agent process.'));
      } else setProblem(t('Could not complete the vault request. Check the connection and try again.'));
    } finally { if (!signal.aborted) { running.current = false; setBusy(false); } }
  }
  async function edit(row: SavedLogin) {
    if (row.kind === 'federated') {
      // Nothing secret to open: the list already has every field.
      const { hostIds, revision, otp, ...fields } = row;
      setEditor({ mode: 'edit', entry: fields, revision });
      return;
    }
    const { password, totp } = await request<{ password: string; totp?: VaultTotp }>('/logins/' + row.id + '/reveal', { revision: row.revision });
    const { hostIds, revision, otp, ...fields } = row;
    if (!document.hidden) setEditor({ mode: 'edit', entry: { ...fields, password, ...(totp ? { totp } : {}) } as VaultEntry, revision });
  }
  async function editHost(host: VaultHost, row: SavedHostPassword) {
    const { password } = await request<{ password: string }>('/logins/' + row.id + '/reveal', { revision: row.revision });
    if (!document.hidden) setEditor({ mode: 'host', host, saved: { id: row.id, revision: row.revision, username: row.username, password } });
  }
  /** Has sudo on the host try the saved password, and says what it answered. */
  async function checkHost(row: SavedHostPassword) {
    setChecking(row.id);
    try {
      const result = await request<SudoCheck>('/logins/' + row.id + '/check-sudo', { revision: row.revision });
      await refresh();
      (result.status === 'ok' ? setNotice : setProblem)(sudoCheckText(hostName(row.host), result, row.hostIds.includes(row.host)));
    } finally { setChecking(null); }
  }
  async function saveHost({ host, saved }: HostPasswordEditor, entry: VaultHostEntry, allowAgents: boolean) {
    if (saved) await request('/logins/' + saved.id + '/edit', { entry, revision: saved.revision });
    else {
      const { added } = await request<{ added: number }>('/logins', { entries: [entry], ...(allowAgents ? { hostIds: [host.id] } : {}) });
      // Saved in another tab meanwhile: show that one instead of guessing which is right.
      if (!added) throw new VaultResponseError(409);
    }
    setEditor(null);
    const row = (await refresh()).find(row => row.host === host.id);
    if (row && host.platform !== 'win32') await checkHost(row);
    else setNotice(t('Saved.'));
  }
  const loadActivity = useCallback((loginId?: string) =>
    request<{ entries: VaultActivityEntry[] }>('/logs' + (loginId ? '?login=' + encodeURIComponent(loginId) : '')), [request]);
  const labels = new Map([...(view?.logins ?? []).map(row => [row.id, vaultLoginLabel(row)] as [string, string]),
    ...(view?.methods ?? []).map(row => [row.id, row.name] as [string, string]),
    ...(view?.hostPasswords ?? []).map(row => [row.id, hostPasswordLabel(row)] as [string, string])]);
  // A payment names the card by its last digits, so the owner sees which one it is.
  const paymentLabels = new Map([...labels, ...(view?.methods ?? []).map(row => [row.id, paymentMethodLabel(row)] as [string, string])]);
  const methodIds = new Set((view?.methods ?? []).map(row => row.id));
  const hostName = (id: string) => view?.hosts.find(h => h.id === id)?.name ?? t('Unavailable host');
  async function openBrowser(row: SavedLogin, hostId: string) {
    const result = await request<{ status: 'opened' | 'sent' | 'failed' | 'offline'; detail?: string }>('/logins/' + row.id + '/open-browser', { revision: row.revision, hostId });
    setOpening(null);
    if (result.status === 'offline') setProblem(t('That Runtime Host’s manager is not connected. Start it and try again.'));
    else if (result.status === 'failed' && /^unknown command/.test(result.detail ?? '')) {
      setProblem(t('The manager on {host} cannot open sign-in windows yet. Update it from Runtime Hosts and try again.', { host: hostName(hostId) }));
    } else if (result.status === 'failed') setProblem(t('{host} could not open the window: {detail}', { host: hostName(hostId), detail: result.detail || t('unknown reason') }));
    else if (result.status === 'sent') setNotice(t('Sent to {host}. If no window appears there, update its manager.', { host: hostName(hostId) }));
    else setNotice(t('Opened the sign-in window on {host}. Sign in there, then close the window.', { host: hostName(hostId) }));
  }
  async function resolveHandoff(handoff: Handoff, outcome: 'done' | 'cancel') {
    const result = await request<{ changed: boolean }>('/handoffs/' + handoff.id + '/' + outcome, {});
    if (!result.changed) setNotice(t('That request already ended.'));
    await loadHandoffs();
  }
  async function resolveProposal(proposal: VaultOtpProposal, outcome: 'approve' | 'decline') {
    const result = await request<{ changed: boolean; status: string }>('/otp-proposals/' + proposal.id + '/' + outcome, {});
    if (!result.changed) setNotice(t('That request already ended.'));
    else if (result.status === 'approved') setNotice(t('Saved the one-time code key on {login}. Its agent access is unchanged.', { login: labels.get(proposal.login_id) ?? t('Removed login') }));
    await loadProposals();
    if (result.status === 'approved') await refresh();
  }
  async function answerPayment(payment: VaultPayment, answer: PaymentAnswer) {
    const result = await request<{ changed: boolean; status: string }>('/payments/' + payment.id + '/' + answer, {});
    if (!result.changed) setNotice(t('That request already ended.'));
    else if (result.status === 'approved') setNotice(t('Approved. The agent can use it once, within 15 minutes.'));
    await loadPayments();
  }
  async function editMethod(row: SavedPaymentMethod) {
    const secret = await request<{ number: string; cvc?: string; pin?: string }>('/logins/' + row.id + '/reveal', { revision: row.revision });
    if (document.hidden) return;
    if (row.kind === 'card') {
      const { hostIds, revision, last4, brand, hasCvc, hasPin, ...fields } = row;
      setEditor({ mode: 'method', id: row.id, revision, entry: { ...fields, ...secret } });
    } else {
      const { hostIds, revision, last4, hasPin, ...fields } = row;
      setEditor({ mode: 'method', id: row.id, revision, entry: { ...fields, number: secret.number, ...(secret.pin ? { pin: secret.pin } : {}) } });
    }
  }
  async function saveMethod(editing: PaymentMethodEditor, entry: VaultPaymentMethodEntry) {
    if (editing.revision) await request('/logins/' + editing.id + '/edit', { entry, revision: editing.revision });
    else {
      const { added } = await request<{ added: number }>('/logins', { entries: [entry] });
      if (!added) throw new VaultResponseError(409);
    }
    setEditor(null); await refresh();
    setNotice(editing.revision ? t('Saved.') : t('Saved. Choose Agent access to let agents on a host ask to pay with it.'));
  }
  async function save(entry: VaultEntry) {
    let cleared = false;
    if (editor?.mode === 'edit') {
      const result = await request<{ hostsCleared?: string }>('/logins/' + editor.entry.id + '/edit', { entry, revision: editor.revision });
      cleared = !!result?.hostsCleared;
    } else if (editor?.mode === 'new') await request('/logins', { entries: [{ ...entry, id: editor.id }] });
    setEditor(null); await refresh();
    // An edit ends the login's open payment requests when its approval mark was taken off or its hosts were cleared.
    if (editor?.mode === 'edit') await loadPayments().catch(() => undefined);
    // Edits keep agent access; the server clears it only when no process can receive the login.
    if (cleared) setProblem(t('Agent access was removed: this login now contains a character that cannot be passed to a program, so agents cannot use it. Remove that character, then allow hosts again.'));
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
  const active = !!editor || !!access || !!remove || !!opening || busy;
  // An edited login opens inside its own row. A new login, or one that left the list while
  // it was open, opens above the list.
  const editingId = editor?.mode === 'edit' && view?.logins.some(row => row.id === editor.entry.id) ? editor.entry.id : null;
  const editorForm = view && editor && editor.mode !== 'host' && editor.mode !== 'method' && <>
    {editor.mode === 'edit' && !!view.logins.find(r => r.id === editor.entry.id)?.hostIds.length && <p>{t('Saving changes keeps this login’s agent access.')}</p>}
    <LoginForm key={editor.mode === 'edit' ? editor.entry.id : editor.id} entry={editor.mode === 'edit' ? editor.entry : undefined} busy={busy}
      providerLogins={view.logins.filter(r => r.kind === 'website' && r.id !== (editor.mode === 'edit' ? editor.entry.id : '')).map(r => ({ id: r.id, label: vaultLoginLabel(r) + (r.kind === 'website' && r.username ? ' · ' + r.username : '') }))}
      onSave={entry => void act(() => save(entry))} onCancel={() => setEditor(null)} />
  </>;
  // The outcome of a host password's action shows in that host's row while it is listed.
  const hostRow = aboutHost && (view?.hosts.some(h => h.id === aboutHost) || view?.hostPasswords.some(row => row.host === aboutHost)) ? aboutHost : null;
  const section = view && !changed && (aboutHost === ABOUT_METHODS || aboutHost === ABOUT_PAYMENTS) ? aboutHost : null;
  const messages = <>
    {problem && <p role="alert">{problem} {!view && <Button type="button" variant="secondary" disabled={busy} onClick={() => void act(refresh)}>{t('Refresh')}</Button>}</p>}
    {notice && <p role="status">{notice}</p>}
  </>;
  const isOpen = (row: SavedRow) => activity === row.id || remove === row.id || opening?.id === row.id || access?.id === row.id;
  // What opens under any saved login: its activity, its removal and the hosts whose agents may use it.
  const rowPanels = (row: SavedRow) => {
    const host = row.kind === 'host' ? row.host : null;
    const method = isMethod(row), asks = asksEachTime(row);
    const about = host ?? (method ? ABOUT_METHODS : null);
    return <>
      {activity === row.id && <div className="personal-vault-login-panel">
        <VaultActivity load={loadActivity} loginId={row.id} labels={labels} methods={methodIds} onClose={() => setActivity(undefined)} />
      </div>}
      {remove === row.id && <div className="personal-vault-login-panel personal-vault-actions">
        <span>{host ? t('Remove this saved password?') : method ? t('Remove this saved card or account?') : t('Remove this saved login?')}</span>
        <Button type="button" variant="danger" disabled={busy} onClick={() => void act(async () => {
          await request('/logins/' + row.id + '/remove', { revision: row.revision }); setRemove(null); await refresh();
          // Its open payment requests ended with it.
          if (asks) await loadPayments().catch(() => undefined);
        }, about)}>{t('Delete')}</Button>
        <Button type="button" variant="secondary" disabled={busy} onClick={() => setRemove(null)}>{t('Cancel')}</Button>
      </div>}
      {access?.id === row.id && <form method="dialog" className="personal-vault-form personal-vault-login-panel" onSubmit={event => {
        event.preventDefault();
        const hostIds = new FormData(event.currentTarget).getAll('host').map(String);
        void act(async () => {
          await request('/logins/' + row.id + '/host', { revision: access.revision, hostIds });
          setAccess(null); await refresh();
          if (asks) await loadPayments().catch(() => undefined);
        }, about);
      }}>
        <fieldset disabled={busy}>
          <fieldset className="personal-vault-hosts">
            <legend>{asks ? t('Let agents on these Runtime Hosts ask to use it') : t('Allow agents on these Runtime Hosts')}</legend>
            {view?.hosts.map(h => <label key={h.id} className="personal-vault-host">
              <input type="checkbox" name="host" value={h.id} defaultChecked={row.hostIds.includes(h.id)} />{h.name}
            </label>)}
            {!view?.hosts.length && <p>{t('This personal account has no active Runtime Host.')}</p>}
          </fieldset>
          <p>{host ? t('With no host selected, you approve each root command yourself.')
            : method ? t('With no host selected, no agent can ask to pay with it.') : t('With no host selected, only the owner can use this login.')}</p>
          <p>{host
            ? t('Agents on {host} run root commands there without asking. Agents on any other host you select receive the password itself, to use sudo on {host} over ssh.', { host: hostName(host) })
            : asks ? t('Agents on the selected hosts can ask to use it, one payment at a time. You see the amount and the merchant, and nothing is released until you approve the request under Payments to approve. Every request is recorded in Login activity.')
            : t('Agents on the selected hosts request this login each time a login program needs it, including running sessions. Each login, one-time code and refused request is recorded in Login activity.')}</p>
          <div className="personal-vault-actions"><Button type="submit">{t('Save')}</Button>
            <Button type="button" variant="secondary" onClick={() => setAccess(null)}>{t('Cancel')}</Button></div>
        </fieldset>
      </form>}
    </>;
  };
  return <><section className="personal-vault-card" aria-labelledby="account-vault-heading">
    <div className="personal-vault-bar">
      <h2 id="account-vault-heading">{t('AWB account vault')}</h2>
      {view && !editor && <div className="personal-vault-actions">
        <Button type="button" variant="secondary" disabled={active} onClick={() => void act(async () => {
          // Also what agents are waiting for, in case the live stream missed it.
          await refresh(); await Promise.all([loadHandoffs(), loadProposals(), loadPayments()]);
        })}>{t('Refresh')}</Button>
        <Button type="button" variant="secondary" aria-pressed={activity === ''} onClick={() => setActivity(activity === '' ? undefined : '')}>{t('Login activity')}</Button>
        <Button type="button" disabled={active} onClick={() => { setEditor({ mode: 'new', id: crypto.randomUUID() }); setNotice(''); }}>{t('Add login')}</Button>
      </div>}
    </div>
    {changed ? <p role="alert">{t('Your AWB account or server changed. Reload this page to open its vault.')}</p> : <>
      <p>{t('AWB encrypts your saved logins on the server. You can open them from any device signed in to this personal account.')}</p>
      {view && <>
        {handoffs.length > 0 && <section className="personal-vault-handoffs" aria-labelledby="vault-handoffs-heading">
          <h3 id="vault-handoffs-heading">{t('Sign-in help requested')}</h3>
          <ul>{handoffs.map(handoff => <li key={handoff.id}>
            <strong>{labels.get(handoff.login_id) ?? t('Removed login')}</strong>
            <div>{[handoff.host.name ?? t('Unavailable host'), handoff.agent, handoff.cli, handoff.command].filter(Boolean).join(' · ')}</div>
            {handoff.message && <div>{t('Agent: {message}', { message: handoff.message })}</div>}
            {handoff.url && <div>{t('Sign-in page: {url}', { url: handoff.url })}</div>}
            <div>{t('Finish the sign-in in the browser window the agent opened on {host}, or approve it where the provider asks. Then close the window and choose Done. Waits until {time}.', {
              host: handoff.host.name ?? t('Unavailable host'), time: new Date(handoff.expires_at).toLocaleTimeString(),
            })}</div>
            <div className="personal-vault-actions">
              <Button type="button" disabled={active} onClick={() => void act(() => resolveHandoff(handoff, 'done'))}>{t('Done')}</Button>
              <Button type="button" variant="secondary" disabled={active} onClick={() => void act(() => resolveHandoff(handoff, 'cancel'))}>{t('Decline request')}</Button>
            </div>
          </li>)}</ul>
        </section>}
        <VaultOtpProposals proposals={proposals.rows} labels={labels} skew={proposals.skew} disabled={active} onStale={reloadProposals}
          onApprove={proposal => void act(() => resolveProposal(proposal, 'approve'))} onDecline={proposal => void act(() => resolveProposal(proposal, 'decline'))} />
        <VaultPaymentRequests payments={payments.rows} labels={paymentLabels} skew={payments.skew} disabled={active} onStale={reloadPayments}
          messages={section === ABOUT_PAYMENTS && (problem || notice) ? messages : null}
          onAnswer={(payment, answer) => void act(() => answerPayment(payment, answer), ABOUT_PAYMENTS)} />
        {activity === '' && <VaultActivity load={loadActivity} labels={labels} methods={methodIds} onClose={() => setActivity(undefined)} />}
        {editor && !editingId && editorForm}
        {!view.logins.length && !editor && <p className="personal-vault-empty">{t('Choose Add login to save a website, VPN, application or company directory account and its password, or a site you sign in to with Google or another account.')}</p>}
        {view.logins.length > 0 && <div className="personal-vault-logins"><div className="personal-vault-table">
          {/* Headings for the table layout only; every value also carries its own label. */}
          <div className="personal-vault-table-head" aria-hidden="true">
            <span>{t('Login')}</span><span>{t('Username')}</span><span>{t('Sign-in')}</span><span>{t('Agent access')}</span><span />
          </div>
          <ul className="personal-vault-list" aria-label={t('Saved logins')}>{view.logins.map(row => {
            const open = editingId === row.id || isOpen(row);
            const account = row.kind === 'federated' ? row.account : row.username;
            return <li key={row.id} className={open ? 'personal-vault-login is-open' : 'personal-vault-login'}>
              <div className="personal-vault-login-name">
                <span className="personal-vault-avatar" data-kind={row.kind} aria-hidden="true">{loginInitial(row)}</span>
                <div><strong>{breakable(loginTitle(row))}</strong><small>{loginDetail(row)}</small></div>
              </div>
              <dl className="personal-vault-field">
                <dt>{t('Username')}</dt>
                <dd>{account ? breakable(account) : <span className="personal-vault-muted">{t('None')}</span>}</dd>
              </dl>
              <dl className="personal-vault-field">
                <dt>{t('Sign-in')}</dt>
                <dd className="personal-vault-badges">
                  {row.otp && <span className="personal-vault-badge" data-tone="ok">{t('One-time codes set')}</span>}
                  {row.profile && <span className="personal-vault-badge">{t('Browser profile {name}', { name: row.profile })}</span>}
                  {asksEachTime(row) && <span className="personal-vault-badge">{t('You approve each use')}</span>}
                  {!row.otp && !row.profile && !asksEachTime(row) && <span className="personal-vault-muted">{t('Password only')}</span>}
                </dd>
              </dl>
              <dl className="personal-vault-field">
                <dt>{t('Agent access')}</dt>
                <dd>{row.hostIds.length ? grantedHostNames(row, view.hosts) : <span className="personal-vault-muted">{t('Owner only')}</span>}</dd>
              </dl>
              <div className="personal-vault-actions personal-vault-login-actions">
                <Button type="button" variant="secondary" disabled={active} onClick={() => void act(() => edit(row))}>{t('Edit')}</Button>
                <Button type="button" variant="secondary" disabled={active} onClick={() => setAccess(row)}>{t('Agent access')}</Button>
                <ComposerAddMenu glyph="⋯" returnFocus label={t('More actions for {login}', { login: loginTitle(row) })} items={[
                  ...(row.profile ? [{ id: 'open', icon: '↗', label: t('Open sign-in window'), disabled: active, onSelect: () => setOpening(row) }] : []),
                  { id: 'activity', icon: '🕘', label: t('Login activity'), onSelect: () => setActivity(row.id) },
                  { id: 'remove', icon: '🗑', label: t('Remove'), danger: true, disabled: active, onSelect: () => setRemove(row.id) },
                ]} />
              </div>
              {editingId === row.id && <div className="personal-vault-login-panel">{editorForm}</div>}
              {opening?.id === row.id && <form method="dialog" className="personal-vault-form personal-vault-login-panel" onSubmit={event => {
                event.preventDefault();
                const hostId = String(new FormData(event.currentTarget).get('host') || '');
                if (hostId) void act(() => openBrowser(row, hostId));
              }}>
                <fieldset disabled={busy}>
                  <fieldset className="personal-vault-hosts">
                    <legend>{t('Open the browser profile on')}</legend>
                    {view.hosts.map((h, index) => <label key={h.id} className="personal-vault-host">
                      <input type="radio" name="host" value={h.id} required
                        defaultChecked={row.hostIds.length ? row.hostIds[0] === h.id : index === 0} />{h.name}
                    </label>)}
                    {!view.hosts.length && <p>{t('This personal account has no active Runtime Host.')}</p>}
                  </fieldset>
                  <p>{t('A browser window opens on that host’s screen. Sign in as you normally would, including any second step, then close the window. Agents on that host reuse the session.')}</p>
                  <div className="personal-vault-actions"><Button type="submit" disabled={!view.hosts.length}>{t('Open window')}</Button>
                    <Button type="button" variant="secondary" onClick={() => setOpening(null)}>{t('Cancel')}</Button></div>
                </fieldset>
              </form>}
              {rowPanels(row)}
            </li>;
          })}</ul>
        </div></div>}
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
      {!hostRow && !section && messages}
    </>}
  </section>
  {!changed && view && <VaultPaymentMethods
    methods={view.methods} editor={editor?.mode === 'method' ? editor : null} busy={busy} disabled={active} historyOpen={history}
    accessNames={row => grantedHostNames(row, view.hosts)} isOpen={isOpen} panels={rowPanels}
    messages={section === ABOUT_METHODS && (problem || notice) ? messages : null}
    history={history && <VaultPaymentHistory payments={payments.rows} labels={paymentLabels} disabled={active} onClose={() => setHistory(false)}
      onAnswer={(payment, answer) => void act(() => answerPayment(payment, answer), ABOUT_METHODS)} />}
    onAdd={() => { setEditor({ mode: 'method', id: crypto.randomUUID() }); setProblem(''); setNotice(''); }}
    onEdit={row => void act(() => editMethod(row), ABOUT_METHODS)}
    onSave={entry => { if (editor?.mode === 'method') void act(() => saveMethod(editor, entry), ABOUT_METHODS); }}
    onCancel={() => setEditor(null)} onAccess={setAccess} onActivity={row => setActivity(row.id)} onRemove={row => setRemove(row.id)}
    onHistory={() => { setHistory(!history); if (!history) reloadPayments(); }} />}
  {!changed && view && (view.hosts.length > 0 || view.hostPasswords.length > 0) && <VaultHostPasswords
    hosts={view.hosts} saved={view.hostPasswords} editor={editor?.mode === 'host' ? editor : null} checking={checking} busy={busy} disabled={active}
    accessNames={row => grantedHostNames(row, view.hosts)} isOpen={isOpen} panels={rowPanels}
    messages={id => hostRow === id && (problem || notice) ? <div className="personal-vault-login-panel">{messages}</div> : null}
    onAdd={host => { setEditor({ mode: 'host', host }); setProblem(''); setNotice(''); }}
    onEdit={(host, row) => void act(() => editHost(host, row), row.host)}
    onSave={(entry, allowAgents) => { if (editor?.mode === 'host') void act(() => saveHost(editor, entry, allowAgents), entry.id); }}
    onCancel={() => setEditor(null)} onAccess={setAccess} onCheck={row => void act(() => checkHost(row), row.host)}
    onActivity={row => setActivity(row.id)} onRemove={row => setRemove(row.id)} />}
  </>;
}
