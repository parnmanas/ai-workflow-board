import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import type { Action, AutomationSchedule } from '../types';
import { useToast } from '../contexts/ToastContext';
import { tokens } from '../tokens';
import { Button, Input, Select, Modal, Card, Badge, ConfirmDialog } from './common';
import { TagChips, TagField, useTagFilter } from './common/Tags';
import { relativeTime } from '../utils/time';
import { formatAgentDisplayName } from '../utils/agentName';
import DeclareRuntimeSection from './runtime/DeclareRuntimeSection';

/**
 * Account Schedule editor (ticket 1927ed4a). Mirrors the QA Schedules editor
 * (QaManager SchedulesSection / ScheduleRow / ScheduleEditor) but for the
 * general-purpose single-agent task scheduler: one `target_agent_id` + a
 * free-text `task_prompt`, no scenario scope. Lives in Account Settings and
 * drives the automation-schedules REST surface. Each row shows the target agent,
 * cadence, enabled toggle, next/last run, and a deep-link to the last dispatched
 * chat room; the run-now button fires immediately and opens its room.
 */

type ScheduleAgent = { id: string; name: string; manager_name?: string };

/** Human-readable cadence string for a schedule (cron expr or interval). */
function formatCadence(s: Pick<AutomationSchedule, 'cron' | 'interval_ms'>): string {
  if (s.cron) return `cron: ${s.cron} (UTC)`;
  if (s.interval_ms && s.interval_ms > 0) {
    const ms = s.interval_ms;
    if (ms % 3_600_000 === 0) return translate('매 {0}시간', { 0: ms / 3_600_000 });
    if (ms % 60_000 === 0) return translate('매 {0}분', { 0: ms / 60_000 });
    if (ms % 1_000 === 0) return translate('매 {0}초', { 0: ms / 1_000 });
    return translate('매 {0}ms', { 0: ms });
  }
  return '—';
}

const TH: React.CSSProperties = {
  textAlign: 'left', padding: '8px 12px', fontSize: 11, fontWeight: 600,
  color: tokens.colors.textSecondary, textTransform: 'uppercase', letterSpacing: 0.4,
  borderBottom: `1px solid ${tokens.colors.border}`, background: tokens.colors.surfaceSubtle,
  whiteSpace: 'nowrap',
};
const TD: React.CSSProperties = {
  padding: '8px 12px', fontSize: 13, borderBottom: `1px solid ${tokens.colors.border}`,
  verticalAlign: 'middle',
};

interface AutomationSchedulesEditorProps {
  accountId: string;
}

