import React, { useLayoutEffect, useRef, useState } from 'react';
import { t } from '../i18n/core';
import { Button } from './common/Button';
import { ComposerAddMenu } from './common/ComposerAddMenu';

// The password `sudo` asks for on each Runtime Host, one per host. Agents on the hosts the
// owner allows run root commands with it and never see it (docs/site-access-security.md).

/** What sudo on the host last said about the saved password. */
export type SudoState = 'ok' | 'bad_password' | 'not_permitted' | 'no_sudo';
export interface SudoCheck { status: SudoState | 'offline' | 'unknown'; detail?: string }
/** `platform` is known while the host's Agent Manager is connected. */
export interface VaultHost { id: string; name: string; platform?: string | null }
export interface VaultHostEntry { id: string; kind: 'host'; username: string; password: string }
export interface SavedHostPassword {
  id: string; kind: 'host'; revision: string; hostIds: string[]; username: string;
  /** The host this password belongs to; its name is empty once the host was removed. */
  host: string; name: string;
  sudo: SudoState | null; sudoCheckedAt: string | null;
}
/** The open form: `saved` holds the revealed password while an existing one is changed. */
export interface HostPasswordEditor { mode: 'host'; host: VaultHost; saved?: { id: string; revision: string; username: string; password: string } }

const hasSudo = (host: VaultHost) => host.platform !== 'win32';

export function hostPasswordLabel(row: SavedHostPassword): string {
  return (row.name || t('Unavailable host')) + ' (sudo)';
}

/** What a check found, and what the owner can do about it. */
export function sudoCheckText(host: string, { status, detail }: SudoCheck, agentsAllowed: boolean): string {
  switch (status) {
    case 'ok': return agentsAllowed
      ? t('The password works on {host}. Agents there can now run root commands.', { host })
      : t('The password works on {host}.', { host });
    case 'bad_password': return t('{host} refused the password. Enter the login password of the account Agent Manager runs as there.', { host });
    case 'not_permitted': return t('The account Agent Manager runs as on {host} may not use sudo. Allow it there first.', { host });
    case 'no_sudo': return t('Agent Manager on {host} has no sudo. To use this password over ssh, choose another host under Agent access.', { host });
    case 'offline': return t('Agent Manager on {host} is not connected, so the saved password was not checked.', { host });
    default: return t('Could not check the saved password on {host}: {detail}', { host, detail: detail || t('unknown reason') });
  }
}

function SudoBadge({ row, host, checking }: { row: SavedHostPassword; host: VaultHost | undefined; checking: boolean }) {
  if (checking) return <span className="personal-vault-muted">{t('Checking…')}</span>;
  if (row.sudo === 'ok') return <span className="personal-vault-badge" data-tone="ok">{t('Works')}</span>;
  if (row.sudo === 'bad_password') return <span className="personal-vault-badge" data-tone="bad">{t('Password refused')}</span>;
  if (row.sudo === 'not_permitted') return <span className="personal-vault-badge" data-tone="bad">{t('Not allowed to use sudo')}</span>;
  const none = row.sudo === 'no_sudo' || (host && !hasSudo(host));
  return <span className="personal-vault-muted">{none ? t('No sudo on this host') : t('Not checked')}</span>;
}

function platformName(host: VaultHost | undefined): string {
  switch (host?.platform) {
    case 'linux': return 'Linux';
    case 'darwin': return 'macOS';
    case 'win32': return 'Windows';
    default: return host ? t('Not connected') : t('Unavailable host');
  }
}

function HostPasswordForm({ editor: { host, saved }, busy, onSave, onCancel }: {
  editor: HostPasswordEditor;
  busy: boolean;
  onSave: (entry: VaultHostEntry, allowAgents: boolean) => void;
  onCancel: () => void;
}) {
  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const allow = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [revealed, setRevealed] = useState(false);
  // The password is only ever in the field, and leaves it with the form.
  useLayoutEffect(() => {
    const field = password.current;
    if (!field) return;
    field.value = saved?.password ?? '';
    return () => { field.value = ''; };
  }, [saved]);
  // It opens under its row, which can be the last one on the screen.
  useLayoutEffect(() => { form.current?.scrollIntoView?.({ block: 'nearest' }); }, []);
  return <form ref={form} method="dialog" autoComplete="off" className="personal-vault-form personal-vault-login-panel" onSubmit={event => {
    event.preventDefault();
    if (!username.current || !password.current) return;
    onSave({ id: host.id, kind: 'host', username: username.current.value.trim(), password: password.current.value }, !!allow.current?.checked);
  }}>
    <fieldset disabled={busy}>
      <legend>{t('Admin password for {host}', { host: host.name })}</legend>
      <label>{t('Username (optional)')}<input ref={username} defaultValue={saved?.username} autoCapitalize="none" spellCheck={false} maxLength={256} /></label>
      <label>{t('Password')}<input ref={password} type={revealed ? 'text' : 'password'} autoComplete="new-password" autoCapitalize="none"
        spellCheck={false} required maxLength={4096} /></label>
      {!saved && hasSudo(host) && <div>
        <label className="personal-vault-host"><input ref={allow} type="checkbox" defaultChecked aria-describedby="vault-host-allow-hint" />{t('Let agents on this host run root commands without asking')}</label>
        <p id="vault-host-allow-hint">{t('If off, you approve each command. You can change this later under Agent access.')}</p>
      </div>}
      {!hasSudo(host) && <p>{t('Windows has no sudo. AWB keeps this password, but agents cannot run root commands with it.')}</p>}
      <div className="personal-vault-actions">
        <Button type="submit">{t('Save')}</Button>
        <Button type="button" variant="secondary" aria-pressed={revealed} onClick={() => setRevealed(!revealed)}>{revealed ? t('Hide password') : t('Show password')}</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>{t('Cancel')}</Button>
      </div>
    </fieldset>
  </form>;
}

