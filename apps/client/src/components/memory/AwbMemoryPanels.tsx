import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useToast } from '../../contexts/ToastContext';
import { tokens, alpha } from '../../tokens';
import type {
  AwbMemoryCopying, AwbMemoryEntry, AwbMemoryFolderState, AwbMemoryHostStatus, AwbMemoryIssue, AwbMemoryLimits, AwbMemoryOverview, AwbMemoryProposal, AwbMemoryScope, AwbMemoryVersion, Project,
} from '../../types';
import { Badge, Button, Card, Input, Modal, Select } from '../common';
import MemoryDiffView from './MemoryDiffView';
import { relativeTime } from './memoryState.logic';
import {
  copyingFolders, copyingInput, copyingNotice, draftFor, firstHost, folderRefKey, foldersLeftOut, entriesIn, normalizeReview, normalizeVersions, filedBecause, folderTail, hostState, hostsNeedingUpdate, indexLevel, indexSizeText, issueHasDiff, issueText, memoryNameError,
  scopeText, searchEntries, sourceText, targetError, targetOf, versionText, type MemoryNames, type MemoryView,
} from './awbMemory.logic';

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

const hintStyle: React.CSSProperties = { fontSize: 12.5, color: tokens.colors.textSecondary, lineHeight: 1.55 };
const linkButton: React.CSSProperties = { border: 'none', background: 'none', padding: 0, color: tokens.colors.accentSubtle, cursor: 'pointer', fontSize: 12, fontFamily: 'inherit' };
const preStyle: React.CSSProperties = {
  margin: 0, maxHeight: 220, overflow: 'auto', fontFamily: MONO, fontSize: 12, padding: '8px 10px', borderRadius: tokens.radii.md,
  border: `1px solid ${tokens.colors.border}`, color: tokens.colors.textSecondary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
};
const bodyStyle: React.CSSProperties = {
  width: '100%', minHeight: 240, boxSizing: 'border-box', resize: 'vertical', fontFamily: MONO, fontSize: 12.5, lineHeight: 1.6,
  padding: '10px 12px', borderRadius: tokens.radii.md, border: `1px solid ${tokens.colors.border}`, background: tokens.colors.surface, color: tokens.colors.textPrimary,
};

export interface MemoryContext {
  accountId: string;
  overview: AwbMemoryOverview;
  names: MemoryNames;
  projects: Project[];
  /** 계정 소유자만 바꿀 수 있다. */
  canEdit: boolean;
  reload: () => Promise<void>;
}

// ─── 기록 ─────────────────────────────────────────────────────────────────────

