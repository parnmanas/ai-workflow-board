import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../contexts/AuthContext';
import { useConfirm } from '../contexts/ConfirmContext';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import type { SessionMcpHost, SessionMcpHostCheck, SessionMcpPair, SessionMcpServer, SessionMcpServerInput } from '../types';
import { Button } from './common/Button';
import { ComposerAddMenu } from './common/ComposerAddMenu';
import { ErrorState } from './common/ErrorState';
import { PermissionNotice } from './common/PermissionNotice';
import PageHeader from './PageHeader';
import {
  draftInput, draftOf, looksLikeBareToken, mcpInputError, newDraft, readMcpSettings, summarizeCheck, type McpDraft,
} from './sessionMcp.logic';
import './SessionMcpPage.css';

// MCP servers that every session and run on the account's hosts gets (docs/session-mcp-servers.md).

type Checks = Record<string, SessionMcpHostCheck[] | 'running' | { error: string }>;

const names = (list: string[]) => list.join(', ');

/** Name and value rows: headers of an address, variables of a command. */
function PairRows({ label, addLabel, rows, onChange, namePlaceholder, valuePlaceholder }: {
  label: string; addLabel: string; rows: SessionMcpPair[]; onChange: (rows: SessionMcpPair[]) => void; namePlaceholder: string; valuePlaceholder: string;
}) {
  const set = (at: number, patch: Partial<SessionMcpPair>) => onChange(rows.map((row, i) => (i === at ? { ...row, ...patch } : row)));
  return <div className="session-mcp-field" role="group" aria-label={label}>
    <span>{label}</span>
    {rows.map((row, i) => <div key={i} className="session-mcp-pair">
      <input value={row.name} onChange={event => set(i, { name: event.target.value })} placeholder={namePlaceholder} aria-label={t('{0}: name', { 0: label })}
        autoCapitalize="none" autoComplete="off" spellCheck={false} />
      <input value={row.value} onChange={event => set(i, { value: event.target.value })} placeholder={valuePlaceholder} aria-label={t('{0}: value', { 0: row.name || label })}
        autoCapitalize="none" autoComplete="off" spellCheck={false} />
      <button type="button" className="session-mcp-remove" aria-label={t('Remove {0}', { 0: row.name || label })} onClick={() => onChange(rows.filter((_, at) => at !== i))}>×</button>
      {looksLikeBareToken(row) && <small>{t('Most servers want “Bearer ” in front of the token.')}</small>}
    </div>)}
    <Button type="button" variant="ghost" size="sm" onClick={() => onChange([...rows, { name: '', value: '' }])}>+ {addLabel}</Button>
  </div>;
}