export default function AutomationSchedulesEditor({ accountId }: AutomationSchedulesEditorProps) {
  useLocale();
  const { showToast } = useToast();
  const [schedules, setSchedules] = useState<AutomationSchedule[]>([]);
  const [agents, setAgents] = useState<ScheduleAgent[]>([]);
  // P4b: runtime 선언 → 매칭용 full 행.
  // Action 형태 스케줄이 고를 대상. 크론이 Action 에서 이리로 옮겨 왔다.
  const [actions, setActions] = useState<Action[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<AutomationSchedule | 'new' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<AutomationSchedule | null>(null);

  const load = useCallback(async () => {
    if (!accountId) { setSchedules([]); setLoading(false); return; }
    setLoading(true);
    try {
      const [scheduleList, agentList, actionList] = await Promise.all([
        api.listAutomationSchedules(accountId).catch(() => []),
        Promise.resolve([]),
        api.listActions(accountId).catch(() => []),
      ]);
      setSchedules(scheduleList || []);
      setAgents((agentList || []).map((a: any) => ({ id: a.id, name: a.name, manager_name: a.manager_name })));
      setActions(actionList || []);
    } catch (err: any) {
      showToast(err?.message || translate('Failed to load schedules'), 'error');
    } finally {
      setLoading(false);
    }
  }, [accountId, showToast]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const artifactId = typeof window === 'undefined'
      ? ''
      : new URLSearchParams(window.location.search).get('artifact') || '';
    if (!artifactId || loading) return;
    const target = schedules.find((schedule) => schedule.id === artifactId);
    if (target) setEditing(target);
  }, [schedules, loading]);

  const { tag, shown, filter: tagFilter } = useTagFilter(schedules, !loading);

  // manager_name 을 포함한 full name(Manager/Agent)으로 표시. 목록에 없는
  // agent(삭제됨 등)는 id 앞 8자리 fallback.
  const agentName = useCallback((id: string) => {
    const a = agents.find((x) => x.id === id);
    return a ? formatAgentDisplayName(a) : id.slice(0, 8);
  }, [agents]);

  // 대상 칸의 라벨. Action 형태에는 대상 에이전트가 없으므로(Action 이 정한다)
  // 에이전트 id 를 8자리로 잘라 보여 주는 fallback 이 걸리면 안 된다.
  const targetLabel = useCallback((s: AutomationSchedule) => {
    if (!s.action_id) return agentName(s.target_agent_id);
    const a = actions.find((x) => x.id === s.action_id);
    return translate('Action: {0}', { 0: a ? a.name : s.action_id.slice(0, 8) });
  }, [actions, agentName]);

  const handleToggle = async (s: AutomationSchedule) => {
    try {
      await api.updateAutomationSchedule(s.id, { account_id: accountId, enabled: !s.enabled });
      await load();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to toggle schedule'), 'error');
    }
  };

  const handleRunNow = async (s: AutomationSchedule) => {
    try {
      const { dispatch } = await api.runAutomationScheduleNow(s.id, accountId);
      showToast(translate('실행됨 — 방 {0} 열림', { 0: dispatch.room_id.slice(0, 8) }), 'success');
      await load();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to run schedule'), 'error');
    }
  };

  const handleDelete = async (s: AutomationSchedule) => {
    try {
      await api.deleteAutomationSchedule(s.id, accountId);
      setConfirmDelete(null);
      await load();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to delete schedule'), 'error');
    }
  };

  return (
    <div className="awb-inspection">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: tokens.spacing.md, gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 700, color: tokens.colors.textStrong, marginBottom: 4 }}>
            {translate('Account Schedules — 예약된 에이전트 작업')}</div>
          <div style={{ color: tokens.colors.textSecondary, fontSize: 12, maxWidth: 720 }}>
            {translate('예약된 시각이 되면 지정 에이전트에게 새 채팅 방을 열고 작업 프롬프트를 보냅니다 (cron 또는 주기). QA/보안 스케줄러와 동일한 dispatch 경로를 재사용합니다 — 매 실행마다 새 방이 열립니다.')}</div>
        </div>
        <Button variant="primary" size="md" onClick={() => setEditing('new')}>{translate('+ 새 스케줄')}</Button>
      </div>

      {tagFilter && <div style={{ marginBottom: tokens.spacing.md }}>{tagFilter}</div>}
      {loading ? (
        <Card padding="16px">
          <div style={{ color: tokens.colors.textMuted, fontSize: 13 }}>{translate('Loading…')}</div>
        </Card>
      ) : schedules.length === 0 ? (
        <Card padding="16px">
          <div style={{ color: tokens.colors.textSecondary, fontSize: 13 }}>
            {translate('스케줄이 없습니다. "+ 새 스케줄" 로 cron/주기 기반 자동 작업을 추가하세요.')}</div>
        </Card>
      ) : (
        <div style={{ overflowX: 'auto', border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md }}>
          <table className="awb-inspection-table" role="table" style={{ width: '100%', borderCollapse: 'collapse', minWidth: 820 }}>
            <thead>
              <tr>
                <th style={TH}>{translate('Name')}</th>
                <th style={TH}>{translate('Agent')}</th>
                <th style={TH}>{translate('Cadence')}</th>
                <th style={TH}>{translate('Enabled')}</th>
                <th style={TH}>{translate('Next run (UTC)')}</th>
                <th style={TH}>{translate('Last run')}</th>
                <th style={{ ...TH, textAlign: 'right' }}>{translate('Actions')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => (
                <ScheduleRow
                  key={s.id}
                  s={s}
                  accountId={accountId}
                  agentLabel={targetLabel(s)}
                  onEdit={() => setEditing(s)}
                  onToggle={() => handleToggle(s)}
                  onRunNow={() => handleRunNow(s)}
                  onDelete={() => setConfirmDelete(s)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <ScheduleEditor
          schedule={editing === 'new' ? null : editing}
          accountId={editing === 'new' ? accountId : editing.account_id || accountId}
          agents={agents}

          actions={actions}
          newTags={tag ? [tag] : undefined}
          onClose={() => setEditing(null)}
          onSaved={async () => { setEditing(null); await load(); }}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          isOpen={true}
          title={translate('스케줄 삭제')}
          message={translate('스케줄 "{0}" 을 삭제할까요? 이미 열린 방/진행 중 작업은 영향받지 않습니다.', { 0: confirmDelete.name })}
          confirmLabel={translate('삭제')}
          onConfirm={() => handleDelete(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </div>
  );
}

function ScheduleRow({ s, accountId, agentLabel, onEdit, onToggle, onRunNow, onDelete }: {
  s: AutomationSchedule;
  accountId: string;
  agentLabel: string;
  onEdit: () => void;
  onToggle: () => void;
  onRunNow: () => void;
  onDelete: () => void;
}) {
  useLocale();
  const [hover, setHover] = useState(false);
  // next_run_at as a compact UTC wall-clock (cron is interpreted in UTC).
  const nextUtc = s.next_run_at ? new Date(s.next_run_at).toISOString().replace('T', ' ').slice(0, 16) : '—';
  return (
    <tr
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ background: hover ? tokens.colors.surfaceHover : 'transparent' }}
    >
      <td className="awb-inspection-name" style={TD}>
        <span style={{ fontWeight: 600, color: tokens.colors.textPrimary }}>{s.name}</span>
        <TagChips tags={s.tags} style={{ marginTop: 4, color: tokens.colors.textSecondary }} />
      </td>
      <td data-label={translate('Agent')} style={{ ...TD, color: tokens.colors.textSecondary, whiteSpace: 'nowrap' }}>{agentLabel}</td>
      <td data-label={translate('Cadence')} style={{ ...TD, color: tokens.colors.textSecondary, fontFamily: 'monospace', fontSize: 12 }}>{formatCadence(s)}</td>
      <td data-label={translate('Enabled')} style={TD}>
        <label className="awb-inspection-check">
          <input type="checkbox" checked={s.enabled} onChange={onToggle} title={translate('Enabled')} aria-label={`${translate('Enabled')}: ${s.name}`} />
          {!s.enabled && <Badge variant="warning" size="sm">{translate('disabled')}</Badge>}
        </label>
      </td>
      <td data-label={translate('Next run (UTC)')} style={{ ...TD, color: tokens.colors.textSecondary, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
        {s.enabled ? nextUtc : <span style={{ color: tokens.colors.textMuted }}>—</span>}
      </td>
      <td data-label={translate('Last run')} style={{ ...TD, color: tokens.colors.textSecondary, whiteSpace: 'nowrap' }}>
        {s.last_run_at ? (
          s.last_room_id ? (
            <Link
              to={`/chat/${s.last_room_id}`}
              title={translate('마지막으로 열린 방으로 이동')}
              style={{ color: tokens.colors.accent, textDecoration: 'none' }}
            >
              {relativeTime(s.last_run_at)} ↗
            </Link>
          ) : (
            relativeTime(s.last_run_at)
          )
        ) : (
          <span style={{ color: tokens.colors.textMuted }}>{translate('never')}</span>
        )}
      </td>
      <td className="awb-inspection-actions" style={{ ...TD, textAlign: 'right', whiteSpace: 'nowrap' }}>
        <div style={{ display: 'inline-flex', gap: 6 }}>
          <Button variant="primary" size="sm" onClick={onRunNow} title={translate('지금 즉시 실행 (enabled 무시, next_run_at 안 건드림)')}>{translate('▶ Run now')}</Button>
          <Button variant="ghost" size="sm" onClick={onEdit}>{translate('Edit')}</Button>
          <Button variant="danger" size="sm" onClick={onDelete}>{translate('Delete')}</Button>
        </div>
      </td>
    </tr>
  );
}

interface ScheduleEditorProps {
  schedule: AutomationSchedule | null;
  accountId: string;
  agents: ScheduleAgent[];
  /** P4b: runtime 선언 → 매칭용 full 행. */

  actions: Action[];
  /** Tags a new schedule starts with: the one the list is filtered by. */
  newTags?: string[];
  onClose: () => void;
  onSaved: () => void;
}

function ScheduleEditor({ schedule, accountId, agents, actions, newTags = [], onClose, onSaved }: ScheduleEditorProps) {
  useLocale();
  const { showToast } = useToast();
  const [name, setName] = useState(schedule?.name ?? '');
  const [tags, setTags] = useState(schedule ? schedule.tags ?? [] : newTags);
  // 무엇을 할지 — 프롬프트를 직접 쓰거나, 등록된 Action 을 고른다. 서버가 택일을 강제한다.
  const [targetKind, setTargetKind] = useState<'prompt' | 'action'>(schedule?.action_id ? 'action' : 'prompt');
  const [actionId, setActionId] = useState(schedule?.action_id ?? '');
  // P4c-3b: spec-direct target.
  const [pendingSpec, setPendingSpec] = useState<Record<string, any> | null>((schedule as any)?.target_runtime ?? null);
  const [taskPrompt, setTaskPrompt] = useState(schedule?.task_prompt ?? '');
  // Cadence: edit either as an interval (value + unit) or a cron expr.
  const [cadenceKind, setCadenceKind] = useState<'interval' | 'cron'>(schedule?.cron ? 'cron' : 'interval');
  const [cron, setCron] = useState(schedule?.cron ?? '0 3 * * *');
  const initInterval = (() => {
    const ms = schedule?.interval_ms ?? 3_600_000;
    if (ms % 3_600_000 === 0) return { value: String(ms / 3_600_000), unit: 'hours' as const };
    if (ms % 60_000 === 0) return { value: String(ms / 60_000), unit: 'minutes' as const };
    return { value: String(Math.max(1, Math.round(ms / 1_000))), unit: 'seconds' as const };
  })();
  const [intervalValue, setIntervalValue] = useState(initInterval.value);
  const [intervalUnit, setIntervalUnit] = useState<'seconds' | 'minutes' | 'hours'>(initInterval.unit);
  const [enabled, setEnabled] = useState(schedule?.enabled ?? true);
  const [saving, setSaving] = useState(false);

  const intervalMs = (() => {
    const n = parseInt(intervalValue, 10);
    if (!Number.isFinite(n) || n <= 0) return NaN;
    const factor = intervalUnit === 'hours' ? 3_600_000 : intervalUnit === 'minutes' ? 60_000 : 1_000;
    return n * factor;
  })();

  const handleSave = async () => {
    if (!name.trim()) { showToast(translate('이름을 입력하세요'), 'error'); return; }
    if (targetKind === 'action') {
      if (!actionId) { showToast(translate('실행할 Action 을 선택하세요'), 'error'); return; }
    } else {
      if (!pendingSpec) { showToast(translate('대상 에이전트를 선택하세요'), 'error'); return; }
      if (!taskPrompt.trim()) { showToast(translate('작업 프롬프트를 입력하세요'), 'error'); return; }
    }
    if (cadenceKind === 'cron') {
      if (cron.trim().split(/\s+/).length !== 5) { showToast(translate('cron 은 5개 필드여야 합니다 (예: "0 3 * * *")'), 'error'); return; }
    } else if (!Number.isFinite(intervalMs) || intervalMs < 1000) {
      showToast(translate('주기는 1초 이상이어야 합니다'), 'error'); return;
    }

    const base = {
      account_id: accountId,
      name: name.trim(),
      tags,
      // 고르지 않은 쪽은 빈 값/ null 로 보내 서버의 택일 검증을 통과시킨다 —
      // 종류를 바꿨을 때 옛 값이 남아 있으면 "둘 다 설정됨" 으로 거부된다.
      // P4c-3b: pendingSpec이 있으면 spec-direct 저장.
      target_agent_id: '',
      target_runtime: targetKind === 'action' ? undefined : (pendingSpec ?? undefined),
      task_prompt: targetKind === 'action' ? '' : taskPrompt.trim(),
      action_id: targetKind === 'action' ? actionId : null,
      enabled,
      // Send exactly one cadence; null the other so a kind-switch clears it.
      cron: cadenceKind === 'cron' ? cron.trim() : null,
      interval_ms: cadenceKind === 'interval' ? intervalMs : null,
    };

    setSaving(true);
    try {
      if (schedule) {
        await api.updateAutomationSchedule(schedule.id, base);
      } else {
        await api.createAutomationSchedule(base);
      }
      showToast(translate('스케줄 {0}됨', { 0: schedule ? translate('수정') : translate('생성') }), 'success');
      onSaved();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to save schedule'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const fieldLabel: React.CSSProperties = { fontSize: 12, fontWeight: 600, color: tokens.colors.textSecondary, marginBottom: 4, display: 'block' };
  const textareaStyle: React.CSSProperties = {
    width: '100%', minHeight: 120, fontFamily: 'inherit', fontSize: 13, padding: 8, boxSizing: 'border-box',
    background: tokens.colors.surface, color: tokens.colors.textPrimary,
    border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.sm, resize: 'vertical',
  };

  return (
    <Modal
      className="awb-inspection-dialog"
      isOpen={true}
      onClose={onClose}
      title={schedule ? translate('Account 스케줄 수정') : translate('새 Account 스케줄')}
      maxWidth={620}
      footer={
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose}>{translate('Cancel')}</Button>
          <Button variant="primary" onClick={handleSave} disabled={saving}>{saving ? translate('Saving…') : translate('Save')}</Button>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <Input label={translate('이름')} value={name} onChange={(e) => setName((e.target as HTMLInputElement).value)} />
        <TagField kind="schedule" label={translate('Tags')} value={tags} onChange={setTags} />

        <div>
          <label style={fieldLabel}>{translate('무엇을 실행할까요')}</label>
          <div className="awb-inspection-choice-row" style={{ display: 'flex', gap: 16, marginBottom: 8 }}>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary, cursor: 'pointer' }}>
              <input type="radio" name="account-sched-target" checked={targetKind === 'prompt'} onChange={() => setTargetKind('prompt')} />
              {translate('프롬프트 직접 입력')}</label>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary, cursor: 'pointer' }}>
              <input type="radio" name="account-sched-target" checked={targetKind === 'action'} onChange={() => setTargetKind('action')} />
              {translate('등록된 Action 실행')}</label>
          </div>
        </div>

        {targetKind === 'action' ? (
          <>
            <Select
              label={translate('실행할 Action')}
              placeholder={translate('— Action 선택 —')}
              value={actionId}
              options={actions.map((a) => ({ value: a.id, label: a.name }))}
              onChange={(e) => setActionId((e.target as HTMLSelectElement).value)}
            />
            <div style={{ fontSize: 12, color: tokens.colors.textMuted, marginTop: -6 }}>
              {translate('대상 에이전트 · 작업 폴더 · 승인 여부는 그 Action 이 정의합니다. 여기서는 실행 시각만 정합니다.')}</div>
          </>
        ) : (
          <>
            <DeclareRuntimeSection
          initialValue={pendingSpec}
              accountId={accountId}

              onResolved={(spec) => {
                    setPendingSpec(spec);
                showToast(
                  translate('실행 설정을 적용했습니다'),
                  'success',
                );
              }}
            />

            <div>
              <label style={fieldLabel}>{translate('작업 프롬프트 (실행 시 에이전트에게 보낼 메시지)')}</label>
              <textarea
                style={textareaStyle}
                value={taskPrompt}
                placeholder={translate('예: 어제자 빌드 로그를 점검하고 실패 항목을 요약해 주세요.')}
                onChange={(e) => setTaskPrompt(e.target.value)}
              />
            </div>
          </>
        )}

        {/* Cadence: interval vs cron */}
        <div>
          <label style={fieldLabel}>{translate('실행 주기')}</label>
          <div className="awb-inspection-choice-row" style={{ display: 'flex', gap: 16, marginBottom: 8 }}>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary, cursor: 'pointer' }}>
              <input type="radio" name="account-sched-cadence" checked={cadenceKind === 'interval'} onChange={() => setCadenceKind('interval')} />
              {translate('주기 (interval)')}</label>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary, cursor: 'pointer' }}>
              <input type="radio" name="account-sched-cadence" checked={cadenceKind === 'cron'} onChange={() => setCadenceKind('cron')} />
              {translate('cron')}</label>
          </div>
          {cadenceKind === 'interval' ? (
            <div className="awb-inspection-form-row">
              <div style={{ width: 120 }}>
                <Input label={translate('값')} type="number" value={intervalValue} onChange={(e) => setIntervalValue((e.target as HTMLInputElement).value)} />
              </div>
              <div style={{ flex: 1 }}>
                <Select
                  label={translate('단위')}
                  value={intervalUnit}
                  options={[
                    { value: 'seconds', label: translate('초') },
                    { value: 'minutes', label: translate('분') },
                    { value: 'hours', label: translate('시간') },
                  ]}
                  onChange={(e) => setIntervalUnit((e.target as HTMLSelectElement).value as 'seconds' | 'minutes' | 'hours')}
                />
              </div>
            </div>
          ) : (
            <Input label={translate('cron (5필드, UTC — 예: "0 3 * * *" = 매일 03:00 UTC)')} value={cron} onChange={(e) => setCron((e.target as HTMLInputElement).value)} />
          )}
        </div>

        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          {translate('Enabled')}</label>

        <div style={{ fontSize: 12, color: tokens.colors.textMuted, borderTop: `1px solid ${tokens.colors.border}`, paddingTop: 10 }}>
          {translate('⚠️ 자동 실행은')} <b>{translate('돌고 있는 서버')}</b>{translate('에서 발생합니다. main→prod auto-deploy 지연이 있으면 주기를 배포 지연보다 넉넉히 잡으세요. cron 은 모두')} <b>UTC</b> {translate('기준이며, 매 실행마다')} <b>{translate('새 채팅 방')}</b>{translate('이 열립니다.')}</div>
      </div>
    </Modal>
  );
}