/** 한 항목의 기록. 줄을 펼치면 지금 글과 견줘 보고, 그 글과 자리로 되돌린다. `current` 가 null 이면 지워진 항목이다. */
function MemoryHistory({ ctx, entryId, current, onRestored }: { ctx: MemoryContext; entryId: string; current: string | null; onRestored: () => void }) {
  useLocale();
  const { showToast } = useToast();
  const [rows, setRows] = useState<AwbMemoryVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState('');
  const [bodies, setBodies] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    api.listAwbMemoryVersions(ctx.accountId, { entryId })
      .then((r) => { const rows = normalizeVersions(r); if (alive) { setRows(rows); if (current === null && rows[0]) void open(rows[0].id); } })
      .catch((err: any) => { if (alive) setError(err?.message || translate('Failed to load the history')); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx.accountId, entryId]);

  const open = async (id: string) => {
    setOpenId(id);
    if (bodies[id] !== undefined) return;
    try {
      const full = await api.getAwbMemoryVersion(ctx.accountId, id);
      setBodies((b) => ({ ...b, [id]: full.body || '' }));
    } catch (err: any) {
      setError(err?.message || translate('Failed to load the history'));
    }
  };

  const restore = async (v: AwbMemoryVersion) => {
    setBusy(true);
    try {
      await api.restoreAwbMemoryVersion(ctx.accountId, v.id);
      showToast(translate('Restored — AWB copies it to the hosts it applies to.'), 'success');
      onRestored();
    } catch (err: any) {
      showToast(err?.message || translate('Could not restore that version'), 'error');
    } finally {
      setBusy(false);
    }
  };

  if (error) return <div role="alert" style={{ fontSize: 12.5, color: tokens.colors.danger }}>{error}</div>;
  if (!rows) return <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{translate('Loading…')}</div>;
  if (!rows.length) return <div style={{ fontSize: 12.5, color: tokens.colors.textMuted }}>{translate('Nothing is recorded yet.')}</div>;
  return (
    <div style={{ display: 'grid', borderTop: `1px solid ${tokens.colors.border}` }}>
      {rows.map((v, i) => {
        const expanded = v.id === openId;
        const body = bodies[v.id];
        const isCurrent = i === 0 && current !== null;
        const said = (v.source === 'mcp' || v.source === 'proposal') && v.note;
        return (
          <div key={v.id} style={{ borderBottom: `1px solid ${tokens.colors.border}` }}>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => { if (expanded) setOpenId(''); else void open(v.id); }}
              style={{
                display: 'flex', flexWrap: 'wrap', gap: '2px 12px', alignItems: 'baseline', width: '100%', padding: '8px 4px', textAlign: 'left', cursor: 'pointer',
                border: 'none', background: 'transparent', fontFamily: 'inherit', fontSize: 12.5, color: tokens.colors.textPrimary,
              }}
            >
              <span style={{ flex: '1 1 240px', minWidth: 0, overflowWrap: 'anywhere' }}>
                {versionText(v, ctx.names, ctx.overview.entries.find((e) => e.id === v.replaced_by)?.name)}
                {isCurrent && <span style={{ marginLeft: 8, color: tokens.colors.textMuted }}>{translate('current')}</span>}
              </span>
              <span style={{ flex: '0 0 auto', fontSize: 11.5, color: tokens.colors.textMuted }}>{sourceText(v, ctx.names)} · {relativeTime(v.created_at)}</span>
            </button>
            {expanded && (
              <div style={{ display: 'grid', gap: 8, padding: '0 4px 10px' }}>
                {said && <div style={hintStyle}><b>{translate('Why')}:</b> {v.note}</div>}
                {v.action !== 'older' && (
                  <div style={{ fontSize: 12, color: tokens.colors.textMuted, overflowWrap: 'anywhere' }}>
                    <span style={{ fontFamily: MONO }}>{v.name}</span> · {scopeText(v, ctx.names)}{v.description ? ` · ${v.description}` : ''}
                  </div>
                )}
                {body === undefined ? (
                  <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{translate('Loading…')}</div>
                ) : current === null || body === current ? (
                  <pre style={preStyle}>{body}</pre>
                ) : (
                  <div style={{ display: 'grid', gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: tokens.colors.textMuted }}>{translate('Red is this version, green is the current text.')}</span>
                    <MemoryDiffView before={body} after={current} maxHeight={240} />
                  </div>
                )}
                {ctx.canEdit && !isCurrent && body !== undefined && (
                  <div><Button size="sm" variant="secondary" disabled={busy} onClick={() => void restore(v)}>{v.action === 'older' ? translate('Use this text') : translate('Restore this version')}</Button></div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function DeletedEntryModal({ ctx, version, onClose }: { ctx: MemoryContext; version: AwbMemoryVersion; onClose: (changed: boolean) => void }) {
  useLocale();
  return (
    <Modal isOpen onClose={() => onClose(false)} title={translate('{0} — deleted', { 0: version.name })} maxWidth={760} scrollBody>
      <MemoryHistory ctx={ctx} entryId={version.entry_id} current={null} onRestored={() => onClose(true)} />
    </Modal>
  );
}

// ─── 항목 하나를 만들고 고치는 창 ─────────────────────────────────────────────

interface Draft {
  id: string;
  name: string;
  description: string;
  hook: string;
  type: string;
  body: string;
  scope: AwbMemoryScope;
  project_id: string;
  host_id: string;
  folder: string;
}

function MemoryEntryModal({ ctx, entry, view, showHistory = false, onClose }: { ctx: MemoryContext; entry: AwbMemoryEntry | null; view: MemoryView; showHistory?: boolean; onClose: (changed: boolean) => void }) {
  useLocale();
  const confirm = useConfirm();
  const { showToast } = useToast();
  const [draft, setDraft] = useState<Draft>(() => ({
    id: entry?.id || '', name: entry?.name || '', description: entry?.description || '', hook: entry?.hook || '', type: entry?.type || '', body: '',
    ...(entry ? { scope: entry.scope, project_id: entry.project_id, host_id: entry.host_id, folder: entry.folder } : draftFor(view)),
  }));
  const [loading, setLoading] = useState(!!entry);
  const [stored, setStored] = useState('');
  const [history, setHistory] = useState(showHistory);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<Draft>) => { setDraft((d) => ({ ...d, ...patch })); setError(null); };

  useEffect(() => {
    if (!entry) return;
    let alive = true;
    api.getAwbMemoryEntry(ctx.accountId, entry.id)
      .then((full) => { if (alive) { setStored(full.body || ''); setDraft((d) => ({ ...d, body: full.body || '' })); } })
      .catch((err: any) => { if (alive) setError(err?.message || translate('Failed to load the entry')); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [ctx.accountId, entry]);

  const target = targetOf(draft.scope, draft);
  const problem = memoryNameError(draft.name) || targetError(target) || (!draft.body.trim() ? translate('Write the memory text.') : null);
  const host = ctx.overview.hosts.find((h) => h.host_id === draft.host_id);
  // 그 호스트에서 AWB 가 아는 폴더 — 프로젝트 폴더는 프로젝트로, 그 밖은 경로로 묶는다.
  const folderOptions = (host?.folders || []).map((f) => ({ value: f.project_id ? `p:${f.project_id}` : `f:${f.folder}`, label: `${f.label} — ${f.folder}` }));
  const folderValue = draft.project_id ? `p:${draft.project_id}` : draft.folder ? `f:${draft.folder}` : '';
  const customFolder = draft.scope === 'local' && !draft.project_id && !!draft.folder && !folderOptions.some((o) => o.value === folderValue);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const body = { name: draft.name.trim(), description: draft.description, hook: draft.hook, type: draft.type, body: draft.body, ...target };
      if (draft.id) await api.updateAwbMemoryEntry(ctx.accountId, draft.id, body);
      else await api.createAwbMemoryEntry(ctx.accountId, body);
      showToast(translate('Saved — AWB copies it to the hosts it applies to.'), 'success');
      onClose(true);
    } catch (err: any) {
      setError(err?.message || translate('Save failed'));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!(await confirm({
      title: translate('Delete this memory entry?'),
      message: translate('"{0}" is removed from AWB and its copy is deleted on every host. A copy that was edited on a host since is kept and listed under Review. You can restore it later from Review → Recent changes.', { 0: draft.name }),
      confirmLabel: translate('Delete'),
    }))) return;
    setSaving(true);
    try {
      await api.deleteAwbMemoryEntry(ctx.accountId, draft.id);
      showToast(translate('Deleted.'), 'success');
      onClose(true);
    } catch (err: any) {
      setError(err?.message || translate('Delete failed'));
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={() => onClose(false)}
      title={entry ? translate('Edit memory entry') : translate('New memory entry')}
      maxWidth={760}
      scrollBody
      footer={(
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          {entry && ctx.canEdit && <Button size="sm" variant="danger" disabled={saving} onClick={() => void remove()}>{translate('Delete')}</Button>}
          <span style={{ marginLeft: 'auto' }} />
          <Button size="sm" variant="secondary" onClick={() => onClose(false)}>{ctx.canEdit ? translate('Cancel') : translate('Close')}</Button>
          {ctx.canEdit && <Button size="sm" variant="primary" disabled={saving || loading || !!problem} onClick={() => void save()}>{saving ? translate('Saving…') : translate('Save')}</Button>}
        </div>
      )}
    >
      <div style={{ display: 'grid', gap: 12 }}>
        <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
          <Input label={translate('Name')} value={draft.name} disabled={!ctx.canEdit} onChange={(e) => set({ name: e.target.value })} placeholder="deploy-flow" />
          <Select
            label={translate('Kind')}
            value={draft.type}
            disabled={!ctx.canEdit}
            onChange={(e) => set({ type: e.target.value })}
            options={[
              { value: '', label: translate('Not set') },
              { value: 'user', label: translate('About the user') },
              { value: 'feedback', label: translate('How to work (feedback)') },
              { value: 'project', label: translate('About the work') },
              { value: 'reference', label: translate('Where to find things') },
            ]}
          />
        </div>
        <Input
          label={translate('One-line description')}
          value={draft.description}
          disabled={!ctx.canEdit}
          maxLength={ctx.overview.limits.description}
          onChange={(e) => set({ description: e.target.value })}
          placeholder={translate('What a session sees in the index — say when this is worth reading')}
        />
        {entry?.hook && (
          <Input
            label={translate('Index line')}
            value={draft.hook}
            disabled={!ctx.canEdit}
            maxLength={ctx.overview.limits.hook}
            onChange={(e) => set({ hook: e.target.value })}
            placeholder={translate('Empty: the index shows the description')}
          />
        )}
        <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
          <Select
            label={translate('Applies to')}
            value={draft.scope}
            disabled={!ctx.canEdit}
            onChange={(e) => set({ scope: e.target.value as AwbMemoryScope })}
            options={[
              { value: 'shared', label: translate('Every host and project') },
              { value: 'project', label: translate('One project, on every host') },
              { value: 'host', label: translate('One host, in every folder') },
              { value: 'local', label: translate('One folder on one host') },
            ]}
          />
          {draft.scope === 'project' && (
            <Select label={translate('Project')} value={draft.project_id} disabled={!ctx.canEdit} placeholder={translate('Choose…')} onChange={(e) => set({ project_id: e.target.value })} options={ctx.projects.map((p) => ({ value: p.id, label: p.name }))} />
          )}
          {(draft.scope === 'host' || draft.scope === 'local') && (
            <Select label={translate('Host')} value={draft.host_id} disabled={!ctx.canEdit} placeholder={translate('Choose…')} onChange={(e) => set({ host_id: e.target.value, project_id: '', folder: '' })} options={ctx.overview.hosts.map((h) => ({ value: h.host_id, label: h.name }))} />
          )}
          {draft.scope === 'local' && (
            <Select
              label={translate('Folder')}
              value={customFolder ? 'other' : folderValue}
              disabled={!ctx.canEdit || !draft.host_id}
              placeholder={translate('Choose…')}
              onChange={(e) => {
                const v = e.target.value;
                if (v.startsWith('p:')) set({ project_id: v.slice(2), folder: '' });
                else if (v.startsWith('f:')) set({ project_id: '', folder: v.slice(2) });
                else set({ project_id: '', folder: draft.folder || '/' });
              }}
              options={[...folderOptions, { value: 'other', label: translate('Another folder…') }]}
            />
          )}
        </div>
        {customFolder && (
          <Input label={translate('Folder path on that host')} value={draft.folder} disabled={!ctx.canEdit} onChange={(e) => set({ folder: e.target.value })} placeholder="/home/me/work" />
        )}
        {entry && (
          <div style={{ ...hintStyle, marginTop: -4 }}>
            <b>{translate('Why here')}:</b> {filedBecause(entry)}
            {entry.origin_folder && ` ${translate('A copy also stays in {0} on {1}, where it was written.', { 0: entry.origin_folder, 1: ctx.names.hosts.get(entry.origin_host_id) || translate('a removed host') })}`}
          </div>
        )}
        <div style={{ display: 'grid', gap: 4 }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: tokens.colors.textMuted, textTransform: 'uppercase' }}>{translate('Memory text')}</span>
          {loading
            ? <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{translate('Loading…')}</div>
            : <textarea value={draft.body} readOnly={!ctx.canEdit} onChange={(e) => set({ body: e.target.value })} spellCheck={false} style={bodyStyle} placeholder={translate('The fact or rule, then why it matters and how to apply it.')} />}
        </div>
        <div style={hintStyle}>
          {translate('AWB copies this into the auto memory of every host it applies to, and a CLI there may edit its copy — those edits come back here. Never put a password, token or key in memory.')}
        </div>
        {entry && (
          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', gap: '2px 12px', flexWrap: 'wrap', alignItems: 'baseline', fontSize: 11.5, color: tokens.colors.textMuted }}>
              <span>{translate('Last change')}: {sourceText(entry, ctx.names)} · {relativeTime(entry.updated_at)}</span>
              <button type="button" aria-expanded={history} style={linkButton} onClick={() => setHistory((v) => !v)}>{history ? translate('Hide history') : translate('Show history')}</button>
            </div>
            {history && !loading && <MemoryHistory ctx={ctx} entryId={entry.id} current={stored} onRestored={() => onClose(true)} />}
          </div>
        )}
        {(error || (ctx.canEdit && problem && (draft.name || draft.body))) && (
          <div role="alert" style={{ fontSize: 12.5, color: error ? tokens.colors.danger : tokens.colors.textMuted }}>{error || problem}</div>
        )}
      </div>
    </Modal>
  );
}

// ─── 한 범위의 항목 목록 ──────────────────────────────────────────────────────

export function MemoryEntriesCard({ ctx, view, title, hint, empty }: { ctx: MemoryContext; view: MemoryView; title: string; hint: string; empty: string }) {
  useLocale();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<AwbMemoryEntry | 'new' | null>(null);
  const all = useMemo(() => entriesIn(ctx.overview.entries, view), [ctx.overview.entries, view]);
  const rows = searchEntries(all, query);

  return (
    <Card style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <strong style={{ color: tokens.colors.textPrimary, fontSize: 15 }}>{title}</strong>
        <span style={{ fontSize: 12, color: tokens.colors.textMuted }}>{all.length === 1 ? translate('1 entry') : translate('{0} entries', { 0: all.length })}</span>
        {ctx.canEdit && <Button size="sm" variant="primary" style={{ marginLeft: 'auto' }} onClick={() => setEditing('new')}>{translate('New entry')}</Button>}
      </div>
      <div style={hintStyle}>{hint}</div>
      {all.length > 8 && (
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={translate('Filter by name or description')} aria-label={translate('Filter by name or description')} />
      )}
      {all.length === 0 ? (
        <div style={{ fontSize: 12.5, color: tokens.colors.textMuted, padding: '6px 0' }}>{empty}</div>
      ) : rows.length === 0 ? (
        <div style={{ fontSize: 12.5, color: tokens.colors.textMuted, padding: '6px 0' }}>{translate('Nothing matches that filter.')}</div>
      ) : (
        <div style={{ display: 'grid', borderTop: `1px solid ${tokens.colors.border}` }}>
          {rows.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => setEditing(entry)}
              style={{
                display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '2px 14px', textAlign: 'left', width: '100%', padding: '9px 4px', cursor: 'pointer',
                border: 'none', borderBottom: `1px solid ${tokens.colors.border}`, background: 'transparent', fontFamily: 'inherit',
              }}
            >
              <span style={{ flex: '0 1 250px', minWidth: 0, fontFamily: MONO, fontSize: 12.5, fontWeight: 600, color: tokens.colors.textPrimary, overflowWrap: 'anywhere' }}>{entry.name}</span>
              <span style={{ flex: '1 1 280px', minWidth: 0, fontSize: 12.5, color: tokens.colors.textSecondary, overflowWrap: 'anywhere' }}>
                {entry.description || entry.hook || <i style={{ color: tokens.colors.textMuted }}>{translate('No description')}</i>}
              </span>
              <span style={{ flex: '0 1 auto', minWidth: 0, fontSize: 11, color: tokens.colors.textMuted }}>
                {entry.scope === 'local' && <span style={{ marginRight: 8, color: tokens.colors.accentSubtle }}>{scopeText(entry, ctx.names)}</span>}
                {relativeTime(entry.updated_at)}
              </span>
            </button>
          ))}
        </div>
      )}
      {editing && (
        <MemoryEntryModal
          ctx={ctx}
          view={view}
          entry={editing === 'new' ? null : editing}
          onClose={(changed) => { setEditing(null); if (changed) void ctx.reload(); }}
        />
      )}
    </Card>
  );
}

// ─── 호스트 ───────────────────────────────────────────────────────────────────

const TONE_COLOR = { success: tokens.colors.success, warning: tokens.colors.warning, danger: tokens.colors.danger, neutral: tokens.colors.textMuted } as const;

function IndexSize({ folder, limits }: { folder: AwbMemoryFolderState; limits: AwbMemoryLimits }) {
  useLocale();
  const level = indexLevel(folder, limits);
  const text = `MEMORY.md ${indexSizeText(folder, limits)}`;
  if (level === 'ok') return <span style={{ fontSize: 11.5, color: tokens.colors.textMuted }}>{text}</span>;
  return (
    <span title={level === 'over'
      ? translate('Claude reads MEMORY.md only up to this size — the rest is not loaded. Merge or remove entries for this folder.')
      : translate('Close to the size Claude reads from MEMORY.md. Merge or remove entries before the index is cut off.')}
    >
      <b style={{ fontSize: 11.5, color: level === 'over' ? tokens.colors.danger : tokens.colors.warning }}>{text}</b>
    </span>
  );
}

const copyingLabel = (mode: AwbMemoryCopying['mode']) => (mode === 'all' ? translate('Every folder') : mode === 'projects' ? translate('Chosen projects') : translate('Off'));

/** 호스트로 복사하는 스위치. 켜면 호스트의 파일이 바뀌므로 계정마다 켠다 — 정해진 뒤에는 한 줄로 접는다. */
function CopyingCard({ ctx }: { ctx: MemoryContext }) {
  useLocale();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const saved = ctx.overview.copying;
  const keyOf = (v: Omit<AwbMemoryCopying, 'paused_hosts'>) => [v.mode, ...[...v.project_ids].sort(), ...v.other_folders.map(folderRefKey).sort(), '-', ...v.paused_folders.map(folderRefKey).sort()].join('\n');
  const savedKey = keyOf(saved);
  const [mode, setMode] = useState(saved.mode);
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(saved.project_ids));
  const [others, setOthers] = useState<Set<string>>(() => new Set(saved.other_folders.map(folderRefKey)));
  const [leftOut, setLeftOut] = useState<Set<string>>(() => new Set(saved.paused_folders.map(folderRefKey)));
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const revert = () => {
    setMode(saved.mode);
    setChosen(new Set(saved.project_ids));
    setOthers(new Set(saved.other_folders.map(folderRefKey)));
    setLeftOut(new Set(saved.paused_folders.map(folderRefKey)));
  };
  // 화면은 가끔 다시 읽는다 — 저장된 값이 실제로 바뀐 때만 고르던 것을 되돌린다.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(revert, [savedKey]);

  const next = copyingInput(ctx.overview, { mode, projects: chosen, others, leftOut });
  const changed = keyOf(next) !== savedKey;
  const outdated = hostsNeedingUpdate(ctx.overview.hosts);
  const open = editing || saved.mode === 'off';

  const save = async () => {
    if (mode !== 'off' && !(await confirm({
      title: translate('Turn on copying?'),
      message: translate('On every connected host, AWB reads the CLI memory in these folders, files what it finds as entries, and replaces those files with its own copies. Files with a password, token or key are left alone. Each host keeps a backup of every file AWB changes; turning copying off later does not put the old files back.'),
      confirmLabel: translate('Turn on'),
    }))) return;
    setBusy(true);
    try {
      await api.setAwbMemoryCopying(ctx.accountId, next);
      setEditing(false);
      await ctx.reload();
    } catch (err: any) {
      showToast(err?.message || translate('Save failed'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const options: Array<[AwbMemoryCopying['mode'], string]> = [
    ['off', translate('Entries stay in AWB. Agents AWB starts read them; the CLI memory on hosts is neither read nor changed.')],
    ['projects', translate('The folders of the projects you choose. They receive shared and host entries too.')],
    ['all', translate('Every project folder on every host, and your operator and work folders. Projects you add later are included.')],
  ];

  return (
    <Card style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '4px 10px', flexWrap: 'wrap' }}>
        <strong style={{ color: tokens.colors.textPrimary, fontSize: 15 }}>{translate('Copy to hosts')}</strong>
        <span style={{ fontSize: 12.5, color: tokens.colors.textSecondary, minWidth: 0, overflowWrap: 'anywhere' }}>
          {copyingLabel(saved.mode)}
          {saved.mode === 'projects' && ` — ${copyingFolders(saved, ctx.names)}`}
          {saved.mode === 'all' && saved.paused_folders.length > 0 && ` — ${translate('left out: {0}', { 0: foldersLeftOut(saved, ctx.names) })}`}
        </span>
        {ctx.canEdit && !open && <button type="button" style={{ ...linkButton, marginLeft: 'auto' }} onClick={() => setEditing(true)}>{translate('Change…')}</button>}
      </div>
      {open && (
        <div role="radiogroup" aria-label={translate('Copy to hosts')} style={{ display: 'grid', gap: 8 }}>
          {options.map(([value, hint]) => (
            <div key={value}>
              <label style={{ display: 'flex', gap: 8, alignItems: 'baseline', cursor: ctx.canEdit ? 'pointer' : 'default' }}>
                <input type="radio" name="awb-memory-copying" checked={mode === value} disabled={!ctx.canEdit || busy} onChange={() => setMode(value)} />
                <span style={{ minWidth: 0 }}>
                  <span style={{ fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary }}>{copyingLabel(value)}</span>
                  <span style={{ ...hintStyle, display: 'block' }}>{hint}</span>
                </span>
              </label>
              {value === 'projects' && mode === 'projects' && (
                <div style={{ display: 'grid', gap: '4px 14px', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', maxHeight: 220, overflowY: 'auto', padding: '6px 0 2px 24px' }}>
                  {ctx.projects.map((p) => (
                    <label key={p.id} style={{ display: 'flex', gap: 6, alignItems: 'baseline', fontSize: 12.5, color: tokens.colors.textSecondary, minWidth: 0, overflowWrap: 'anywhere' }}>
                      <input
                        type="checkbox"
                        checked={chosen.has(p.id)}
                        disabled={!ctx.canEdit || busy}
                        onChange={(e) => setChosen((prev) => { const out = new Set(prev); if (e.target.checked) out.add(p.id); else out.delete(p.id); return out; })}
                      />
                      {p.name}
                    </label>
                  ))}
                </div>
              )}
              {value !== 'off' && mode === value && ctx.overview.other_folders.length > 0 && (
                <div style={{ display: 'grid', gap: '4px 14px', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', padding: '8px 0 2px 24px' }}>
                  <span style={{ ...hintStyle, gridColumn: '1 / -1' }}>
                    {translate('Operator folders and the work folders you added')}
                    {value === 'all' && ` — ${translate('uncheck one to leave its memory alone')}`}
                  </span>
                  {ctx.overview.other_folders.map((f) => (
                    <label key={folderRefKey(f)} title={f.path} style={{ display: 'flex', gap: 6, alignItems: 'baseline', fontSize: 12.5, color: tokens.colors.textSecondary, minWidth: 0, overflowWrap: 'anywhere' }}>
                      <input
                        type="checkbox"
                        checked={value === 'all' ? !leftOut.has(folderRefKey(f)) : others.has(folderRefKey(f))}
                        disabled={!ctx.canEdit || busy}
                        onChange={(e) => {
                          const add = value === 'all' ? !e.target.checked : e.target.checked;
                          (value === 'all' ? setLeftOut : setOthers)((prev) => { const out = new Set(prev); if (add) out.add(folderRefKey(f)); else out.delete(folderRefKey(f)); return out; });
                        }}
                      />
                      {f.label} — {ctx.names.hosts.get(f.host_id) || translate('a removed host')}
                    </label>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {outdated.length > 0 && (
        <div style={{ ...hintStyle, color: tokens.colors.warning }}>
          {translate('Needs a newer agent-manager before memory can be copied: {0}.', { 0: outdated.join(', ') })}{' '}
          <button type="button" style={linkButton} onClick={() => navigate('/hosts')}>{translate('Open Runtime Hosts →')}</button>
        </div>
      )}
      {ctx.canEdit && open && (editing || changed) && (
        <div style={{ display: 'flex', gap: 8 }}>
          <Button size="sm" variant="primary" disabled={busy || !changed || (mode === 'projects' && chosen.size === 0 && others.size === 0)} onClick={() => void save()}>{busy ? translate('Saving…') : translate('Save')}</Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => { revert(); setEditing(false); }}>{translate('Cancel')}</Button>
        </div>
      )}
    </Card>
  );
}

function HostCard({ ctx, host, canBrowseFiles }: { ctx: MemoryContext; host: AwbMemoryHostStatus; canBrowseFiles: boolean }) {
  useLocale();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [path, setPath] = useState('');
  const [label, setLabel] = useState('');
  const [adding, setAdding] = useState(false);
  const state = hostState(host);
  const registered = ctx.overview.folders.filter((f) => f.host_id === host.host_id);
  // 아직 맞춘 적이 없으면 더한 작업 폴더가 상태에 없다 — 더한 것이 사라져 보이지 않게 함께 보인다.
  const folders: AwbMemoryFolderState[] = [
    ...host.folders,
    ...registered.filter((r) => !host.folders.some((f) => f.folder === r.path))
      .map((r) => ({ folder: r.path, project_id: null, label: r.label || folderTail(r.path), memory_dir: '', entries: 0, index_lines: 0, managed_lines: 0, withheld: 0 })),
  ];
  const others = host.other_dirs.reduce((sum, d) => sum + d.files, 0);

  const sync = async () => {
    setBusy(true);
    try {
      const out = await api.syncAwbMemory(ctx.accountId, host.host_id);
      const r = Array.isArray(out?.results) ? out.results[0] : undefined;
      showToast(r?.status === 'synced'
        ? translate('Synced — {0} written, {1} removed, {2} taken in from the host.', { 0: r.written, 1: r.deleted, 2: r.ingested })
        : r?.error || translate('The host is not in sync yet.'), r?.status === 'synced' ? 'success' : 'error');
      await ctx.reload();
    } catch (err: any) {
      showToast(err?.message || translate('Sync failed'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const copying = ctx.overview.copying;
  const paused = copying.paused_hosts.includes(host.host_id);
  const setPaused = async (pause: boolean) => {
    if (!pause && !(await confirm({
      title: translate('Resume copying on {0}?', { 0: host.name }),
      message: translate('AWB reads the CLI memory in this host\'s folders again, files what it finds as entries, and replaces those files with its own copies. The host keeps a backup of every file AWB changes.'),
      confirmLabel: translate('Resume copying'),
    }))) return;
    setBusy(true);
    try {
      await api.setAwbMemoryCopying(ctx.accountId, { paused_hosts: pause ? [...copying.paused_hosts, host.host_id] : copying.paused_hosts.filter((id) => id !== host.host_id) });
      await ctx.reload();
    } catch (err: any) {
      showToast(err?.message || translate('Save failed'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const addFolder = async () => {
    setBusy(true);
    try {
      await api.addAwbMemoryFolder(ctx.accountId, { host_id: host.host_id, path, label });
      setPath(''); setLabel(''); setAdding(false);
      await ctx.reload();
    } catch (err: any) {
      showToast(err?.message || translate('Could not add that folder'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const removeFolder = async (id: string) => {
    setBusy(true);
    try {
      await api.removeAwbMemoryFolder(ctx.accountId, id);
      await ctx.reload();
    } catch (err: any) {
      showToast(err?.message || translate('Could not remove that folder'), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px 10px', flexWrap: 'wrap' }}>
        <strong style={{ color: tokens.colors.textPrimary, fontSize: 15 }}>{host.name}</strong>
        <span style={{ fontSize: 12, color: TONE_COLOR[state.tone], minWidth: 0, overflowWrap: 'anywhere' }}>
          {state.text}{host.synced_at && host.online ? ` · ${relativeTime(host.synced_at)}` : ''}
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          {canBrowseFiles && <Button size="sm" variant="ghost" onClick={() => navigate(`/memory/${encodeURIComponent(host.host_id)}`)}>{translate('Browse files')}</Button>}
          {ctx.canEdit && <Button size="sm" variant="secondary" disabled={busy || !host.online || host.support !== 'ok' || host.status === 'off' || paused} onClick={() => void sync()}>{busy ? translate('Syncing…') : translate('Sync now')}</Button>}
        </span>
      </div>

      {folders.length === 0 ? (
        <div style={{ fontSize: 12.5, color: tokens.colors.textMuted }}>
          {host.status === 'off'
            ? translate('Folders appear here once copying is on.')
            : host.status === 'paused'
            ? translate('AWB neither reads nor changes the memory on this host while copying is paused.')
            : host.support === 'ok' && host.online
            ? translate('No folder on this host receives memory yet. Give a project a folder on this host (Projects), or add a work folder below.')
            : translate('Folders appear here after the first sync.')}
        </div>
      ) : (
        <div style={{ display: 'grid', borderTop: `1px solid ${tokens.colors.border}` }}>
          {folders.map((f) => {
            const mine = registered.find((r) => r.path === f.folder);
            return (
              <div key={f.folder} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '2px 12px', padding: '8px 4px', borderBottom: `1px solid ${tokens.colors.border}` }}>
                <span style={{ flex: '0 1 220px', minWidth: 0, fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary, overflowWrap: 'anywhere' }}>{f.label}</span>
                <span title={f.folder} style={{ flex: '1 1 220px', minWidth: 0, fontFamily: MONO, fontSize: 11.5, color: tokens.colors.textMuted, overflowWrap: 'anywhere' }}>{f.folder}</span>
                <span style={{ flex: '0 1 auto', minWidth: 0, display: 'flex', gap: '2px 10px', alignItems: 'center', flexWrap: 'wrap' }}>
                  {f.memory_dir ? (
                    <>
                      <span style={{ fontSize: 11.5, color: tokens.colors.textSecondary, whiteSpace: 'nowrap' }}>{f.entries === 1 ? translate('1 entry') : translate('{0} entries', { 0: f.entries })}</span>
                      <IndexSize folder={f} limits={ctx.overview.limits} />
                    </>
                  ) : <span style={{ fontSize: 11.5, color: tokens.colors.textMuted }}>{translate('not copied yet')}</span>}
                  {f.withheld > 0 && <Badge variant="warning" size="sm">{translate('{0} not copied', { 0: f.withheld })}</Badge>}
                  {mine && ctx.canEdit && <button type="button" style={linkButton} disabled={busy} onClick={() => void removeFolder(mine.id)}>{translate('Remove')}</button>}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {ctx.canEdit && (adding ? (
        <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', alignItems: 'end' }}>
          <Input label={translate('Folder path on this host')} value={path} onChange={(e) => setPath(e.target.value)} placeholder="/home/me/work" />
          <Input label={translate('Label')} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={translate('Operator work folder')} />
          <div style={{ display: 'flex', gap: 8 }}>
            <Button size="sm" variant="primary" disabled={busy || !path.trim()} onClick={() => void addFolder()}>{translate('Add folder')}</Button>
            <Button size="sm" variant="secondary" onClick={() => setAdding(false)}>{translate('Cancel')}</Button>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', gap: '4px 14px', flexWrap: 'wrap', alignItems: 'baseline' }}>
          <button type="button" style={linkButton} onClick={() => setAdding(true)}>{translate('Add a work folder that is not a project…')}</button>
          {(copying.mode !== 'off' || paused) && (
            <button type="button" style={linkButton} disabled={busy} onClick={() => void setPaused(!paused)}>{paused ? translate('Resume copying') : translate('Pause copying on this host')}</button>
          )}
          {others > 0 && (
            <span style={{ fontSize: 11.5, color: tokens.colors.textMuted }}>
              {translate('{0} memory files sit in {1} other folders on this host that AWB does not manage.', { 0: others, 1: host.other_dirs.length })}
            </span>
          )}
        </div>
      ))}
    </Card>
  );
}

export function HostMemoryPanel({ ctx, canBrowseFiles }: { ctx: MemoryContext; canBrowseFiles: boolean }) {
  useLocale();
  const hosts = ctx.overview.hosts;
  const [hostId, setHostId] = useState('');
  const host = hosts.find((h) => h.host_id === hostId) ?? firstHost(hosts);
  if (!host) {
    return <Card><span style={{ color: tokens.colors.textMuted, fontSize: 13 }}>{translate('No Runtime Host is paired with this account yet. Pair one from Runtime Hosts.')}</span></Card>;
  }
  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <CopyingCard ctx={ctx} />
      <div role="tablist" aria-label={translate('Runtime Hosts')} style={{ display: 'flex', gap: 6, overflowX: 'auto', paddingBottom: 2 }}>
        {hosts.map((h) => {
          const state = hostState(h);
          const selected = h.host_id === host.host_id;
          return (
            <button
              key={h.host_id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setHostId(h.host_id)}
              style={{
                flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: tokens.radii.md, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 600,
                border: `1px solid ${selected ? tokens.colors.accent : tokens.colors.border}`,
                background: selected ? tokens.colors.badgeAgentBg : 'transparent',
                color: selected ? tokens.colors.accentSubtle : tokens.colors.textSecondary,
              }}
            >
              <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: TONE_COLOR[state.tone] }} />
              {h.name}
            </button>
          );
        })}
      </div>
      <HostCard key={host.host_id} ctx={ctx} host={host} canBrowseFiles={canBrowseFiles} />
      <MemoryEntriesCard
        ctx={ctx}
        view={{ kind: 'host', hostId: host.host_id }}
        title={translate('Memory for {0}', { 0: host.name })}
        hint={translate('True on this computer only — where things are installed, which folders and services it has, its settings. Copied into every folder above; entries limited to one folder say so.')}
        empty={translate('Nothing is recorded for this host only.')}
      />
    </div>
  );
}

// ─── 사람이 정할 것 ───────────────────────────────────────────────────────────

function IssueCard({ ctx, issue, onDone }: { ctx: MemoryContext; issue: AwbMemoryIssue; onDone: () => Promise<void> }) {
  useLocale();
  const { showToast } = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [awbBody, setAwbBody] = useState<string | null>(null);
  const hostName = ctx.names.hosts.get(issue.host_id) || translate('a removed host');
  const text = issueText(issue, hostName);
  const waiting = issue.status === 'resolving';

  useEffect(() => {
    if (!issueHasDiff(issue) || !issue.entry_id) return;
    let alive = true;
    api.getAwbMemoryEntry(ctx.accountId, issue.entry_id).then((e) => { if (alive) setAwbBody(e.body || ''); }).catch(() => { if (alive) setAwbBody(null); });
    return () => { alive = false; };
  }, [ctx.accountId, issue]);

  const choose = async (resolution: 'awb' | 'host' | 'ignore', danger?: boolean, label?: string) => {
    if (danger && !(await confirm({ title: label, message: translate('It is removed from every host. A deleted entry can be restored from Recent changes, and each host keeps a backup of files AWB removes.'), confirmLabel: label }))) return;
    setBusy(true);
    try {
      await api.resolveAwbMemoryIssue(ctx.accountId, issue.id, resolution);
      if (resolution !== 'ignore') await api.syncAwbMemory(ctx.accountId, issue.host_id).catch(() => undefined);
      await onDone();
    } catch (err: any) {
      showToast(err?.message || translate('Could not apply that choice'), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card style={{ display: 'grid', gap: 8 }}>
      <div style={{ display: 'flex', gap: '4px 10px', alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span style={{ fontFamily: MONO, fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary, overflowWrap: 'anywhere' }}>{issue.name}</span>
        <span style={{ fontSize: 12.5, color: tokens.colors.textSecondary }}>{text.title}</span>
        {issue.status === 'ignored' && <Badge variant="neutral" size="sm">{translate('left as is')}</Badge>}
      </div>
      <div style={hintStyle}>{text.body}</div>
      <div title={issue.path} style={{ fontFamily: MONO, fontSize: 11.5, color: tokens.colors.textMuted, overflowWrap: 'anywhere' }}>{issue.path}</div>
      {issueHasDiff(issue) && awbBody !== null && (
        <div style={{ display: 'grid', gap: 4 }}>
          <span style={{ fontSize: 11.5, color: tokens.colors.textMuted }}>{translate('Red is AWB\'s text, green is the text on {0}.', { 0: hostName })}</span>
          <MemoryDiffView before={awbBody} after={issue.host_side?.body || ''} maxHeight={240} />
        </div>
      )}
      {issue.kind === 'kept_after_removal' && issue.host_side && (
        <pre style={preStyle}>{issue.host_side.body}</pre>
      )}
      {waiting ? (
        <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{translate('Your choice is applied when {0} next syncs.', { 0: hostName })}</div>
      ) : ctx.canEdit && issue.status !== 'ignored' && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {text.choices.map((c) => (
            <Button key={c.resolution} size="sm" variant={c.danger ? 'danger' : c.resolution === 'ignore' ? 'ghost' : 'secondary'} disabled={busy} onClick={() => void choose(c.resolution, c.danger, c.label)}>{c.label}</Button>
          ))}
        </div>
      )}
    </Card>
  );
}

function ProposalCard({ ctx, proposal, onDone }: { ctx: MemoryContext; proposal: AwbMemoryProposal; onDone: () => Promise<void> }) {
  useLocale();
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const decide = async (approve: boolean) => {
    setBusy(true);
    try {
      await api.reviewAwbMemoryProposal(ctx.accountId, proposal.id, approve);
      await onDone();
    } catch (err: any) {
      showToast(err?.message || translate('Could not review that proposal'), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card style={{ display: 'grid', gap: 8 }}>
      <div style={{ display: 'flex', gap: '4px 10px', alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span style={{ fontFamily: MONO, fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary, overflowWrap: 'anywhere' }}>{proposal.name}</span>
        <span style={{ fontSize: 12.5, color: tokens.colors.textSecondary }}>
          {proposal.action === 'delete' ? translate('An agent proposes deleting this entry') : translate('An agent proposes this entry')} · {scopeText(proposal, ctx.names)}
        </span>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: tokens.colors.textMuted }}>{relativeTime(proposal.created_at)}</span>
      </div>
      {proposal.description && <div style={{ fontSize: 12.5, color: tokens.colors.textSecondary }}>{proposal.description}</div>}
      <div style={hintStyle}><b>{translate('Why')}:</b> {proposal.reason}</div>
      {proposal.action !== 'delete' && (
        <pre style={preStyle}>{proposal.body}</pre>
      )}
      {ctx.canEdit && (
        <div style={{ display: 'flex', gap: 8 }}>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void decide(true)}>{translate('Approve')}</Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void decide(false)}>{translate('Reject')}</Button>
        </div>
      )}
    </Card>
  );
}

/** 묻지 않고 한 일 — 분류, 이동, 합치기, 지우기. 여기서 이유를 보고 되돌린다. */
const CHANGES_STEP = 15;

function RecentChanges({ ctx }: { ctx: MemoryContext }) {
  useLocale();
  const [rows, setRows] = useState<AwbMemoryVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(CHANGES_STEP);
  const [selected, setSelected] = useState<AwbMemoryVersion | null>(null);
  useEffect(() => {
    let alive = true;
    api.listAwbMemoryVersions(ctx.accountId, { limit: 200 })
      .then((r) => { if (alive) { setRows(normalizeVersions(r)); setError(null); } })
      .catch((err: any) => { if (alive) setError(err?.message || translate('Failed to load the history')); });
    return () => { alive = false; };
  }, [ctx.accountId, ctx.overview]);
  const live = useMemo(() => new Map(ctx.overview.entries.map((e) => [e.id, e])), [ctx.overview.entries]);
  const entry = selected ? live.get(selected.entry_id) : undefined;
  const close = (changed: boolean) => { setSelected(null); if (changed) void ctx.reload(); };

  return (
    <Card style={{ display: 'grid', gap: 10 }}>
      <strong style={{ color: tokens.colors.textPrimary, fontSize: 15 }}>{translate('Recent changes')}</strong>
      <div style={hintStyle}>{translate('What AWB filed, moved, merged or removed without asking, and what people changed. Open one to see why it is where it is, move it, or restore an earlier text.')}</div>
      {error ? <div role="alert" style={{ fontSize: 12.5, color: tokens.colors.danger }}>{error}</div>
        : !rows ? <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{translate('Loading…')}</div>
          : rows.length === 0 ? <div style={{ fontSize: 12.5, color: tokens.colors.textMuted }}>{translate('Nothing is recorded yet.')}</div>
            : (
              <div style={{ display: 'grid', borderTop: `1px solid ${tokens.colors.border}` }}>
                {rows.slice(0, shown).map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => setSelected(v)}
                    style={{
                      display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '2px 14px', textAlign: 'left', width: '100%', padding: '9px 4px', cursor: 'pointer',
                      border: 'none', borderBottom: `1px solid ${tokens.colors.border}`, background: 'transparent', fontFamily: 'inherit',
                    }}
                  >
                    <span style={{ flex: '0 1 250px', minWidth: 0, fontFamily: MONO, fontSize: 12.5, fontWeight: 600, color: tokens.colors.textPrimary, overflowWrap: 'anywhere' }}>{v.name}</span>
                    <span style={{ flex: '1 1 280px', minWidth: 0, fontSize: 12.5, color: tokens.colors.textSecondary, overflowWrap: 'anywhere' }}>{versionText(v, ctx.names, live.get(v.replaced_by)?.name)}</span>
                    <span style={{ flex: '0 1 auto', minWidth: 0, fontSize: 11, color: tokens.colors.textMuted }}>{sourceText(v, ctx.names)} · {relativeTime(v.created_at)}</span>
                  </button>
                ))}
              </div>
            )}
      {rows && rows.length > shown && <div><button type="button" style={linkButton} onClick={() => setShown((n) => n + CHANGES_STEP * 3)}>{translate('Show more')}</button></div>}
      {selected && (entry
        ? <MemoryEntryModal ctx={ctx} view={{ kind: 'shared' }} entry={entry} showHistory onClose={close} />
        : <DeletedEntryModal ctx={ctx} version={selected} onClose={close} />)}
    </Card>
  );
}

export function MemoryReviewPanel({ ctx }: { ctx: MemoryContext }) {
  useLocale();
  const [data, setData] = useState<{ issues: AwbMemoryIssue[]; proposals: AwbMemoryProposal[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setData(normalizeReview(await api.getAwbMemoryReview(ctx.accountId)));
      setError(null);
    } catch (err: any) {
      setError(err?.message || translate('Failed to load the review list'));
    }
  }, [ctx.accountId]);
  useEffect(() => { void load(); }, [load, ctx.overview]);
  const done = useCallback(async () => { await load(); await ctx.reload(); }, [load, ctx]);

  if (error) return <Card><span style={{ color: tokens.colors.danger, fontSize: 13 }}>{error}</span></Card>;
  if (!data) return <div style={{ fontSize: 13, color: tokens.colors.textMuted }}>{translate('Loading…')}</div>;
  const decide = data.issues.filter((i) => i.status !== 'ignored' && i.kind !== 'secret' && i.kind !== 'unreadable');
  const withheld = data.issues.filter((i) => i.status !== 'ignored' && (i.kind === 'secret' || i.kind === 'unreadable'));
  const ignored = data.issues.filter((i) => i.status === 'ignored');
  if (!data.issues.length && !data.proposals.length) {
    return (
      <div style={{ display: 'grid', gap: 14 }}>
        <Card>
          <div style={{ fontSize: 13, color: tokens.colors.textSecondary }}>
            {translate('Nothing needs a decision. AWB asks here only when it would otherwise overwrite or discard something: an entry changed in two places, a copy deleted on a host, a file that holds a secret, or a change an agent proposed.')}
          </div>
        </Card>
        <RecentChanges ctx={ctx} />
      </div>
    );
  }
  const section = (title: string, hint: string, items: React.ReactNode[]) => items.length > 0 && (
    <div style={{ display: 'grid', gap: 8 }}>
      <div>
        <strong style={{ color: tokens.colors.textPrimary, fontSize: 14 }}>{title}</strong>
        <div style={{ ...hintStyle, marginTop: 2 }}>{hint}</div>
      </div>
      {items}
    </div>
  );
  return (
    <div style={{ display: 'grid', gap: 20 }}>
      {section(translate('Proposed by agents'), translate('A ticket run cannot change memory itself. Approving applies the change and copies it to the hosts.'),
        data.proposals.map((p) => <ProposalCard key={p.id} ctx={ctx} proposal={p} onDone={done} />))}
      {section(translate('Choose which side to keep'), translate('AWB did not overwrite or delete anything here. Nothing changes until you choose.'),
        decide.map((i) => <IssueCard key={i.id} ctx={ctx} issue={i} onDone={done} />))}
      {section(translate('Files AWB did not copy'), translate('These stay on their host only. AWB knows where they are, not what they say.'),
        withheld.map((i) => <IssueCard key={i.id} ctx={ctx} issue={i} onDone={done} />))}
      {ignored.length > 0 && (
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 12.5, color: tokens.colors.textMuted }}>{translate('{0} left as is', { 0: ignored.length })}</summary>
          <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
            {ignored.map((i) => <IssueCard key={i.id} ctx={ctx} issue={i} onDone={done} />)}
          </div>
        </details>
      )}
      <RecentChanges ctx={ctx} />
    </div>
  );
}

const noticeStyle = (color: string): React.CSSProperties => ({
  display: 'flex', gap: '4px 10px', alignItems: 'baseline', flexWrap: 'wrap', padding: '8px 12px', borderRadius: tokens.radii.md, fontSize: 12.5,
  border: `1px solid ${alpha(color, 0x66)}`, color: tokens.colors.textSecondary,
});

/** 복사가 꺼져 있거나 일부만 켜져 있으면, 여기 적은 것이 호스트에 없을 수 있다고 알린다. */
export function CopyingNotice({ ctx, onOpenHosts }: { ctx: MemoryContext; onOpenHosts: () => void }) {
  useLocale();
  const text = copyingNotice(ctx.overview.copying, ctx.names);
  if (!text) return null;
  return (
    <div role="status" style={noticeStyle(tokens.colors.accent)}>
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{text}</span>
      <button type="button" style={linkButton} onClick={onOpenHosts}>{translate('Set in Hosts →')}</button>
    </div>
  );
}

/** 폴더별 색인이 한도에 가깝거나 넘은 호스트가 있으면 탭 위에 한 줄로 알린다. */
export function IndexLimitNotice({ ctx, onOpenHosts }: { ctx: MemoryContext; onOpenHosts: () => void }) {
  useLocale();
  const limits = ctx.overview.limits;
  const hot = ctx.overview.hosts.flatMap((h) => h.folders.filter((f) => indexLevel(f, limits) !== 'ok').map((f) => ({ host: h.name, folder: f })));
  if (!hot.length) return null;
  const over = hot.some((x) => indexLevel(x.folder, limits) === 'over');
  const first = hot[0];
  return (
    <div role="status" style={noticeStyle(over ? tokens.colors.danger : tokens.colors.warning)}>
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        {hot.length === 1
          ? translate('MEMORY.md for {0} on {1} is {2} — Claude reads no further than that limit.', { 0: first.folder.label || folderTail(first.folder.folder), 1: first.host, 2: indexSizeText(first.folder, limits) })
          : translate('In {0} folders MEMORY.md is at or near the size Claude reads.', { 0: hot.length })}
      </span>
      <button type="button" style={linkButton} onClick={onOpenHosts}>{translate('See hosts →')}</button>
    </div>
  );
}
