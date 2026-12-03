import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { t } from '../i18n/core';
import { Button } from './common/Button';
import { signVaultChallenge, type VaultScope, type VaultSession } from './personalVault.crypto';
import { isGithubTokenEntry } from './siteAccessGithub';
import SiteTypingRequests from './SiteTypingRequests';
import { sealTypingLogin, typingIntent, usableTypingRequest, type TypingField, type TypingRequest } from './siteTyping';
import type { VaultEntry } from './personalVault.crypto';
import {
  checkActivation,
  checkIntent,
  checkTarget,
  requirePage,
  runInProviderWorker,
  siteRequest,
  type Permission,
  type SiteState,
  type SiteTarget,
} from './siteAccessClient';

const operationName = (operation: SiteTarget['operation']) =>
  operation === 'read_repository' ? t('Read repository metadata') : t('Add a GitHub star');

export default function SiteAccessSettings({ scope, session }: { scope: VaultScope; session: VaultSession }) {
  const { token } = useAuth();
  const [state, setState] = useState<SiteState | null>(null);
  const [problem, setProblem] = useState(false);
  const [busy, setBusy] = useState(false);
  const [repoOwner, setRepoOwner] = useState('');
  const [repo, setRepo] = useState('');
  const [keyId, setKeyId] = useState('');
  const [connectionId, setConnectionId] = useState('');
  const [operation, setOperation] = useState<SiteTarget['operation']>('read_repository');
  const password = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const processing = useRef(false);
  const acting = useRef(false);
  const api = useCallback(
    <T,>(path: string, data?: object) => {
      if (!active.current) throw new Error('Vault closed');
      return siteRequest<T>(scope, token, active.current.signal, path, data);
    },
    [scope, token],
  );

  async function perform(row: Permission, state: SiteState, signal: AbortSignal, approve: boolean) {
    const { target } = row;
    if (
      state.userId !== scope.userId ||
      state.accountId !== scope.accountId ||
      state.publicKey !== session.publicKey ||
      approve !== (target.operation === 'star_repository')
    )
      throw new Error('Invalid action');
    checkTarget(target, target);
    const signature = await signVaultChallenge(session, checkIntent(row, target, state, approve ? 'star' : 'read'));
    requirePage(scope, token, signal);
    const reservation = await api<{ id: string; target: SiteTarget; receipt: string; dispatchExpiresAt: string }>(
      '/actions/' + row.id + '/reserve',
      { signature },
    );
    if (reservation.id !== row.id) throw new Error('Invalid reservation');
    checkTarget(reservation.target, target);
    requirePage(scope, token, signal);
    const entry = session.entries.find((e) => e.id === target.connectionId && isGithubTokenEntry(e));
    if (!entry) {
      await api('/actions/' + row.id + '/complete', {
        receipt: reservation.receipt,
        result: { outcome: 'failed' },
      });
      return;
    }
    const result = await runInProviderWorker(target, entry, signal, reservation.dispatchExpiresAt);
    await api('/actions/' + row.id + '/complete', { receipt: reservation.receipt, result });
  }

  const reload = async (signal: AbortSignal, processRead: boolean) => {
    const next = await api<SiteState>('');
    if (signal.aborted) return;
    if (next.accountId !== scope.accountId || next.userId !== scope.userId) throw new Error('Wrong account');
    setState(next);
    if (processRead && next.enabled && next.publicKey === session.publicKey) {
      const pending = next.pending.find((row) => row.target.operation === 'read_repository');
      if (pending) await perform(pending, next, signal, false);
    }
  };
  useEffect(() => {
    const controller = new AbortController();
    const locked = () => controller.abort();
    if (session.signal.aborted) locked();
    else session.signal.addEventListener('abort', locked, { once: true });
    active.current = controller;
    const refresh = async () => {
      if (processing.current || controller.signal.aborted) return;
      processing.current = true;
      try {
        await reload(controller.signal, true);
        if (!controller.signal.aborted) setProblem(false);
      } catch {
        if (!controller.signal.aborted) setProblem(true);
      } finally {
        if (active.current === controller) processing.current = false;
      }
    };
    void refresh();
    const timer = setInterval(refresh, 7000);
    return () => {
      clearInterval(timer);
      session.signal.removeEventListener('abort', locked);
      controller.abort();
      processing.current = false;
      active.current = null;
    };
  }, [scope, session, token]);

  async function act(handler: (signal: AbortSignal) => Promise<void>) {
    const controller = active.current;
    if (!controller || acting.current || controller.signal.aborted) return;
    acting.current = true;
    setBusy(true);
    try {
      await handler(controller.signal);
      await reload(controller.signal, false);
      if (!controller.signal.aborted) setProblem(false);
    } catch {
      if (!controller.signal.aborted) setProblem(true);
    } finally {
      acting.current = false;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const activate = async (signal: AbortSignal) => {
    if (!state || !password.current?.value) return;
    const { canonical } = await api<{ canonical: string }>('/activation', { publicKey: session.publicKey });
    checkActivation(canonical, scope, state, session.publicKey);
    const signature = await signVaultChallenge(session, canonical);
    requirePage(scope, token, signal);
    if (!password.current?.value) throw new Error('Password required');
    const value = password.current.value;
    password.current.value = '';
    await api('/activate', { canonical, signature, password: value });
  };
  const grant = async () => {
    if (!state || state.publicKey !== session.publicKey) throw new Error('Wrong vault');
    const key = state.runtimeKeys.find((k) => k.id === keyId);
    if (!key || !session.entries.some((e) => e.id === connectionId && isGithubTokenEntry(e)))
      throw new Error('Invalid selection');
    const input = { repoOwner, repo, hostId: key.hostId, runtimeKeyId: key.id, operation, connectionId };
    const expected = { ...input, origin: 'https://api.github.com', runtimeIdentity: key.runtimeIdentity };
    checkTarget(expected, expected);
    const row = await api<Permission>('/grants', input);
    const signature = await signVaultChallenge(session, checkIntent(row, expected, state, 'grant'));
    await api('/grants/' + row.id + '/confirm', { signature });
  };
  // Approving seals the chosen login for the requesting host's one-use key and signs exactly
  // that host, window, field and ciphertext. The plaintext never leaves this page.
  const approveTyping = async (row: TypingRequest, chosen: VaultEntry, field: TypingField, signal: AbortSignal) => {
    const entry = session.entries.find((e) => e.id === chosen.id);
    if (!state || state.publicKey !== session.publicKey || !entry || !usableTypingRequest(row, state.generation)
        || !state.typing?.some((r) => r.id === row.id && r.hostKey === row.hostKey)) throw new Error('Invalid request');
    const sealed = await sealTypingLogin(row, entry, field);
    const signature = await signVaultChallenge(session, await typingIntent(row, scope, field, sealed));
    requirePage(scope, token, signal);
    await api('/typing/' + row.id + '/approve', { field, sealed, signature });
  };
  const typing = (state?.typing ?? []).filter((row) => usableTypingRequest(row, state?.generation ?? null));
  const entries = session.entries.filter(isGithubTokenEntry);
  const matchingKey = state?.publicKey === session.publicKey;
  return (
    <section aria-label={t('Agent site access')} className="personal-vault-card">
      <p>
        {t(
          'Agents can use this vault in two ways: typing a saved login into a window on one of your hosts, and GitHub repository tasks. Each sign-in and each star requires your approval. Repository reads run while this vault is open.',
        )}
      </p>
      {problem && (
        <p role="alert">
          {t('Site access is unavailable. Check the active account, your AWB password and the permission expiry.')}
        </p>
      )}
      {state && !state.enabled && (
        <form
          method="dialog"
          autoComplete="off"
          className="personal-vault-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act(activate);
          }}
        >
          <fieldset disabled={busy}>
            <label>
              {t('AWB sign-in password')}
              <input ref={password} type="password" autoComplete="off" required maxLength={256} />
            </label>
            <Button type="submit">{t('Activate agent site access')}</Button>
          </fieldset>
        </form>
      )}
      {state?.enabled && (
        <>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await api('/disable', {});
              })
            }
          >
            {t('Disable access and revoke grants')}
          </Button>
          {!matchingKey && (
            <p>{t('Unlock the vault used for activation or disable site access to enroll this vault.')}</p>
          )}
          {matchingKey && (
            <>
              <SiteTypingRequests
                requests={typing}
                entries={session.entries}
                busy={busy}
                onApprove={(row, entry, field) => void act((signal) => approveTyping(row, entry, field, signal))}
                onReject={(row) =>
                  void act(async () => {
                    await api('/typing/' + row.id + '/reject', {});
                  })
                }
              />
              <h3>{t('GitHub repository tasks')}</h3>
              <p>
                {t(
                  'Save a dedicated fine-grained GitHub token as a github.com login. Choose its entry and the runtime that may use this permission.',
                )}
                {' '}{t('Changing this login requires granting agent access again.')}
              </p>
              <form
                method="dialog"
                autoComplete="off"
                className="personal-vault-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(grant);
                }}
              >
                <fieldset disabled={busy}>
                  <label>
                    {t('GitHub token entry')}
                    <select value={connectionId} onChange={(e) => setConnectionId(e.target.value)} required>
                      <option value="">—</option>
                      {entries.map((e) => (
                        <option value={e.id} key={e.id}>
                          {e.username || e.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t('Runtime identity')}
                    <select value={keyId} onChange={(e) => setKeyId(e.target.value)} required>
                      <option value="">—</option>
                      {state.runtimeKeys
                        .filter((k) => operation === 'read_repository' || k.scope !== 'read')
                        .map((k) => (
                          <option key={k.id} value={k.id}>
                            {k.runtimeIdentity} · {k.hostId}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label>
                    {t('GitHub repository owner')}
                    <input
                      required
                      maxLength={39}
                      value={repoOwner}
                      onChange={(e) => setRepoOwner(e.target.value)}
                    />
                  </label>
                  <label>
                    {t('Repository name')}
                    <input required maxLength={100} value={repo} onChange={(e) => setRepo(e.target.value)} />
                  </label>
                  <label>
                    {t('Allowed operation')}
                    <select
                      value={operation}
                      onChange={(e) => setOperation(e.target.value as SiteTarget['operation'])}
                    >
                      <option value="read_repository">{operationName('read_repository')}</option>
                      <option value="star_repository">{operationName('star_repository')}</option>
                    </select>
                  </label>
                  <Button type="submit">{t('Allow one request for 10 minutes')}</Button>
                </fieldset>
              </form>
              {state.grants
                .filter((row) => row.status !== 'draft')
                .map((row) => (
                  <section key={row.id}>
                    <h3>
                      {operationName(row.target.operation)} · {row.target.repoOwner}/{row.target.repo}
                    </h3>
                    <p>
                      {row.target.runtimeIdentity} ·{' '}
                      {session.entries.find((e) => e.id === row.target.connectionId)?.username} ·{' '}
                      {t('Expires at {time}', { time: new Date(row.expiresAt).toLocaleTimeString() })}
                    </p>
                    <p>{row.result ? outcomeLabel(row.result.outcome) : statusLabel(row.status)}</p>
                    {row.status === 'pending' && row.target.operation === 'star_repository' && (
                      <Button
                        type="button"
                        disabled={busy}
                        onClick={() => void act((signal) => perform(row, state, signal, true))}
                      >
                        {t('Approve and add this star')}
                      </Button>
                    )}
                    {['pending', 'ready'].includes(row.status) && (
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            await api('/grants/' + row.id + '/revoke', {});
                          })
                        }
                      >
                        {t('Revoke permission')}
                      </Button>
                    )}
                  </section>
                ))}
            </>
          )}
        </>
      )}
    </section>
  );
}
function statusLabel(status: string) {
  switch (status) {
    case 'ready':
      return t('Waiting for runtime request');
    case 'pending':
      return t('Requested by runtime');
    case 'reserved':
      return t('Dispatched once. Completion unconfirmed.');
    case 'completed':
      return t('Result recorded');
    default:
      return '';
  }
}

function outcomeLabel(outcome: string) {
  if (outcome === 'success') return t('Task completed');
  if (outcome === 'failed') return t('Task failed');
  return t('Provider outcome unknown');
}
