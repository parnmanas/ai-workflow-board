import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { cliDescriptor, useCliCatalog } from '../../cli/catalog';
import { useConfirm } from '../../contexts/ConfirmContext';
import type { AgentTemplate } from '../../types';
import { Button, Input, Modal } from '../common';
import { leftAlone } from '../../auto-runs/autoRuns.logic';
import { useRuntimeHosts } from '../../runtime/useRuntimeHosts';
import { tokens } from '../../tokens';
import RuntimeSelectionFields, { applyAgentTemplate, emptyRuntimeSelection, type RuntimeSelectionValue } from './RuntimeSelectionFields';

/** 자동 실행이 고른 템플릿(`auto_runs`)은 고치면 그 에이전트도 따라 바뀌고, 지우면 에이전트도 없어진다(docs/auto-runs.md). */
export default function AgentTemplatesPanel({ openId, onOpened }: {
  /** 이 템플릿을 고치는 창을 바로 연다. */
  openId?: string | null;
  onOpened?(): void;
} = {}) {
  useLocale();
  useCliCatalog();
  const confirm = useConfirm();
  const [templates, setTemplates] = useState<AgentTemplate[]>([]);
  const { hosts, error: hostsError } = useRuntimeHosts();
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<RuntimeSelectionValue>(emptyRuntimeSelection());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const reload = () => api.listAgentTemplates().then(setTemplates);
  useEffect(() => {
    let disposed = false;
    api.listAgentTemplates()
      .then((rows) => {
        if (disposed) return;
        setTemplates(rows);
      }).catch((e) => { if (!disposed) setError(e.message); })
      .finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, []);
  const edit = (template: AgentTemplate) => { setName(template.name); setDraft(applyAgentTemplate(template)); setEditing(template.id); setError(''); };
  useEffect(() => {
    const wanted = openId && templates.find((item) => item.id === openId);
    if (!wanted) return;
    edit(wanted);
    onOpened?.();
  }, [openId, templates]);
  const inAutoRuns = !!editing && !!templates.find((item) => item.id === editing)?.auto_runs;
  const remove = async (template: AgentTemplate) => {
    if (template.auto_runs && !await confirm({
      title: translate('Delete this template?'), confirmLabel: translate('Delete'),
      message: [translate('Auto runs use {0}. Deleting it also removes that agent from auto runs; work in progress is finished.', { 0: template.name }), leftAlone(template.auto_run_projects ?? [])].filter(Boolean).join('\n\n'),
    })) return;
    setBusy(true); setError('');
    try { await api.deleteAgentTemplate(template.id); await reload(); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  const save = async () => {
    setBusy(true); setError('');
    try {
      const value = { ...draft, name: name.trim() };
      if (editing) await api.updateAgentTemplate(editing, value);
      else await api.createAgentTemplate(value);
      await reload(); setEditing(null);
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  };
  return <section>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
      <h2 style={{ margin: 0, fontSize: 16, color: tokens.colors.textStrong }}>{translate('Agent 템플릿')}</h2>
      <Button disabled={busy || loading} onClick={() => { setName(''); setDraft(emptyRuntimeSelection()); setEditing(''); setError(''); }}>{translate('템플릿 등록')}</Button>
    </div>
    <p style={{ margin: '8px 0 16px', color: tokens.colors.textSecondary, fontSize: 13, lineHeight: 1.6 }}>{translate('Save a host, CLI, model and effort that you use often. Sessions, chats and teams start from a template and you can change it there; auto runs follow the chosen template as it is.')}</p>
    {loading && <p role="status">{translate('Agent 템플릿을 불러오는 중…')}</p>}
    {!loading && !error && !templates.length && <p>{translate('등록된 Agent 템플릿이 없습니다. ‘템플릿 등록’으로 자주 쓰는 설정을 저장하세요.')}</p>}
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: 12 }}>
      {templates.map((t) => <div key={t.id} style={{ minWidth: 0, padding: 16, border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md, background: tokens.colors.surfaceCard }}>
        <strong style={{ display: 'block', overflowWrap: 'anywhere', color: tokens.colors.textStrong }}>{t.name}</strong>
        <dl style={{ display: 'grid', gridTemplateColumns: '55px minmax(0, 1fr)', gap: '6px 12px', fontSize: 12, margin: '12px 0' }}>
          {Object.entries({ Host: hosts.find((h) => h.id === t.host_id)?.name || t.host_id, CLI: t.cli, Model: t.model || translate('CLI 기본값'), Effort: t.effort || translate('CLI 기본값') }).map(([label, value]) => <React.Fragment key={label}>
            <dt style={{ color: tokens.colors.textMuted }}>{label}</dt><dd style={{ margin: 0, overflowWrap: 'anywhere', color: tokens.colors.textSecondary }}>{value}</dd>
          </React.Fragment>)}
        </dl>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, justifyContent: 'flex-end' }}>
        {t.auto_runs && <Link className="ui-link" to="/auto-runs" style={{ marginRight: 'auto', fontSize: 12 }}>{translate('Used by auto runs')}</Link>}
        <Button size="sm" disabled={busy} onClick={() => edit(t)}>{translate('편집')}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void remove(t)}>{translate('삭제')}</Button>
        </div>
      </div>)}
    </div>
    {error && editing === null && <div role="alert">{error}</div>}
    <Modal isOpen={editing !== null} onClose={() => { if (!busy) setEditing(null); }} title={editing ? translate('Agent 템플릿 편집') : translate('Agent 템플릿 등록')} maxWidth={560}
      footer={<><Button variant="ghost" disabled={busy} onClick={() => setEditing(null)}>{translate('취소')}</Button>
        <Button onClick={() => void save()} disabled={busy || !name.trim() || !draft.host_id || !draft.cli}>{busy ? translate('저장 중…') : editing ? translate('변경사항 저장') : translate('등록')}</Button></>}>
      <Input label={translate('템플릿 이름')} aria-label={translate('템플릿 이름')} placeholder={translate('예: 코드 리뷰')} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
      {inAutoRuns && <p role="status" style={{ margin: '8px 0 14px', fontSize: 12.5, lineHeight: 1.5, color: tokens.colors.textSecondary }}>
        {translate('Auto runs use this template. They follow it from the next run; a run that is working keeps what it started with.')}
        {!cliDescriptor(draft.cli)?.sessions.unattended_modes.length && <strong style={{ display: 'block', color: tokens.colors.dangerLight }}>{translate('Auto runs cannot use this CLI: it has no mode that works without asking.')}</strong>}
      </p>}
      {!hosts.length && <p>{translate('템플릿을 등록하려면 먼저 Runtime Host를 연결하세요.')}</p>}
      {hostsError && <div role="alert">{hostsError}</div>}
      <RuntimeSelectionFields value={draft} onChange={setDraft} hosts={hosts} disabled={busy} showTemplates={false} />
      {error && <div role="alert">{error}</div>}
    </Modal>
  </section>;
}
