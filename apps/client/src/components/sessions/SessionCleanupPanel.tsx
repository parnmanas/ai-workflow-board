import React, { useEffect, useState } from 'react';
import { api } from '../../api';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useToast } from '../../contexts/ToastContext';
import { AGENT_SESSIONS_CHANGED_EVENT } from '../../hooks/useAgentSessionsNav';
import { useLocale } from '../../i18n/react';
import { t } from '../../i18n/core';
import { Button } from '../common';
import { SessionMenuItem } from './SessionHeaderMenu';

type Policy = { enabled: boolean; days: number; trash_days: number };
type Settings = { account: Policy; override: Policy | null; effective: Policy; hosts: { id: string; name: string }[] };
type Stats = { at: string; count: number; size_bytes: number; skipped: Record<string, number>; purged: number; purged_bytes: number };
type Row = { session_id: string; title: string; cli: string; last_used_at: string; size_bytes: number; expires_at?: string; trash_id?: string; state?: string };
type Trash = { items: Row[]; last?: Stats };
type Preview = Stats & { items: Row[]; first_run: boolean };

function size(bytes: number) {
  return bytes >= 1e9 ? (bytes / 1e9).toFixed(2) + ' GB' : bytes >= 1e6 ? (bytes / 1e6).toFixed(1) + ' MB' : Math.ceil(bytes / 1000) + ' KB';
}

export function SessionPin({ managerId, cli, sessionId }: { managerId: string; cli: string; sessionId: string }) {
  useLocale();
  const [pinned, setPinned] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const { showToast } = useToast();
  const update = (value?: boolean) => api.sessionCleanup<{ pinned: boolean }>({ action: 'pin', manager_id: managerId, cli, session_id: sessionId, pinned: value });
  useEffect(() => {
    let valid = true;
    void update().then(r => { if (valid) setPinned(r.pinned); }).catch(() => undefined);
    return () => { valid = false; };
  }, [managerId, cli, sessionId]);
  return <SessionMenuItem icon={pinned ? '★' : '☆'} label={pinned ? t('Unpin session') : t('Keep session (pin)')}
    pressed={!!pinned} disabled={saving || pinned === undefined} onSelect={() => {
      setSaving(true);
      void update(!pinned).then(r => setPinned(r.pinned)).catch(e => showToast(e.message, 'error')).finally(() => setSaving(false));
    }} />;
}

function Summary({ stats }: { stats: Stats }) {
  const reasons: Record<string, string> = {
    recent: t('Recently used'), operator: t('Operator'), running: t('Running'), pending: t('Pending'), pinned: t('Pinned'),
    failed: t('Failed'), work: t('Work in progress'), unknown: t('Unverified'), unreadable: t('Unreadable'),
    unsafe: t('Unsafe path'), ambiguous: t('Duplicate'), conflict: t('Conflict'), stale: t('Changed'), owner: t('Other account'),
  };
  return <div className="sc-stats">
    <strong>{t('{0} sessions', { 0: stats.count })} · {size(stats.size_bytes)}</strong>
    {stats.purged > 0 && <span>{t('Permanently deleted')} {stats.purged} · {size(stats.purged_bytes)}</span>}
    <div className="sc-reasons">{Object.entries(stats.skipped).map(([key, n]) => <span key={key}>{reasons[key] || key} {n}</span>)}</div>
  </div>;
}