function McpForm({ server, hosts, onSaved, onCancel }: {
  server: SessionMcpServer | null;
  hosts: SessionMcpHost[];
  /** Sends the form and resolves once the list shows the result. */
  onSaved: (input: SessionMcpServerInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<McpDraft>(() => (server ? draftOf(server, hosts) : newDraft()));
  const [pasting, setPasting] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const set = (patch: Partial<McpDraft>) => setDraft(current => ({ ...current, ...patch }));
  useEffect(() => {
    form.current?.scrollIntoView?.({ block: 'nearest' });
    form.current?.querySelector('input')?.focus({ preventScroll: true });
  }, []);

  function fillFrom(text: string) {
    if (!text.trim()) return;
    const [first, ...more] = readMcpSettings(text);
    if (!first) { setNotice(t('No MCP server was found in this text.')); return; }
    set({ ...first, name: first.name || draft.name, hostIds: draft.hostIds });
    setPasting(false);
    form.current?.querySelector('input')?.focus();
    setNotice(more.length ? t('Filled in {0}. Add the others one by one: {1}', { 0: first.name, 1: names(more.map(one => one.name)) }) : t('Filled in. Replace sample values with your own before saving.'));
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const input = draftInput(draft);
    if (!input) { setError(t('A quote in the command is not closed.')); return; }
    setBusy(true);
    setError('');
    try { await onSaved(input); } catch (failure) {
      setError(mcpInputError(failure));
      setBusy(false);
    }
  }

  const chosen = draft.hostIds;
  return <form ref={form} className="session-mcp-form" onSubmit={save} aria-label={server ? t('Edit {0}', { 0: server.name }) : t('Add an MCP server')}>
    <fieldset disabled={busy}>
      <div className="session-mcp-form-head">
        <h2>{server ? t('Edit {0}', { 0: server.name }) : t('Add an MCP server')}</h2>
        <Button type="button" variant="secondary" size="sm" aria-expanded={pasting} onClick={() => setPasting(!pasting)}>{t('Paste settings (JSON)')}</Button>
      </div>
      {pasting && <label className="session-mcp-field">{t('The JSON from the server’s guide')}
        <textarea rows={5} spellCheck={false} placeholder={'{ "mcpServers": { "name": { "url": "https://…" } } }'} onChange={event => fillFrom(event.target.value)} /></label>}
      {notice && <p role="status">{notice}</p>}
      <label className="session-mcp-field">{t('Name')}
        <input value={draft.name} onChange={event => set({ name: event.target.value })} required maxLength={32} autoCapitalize="none" autoComplete="off" spellCheck={false} placeholder="my-server" /></label>
      <label className="session-mcp-field">{t('Connection type')}
        <select value={draft.transport} onChange={event => set({ transport: event.target.value as McpDraft['transport'] })}>
          <option value="http">{t('Address (HTTP)')}</option>
          <option value="sse">{t('Address (SSE, older servers)')}</option>
          <option value="stdio">{t('Command on the host')}</option>
        </select>
        {draft.transport === 'sse' && <small>{t('Codex and Hermes cannot use SSE. Choose HTTP when the server offers both.')}</small>}</label>
      {draft.transport === 'stdio' ? <>
        <label className="session-mcp-field">{t('Command')}
          <input value={draft.commandLine} onChange={event => set({ commandLine: event.target.value })} required autoCapitalize="none" autoComplete="off" spellCheck={false} placeholder="npx -y @example/mcp-server" />
          <small>{t('It has to be installed on every host that uses it.')}</small></label>
        <PairRows label={t('Variables')} addLabel={t('Add a variable')} rows={draft.env} onChange={env => set({ env })} namePlaceholder="API_TOKEN" valuePlaceholder={t('Value')} />
      </> : <>
        <label className="session-mcp-field">{t('Server address')}
          <input value={draft.url} onChange={event => set({ url: event.target.value })} required inputMode="url" autoCapitalize="none" autoComplete="off" spellCheck={false} placeholder="https://example.com/mcp" /></label>
        <PairRows label={t('Headers (login)')} addLabel={t('Add a header')} rows={draft.headers} onChange={headers => set({ headers })} namePlaceholder="Authorization" valuePlaceholder="Bearer …" />
      </>}
      {hosts.length > 1 && <div className="session-mcp-field" role="group" aria-label={t('Hosts')}>
        <span>{t('Hosts')}</span>
        <label className="session-mcp-check"><input type="radio" name="session-mcp-hosts" checked={!chosen} onChange={() => set({ hostIds: null })} />{t('All hosts, also new ones')}</label>
        <label className="session-mcp-check"><input type="radio" name="session-mcp-hosts" checked={!!chosen} onChange={() => set({ hostIds: [] })} />{t('Only the chosen ones')}</label>
        {chosen && <div className="session-mcp-hosts">{hosts.map(host => <label key={host.id} className="session-mcp-check">
          <input type="checkbox" checked={chosen.includes(host.id)} onChange={event => set({ hostIds: event.target.checked ? [...chosen, host.id] : chosen.filter(id => id !== host.id) })} />{host.name}</label>)}</div>}
      </div>}
      {error && <p role="alert">{error}</p>}
      <div className="session-mcp-buttons">
        <Button type="submit" loading={busy}>{t('Save')}</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>{t('Cancel')}</Button>
      </div>
    </fieldset>
  </form>;
}

function CheckResult({ result }: { result: Checks[string] | undefined }) {
  const { hasPermission } = useAuth();
  if (!result) return null;
  if (result === 'running') return <p role="status">{t('Connecting from your hosts…')}</p>;
  if (!Array.isArray(result)) return <p className="session-mcp-bad">{result.error}</p>;
  const { ok, failed, offline, outdated, tools } = summarizeCheck(result);
  return <div className="session-mcp-result">
    {!result.length && <p>{t('No host gets this server.')}</p>}
    {!!ok.length && <p className="session-mcp-ok">{t('Works on {0}', { 0: names(ok) })}</p>}
    {failed.map(({ hosts, reason }) => <p key={reason} className="session-mcp-bad">{names(hosts)}: {reason}</p>)}
    {!!outdated.length && <p className="session-mcp-bad">{t('{0}: Agent Manager has to be updated first.', { 0: names(outdated) })}
      {hasPermission('admin.access') && <> <Link to="/hosts">{t('Host management')}</Link></>}</p>}
    {!!offline.length && <p>{t('Offline now: {0}', { 0: names(offline) })}</p>}
    {!!tools.length && <details><summary>{t('Tools ({0})', { 0: tools.length })}</summary><p>{names(tools)}</p></details>}
  </div>;
}

function SessionMcpServers({ accountId }: { accountId: string }) {
  const confirm = useConfirm();
  const [calls] = useState(() => api.sessionMcp(accountId));
  const [data, setData] = useState<{ servers: SessionMcpServer[]; hosts: SessionMcpHost[] }>();
  const [checks, setChecks] = useState<Checks>({});
  const [editing, setEditing] = useState<string | null>(null); // a server id, or 'new'
  const [help, setHelp] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const latest = useRef<Record<string, number>>({});

  // A slower answer about an older definition must not replace a newer one.
  const check = useCallback(async (id: string) => {
    const turn = latest.current[id] = (latest.current[id] ?? 0) + 1;
    const show = (result: Checks[string]) => { if (latest.current[id] === turn) setChecks(all => ({ ...all, [id]: result })); };
    show('running');
    try { show((await calls.check(id)).hosts); } catch (failure) { show({ error: mcpInputError(failure) }); }
  }, [calls]);

  const load = useCallback(async () => {
    setError('');
    try {
      const { servers, hosts } = await calls.list();
      setData({ servers, hosts });
      for (const server of servers) if (server.enabled && !server.unreadable) void check(server.id);
    } catch (failure) { setError((failure as Error).message); }
  }, [calls, check]);
  useEffect(() => { void load(); }, [load]);

  const put = (server: SessionMcpServer) => setData(current => current && {
    ...current, servers: [...current.servers.filter(one => one.id !== server.id), server].sort((a, b) => a.name.localeCompare(b.name)),
  });

  async function save(input: SessionMcpServerInput) {
    const server = await (editing === 'new' ? calls.create(input) : calls.update(editing!, input));
    put(server);
    setEditing(null);
    setSaved(true);
    if (server.enabled) void check(server.id);
  }

  async function act(work: () => Promise<void>) {
    setError('');
    setSaved(false);
    try { await work(); } catch (failure) { setError(mcpInputError(failure)); }
  }

  const toggle = (server: SessionMcpServer) => act(async () => {
    const changed = await calls.update(server.id, { enabled: !server.enabled });
    put(changed);
    setSaved(true);
    if (changed.enabled && !changed.unreadable) void check(changed.id);
  });

  const remove = (server: SessionMcpServer) => act(async () => {
    if (!await confirm({ title: t('Remove {0}?', { 0: server.name }), message: t('Sessions that start from now on will not have it.'), confirmLabel: t('Remove') })) return;
    await calls.remove(server.id);
    setData(current => current && { ...current, servers: current.servers.filter(one => one.id !== server.id) });
  });

  const open = (id: string) => { setEditing(id); setSaved(false); setError(''); };

  if (!data) return error ? <ErrorState message={error} onRetry={() => void load()} /> : <p role="status" className="session-mcp-loading">{t('Loading…')}</p>;
  const { servers, hosts } = data;
  return <div className="session-mcp">
    <div className="session-mcp-bar">
      <div className="session-mcp-title">
        <h2>{t('For every session')}</h2>
        <button type="button" className="session-mcp-help" aria-expanded={help} aria-controls="session-mcp-help" aria-label={t('About session MCP servers')} onClick={() => setHelp(!help)}>?</button>
      </div>
      {editing !== 'new' && <Button onClick={() => open('new')}>{t('Add an MCP server')}</Button>}
    </div>
    {help && <div id="session-mcp-help" className="session-mcp-help-text">
      <p>{t('Every session, ticket, chat and mission on your hosts starts with these servers, in Claude, Codex, OpenCode and Hermes.')}</p>
      <p>{t('A session that is already running gets a change after you restart it. A CLI you start yourself in a terminal does not get these servers.')}</p>
      <p>{t('The tools of each server take up room in every session. Add only what you need everywhere.')}</p>
    </div>}
    {saved && <p role="status" className="session-mcp-saved">{t('Saved. New sessions start with it; restart a running session to apply it there.')}</p>}
    {error && <p role="alert">{error}</p>}
    {editing === 'new' && <McpForm server={null} hosts={hosts} onSaved={save} onCancel={() => setEditing(null)} />}
    {!servers.length && editing !== 'new' && <p className="session-mcp-empty">{t('No MCP server yet. Add one here, and you no longer have to set it up on each computer and in each CLI.')}</p>}
    {!!servers.length && <ul>{servers.map(server => (editing === server.id
      ? <li key={server.id}><McpForm server={server} hosts={hosts} onSaved={save} onCancel={() => setEditing(null)} /></li>
      : <li key={server.id} className="session-mcp-server" data-off={!server.enabled || undefined}>
        <div className="session-mcp-row">
          <input type="checkbox" role="switch" className="session-mcp-switch" checked={server.enabled} aria-label={t('Use {0}', { 0: server.name })} onChange={() => void toggle(server)} />
          <div className="session-mcp-name">
            <strong>{server.name}</strong>
            <span title={where(server)}>{where(server)}</span>
            {server.host_ids && <span>{t('Only on {0}', { 0: names(hosts.filter(host => server.host_ids!.includes(host.id)).map(host => host.name)) || t('removed hosts') })}</span>}
          </div>
          <div className="session-mcp-buttons">
            {server.enabled && !server.unreadable && <Button variant="secondary" disabled={checks[server.id] === 'running'} onClick={() => void check(server.id)}>{t('Check connection')}</Button>}
            <Button variant="secondary" onClick={() => open(server.id)}>{t('Edit')}</Button>
            <ComposerAddMenu glyph="⋯" returnFocus label={t('More actions for {name}', { name: server.name })} items={[{ id: 'remove', icon: '🗑', label: t('Remove'), danger: true, onSelect: () => void remove(server) }]} />
          </div>
        </div>
        {server.unreadable ? <p className="session-mcp-bad">{t('AWB can no longer read this entry. Open it and enter it again.')}</p>
          : server.enabled ? <CheckResult result={checks[server.id]} /> : <p>{t('Off. No session gets it.')}</p>}
      </li>))}</ul>}
  </div>;
}

const where = (server: SessionMcpServer) => (server.transport === 'stdio' ? [server.command, ...server.args].join(' ') : server.url);

export default function SessionMcpPage() {
  useLocale();
  const { currentAccountId, hasPermission } = useAuth();
  return <div className="session-mcp-page">
    <PageHeader title={t('Session MCP servers')} description={t('Add an MCP server once and use it in every session.')} />
    <div className="session-mcp-scroll">
      {hasPermission('agent_sessions.use')
        ? currentAccountId && <SessionMcpServers key={currentAccountId} accountId={currentAccountId} />
        : <PermissionNotice message={t('You need permission to use Agent Sessions for this page.')} />}
    </div>
  </div>;
}