/** One row per Runtime Host, then saved passwords whose host is gone. */
export function VaultHostPasswords({ hosts, saved, editor, checking, busy, disabled, accessNames, isOpen, panels, messages, ...on }: {
  hosts: VaultHost[];
  saved: SavedHostPassword[];
  editor: HostPasswordEditor | null;
  /** The saved password being tried on its host. */
  checking: string | null;
  busy: boolean;
  /** Another form or panel on the page is open. */
  disabled: boolean;
  accessNames: (row: SavedHostPassword) => string;
  /** The panels every saved login has: activity, removal, agent access. */
  isOpen: (row: SavedHostPassword) => boolean;
  panels: (row: SavedHostPassword) => React.ReactNode;
  /** The outcome of the last action on this host. */
  messages: (hostId: string) => React.ReactNode;
  onAdd: (host: VaultHost) => void;
  onEdit: (host: VaultHost, row: SavedHostPassword) => void;
  onSave: (entry: VaultHostEntry, allowAgents: boolean) => void;
  onCancel: () => void;
  onAccess: (row: SavedHostPassword) => void;
  onCheck: (row: SavedHostPassword) => void;
  onActivity: (row: SavedHostPassword) => void;
  onRemove: (row: SavedHostPassword) => void;
}) {
  const [help, setHelp] = useState(false);
  const rows: { id: string; name: string; host?: VaultHost; row?: SavedHostPassword }[] = [
    ...hosts.map(host => ({ id: host.id, name: host.name, host, row: saved.find(row => row.host === host.id) })),
    ...saved.filter(row => !hosts.some(host => host.id === row.host)).map(row => ({ id: row.host, name: row.name || t('Unavailable host'), row })),
  ];
  return <section className="personal-vault-card" aria-labelledby="vault-hosts-heading">
    <div className="personal-vault-title">
      <h2 id="vault-hosts-heading">{t('Host admin passwords (sudo)')}</h2>
      <button type="button" className="personal-vault-help" aria-expanded={help} aria-controls="vault-hosts-help"
        aria-label={t('About host admin passwords')} onClick={() => setHelp(!help)}>?</button>
    </div>
    <p>{t('Used when an agent runs a root command on a host.')}</p>
    <p id="vault-hosts-help" hidden={!help}>{t('Enter the login password of the account Agent Manager runs as on that host, not root’s. AWB encrypts it on the server and records every root command in Login activity.')}</p>
    <div className="personal-vault-logins"><div className="personal-vault-table">
      {saved.length > 0 && <div className="personal-vault-table-head" aria-hidden="true">
        <span>{t('Host')}</span><span>{t('Username')}</span><span>{t('Status')}</span><span>{t('Agent access')}</span><span />
      </div>}
      <ul className="personal-vault-list" aria-label={t('Host admin passwords (sudo)')}>{rows.map(({ id, name, host, row }) => {
        const editing = editor?.host.id === id;
        return <li key={id} data-empty={row ? undefined : ''} className={editing || (row && isOpen(row)) ? 'personal-vault-login is-open' : 'personal-vault-login'}>
          <div className="personal-vault-login-name">
            <span className="personal-vault-avatar" data-kind="host" aria-hidden="true">{(Array.from(name)[0] ?? '?').toUpperCase()}</span>
            <div><strong>{name}</strong><small>{platformName(host)}</small></div>
          </div>
          {row && <>
            <dl className="personal-vault-field"><dt>{t('Username')}</dt>
              <dd>{row.username || <span className="personal-vault-muted">{t('None')}</span>}</dd></dl>
            <dl className="personal-vault-field"><dt>{t('Status')}</dt>
              <dd><SudoBadge row={row} host={host} checking={checking === row.id} /></dd></dl>
            <dl className="personal-vault-field"><dt>{t('Agent access')}</dt>
              <dd>{accessNames(row) || <span className="personal-vault-muted">{t('Owner only')}</span>}</dd></dl>
          </>}
          <div className="personal-vault-actions personal-vault-login-actions">
            {!row && host && <Button type="button" variant="secondary" disabled={disabled} onClick={() => on.onAdd(host)}
              aria-label={t('Add password for {host}', { host: name })}>{t('Add password')}</Button>}
            {row && <>
              {host && <Button type="button" variant="secondary" disabled={disabled} onClick={() => on.onEdit(host, row)}>{t('Edit')}</Button>}
              <Button type="button" variant="secondary" disabled={disabled} onClick={() => on.onAccess(row)}>{t('Agent access')}</Button>
              <ComposerAddMenu glyph="⋯" returnFocus label={t('More actions for {login}', { login: name })} items={[
                ...(host && hasSudo(host) ? [{ id: 'check', icon: '✓', label: t('Check password'), disabled, onSelect: () => on.onCheck(row) }] : []),
                { id: 'activity', icon: '🕘', label: t('Login activity'), onSelect: () => on.onActivity(row) },
                { id: 'remove', icon: '🗑', label: t('Remove'), danger: true, disabled, onSelect: () => on.onRemove(row) },
              ]} />
            </>}
          </div>
          {editing && <HostPasswordForm editor={editor} busy={busy} onSave={on.onSave} onCancel={on.onCancel} />}
          {row && panels(row)}
          {messages(id)}
        </li>;
      })}</ul>
    </div></div>
  </section>;
}