export default function SessionCleanupPanel() {
  const locale = useLocale();
  const confirm = useConfirm();
  const { showToast } = useToast();
  const [settings, setSettings] = useState<Settings>();
  const [host, setHost] = useState('');
  const [draft, setDraft] = useState<Policy>();
  const [inherit, setInherit] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [trash, setTrash] = useState<Trash>();
  const [view, setView] = useState<'last'|'preview'|'trash'>('last');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const format = (at: string) => new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const request = <T,>(action: string, fields = {}) => api.sessionCleanup<T>({ action, manager_id: host || undefined, ...fields });
  const fill = (data: Settings) => {
    setSettings(data);
    setDraft(data.effective);
    setInherit(!!host && !data.override);
  };
  useEffect(() => {
    let current = true;
    setBusy(true); setError(''); setPreview(undefined); setTrash(undefined); setDraft(undefined); setView('last');
    void request<Settings>('get').then(async data => {
      if (!current) return;
      fill(data);
      if (host) {
        const list = await request<Trash>('trash');
        if (current) setTrash(list);
      }
    }).catch(e => { if (current) setError(e.message); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [host]);

  const dirty = draft && settings && (inherit !== (!!host && !settings.override) || (!inherit &&
    (draft.days !== settings.effective.days || draft.trash_days !== settings.effective.trash_days || draft.enabled !== settings.effective.enabled)));
  const rows = view === 'trash' ? trash?.items : view === 'preview' ? preview?.items : undefined;
  const selectedName = settings?.hosts.find(h => h.id === host)?.name;
  const change = async (action: 'set'|'preview'|'run'|'restore', trash_id?: string) => {
    if (!draft) return;
    if (action === 'run' && !(await confirm({
      title: t('Clean up now'), message: <>{selectedName} · {preview && t('{0} sessions', { 0: preview.count })}
        <p>{!draft.trash_days && !preview?.first_run ? t('This permanently deletes the selected sessions.') : t('Sessions will move to trash. Expired trash will be permanently deleted.')}</p></>,
      confirmLabel: t('Clean up now'), danger: true,
    }))) return;
    setBusy(true); setError('');
    try {
      if (action === 'set') {
        fill(await request<Settings>('set', { policy: inherit ? null : draft }));
        setPreview(undefined); setView('last'); showToast(t('Saved'), 'success');
      } else if (action === 'preview') {
        setPreview(await request<Preview>('preview')); setView('preview');
      } else {
        await request(action, action === 'run' ? { candidates: preview?.items.map(r => r.cli + ':' + r.session_id) } : { trash_id });
        setPreview(undefined);
        window.dispatchEvent(new Event(AGENT_SESSIONS_CHANGED_EVENT));
        setView(action === 'run' ? 'last' : 'trash');
        setTrash(await request<Trash>('trash'));
        showToast(action === 'run' ? t('Cleanup complete') : t('Session restored'), 'success');
      }
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  };

  return <div className="session-cleanup">
    <div className="sc-heading">
      <label htmlFor="sc-host">{t('Session cleanup')}</label>
      <select id="sc-host" value={host} disabled={busy} onChange={e => setHost(e.target.value)}>
        <option value="">{t('Account defaults')}</option>
        {settings?.hosts.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
      </select>
    </div>
    {error && <p role="alert">{error}</p>}
    {draft && settings && <form onSubmit={e => { e.preventDefault(); void change('set'); }}>
      {host && <label className="sc-toggle"><input type="checkbox" disabled={busy} checked={inherit} onChange={e => {
        setInherit(e.target.checked); setDraft(e.target.checked ? settings.account : settings.effective);
      }} />{t('Use account defaults')}</label>}
      <fieldset disabled={busy || inherit}>
        <label className="sc-toggle"><input type="checkbox" checked={draft.enabled} onChange={e => setDraft({ ...draft, enabled: e.target.checked })} />{t('Automatic cleanup')}</label>
        <label>{t('Days since last use')}<input type="number" min="1" max="365" required value={Number.isNaN(draft.days) ? '' : draft.days}
          onChange={e => setDraft({ ...draft, days: e.target.valueAsNumber })} /></label>
        <label>{t('Days in trash')}<input type="number" min="0" max="365" required value={Number.isNaN(draft.trash_days) ? '' : draft.trash_days}
          onChange={e => setDraft({ ...draft, trash_days: e.target.valueAsNumber })} /></label>
      </fieldset>
      <div className="sc-footer">
        <span>{draft.trash_days === 0 ? t('Zero days deletes permanently. The first run keeps trash for 7 days.') : t('Runs daily. Active, pending, pinned and operator sessions are kept.')}</span>
        <Button type="submit" disabled={!dirty || busy}>{t('Save')}</Button>
      </div>
    </form>}
    {!host && settings && <p>{t('Choose a Host to preview cleanup, manage trash or change its settings.')}</p>}
    {host && trash && <section>
      <div className="sc-tools">
        <Button variant="secondary" disabled={busy || !!dirty} onClick={() => void change('preview')}>{t('Preview cleanup')}</Button>
        <Button disabled={busy || !!dirty || !preview} onClick={() => void change('run')}>{t('Clean up now')}</Button>
      </div>
      <div className="sc-tabs">
        <button aria-pressed={view === 'last'} onClick={() => setView('last')}>{t('Last cleanup')}</button>
        {preview && <button aria-pressed={view === 'preview'} onClick={() => setView('preview')}>{t('Preview')} ({preview.count})</button>}
        <button aria-pressed={view === 'trash'} onClick={() => setView('trash')}>{t('Trash')} ({trash.items.length})</button>
      </div>
      {view === 'last' && (trash.last ? <><time>{format(trash.last.at)}</time><Summary stats={trash.last} /></> : <p>{t('No cleanup runs yet.')}</p>)}
      {view === 'preview' && preview && <Summary stats={preview} />}
      {view === 'trash' && !rows?.length && <p>{t('Trash is empty.')}</p>}
      {rows?.map(r => <div key={r.trash_id || r.cli + r.session_id} className="sc-row">
        <div><strong>{r.title}</strong>
          <div className="sc-meta">{selectedName} · {r.cli} · {size(r.size_bytes)}</div>
          <div className="sc-meta">{t('Last used')} {format(r.last_used_at)}</div>
          {r.expires_at && <div className="sc-meta">{t('Expires')} {format(r.expires_at)}</div>}
        </div>
        {r.trash_id && <Button variant="secondary" disabled={busy || r.state === 'purging'} onClick={() => void change('restore', r.trash_id)}>{t('Restore')}</Button>}
      </div>)}
    </section>}
    {busy && <p role="status">{t('Loading…')}</p>}
  </div>;
}
