import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import InspectionToolbar from './InspectionToolbar';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { api, getActiveAccountId, rawResourceUrl } from '../../api';
import type { QaScenario, QaScenarioListItem, QaRun, QaStepResult, QaOnFailureTicketConfig, QaRunBatch, QaSchedule, QaScheduleScope, QaPhase, QaPhasesConfig, Deployment } from '../../types';
import { useToast } from '../../contexts/ToastContext';
import { tokens } from '../../tokens';
import { Button, Input, Select, Modal, Card, Badge, ConfirmDialog } from '../common';
import { relativeTime } from '../../utils/time';
import { QaPhaseRowsEditor, parseQaPhasesValue, qaPhasesError, formatDuration } from '../QaPhasesEditor';
import { formatAgentDisplayName } from '../../utils/agentName';
import DeclareRuntimeSection from '../runtime/DeclareRuntimeSection';
import MediaLightbox from '../common/MediaLightbox';
import { canOpenTicket, ticketPath } from '../../utils/ticketPath';
import { useProjects } from '../../projects/useProjects';
import { inProjectScope, isProjectId, projectScopeCounts, projectScopeOptions, qaScenarioMainProjectId, qaScenarioProjectIds, type ProjectScope } from '../../projects/projectScope';
import QaResultDeliveryFields from './QaResultDeliveryFields';
import { filterQaScenarios, qaBatchIds, qaDeliveryForm, qaDeliveryPayload } from './qaScenario.logic';
import OnFailureTicketTargetFields from './OnFailureTicketTargetFields';
import { onFailureTicketFromForm, onFailureTicketToForm, projectSelectOptions, type OnFailureTicketForm } from './onFailureTicket.logic';
import {
  WorkspaceFolderOptions,
  initWorkspaceFolderState,
  buildWorkspaceFolderPayload,
  type WorkspaceFolderFormState,
} from './WorkspaceFolderOptions';
import QaRolesEditor from './QaRolesEditor';
import { QaRoleLanes, QaRunContext, QaRunLanesTable, laneHeadersFromRun, type QaLaneHeader } from './QaRoleLanes';
import {
  exampleRoleSteps,
  isCoordinatedRun,
  parseStepsText,
  planProblems,
  roleFormFromRole,
  roleFormProblems,
  rolesPayload,
  stripCoordination,
  type QaPlanProblem,
  type QaRoleForm,
} from './qaRoles.logic';
import { useRuntimeHosts } from '../../runtime/useRuntimeHosts';

// QaManager 내부에서 다루는 agent 표시용 최소 형태. 서버 GET /api/agents 가
// _enrichManagerNames 로 채워주는 manager_name 을 보존해 full name 렌더에 사용한다.
type QaAgent = { id: string; name: string; manager_name?: string };

interface QaManagerProps {
  accountId?: string;
  allScopes?: boolean;
  /** The Dev workspace's current project (projects/useProjectScope.ts); without it the list keeps its own. */
  projectScope?: ProjectScope;
  onProjectScopeChange?: (next: ProjectScope) => void;
}

const RUN_STATUS_VARIANT: Record<string, 'success' | 'danger' | 'warning' | 'info' | 'neutral'> = {
  passed: 'success',
  failed: 'danger',
  error: 'danger',
  build_failed: 'danger',
  running: 'info',
  pending: 'neutral',
  skipped: 'neutral',
  cancelled: 'neutral',
};

/** A plan problem from qaRoles.logic, in the current language. */
function problemText(p: QaPlanProblem): string {
  return translate(p.key, p.params);
}

function statusVariant(s: string) {
  return RUN_STATUS_VARIANT[s] ?? 'neutral';
}

/**
 * QA panel — isomorphic to the Actions panel (ActionManager). Lists QA
 * scenarios, runs them, and visualizes each scenario as an ordered step flow
 * with per-step pass/fail badges + screenshot thumbnails, plus run history.
 */
export default function QaManager({ accountId, allScopes = false, projectScope: sharedScope, onProjectScopeChange }: QaManagerProps) {
  useLocale();
  const { showToast } = useToast();
  const effectiveAccountId = accountId || (getActiveAccountId() || '');

  // The Dev workspace's current project, shared with tickets · security checks · code ontology
  // (docs/app-modes.md "프로젝트별 보기"); the page passes it in, a bare mount keeps its own.
  const { projects } = useProjects(effectiveAccountId);
  const [localScope, setLocalScope] = useState<ProjectScope>('all');
  const projectScope = sharedScope ?? localScope;
  const setProjectScope = onProjectScopeChange ?? setLocalScope;
  const scopeProjectId = isProjectId(projectScope) ? projectScope : '';
  const [query, setQuery] = useState('');
  const [enabledFilter, setEnabledFilter] = useState('all');
  const [scenarios, setScenarios] = useState<QaScenarioListItem[]>([]);
  const [agents, setAgents] = useState<QaAgent[]>([]);
  // P4b: runtime 선언 → Agent 매칭용 full 행 (표시용 agents 와 별도 보관).
  const [selected, setSelected] = useState<QaScenario | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [editing, setEditing] = useState<QaScenario | 'new' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<QaScenario | null>(null);
  // Sequential-batch state: which scenarios are checked for "선택 순차 실행",
  // the active batch being polled, and a starting guard.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [activeBatch, setActiveBatch] = useState<QaRunBatch | null>(null);
  const [batchStarting, setBatchStarting] = useState(false);
  // Schedule (자동 트리거 레이어 — ticket b6bb7efd) state.
  const [schedules, setSchedules] = useState<QaSchedule[]>([]);
  const [editingSchedule, setEditingSchedule] = useState<QaSchedule | 'new' | null>(null);
  const [confirmDeleteSchedule, setConfirmDeleteSchedule] = useState<QaSchedule | null>(null);
  // Deployment-awareness live-commit badges (ticket 8ce72b18): current live commit
  // per environment this account sees (its own + global). Best-effort read.
  const [deployments, setDeployments] = useState<Deployment[]>([]);

  const load = useCallback(async () => {
    if (!effectiveAccountId) { setScenarios([]); setSchedules([]); setDeployments([]);  return; }
    try {
      const [list, agentList, scheduleList, deploymentList] = await Promise.all([
        api.listQaScenarios(effectiveAccountId),
        Promise.resolve([]),
        api.listQaSchedules(effectiveAccountId).catch(() => []),
        api.listDeployments(effectiveAccountId).catch(() => []),
      ]);
      setScenarios(list);
      setAgents((agentList || []).map((a: any) => ({ id: a.id, name: a.name, manager_name: a.manager_name })));
      // P4b: runtime 선언 → 매칭용 full 행 보관.
      setSchedules(scheduleList || []);
      setDeployments(deploymentList || []);
    } catch (err: any) {
      showToast(err?.message || translate('Failed to load QA scenarios'), 'error');
    }
  }, [effectiveAccountId, allScopes, showToast]);

  useEffect(() => { load(); }, [load]);

  // Live refresh: while any scenario has an in-flight run, re-poll the list so
  // the Last-run / Result / Pass columns update without a manual refresh. QA
  // has no SSE channel, so the list view polls; it idles when nothing is running.
  const anyScenarioRunning = scenarios.some((s) => s.last_run_status === 'running');
  useEffect(() => {
    if (!anyScenarioRunning) return;
    const t = setInterval(() => { load(); }, 3000);
    return () => clearInterval(t);
  }, [anyScenarioRunning, load]);

  // manager_name 을 포함한 full name(Manager/Agent)으로 표시. 목록에 없는
  // agent(삭제됨 등)는 id 앞 8자리 fallback 으로 둔다.
  // P4c-3b: rt- target은 시나리오의 target_runtime 라벨로 표시한다.
  const agentName = useCallback((id: string, spec?: any) => {
    const a = agents.find((x) => x.id === id);
    if (a) return formatAgentDisplayName(a);
    const label = (spec?.label || '').trim();
    if (label) return label;
    return id.slice(0, 8);
  }, [agents]);

  const handleRun = async (s: QaScenario) => {
    setRunning(s.id);
    try {
      const result = await api.runQaScenario(s.id);
      if (result.lanes) {
        const failed = result.lanes.filter((l) => !l.dispatched).map((l) => l.role);
        showToast(failed.length
          ? translate('QA run started, but these roles could not be dispatched: {roles}', { roles: failed.join(', ') })
          : translate('Coordinated QA run started — {count} roles dispatched to their hosts', { count: result.lanes.length }),
        failed.length ? 'error' : 'success');
      } else {
        showToast(translate('QA run started (room {0})', { 0: result.room_id.slice(0, 8) }), 'success');
      }
      // Keep the selected scenario in sync so the detail view can refresh runs.
      setSelected(s);
    } catch (err: any) {
      showToast(err?.message || translate('Failed to start QA run'), 'error');
    } finally {
      setRunning(null);
    }
  };

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  // Scenarios in display order whose id is checked — preserves the table order
  // so the sequential batch runs top-to-bottom.
  const visibleScenarios = filterQaScenarios(scenarios, projectScope, query, enabledFilter);
  const scopeCounts = useMemo(() => projectScopeCounts(scenarios, qaScenarioProjectIds), [scenarios]);
  const visibleSchedules = schedules.filter((s) => !s.project_id || inProjectScope(projectScope, [s.project_id]));
  const visibleRunIds = qaBatchIds(visibleScenarios);
  const orderedSelected = visibleScenarios.filter(s => s.enabled && selectedIds.has(s.id));

  const startBatch = useCallback(async (payload: { all?: boolean; scenario_ids?: string[] }) => {
    setBatchStarting(true);
    try {
      const batch = await api.startQaBatch({
        account_id: effectiveAccountId,
        ...payload,
      });
      setActiveBatch(batch);
      showToast(translate('QA batch started — {0} scenario(s) in sequence', { 0: batch.total }), 'success');
    } catch (err: any) {
      showToast(err?.message || translate('Failed to start QA batch'), 'error');
    } finally {
      setBatchStarting(false);
    }
  }, [effectiveAccountId, showToast]);

  // Poll the active batch while it's running so the progress banner advances as
  // each scenario finalizes (dispatch is server-driven, one run at a time).
  useEffect(() => {
    if (!activeBatch || activeBatch.status !== 'running') return;
    let cancelled = false;
    const tick = async () => {
      try {
        const fresh = await api.getQaBatch(activeBatch.id, effectiveAccountId);
        if (cancelled) return;
        setActiveBatch(fresh);
        if (fresh.status !== 'running') load(); // refresh last-run rollups when done
      } catch { /* transient — keep polling */ }
    };
    const h = setInterval(tick, 4000);
    return () => { cancelled = true; clearInterval(h); };
  }, [activeBatch, effectiveAccountId, load]);

  const handleDelete = async (s: QaScenario) => {
    try {
      await api.deleteQaScenario(s.id, effectiveAccountId);
      showToast(translate('QA scenario deleted'), 'success');
      setConfirmDelete(null);
      if (selected?.id === s.id) setSelected(null);
      await load();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to delete scenario'), 'error');
    }
  };

  const handleScheduleRunNow = async (s: QaSchedule) => {
    try {
      const { batch } = await api.runQaScheduleNow(s.id, effectiveAccountId);
      setActiveBatch(batch);
      showToast(translate('스케줄 "{0}" 즉시 실행 — {1} 시나리오', { 0: s.name, 1: batch.total }), 'success');
      await load();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to run schedule'), 'error');
    }
  };

  const handleScheduleToggle = async (s: QaSchedule) => {
    try {
      await api.updateQaSchedule(s.id, { account_id: effectiveAccountId, enabled: !s.enabled });
      await load();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to toggle schedule'), 'error');
    }
  };

  const handleScheduleDelete = async (s: QaSchedule) => {
    try {
      await api.deleteQaSchedule(s.id, effectiveAccountId);
      showToast(translate('스케줄 삭제됨'), 'success');
      setConfirmDeleteSchedule(null);
      await load();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to delete schedule'), 'error');
    }
  };

  if (!effectiveAccountId) {
    return <div style={{ color: tokens.colors.textSecondary }}>{translate('Ownership defaults are unavailable.')}</div>;
  }

  // Editor + delete-confirm modals are rendered once at the end so they are
  // reachable from BOTH the list view and the scenario detail view.
  const modals = (
    <>
      {editing && (
        <ScenarioEditor
          scenario={editing === 'new' ? null : editing}
          accountId={editing === 'new' ? effectiveAccountId : editing.account_id || effectiveAccountId}
          agents={agents}
          defaultProjectId={editing === 'new' ? scopeProjectId : ''}
          onClose={() => setEditing(null)}
          onSaved={async (saved) => {
            setEditing(null);
            await load();
            setSelected((cur) => (cur && cur.id === saved.id ? saved : cur));
          }}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          isOpen={true}
          title={translate('Delete QA scenario')}
          message={translate('Delete "{0}" and all its runs? This cannot be undone.', { 0: confirmDelete.name })}
          confirmLabel={translate('Delete')}
          onConfirm={() => handleDelete(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
      {editingSchedule && (
        <ScheduleEditor
          schedule={editingSchedule === 'new' ? null : editingSchedule}
          accountId={editingSchedule === 'new' ? effectiveAccountId : editingSchedule.account_id || effectiveAccountId}
          scenarios={scenarios}
          onClose={() => setEditingSchedule(null)}
          onSaved={async () => { setEditingSchedule(null); await load(); }}
        />
      )}
      {confirmDeleteSchedule && (
        <ConfirmDialog
          isOpen={true}
          title={translate('스케줄 삭제')}
          message={translate('스케줄 "{0}" 을 삭제할까요? 이미 시작된 batch 는 영향받지 않습니다.', { 0: confirmDeleteSchedule.name })}
          confirmLabel={translate('Delete')}
          onConfirm={() => handleScheduleDelete(confirmDeleteSchedule)}
          onCancel={() => setConfirmDeleteSchedule(null)}
        />
      )}
    </>
  );

  if (selected) {
    return (
      <>
        <ScenarioDetail
          scenario={selected}
          accountId={selected.account_id || effectiveAccountId}
          agentName={agentName}
          projectName={(id) => projects.find((p) => p.id === id)?.name || ''}
          onBack={() => { setSelected(null); load(); }}
          onRun={() => handleRun(selected)}
          running={running === selected.id}
          onEdit={() => setEditing(selected)}
        />
        {modals}
      </>
    );
  }

  const batchRunning = activeBatch?.status === 'running';

  return (
    <div className="awb-inspection">
      <InspectionToolbar
        description={translate('Scenario-based QA — run a scenario, accumulate step pass/fail + screenshots, re-run to compare.')}
        primary={<Button variant="primary" size="md" onClick={() => setEditing('new')}>{translate('+ New Scenario')}</Button>}
      >
        {close => <>
          {/* 순차 batch 실행: 한 번에 하나씩, 끝나야 다음. */}
          <Button
            variant="secondary"
            size="md"
            disabled={visibleRunIds.length === 0 || batchStarting || batchRunning}
            onClick={() => { close(); startBatch({ scenario_ids: visibleRunIds }); }}
            title={translate('현재 필터에 맞는 활성 시나리오만 순차 실행')}
          >
            {translate('▶ 필터 결과 실행')} ({visibleRunIds.length})</Button>
          <Button
            variant="secondary"
            size="md"
            disabled={orderedSelected.length === 0 || batchStarting || batchRunning}
            onClick={() => { close(); startBatch({ scenario_ids: orderedSelected.map((s) => s.id) }); }}
            title={translate('체크한 시나리오를 위→아래 순서대로 순차 실행')}
          >
            {translate('▶ 선택 순차 실행')}{orderedSelected.length ? ` (${orderedSelected.length})` : ''}
          </Button>
        </>}
      </InspectionToolbar>

      <div className="awb-inspection-filters">
        <Select aria-label={translate('프로젝트')} label={translate('프로젝트')} value={projectScope}
          options={projectScopeOptions(projects, projectScope, { counts: scopeCounts })}
          onChange={e => { setProjectScope(e.target.value); setSelectedIds(new Set()); }} />
        <Input aria-label={translate('시나리오 검색')} label={translate('시나리오 검색')} value={query} placeholder={translate('이름·설명·태그')} onChange={e => setQuery(e.target.value)} />
        <Select aria-label={translate('활성 상태')} label={translate('활성 상태')} value={enabledFilter} options={[
          { value: 'all', label: translate('모두') }, { value: 'enabled', label: translate('활성') }, { value: 'disabled', label: translate('비활성') },
        ]} onChange={e => setEnabledFilter(e.target.value)} />
      </div>
      {/* 환경별 live commit 배지 (배포 인지 — ticket 8ce72b18) */}
      <DeploymentBadges deployments={deployments} />

      {activeBatch && (
        <BatchProgressBanner
          batch={activeBatch}
          scenarioName={(id) => scenarios.find((s) => s.id === id)?.name ?? id.slice(0, 8)}
          onDismiss={() => setActiveBatch(null)}
        />
      )}

      {scenarios.length === 0 ? (
        <Card padding="20px">
          <div style={{ color: tokens.colors.textSecondary }}>
            {translate('No QA scenarios yet. Create one and point it at a QA driver (browser / game-client / http-api). See')} <code>docs/qa-driver-guide.md</code>.
          </div>
        </Card>
      ) : visibleScenarios.length === 0 ? (
        <Card padding="20px">{translate('필터에 맞는 시나리오가 없습니다.')}</Card>
      ) : (
        <ScenarioTable
          projectName={id => projects.find(p => p.id === id)?.name || (id ? id.slice(0, 8) : translate('미지정'))}
          scenarios={visibleScenarios}
          agentName={agentName}
          running={running}
          selectedIds={selectedIds}
          onToggleSelect={toggleSelect}
          onOpen={(s) => setSelected(s)}
          onRun={handleRun}
          onEdit={(s) => setEditing(s)}
          onDelete={(s) => setConfirmDelete(s)}
        />
      )}

      <SchedulesSection
        projectName={id => projects.find(p => p.id === id)?.name || (id ? id.slice(0, 8) : translate('모든 프로젝트'))}
        schedules={visibleSchedules}
        scenarios={scenarios}
        disabled={scenarios.length === 0}
        onNew={() => setEditingSchedule('new')}
        onEdit={(s) => setEditingSchedule(s)}
        onToggle={handleScheduleToggle}
        onRunNow={handleScheduleRunNow}
        onDelete={(s) => setConfirmDeleteSchedule(s)}
      />

      {modals}
    </div>
  );
}

// ── Sequential batch progress banner ─────────────────────────────────────────

const BATCH_STATUS_VARIANT: Record<string, 'success' | 'danger' | 'info'> = {
  running: 'info',
  done: 'success',
  aborted: 'danger',
};

function BatchProgressBanner({ batch, scenarioName, onDismiss }: {
  batch: QaRunBatch;
  scenarioName: (id: string) => string;
  onDismiss: () => void;
}) {
  useLocale();
  const done = batch.status !== 'running';
  // While running, current_index points at the in-flight scenario; once done it
  // points at the last one touched, so the "N / total" reads as completed count.
  const position = done ? batch.total : Math.min(batch.current_index + 1, batch.total);
  const currentId = batch.scenario_ids[batch.current_index];
  return (
    <Card padding="14px">
      <div className="awb-inspection-batch" style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
        <Badge variant={BATCH_STATUS_VARIANT[batch.status] ?? 'neutral'} size="md">{translate('batch')} {batch.status}</Badge>
        <span style={{ fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary, fontVariantNumeric: 'tabular-nums' }}>
          {position} / {batch.total}
        </span>
        {!done && currentId && (
          <span style={{ fontSize: 13, color: tokens.colors.textSecondary }}>
            {translate('현재:')} <strong style={{ color: tokens.colors.textPrimary }}>{scenarioName(currentId)}</strong>
          </span>
        )}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <Badge variant="success" size="sm">{translate('pass')} {batch.passed}</Badge>
          <Badge variant="danger" size="sm">{translate('fail')} {batch.failed}</Badge>
          {batch.errored > 0 && <Badge variant="warning" size="sm">{translate('err')} {batch.errored}</Badge>}
        </span>
        {done && (
          <button
            onClick={onDismiss}
            style={{ background: 'none', border: 'none', color: tokens.colors.textMuted, cursor: 'pointer', fontSize: 13, padding: '2px 6px' }}
            title={translate('배너 닫기')}
          >
            ✕
          </button>
        )}
      </div>
      {/* progress bar */}
      <div style={{ height: 6, borderRadius: 3, background: tokens.colors.surfaceHover, overflow: 'hidden' }}>
        <div style={{
          width: `${batch.total ? Math.round((position / batch.total) * 100) : 0}%`,
          height: '100%',
          background: batch.status === 'aborted' ? tokens.colors.danger : tokens.colors.success,
          transition: 'width 0.4s ease',
        }} />
      </div>
      {!done && (
        <div style={{ fontSize: 11, color: tokens.colors.textMuted, marginTop: 6 }}>
          {translate('한 시나리오가 끝나야(passed/failed/error) 다음이 시작됩니다 — 동시에 뜨지 않습니다.')}</div>
      )}
    </Card>
  );
}

// ── QA schedules (자동 트리거 레이어 — ticket b6bb7efd) ───────────────────────

/** Human-readable cadence string for a schedule (cron expr or interval). */
function formatCadence(s: Pick<QaSchedule, 'cron' | 'interval_ms'>): string {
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

interface SchedulesSectionProps {
  projectName: (id: string | null) => string;
  schedules: QaSchedule[];
  scenarios: QaScenarioListItem[];
  disabled: boolean;
  onNew: () => void;
  onEdit: (s: QaSchedule) => void;
  onToggle: (s: QaSchedule) => void;
  onRunNow: (s: QaSchedule) => void;
  onDelete: (s: QaSchedule) => void;
}

/**
 * Schedule list — visually unified with the scenario table above. Each row shows
 * scope (전체/선택 N), cadence, enabled toggle, next/last run, and the last
 * batch result, plus run-now / edit / delete. Scheduling reuses the sequential
 * batch orchestrator, so a fired schedule surfaces in the same progress banner.
 */
function SchedulesSection({ projectName, schedules, scenarios, disabled, onNew, onEdit, onToggle, onRunNow, onDelete }: SchedulesSectionProps) {
  useLocale();
  return (
    <div style={{ marginTop: 28 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: tokens.spacing.md, gap: 12, flexWrap: 'wrap' }}>
        <div>
          <SectionLabel>{translate('스케줄 — 자동 순차 실행')}</SectionLabel>
          <div style={{ color: tokens.colors.textSecondary, fontSize: 12 }}>
            {translate('예약된 시각이 되면 순차 batch 를 자동으로 시작합니다 (전체 또는 선택 시나리오). 순차-batch 와 같은 오케스트레이터를 재사용 — 진행 상황은 위 배너에 표시됩니다.')}</div>
        </div>
        <Button variant="primary" size="md" disabled={disabled} onClick={onNew} title={disabled ? translate('먼저 시나리오를 만드세요') : undefined}>
          {translate('+ 새 스케줄')}</Button>
      </div>

      {schedules.length === 0 ? (
        <Card padding="16px">
          <div style={{ color: tokens.colors.textSecondary, fontSize: 13 }}>
            {translate('스케줄이 없습니다. "+ 새 스케줄" 로 cron/주기 기반 자동 실행을 추가하세요.')}</div>
        </Card>
      ) : (
        <div style={{ overflowX: 'auto', border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md }}>
          <table className="awb-inspection-table" role="table" style={{ width: '100%', borderCollapse: 'collapse', minWidth: 760 }}>
            <thead>
              <tr>
                <th style={TH}>{translate('Name')}</th>
                <th style={TH}>{translate('Scope')}</th>
                <th style={TH}>{translate('Cadence')}</th>
                <th style={TH}>{translate('Enabled')}</th>
                <th style={TH}>{translate('Next run (UTC)')}</th>
                <th style={TH}>{translate('Last run')}</th>
                <th style={{ ...TH, textAlign: 'right' }}>{translate('Actions')}</th>
              </tr>
            </thead>
            <tbody>
              {schedules.map((s) => (
                <ScheduleRow
                  key={s.id}
                  s={s}
                  projectName={projectName(s.project_id || null)}
                  scenarioCount={scenarios.filter(row => row.enabled && (!s.project_id || row.project_id === s.project_id) && (s.scope === 'all' || s.scenario_ids.includes(row.id))).length}
                  onEdit={() => onEdit(s)}
                  onToggle={() => onToggle(s)}
                  onRunNow={() => onRunNow(s)}
                  onDelete={() => onDelete(s)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ScheduleRow({ s, projectName, scenarioCount, onEdit, onToggle, onRunNow, onDelete }: {
  s: QaSchedule;
  projectName: string;
  scenarioCount: number;
  onEdit: () => void;
  onToggle: () => void;
  onRunNow: () => void;
  onDelete: () => void;
}) {
  useLocale();
  const [hover, setHover] = useState(false);
  const scopeLabel = s.scope === 'all' ? translate('전체 ({0})', { 0: scenarioCount }) : translate('선택 {0}', { 0: scenarioCount });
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
        <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{projectName}</div>
      </td>
      <td data-label={translate('Scope')} style={TD}>
        <Badge variant={s.scope === 'all' ? 'info' : 'neutral'} size="sm">{scopeLabel}</Badge>
      </td>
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
        {s.last_run_at ? relativeTime(s.last_run_at) : <span style={{ color: tokens.colors.textMuted }}>{translate('never')}</span>}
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

// ── Scenario list table (status-dashboard view) ──────────────────────────────

interface ScenarioTableProps {
  projectName: (id: string | null) => string;
  scenarios: QaScenarioListItem[];
  agentName: (id: string, spec?: any) => string;
  running: string | null;
  selectedIds: Set<string>;
  onToggleSelect: (id: string) => void;
  onOpen: (s: QaScenarioListItem) => void;
  onRun: (s: QaScenarioListItem) => void;
  onEdit: (s: QaScenarioListItem) => void;
  onDelete: (s: QaScenarioListItem) => void;
}

const TH: React.CSSProperties = {
  textAlign: 'left', padding: '8px 12px', fontSize: 11, fontWeight: 700,
  textTransform: 'uppercase', letterSpacing: 0.5, color: tokens.colors.textMuted,
  borderBottom: `1px solid ${tokens.colors.border}`, whiteSpace: 'nowrap',
};
const TD: React.CSSProperties = {
  padding: '10px 12px', fontSize: 13, color: tokens.colors.textPrimary,
  borderBottom: `1px solid ${tokens.colors.border}`, verticalAlign: 'middle',
};

/**
 * QA scenarios rendered as a CI/test-runner-style status table — one row per
 * scenario, last-run time + result scannable down a column. Replaces the old
 * card grid (prompt/description bodies live in the detail view, not here).
 */
function ScenarioTable({ projectName, scenarios, agentName, running, selectedIds, onToggleSelect, onOpen, onRun, onEdit, onDelete }: ScenarioTableProps) {
  useLocale();
  // Header checkbox = select/clear all currently listed scenarios.
  const allSelected = scenarios.length > 0 && scenarios.every((s) => selectedIds.has(s.id));
  const toggleAll = () => {
    const target = !allSelected;
    scenarios.forEach((s) => {
      if (selectedIds.has(s.id) !== target) onToggleSelect(s.id);
    });
  };
  return (
    <div style={{ overflowX: 'auto', border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md }}>
      <table className="awb-inspection-table" role="table" style={{ width: '100%', borderCollapse: 'collapse', minWidth: 760 }}>
        <thead>
          <tr>
            <th className="awb-inspection-select-all" style={{ ...TH, width: 36, textAlign: 'center' }}>
              <label className="awb-inspection-check"><input type="checkbox" checked={allSelected} onChange={toggleAll} title={translate('전체 선택/해제')} /><span className="awb-inspection-select-all-text">{translate('전체 선택/해제')}</span></label>
            </th>
            <th style={TH}>{translate('Name')}</th>
            <th style={TH}>{translate('프로젝트 / 결과 처리')}</th>
            <th style={TH}>{translate('Driver')}</th>
            <th style={TH}>{translate('Agent')}</th>
            <th style={TH}>{translate('Last run')}</th>
            <th style={TH}>{translate('Result')}</th>
            <th style={{ ...TH, textAlign: 'right' }}>{translate('Actions')}</th>
          </tr>
        </thead>
        <tbody>
          {scenarios.map((s) => (
            <ScenarioRow
              key={s.id}
              s={s}
              projectName={projectName(qaScenarioMainProjectId(s))}
              agentName={agentName}
              running={running === s.id}
              selected={selectedIds.has(s.id)}
              onToggleSelect={() => onToggleSelect(s.id)}
              onOpen={() => onOpen(s)}
              onRun={() => onRun(s)}
              onEdit={() => onEdit(s)}
              onDelete={() => onDelete(s)}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface ScenarioRowProps {
  projectName: string;
  s: QaScenarioListItem;
  agentName: (id: string, spec?: any) => string;
  running: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  onOpen: () => void;
  onRun: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

function ScenarioRow({ projectName, s, agentName, running, selected, onToggleSelect, onOpen, onRun, onEdit, onDelete }: ScenarioRowProps) {
  useLocale();
  const [hover, setHover] = useState(false);
  // Buttons must not bubble to the row's open handler.
  const stop = (fn: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); fn(); };

  return (
    <tr
      onClick={onOpen}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ cursor: 'pointer', background: hover ? tokens.colors.surfaceHover : 'transparent' }}
    >
      <td className="awb-inspection-selection" style={{ ...TD, textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
        <label className="awb-inspection-check"><input type="checkbox" checked={selected} onChange={onToggleSelect} title={translate('순차 실행에 포함')} aria-label={`${translate('순차 실행에 포함')}: ${s.name}`} /></label>
      </td>
      <td className="awb-inspection-name" style={TD}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button className="awb-inspection-name-button" onClick={stop(onOpen)}>{s.name}</button>
          {!s.enabled && <Badge variant="warning" size="sm">{translate('disabled')}</Badge>}
        </div>
      </td>
      <td data-label={translate('프로젝트 / 결과 처리')} style={TD}>
        <div>{projectName}</div>
        <div style={{ fontSize: 11, color: tokens.colors.textMuted }}>{[
          s.on_failure_ticket?.enabled ? translate('실패 티켓') : '',
          s.result_delivery?.channel_ids.length ? translate('채널 공유') : '',
          s.result_delivery?.email ? translate('메일') : '',
        ].filter(Boolean).join(' · ') || translate('기록만')}</div>
      </td>
      <td data-label={translate('Driver')} style={TD}>
        {s.roles?.length
          ? <Badge variant="info" size="sm">{translate('{count} roles', { count: s.roles.length })}</Badge>
          : s.qa_driver ? <Badge variant="info" size="sm">{s.qa_driver}</Badge> : <span style={{ color: tokens.colors.textMuted }}>—</span>}
      </td>
      <td data-label={translate('Agent')} style={{ ...TD, color: tokens.colors.textSecondary, whiteSpace: 'nowrap' }}>
        {s.roles?.length
          ? <span title={s.roles.map((r) => `${r.key}: ${r.runtime?.label || r.runtime?.cli || ''}`).join('\n')}>{s.roles.map((r) => r.key).join(' · ')}</span>
          : agentName(s.target_agent_id, (s as any).target_runtime)}
      </td>
      <td data-label={translate('Last run')} style={{ ...TD, color: tokens.colors.textSecondary, whiteSpace: 'nowrap' }}>
        {s.last_run_at ? relativeTime(s.last_run_at) : <span style={{ color: tokens.colors.textMuted }}>{translate('never run')}</span>}
      </td>
      <td data-label={translate('Result')} style={TD}>
        {s.last_run_status
          ? <Badge variant={statusVariant(s.last_run_status)} size="sm">{s.last_run_status}</Badge>
          : <span style={{ color: tokens.colors.textMuted }}>—</span>}
      </td>
      <td className="awb-inspection-actions" style={{ ...TD, textAlign: 'right', whiteSpace: 'nowrap' }}>
        <div style={{ display: 'inline-flex', gap: 6 }} onClick={(e) => e.stopPropagation()}>
          <Button variant="primary" size="sm" onClick={stop(onRun)} disabled={running || !s.enabled}>
            {running ? translate('Starting…') : translate('▶ Run')}
          </Button>
          <Button variant="ghost" size="sm" onClick={stop(onEdit)}>{translate('Edit')}</Button>
          <Button variant="danger" size="sm" onClick={stop(onDelete)}>{translate('Delete')}</Button>
        </div>
      </td>
    </tr>
  );
}

// ── Scenario detail: step visualizer + run history + run detail ──────────────

interface ScenarioDetailProps {
  scenario: QaScenario;
  accountId: string;
  agentName: (id: string, spec?: any) => string;
  projectName: (id: string | null) => string;
  onBack: () => void;
  onRun: () => void;
  running: boolean;
  onEdit: () => void;
}

function ScenarioDetail({ scenario, accountId, agentName, projectName, onBack, onRun, running, onEdit }: ScenarioDetailProps) {
  useLocale();
  const { showToast } = useToast();
  const roles = scenario.roles ?? [];
  // Host names for the role columns (a run's frozen plan carries its own).
  const { hosts } = useRuntimeHosts(roles.length > 0, accountId);
  const roleHeaders: QaLaneHeader[] = roles.map((r) => ({
    key: r.key,
    label: r.label,
    host: hosts.find((h) => h.id === r.runtime?.manager_agent_id)?.name,
    project: projectName(r.project_id) || undefined,
    driver: r.qa_driver,
  }));
  const [runs, setRuns] = useState<QaRun[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; kind: 'image' | 'video'; gallery?: Array<{ src: string; kind: 'image' | 'video' }> } | null>(null);

  // Phases are defined on the scenario only (null = legacy single timeout).
  const resolvedPhases = parseQaPhasesValue(scenario.qa_phases);

  const loadRuns = useCallback(async () => {
    try {
      const list = await api.listQaRuns(scenario.id, accountId, 30);
      setRuns(list);
      setActiveRunId((cur) => cur ?? (list[0]?.id ?? null));
    } catch (err: any) {
      showToast(err?.message || translate('Failed to load runs'), 'error');
    }
  }, [scenario.id, accountId, showToast]);

  useEffect(() => { loadRuns(); }, [loadRuns]);

  // Live refresh: poll while a run is still in flight so step badges,
  // screenshots and run status fill in without leaving/re-entering the view.
  // `running` (the Run button just clicked) covers the brief window before the
  // freshly-started run shows up in the list; once it lands as `running`/`pending`
  // the run-status check keeps polling. Idles the moment everything is terminal.
  const anyRunActive = running || runs.some((r) => r.status === 'running' || r.status === 'pending');
  useEffect(() => {
    if (!anyRunActive) return;
    const t = setInterval(() => { loadRuns(); }, 2500);
    return () => clearInterval(t);
  }, [anyRunActive, loadRuns]);

  const activeRun = runs.find((r) => r.id === activeRunId) || null;
  // Latest run drives the per-step badges in the visualizer.
  const latestRun = runs[0] || null;
  const stepResultFor = (run: QaRun | null, idx: number): QaStepResult | undefined =>
    run?.step_results?.find((sr) => sr.idx === idx);

  return (
    <div className="awb-inspection">
      <div className="awb-inspection-detail-heading">
        <Button variant="ghost" size="sm" onClick={onBack}>{translate('← Back')}</Button>
        <div className="awb-inspection-detail-title">
          <div style={{ fontSize: 18, fontWeight: 600, color: tokens.colors.textPrimary }}>{scenario.name}</div>
          <div className="awb-inspection-meta" style={{ display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
            {roles.length > 0 ? (
              <Badge variant="info" size="sm">{translate('Coordinated QA — {count} roles on their own hosts', { count: roles.length })}</Badge>
            ) : (
              <>
                {scenario.qa_driver && <Badge variant="info" size="sm">{scenario.qa_driver}</Badge>}
                <Badge variant="neutral" size="sm">{translate('agent:')} {agentName(scenario.target_agent_id, (scenario as any).target_runtime)}</Badge>
              </>
            )}
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={onEdit}>{translate('Edit')}</Button>
        <Button variant="primary" size="md" onClick={() => { onRun(); setTimeout(loadRuns, 800); }} disabled={running}>
          {running ? translate('Starting…') : translate('▶ Run / Re-run')}
        </Button>
      </div>

      {/* Step visualizer — one column per role for a coordinated scenario */}
      <div style={{ marginBottom: 24 }}>
        <SectionLabel>{translate('Scenario steps')} {latestRun ? translate('(badges = latest run)') : ''}</SectionLabel>
        {roles.length > 0 ? (
          <QaRoleLanes
            // The scenario's current roles (its steps are current too); a host
            // name the catalog has not loaded yet comes from the latest run's plan.
            roles={roleHeaders.map((h) => ({
              ...h,
              host: h.host ?? latestRun?.plan_snapshot?.roles.find((r) => r.key === h.key)?.host_name,
            }))}
            steps={scenario.steps ?? []}
            results={latestRun?.step_results}
            onPreview={(id) => setLightbox({ src: rawResourceUrl(id), kind: 'image' })}
          />
        ) : (
        <div style={{ display: 'flex', gap: 12, overflowX: 'auto', paddingBottom: 8 }}>
          {(scenario.steps ?? []).length === 0 && (
            <div style={{ color: tokens.colors.textSecondary, fontSize: 13 }}>{translate('No steps defined. Edit the scenario to add steps.')}</div>
          )}
          {(scenario.steps ?? []).map((step) => {
            const sr = stepResultFor(latestRun, step.idx);
            const thumbId = sr?.artifact_resource_ids?.[0];
            return (
              <div key={step.idx} style={{
                minWidth: 220, maxWidth: 260, flexShrink: 0,
                border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md,
                background: tokens.colors.surfaceCard, padding: 12,
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: tokens.colors.textMuted }}>{translate('STEP')} {step.idx}</span>
                  {sr && <Badge variant={statusVariant(sr.status)} size="sm">{sr.status}</Badge>}
                </div>
                <div style={{ fontSize: 13, color: tokens.colors.textPrimary, marginBottom: 4 }}>{step.action}</div>
                {step.expect && (
                  <div style={{ fontSize: 11, color: tokens.colors.textSecondary }}>{translate('expect:')} {step.expect}</div>
                )}
                {step.mcp_tool && (
                  <div style={{ fontSize: 11, color: tokens.colors.textMuted, marginTop: 4, fontFamily: 'monospace' }}>{step.mcp_tool}</div>
                )}
                {thumbId && (
                  <img
                    src={rawResourceUrl(thumbId)}
                    alt={translate('step {0}', { 0: step.idx })}
                    onClick={() => {
                      // 시나리오 썸네일 갤러리 — 전 step 썸네일을 prev/next 로 넘긴다.
                      const gallery = (scenario.steps ?? [])
                        .map((s) => stepResultFor(latestRun, s.idx)?.artifact_resource_ids?.[0])
                        .filter((id): id is string => !!id)
                        .map((id) => ({ src: rawResourceUrl(id), kind: 'image' as const }));
                      const src = rawResourceUrl(thumbId);
                      setLightbox({ src, kind: 'image', gallery: gallery.length > 1 ? gallery : undefined });
                    }}
                    style={{ marginTop: 8, width: '100%', height: 90, objectFit: 'cover', borderRadius: tokens.radii.sm, cursor: 'pointer', border: `1px solid ${tokens.colors.border}` }}
                  />
                )}
              </div>
            );
          })}
        </div>
        )}
      </div>

      {/* Run history + detail — wraps to one column on a narrow screen */}
      <div className="awb-inspection-runs">
        <div>
          <SectionLabel>{translate('Run history')}</SectionLabel>
          {runs.length === 0 && <div style={{ color: tokens.colors.textSecondary, fontSize: 13 }}>{translate('No runs yet.')}</div>}
          <div className="awb-inspection-history" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {runs.map((r) => (
              <button
                key={r.id}
                onClick={() => setActiveRunId(r.id)}
                style={{
                  display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8,
                  padding: '8px 10px', borderRadius: tokens.radii.sm, cursor: 'pointer', textAlign: 'left',
                  background: r.id === activeRunId ? tokens.colors.surfaceHover : tokens.colors.surfaceCard,
                  border: `1px solid ${r.id === activeRunId ? tokens.colors.borderStrong : tokens.colors.border}`,
                  color: tokens.colors.textPrimary,
                }}
              >
                <span style={{ fontSize: 12 }}>{relativeTime(r.created_at)}</span>
                <Badge variant={statusVariant(r.status)} size="sm">{r.status}</Badge>
              </button>
            ))}
          </div>
        </div>

        <div className="awb-inspection-run-detail">
          <SectionLabel>{translate('Run detail')}</SectionLabel>
          {!activeRun ? (
            <div style={{ color: tokens.colors.textSecondary, fontSize: 13 }}>{translate('Select a run.')}</div>
          ) : (
            <RunDetail
              run={activeRun}
              phases={resolvedPhases}
              onPreview={(src, kind) => setLightbox({ src, kind })}
              onCancel={async () => {
                try {
                  await api.cancelQaRun(activeRun.id, accountId);
                  showToast(translate('QA run cancelled'), 'success');
                  await loadRuns();
                } catch (err: any) {
                  showToast(err?.message || translate('Failed to cancel QA run'), 'error');
                }
              }}
            />
          )}
        </div>
      </div>

      {lightbox && (
        <ScenarioLightbox lightbox={lightbox} onClose={() => setLightbox(null)} />
      )}
    </div>
  );
}

function RunDetail({ run, phases, onPreview, onCancel }: {
  run: QaRun;
  phases: QaPhasesConfig | null;
  onPreview: (src: string, kind: 'image' | 'video') => void;
  onCancel: () => void;
}) {
  useLocale();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const active = run.status === 'running' || run.status === 'pending';
  const coordinated = isCoordinatedRun(run);
  // Run-level artifacts (attach_qa_artifact) that aren't already shown in a
  // per-step gallery. recordStep folds step artifacts into artifact_resource_ids,
  // so subtract them here to render only the run-level extras (and avoid dupes).
  const stepArtifactIds = new Set(
    (run.step_results ?? []).flatMap((sr) => sr.artifact_resource_ids ?? []),
  );
  const runLevelArtifactIds = (run.artifact_resource_ids ?? []).filter((id) => !stepArtifactIds.has(id));
  const ticketRef = run.auto_ticket_id
    ? { id: run.auto_ticket_id, account_id: run.account_id }
    : null;

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
        <Badge variant={statusVariant(run.status)} size="md">{run.status}</Badge>
        {active && (
          <Button variant="danger" size="sm" onClick={() => setConfirmCancel(true)}>{translate('Cancel run')}</Button>
        )}
        {run.current_phase && (
          <span title={translate('현재 진행 중인 QA phase')} style={{ display: 'inline-flex' }}>
            <Badge variant={run.status === 'running' || run.status === 'pending' ? 'warning' : 'info'} size="md">
              {translate('phase:')} {phases?.phases.find((p) => p.id === run.current_phase)?.label || run.current_phase}
            </Badge>
          </span>
        )}
        <span style={{ fontSize: 12, color: tokens.colors.textMuted }}>
          {(run.step_results?.length ?? 0)} {translate('step results ·')} {(run.artifact_resource_ids?.length ?? 0)} {translate('artifacts')}</span>
        {run.rerun_generation > 0 && (
          <span title={translate('QA→fix→QA 자동 재실행 세대 (수정 티켓 Done 시 트리거)')} style={{ display: 'inline-flex' }}>
            <Badge variant="info" size="md">{translate('🔁 재실행 #')}{run.rerun_generation}</Badge>
          </span>
        )}
        {run.tested_commit && (
          <span
            title={translate('서버권위 — dispatch 시점 {0} 의 live 배포 commit (배포 인지)', { 0: run.tested_environment || 'env' })}
            style={{ display: 'inline-flex' }}
          >
            <Badge variant="neutral" size="md">
              {translate('🚀 tested @')} {run.tested_environment || translate('env')}: <code>{run.tested_commit.slice(0, 8)}</code>
            </Badge>
          </span>
        )}
        {ticketRef && (
          canOpenTicket(ticketRef) ? (
            <a
              href={ticketPath(ticketRef.account_id, ticketRef.id)}
              style={{ fontSize: 12, fontWeight: 600, color: tokens.colors.danger, textDecoration: 'none', border: `1px solid ${tokens.colors.danger}`, borderRadius: tokens.radii.sm, padding: '2px 8px' }}
              title={translate('이 실패 run 이 자동 생성한 수정 티켓으로 이동')}
            >
              {translate('→ 생성된 티켓 #')}{ticketRef.id.slice(0, 8)}
            </a>
          ) : (
            <span
              style={{ fontSize: 12, fontWeight: 600, color: tokens.colors.textMuted, border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.sm, padding: '2px 8px' }}
              title={translate('티켓 정보를 확인할 수 없습니다')}
            >
              {translate('생성된 티켓 #')}{ticketRef.id.slice(0, 8)}
            </span>
          )
        )}
      </div>
      {confirmCancel && (
        <ConfirmDialog
          isOpen={true}
          title={translate('Cancel QA run')}
          message={coordinated
            ? translate('Stop this run on every host? Each role\'s agent stops at its next QA call. No fix ticket or result report is created.')
            : translate('Stop this run? The agent stops at its next QA call. No fix ticket or result report is created.')}
          confirmLabel={translate('Cancel run')}
          onConfirm={() => { setConfirmCancel(false); onCancel(); }}
          onCancel={() => setConfirmCancel(false)}
        />
      )}
      {coordinated && <QaRunLanesTable run={run} />}
      {coordinated && <QaRunContext context={run.context} />}
      <PhaseTimeline run={run} phases={phases} />
      {run.delivery_status && <div style={{ fontSize: 12, marginBottom: 12 }}>
        <strong>{translate('결과 전달')}: </strong>{({ sending: translate('전송 중 / 결과 확인 필요'), sent: translate('전송 완료'), partial: translate('일부 전송 실패'), failed: translate('전송 실패') })[run.delivery_status]}
        {(run.delivery_results || []).map(result => <div key={result.target}>
          {result.target}: {result.status === 'sent' ? translate('전송 완료') : result.error || translate('전송 실패')}
        </div>)}
      </div>}
      {run.summary && (
        <div style={{ fontSize: 13, color: tokens.colors.textSecondary, marginBottom: 12, whiteSpace: 'pre-wrap' }}>{run.summary}</div>
      )}
      {runLevelArtifactIds.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, color: tokens.colors.textMuted, marginBottom: 6 }}>
            {translate('Run artifacts')}</div>
          <Gallery ids={runLevelArtifactIds} onPreview={onPreview} />
        </div>
      )}
      {coordinated && run.plan_snapshot && (
        <QaRoleLanes
          roles={laneHeadersFromRun(run)}
          steps={run.plan_snapshot.steps}
          results={run.step_results}
          onPreview={(id) => onPreview(rawResourceUrl(id), 'image')}
        />
      )}
      {coordinated && (run.step_results ?? []).some((sr) => sr.artifact_resource_ids?.length) && (
        <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, color: tokens.colors.textMuted, margin: '12px 0 6px' }}>
          {translate('Step evidence')}</div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {(run.step_results ?? []).filter((sr) => !coordinated || sr.artifact_resource_ids?.length).map((sr) => (
          <div key={sr.idx} style={{ border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.sm, padding: 10, background: tokens.colors.surfaceCard }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: sr.log || sr.artifact_resource_ids?.length ? 6 : 0 }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: tokens.colors.textMuted }}>{translate('STEP')} {sr.idx}</span>
              {sr.role && <code style={{ fontSize: 11, color: tokens.colors.textMuted }}>{sr.role}</code>}
              <Badge variant={statusVariant(sr.status)} size="sm">{sr.status}</Badge>
            </div>
            {sr.log && <div style={{ fontSize: 12, color: tokens.colors.textSecondary, marginBottom: 6 }}>{sr.log}</div>}
            {!!sr.artifact_resource_ids?.length && (
              <Gallery ids={sr.artifact_resource_ids} onPreview={onPreview} />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Phase timeline for a QA run (ticket 90cc22f7). Renders run.phase_history: one
 * row per phase the run entered, with entered→left, elapsed, and a progress bar
 * vs that phase's timeout (from the scenario's qa_phases config).
 * The active phase of an in-flight run shows a live elapsed-vs-timeout gauge that
 * turns amber as it nears the limit and red once over — the same threshold the
 * reaper uses to error-close a hung phase. If the reaper error-closed the run on a
 * phase timeout, the server prepends the reason to run.summary (shown below this).
 */
function PhaseTimeline({ run, phases }: { run: QaRun; phases: QaPhasesConfig | null }) {
  useLocale();
  const history = run.phase_history ?? [];
  if (history.length === 0) return null;

  const runActive = run.status === 'running' || run.status === 'pending';
  const now = Date.now();
  const findPhase = (id: string) => phases?.phases.find((p) => p.id === id) ?? null;

  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, color: tokens.colors.textMuted, marginBottom: 6 }}>
        {translate('Phase timeline')}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {history.map((h, idx) => {
          const def = findPhase(h.phase);
          const timeout = def?.timeout_sec ?? null;
          const enteredMs = Date.parse(h.entered_at);
          const leftMs = h.left_at ? Date.parse(h.left_at) : null;
          const active = !h.left_at;
          // Active phase of a live run measures elapsed to "now"; a closed phase
          // measures to left_at. An active phase on a terminal run (e.g. reaper
          // error-close) measures to the run's finish so the bar freezes.
          const endMs = leftMs ?? (active && runActive ? now : Date.parse(run.finished_at ?? '') || now);
          const elapsedSec = Number.isFinite(enteredMs) ? Math.max(0, (endMs - enteredMs) / 1000) : 0;
          const pct = timeout ? Math.min(100, (elapsedSec / timeout) * 100) : null;
          const over = timeout != null && elapsedSec > timeout;
          const imminent = active && runActive && timeout != null && !over && elapsedSec >= timeout * 0.8;
          const barColor = over
            ? tokens.colors.danger
            : imminent
              ? tokens.colors.warning
              : active && runActive
                ? tokens.colors.info
                : tokens.colors.success;
          return (
            <div key={idx} style={{ border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.sm, padding: '8px 10px', background: tokens.colors.surfaceCard }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: timeout != null ? 6 : 0, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: tokens.colors.textMuted }}>#{idx + 1}</span>
                <span style={{ fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary }}>{def?.label || h.phase}</span>
                {active && (
                  <Badge variant={runActive ? 'warning' : 'neutral'} size="sm">{runActive ? translate('active') : translate('open')}</Badge>
                )}
                <span style={{ marginLeft: 'auto', fontSize: 11, color: tokens.colors.textMuted }}>
                  {formatDuration(elapsedSec)}{timeout != null && ` / ${formatDuration(timeout)}`}
                  {over && timeout != null && <span style={{ color: tokens.colors.danger, fontWeight: 600 }}> {translate('· over')}</span>}
                </span>
              </div>
              {timeout != null ? (
                <div style={{ height: 6, borderRadius: 3, background: tokens.colors.surface, overflow: 'hidden' }}>
                  <div style={{ width: `${pct ?? 0}%`, height: '100%', background: barColor, transition: 'width 0.3s' }} />
                </div>
              ) : (
                <div style={{ fontSize: 11, color: tokens.colors.textMuted, fontStyle: 'italic' }}>
                  {translate('no timeout defined for this phase (not in the resolved config)')}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Gallery({ ids, onPreview }: { ids: string[]; onPreview: (src: string, kind: 'image' | 'video') => void }) {
  useLocale();
  // 갤러리 내 prev/next — 클릭은 다운로드가 아니라 팝업. kind 는 썸네일 probe 가 채운다.
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [kinds, setKinds] = useState<Record<string, 'image' | 'video'>>({});
  const srcs = ids.map((id) => rawResourceUrl(id));
  const items = srcs.map((src) => ({
    src,
    kind: kinds[src] || ('image' as const),
    caption: src,
  }));
  return (
    <>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {ids.map((id) => {
          const src = rawResourceUrl(id);
          // We don't know the mimetype here without a fetch; render an <img> and
          // fall back to a video thumbnail-style tile by attempting both. A plain
          // <img> that fails to load is swapped for a video element via onError.
          return (
            <MediaThumb
              key={id}
              src={src}
              onClick={(kind) => {
                setKinds((prev) => (prev[src] ? prev : { ...prev, [src]: kind }));
                const idx = srcs.indexOf(src);
                if (idx >= 0) setLightboxIndex(idx);
                else onPreview(src, kind);
              }}
            />
          );
        })}
      </div>
      {lightboxIndex !== null && items[lightboxIndex] && (
        <MediaLightbox
          items={items}
          index={lightboxIndex}
          onIndexChange={(next) => setLightboxIndex(next)}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </>
  );
}

function MediaThumb({ src, onClick }: { src: string; onClick: (kind: 'image' | 'video') => void }) {
  useLocale();
  // Resolve the real mimetype before choosing the element. The previous version
  // always rendered an <img> and relied on its onError to swap to <video> — but
  // a video/* resource streams back HTTP 200, so the <img> just shows a broken
  // frame and never fires onError, leaving QA video evidence completely
  // invisible. A tiny ranged GET (bytes=0-0) of the streaming endpoint gives us
  // the authoritative Content-Type while transferring a single byte (src already
  // carries the ?token the /raw route requires).
  const [kind, setKind] = useState<'image' | 'video' | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch(src, { headers: { Range: 'bytes=0-0' } })
      .then((res) => (res.headers.get('content-type') || '').toLowerCase())
      .then((ct) => { if (!cancelled) setKind(ct.startsWith('video/') ? 'video' : 'image'); })
      .catch(() => { if (!cancelled) setKind('image'); });
    return () => { cancelled = true; };
  }, [src]);
  if (kind === 'video') {
    return (
      <div onClick={() => onClick('video')} style={{ width: 120, height: 76, borderRadius: tokens.radii.sm, overflow: 'hidden', position: 'relative', background: '#000', cursor: 'pointer', border: `1px solid ${tokens.colors.border}` }}>
        <video src={src} muted playsInline preload="metadata" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        <span style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'rgba(255,255,255,0.85)', fontSize: 22 }}>▶</span>
      </div>
    );
  }
  // image (or not-yet-resolved): keep the onError→video fallback as a safety net
  // in case the Content-Type probe fails or is stripped by a proxy.
  return (
    <img
      src={src}
      onClick={() => onClick('image')}
      onError={() => setKind('video')}
      alt={translate('artifact')}
      style={{ width: 76, height: 76, objectFit: 'cover', borderRadius: tokens.radii.sm, cursor: 'pointer', border: `1px solid ${tokens.colors.border}` }}
    />
  );
}

function ScenarioLightbox({ lightbox, onClose }: { lightbox: { src: string; kind: 'image' | 'video'; gallery?: Array<{ src: string; kind: 'image' | 'video' }> }; onClose: () => void }) {
  useLocale();
  const gallery = lightbox.gallery && lightbox.gallery.length > 1 ? lightbox.gallery : [{ src: lightbox.src, kind: lightbox.kind }];
  const initial = Math.max(0, gallery.findIndex((g) => g.src === lightbox.src));
  const [index, setIndex] = useState(initial);
  return (
    <MediaLightbox
      items={gallery.map((g) => ({ src: g.src, kind: g.kind, caption: g.src }))}
      index={index}
      onIndexChange={setIndex}
      onClose={onClose}
    />
  );
}

function Lightbox({ src, kind, onClose }: { src: string; kind: 'image' | 'video'; onClose: () => void }) {
  useLocale();
  return (
    <MediaLightbox
      items={[{ src, kind, caption: src }]}
      index={0}
      onIndexChange={() => {}}
      onClose={onClose}
    />
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  useLocale();
  return <div style={{ fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, color: tokens.colors.textMuted, marginBottom: 8 }}>{children}</div>;
}

// ── Live-commit badges (배포 인지, ticket 8ce72b18) ────────────────────────────
// One badge per environment showing the commit currently LIVE there, so an
// operator can see at a glance "merged ≠ deployed" — which env is on which commit.
function DeploymentBadges({ deployments }: { deployments: Deployment[] }) {
  useLocale();
  if (!deployments || deployments.length === 0) return null;
  const sorted = [...deployments].sort((a, b) => a.environment.localeCompare(b.environment));
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: tokens.spacing.md }}>
      <span style={{ fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, color: tokens.colors.textMuted }}>
        {translate('🚀 Live commits')}</span>
      {sorted.map((d) => {
        const short = (d.deployed_commit_sha || '').slice(0, 8) || '—';
        const when = d.deployed_at ? relativeTime(d.deployed_at) : '';
        const label = (
          <Badge variant="neutral" size="sm">
            {d.environment}: <code>{short}</code>{d.account_id === null ? ' 🌐' : ''}
          </Badge>
        );
        const title = `${d.environment} — deployed ${short}${when ? ` (${when})` : ''} · source=${d.source}${d.account_id === null ? ' · global' : ''}`;
        return d.base_url ? (
          <a key={d.id} href={d.base_url} target="_blank" rel="noopener noreferrer" title={title} style={{ textDecoration: 'none', display: 'inline-flex' }}>
            {label}
          </a>
        ) : (
          <span key={d.id} title={title} style={{ display: 'inline-flex' }}>{label}</span>
        );
      })}
    </div>
  );
}

// ── Create / edit modal ──────────────────────────────────────────────────────

interface ScenarioEditorProps {
  scenario: QaScenario | null;
  accountId: string;
  agents: QaAgent[];
  /** A new scenario starts in the project the list is showing. */
  defaultProjectId?: string;
  onClose: () => void;
  onSaved: (s: QaScenario) => void;
}

function ScenarioEditor({ scenario, accountId, agents, defaultProjectId = '', onClose, onSaved }: ScenarioEditorProps) {
  const { projects, error: projectsError } = useProjects(accountId);
  const [projectId, setProjectId] = useState(scenario ? scenario.project_id || '' : defaultProjectId);
  const [deliveryForm, setDeliveryForm] = useState(() => qaDeliveryForm(scenario?.result_delivery));
  useLocale();
  const { showToast } = useToast();
  const [name, setName] = useState(scenario?.name ?? '');
  const [description, setDescription] = useState(scenario?.description ?? '');
  // P4c-3b: spec-direct target (DeclareRuntimeSection에서 새 spec이 오면 세팅).
  // select를 직접 고르면 초기화된다 (agent 경로).
  const [pendingSpec, setPendingSpec] = useState<Record<string, any> | null>((scenario as any)?.target_runtime ?? null);
  const [qaDriver, setQaDriver] = useState(scenario?.qa_driver ?? 'browser');
  // Deployment-awareness target environment (ticket 8ce72b18).
  const [targetEnvironment, setTargetEnvironment] = useState(scenario?.target_environment ?? '');
  const [enabled, setEnabled] = useState(scenario?.enabled ?? true);
  const [stepsText, setStepsText] = useState(JSON.stringify(scenario?.steps ?? [], null, 2));
  const [configText, setConfigText] = useState(JSON.stringify(scenario?.qa_driver_config ?? {}, null, 2));
  const [tagsText, setTagsText] = useState((scenario?.tags ?? []).join(', '));
  const [saving, setSaving] = useState(false);

  // 작업폴더 옵션 (workspace_folder / repo_ref / checkout_mode / build_mode).
  const [wf, setWf] = useState<WorkspaceFolderFormState>(initWorkspaceFolderState(scenario));
  const patchWf = (patch: Partial<WorkspaceFolderFormState>) => setWf((prev) => ({ ...prev, ...patch }));

  // On-failure auto-ticket policy (실패 시 → 티켓 생성).
  // The ticket joins the account ticket pool (status / tags / project).
  const oft = scenario?.on_failure_ticket ?? null;
  const [oftForm, setOftForm] = useState<OnFailureTicketForm>(() => onFailureTicketToForm(oft));
  const patchOft = (patch: Partial<OnFailureTicketForm>) => setOftForm((prev) => ({ ...prev, ...patch }));
  // QA → fix → QA closed loop (ticket 467dbc7a).
  const [oftRerunOnFix, setOftRerunOnFix] = useState(!!oft?.rerun_on_fix);
  const [oftMaxRerun, setOftMaxRerun] = useState(String(oft?.max_rerun_attempts ?? 3));
  const [oftRerunDelay, setOftRerunDelay] = useState(String(oft?.rerun_delay_seconds ?? 0));
  // Deployment-fact gate (ticket 8ce72b18): wait for target_environment to deploy
  // the fix before re-running, instead of the fixed rerun_delay_seconds.
  const [oftDeploymentGate, setOftDeploymentGate] = useState(!!oft?.deployment_gate);

  // Coordinated multi-role QA (docs/qa-multi-role.md). On = the scenario's
  // steps run on several hosts, one role each; the scenario-level runtime,
  // driver and working folder give way to each role's own.
  const [rolesOn, setRolesOn] = useState(!!scenario?.roles?.length);
  const [roleForms, setRoleForms] = useState<QaRoleForm[]>(() => (scenario?.roles ?? []).map(roleFormFromRole));
  const parsedSteps = parseStepsText(stepsText);
  const roleKeys = roleForms.map((r) => r.key.trim().toLowerCase()).filter(Boolean);
  const rolesProblems: QaPlanProblem[] = rolesOn
    ? [...roleFormProblems(roleForms), ...(parsedSteps.steps ? planProblems(roleKeys, parsedSteps.steps) : [])]
    : [];

  // Per-scenario QA phases (ticket 90cc22f7). Off = no phase model (legacy
  // single-timeout run). On = the run moves through these phases.
  const initialPhases = parseQaPhasesValue(scenario?.qa_phases);
  const [phasesEnabled, setPhasesEnabled] = useState(!!initialPhases);
  const [qaPhases, setQaPhases] = useState<QaPhase[]>(initialPhases?.phases ?? []);

  const handleSave = async () => {
    if (!name.trim()) { showToast(translate('Name is required'), 'error'); return; }
    if (!rolesOn && !pendingSpec) { showToast(translate('Target agent is required'), 'error'); return; }
    let steps: any; let config: any;
    try { steps = stepsText.trim() ? JSON.parse(stepsText) : []; } catch { showToast(translate('Steps must be valid JSON array'), 'error'); return; }
    if (rolesOn && rolesProblems.length) { showToast(problemText(rolesProblems[0]), 'error'); return; }
    // A single-agent scenario ignores coordination fields; the server refuses
    // them, so turning roles off drops them from the steps.
    if (!rolesOn && Array.isArray(steps)) steps = stripCoordination(steps);
    try { config = configText.trim() ? JSON.parse(configText) : {}; } catch { showToast(translate('Driver config must be valid JSON'), 'error'); return; }
    const tags = tagsText.split(',').map((t) => t.trim()).filter(Boolean);
    // Build the on-failure policy. Disabled → send an explicit { enabled:false }
    // so an existing policy is turned off (rather than left untouched).
    const baseOft = onFailureTicketFromForm(oftForm, oft);
    const onFailureTicket = (oftForm.enabled
      ? {
          ...baseOft,
          rerun_on_fix: oftRerunOnFix,
          ...(oftRerunOnFix ? {
            max_rerun_attempts: Math.max(0, parseInt(oftMaxRerun, 10) || 0),
            rerun_delay_seconds: Math.max(0, parseInt(oftRerunDelay, 10) || 0),
            deployment_gate: oftDeploymentGate,
          } : {}),
        }
      : baseOft) as QaOnFailureTicketConfig;
    let resultDelivery;
    try { resultDelivery = qaDeliveryPayload(deliveryForm); }
    catch (e: any) { showToast(translate(e.message), 'error'); return; }
    const wfPayload = buildWorkspaceFolderPayload(wf);
    // QA phases: off OR empty → null (legacy single timeout); on with rows →
    // validate against the WRITE contract before sending.
    let qaPhasesPayload: QaPhasesConfig | null = null;
    if (phasesEnabled && qaPhases.length > 0) {
      const phaseErr = qaPhasesError(qaPhases);
      if (phaseErr) { showToast(phaseErr, 'error'); return; }
      qaPhasesPayload = { phases: qaPhases };
    }
    setSaving(true);
    try {
      let saved: QaScenario;
      // P4c-3b: pendingSpec이 있으면 spec-direct 저장 (서버가 identity 키 매김).
      // With roles every lane brings its own runtime; the scenario-level one is cleared.
      const targetPayload = rolesOn
        ? { target_runtime: null, roles: rolesPayload(roleForms) }
        : { target_runtime: pendingSpec, roles: null };
      if (scenario) {
        saved = await api.updateQaScenario(scenario.id, {
          account_id: accountId, name, description, ...targetPayload,
          qa_driver: qaDriver, qa_driver_config: config, steps, tags, enabled,
          target_environment: targetEnvironment.trim(),
          project_id: projectId || null, result_delivery: resultDelivery,
          on_failure_ticket: onFailureTicket, qa_phases: qaPhasesPayload, ...wfPayload,
        });
      } else {
        saved = await api.createQaScenario({
          account_id: accountId, name, description,
          ...targetPayload, qa_driver: qaDriver, qa_driver_config: config, steps, tags, enabled,
          target_environment: targetEnvironment.trim(),
          project_id: projectId || null, result_delivery: resultDelivery,
          on_failure_ticket: onFailureTicket, qa_phases: qaPhasesPayload, ...wfPayload,
        });
      }
      showToast(translate('Scenario {0}', { 0: scenario ? 'updated' : 'created' }), 'success');
      onSaved(saved);
    } catch (err: any) {
      showToast(err?.message || translate('Failed to save scenario'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const fieldLabel: React.CSSProperties = { fontSize: 12, fontWeight: 600, color: tokens.colors.textSecondary, marginBottom: 4, display: 'block' };
  const textareaStyle: React.CSSProperties = {
    width: '100%', minHeight: 120, fontFamily: 'monospace', fontSize: 12, padding: 8,
    background: tokens.colors.surface, color: tokens.colors.textPrimary,
    border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.sm, resize: 'vertical',
  };

  return (
    <Modal
      className="awb-inspection-dialog"
      isOpen={true}
      onClose={onClose}
      title={scenario ? translate('Edit QA scenario') : translate('New QA scenario')}
      maxWidth={rolesOn ? 960 : 640}
      footer={
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose}>{translate('Cancel')}</Button>
          <Button variant="primary" onClick={handleSave} disabled={saving}>{saving ? translate('Saving…') : translate('Save')}</Button>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Input label={translate('Name')} value={name} onChange={(e) => setName((e.target as HTMLInputElement).value)} />
        <Input label={translate('Description')} value={description} onChange={(e) => setDescription((e.target as HTMLInputElement).value)} />
        <Select aria-label={translate('프로젝트')} label={translate('프로젝트')} value={projectId}
          options={projectSelectOptions(projects, projectId, translate('프로젝트 미지정'))}
          onChange={e => setProjectId(e.target.value)} />
        <div style={{ fontSize: 12 }}>{projectsError || (rolesOn
          ? translate('The scenario\'s main project, used for grouping and fix tickets without a failing role. Each role tests its own project below.')
          : translate('검증할 프로젝트입니다. 별도 저장소·티켓 프로젝트를 지정하지 않으면 이 프로젝트를 사용합니다.'))}</div>

        {/* Coordinated multi-role QA (docs/qa-multi-role.md) */}
        <div style={{ border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md, padding: 12 }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary }}>
            <input type="checkbox" checked={rolesOn} onChange={(e) => {
              setRolesOn(e.target.checked);
              if (e.target.checked && roleForms.length === 0) setRoleForms([roleFormFromRole({
                key: 'api', label: '', project_id: projectId || null, runtime: pendingSpec as any, qa_driver: qaDriver, qa_driver_config: null,
                environment: targetEnvironment, workspace_folder: '', repo_ref: null, checkout_mode: 'reuse', build_mode: 'cold_then_warm', build_target: '', instructions: '',
              })]);
            }} />
            {translate('Coordinated QA across projects and hosts (roles)')}</label>
          <div style={{ fontSize: 12, color: tokens.colors.textMuted, margin: '4px 0 0 24px' }}>
            {rolesOn
              ? translate('Each role is one part of the system (API, web, app, database, native client or server) tested by its own agent on its own host against its own repository. Steps name their role, wait for steps of other roles and hand values on to them.')
              : translate('Off: one agent on one host runs every step. Turn on when the flow spans several repositories or machines.')}
          </div>
          {rolesOn && (
            <div style={{ marginTop: 10 }}>
              <QaRolesEditor accountId={accountId} forms={roleForms} projects={projects} onChange={setRoleForms} />
            </div>
          )}
        </div>

        {!rolesOn && (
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
        <Input label={translate('QA driver (browser / game-client / http-api)')} value={qaDriver} onChange={(e) => setQaDriver((e.target as HTMLInputElement).value)} />
          </>
        )}
        <div>
          <Input
            label={translate('Target environment (배포 인지 — Deployment.environment)')}
            placeholder={translate('예: awb-server, production, staging (비우면 env 미연결)')}
            value={targetEnvironment}
            onChange={(e) => setTargetEnvironment((e.target as HTMLInputElement).value)}
          />
          <div style={{ fontSize: 12, color: tokens.colors.textMuted, marginTop: 4 }}>
            {translate('설정 시 각 run 이 이 환경의 live 배포 commit 을')} <code>tested_commit</code> {translate('으로 기록하고, 아래 배포 게이트가 이 환경에 fix 가 배포될 때까지 재실행을 대기시킵니다.')}</div>
        </div>
        <div>
          <label style={fieldLabel}>
            {translate('Steps (JSON array of')} {rolesOn ? '{ idx, role, action, expect?, depends_on?, always?, outputs?, mcp_tool?, params? }' : '{ idx, action, expect?, mcp_tool?, params? }'})
          </label>
          <textarea data-testid="qa-steps-json" style={{ ...textareaStyle, minHeight: rolesOn ? 200 : 120 }} value={stepsText} onChange={(e) => setStepsText(e.target.value)} />
          {rolesOn && (
            <div style={{ fontSize: 12, color: tokens.colors.textMuted, marginTop: 4 }}>
              {translate('role: the role that performs the step. depends_on: steps that must finish first (omit = the previous step, [] = none). always: run even after a failure (teardown). outputs: names of values the step publishes; other roles read them as')} <code>{'{{role.name}}'}</code>.
              {parsedSteps.steps && parsedSteps.steps.length === 0 && roleKeys.length > 0 && (
                <> <Button variant="ghost" size="sm" onClick={() => setStepsText(JSON.stringify(exampleRoleSteps(roleKeys), null, 2))}>{translate('Insert example steps')}</Button></>
              )}
            </div>
          )}
        </div>
        {rolesOn && (
          <div>
            <SectionLabel>{translate('Plan preview')}</SectionLabel>
            {rolesProblems.length > 0 && (
              <ul data-testid="qa-plan-problems" style={{ margin: '0 0 8px 0', paddingLeft: 18, fontSize: 12, color: tokens.colors.danger }}>
                {rolesProblems.map((p, i) => <li key={i}>{problemText(p)}</li>)}
              </ul>
            )}
            {parsedSteps.steps && roleKeys.length > 0 && (
              <QaRoleLanes
                roles={roleForms.map((r) => ({ key: r.key.trim().toLowerCase(), label: r.label || r.key, project: projects.find((p) => p.id === r.projectId)?.name, driver: r.qaDriver }))}
                steps={parsedSteps.steps}
              />
            )}
          </div>
        )}
        {!rolesOn && (
        <div>
          <label style={fieldLabel}>{translate('Driver config (JSON)')}</label>
          <textarea style={{ ...textareaStyle, minHeight: 80 }} value={configText} onChange={(e) => setConfigText(e.target.value)} />
        </div>
        )}
        <Input label={translate('Tags (comma separated)')} value={tagsText} onChange={(e) => setTagsText((e.target as HTMLInputElement).value)} />
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> {translate('Enabled')}</label>

        {/* 작업폴더 옵션 (workspace_folder / repo_ref / checkout_mode / build_mode) — per role when roles are on */}
        {!rolesOn && <WorkspaceFolderOptions kind="qa" state={wf} onChange={patchWf} accountId={accountId} />}

        {/* QA phases (ticket 90cc22f7) */}
        <div style={{ borderTop: `1px solid ${tokens.colors.border}`, paddingTop: 12, marginTop: 4 }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary }}>
            <input
              type="checkbox"
              checked={phasesEnabled}
              onChange={(e) => setPhasesEnabled(e.target.checked)}
            />
            {translate('QA phases 사용')}</label>
          <div style={{ fontSize: 12, color: tokens.colors.textMuted, margin: '4px 0 0 24px' }}>
            {phasesEnabled
              ? translate('run 이 아래 phase 순서대로 진행되고, phase 마다 자기 timeout 으로 감시됩니다.')
              : translate('phase 없이 단일 timeout(legacy) 으로 실행합니다. 체크하면 이 시나리오의 phase 를 정의할 수 있습니다.')}
          </div>

          {phasesEnabled && (
            <div style={{ marginTop: 10, paddingLeft: 24 }}>
              <QaPhaseRowsEditor phases={qaPhases} onChange={setQaPhases} />
              {qaPhases.length === 0 && (
                <div style={{ fontSize: 12, color: tokens.colors.textMuted, marginTop: 8, fontStyle: 'italic' }}>
                  {translate('phase 가 없으면 저장 시 비워져 단일 timeout(legacy) 으로 실행됩니다.')}</div>
              )}
              {qaPhases.length > 0 && qaPhasesError(qaPhases) && (
                <div style={{ fontSize: 12, color: tokens.colors.danger, marginTop: 8 }}>
                  {qaPhasesError(qaPhases)}
                </div>
              )}
            </div>
          )}
        </div>

        <div style={{ borderTop: `1px solid ${tokens.colors.border}`, paddingTop: 12 }}>
          <SectionLabel>{translate('결과 전달')}</SectionLabel>
          <QaResultDeliveryFields accountId={accountId} form={deliveryForm} onChange={patch => setDeliveryForm(prev => ({ ...prev, ...patch }))} />
        </div>

        {/* 실패 시 → 티켓 생성 (on-failure auto-ticket) */}
        <div style={{ borderTop: `1px solid ${tokens.colors.border}`, paddingTop: 12, marginTop: 4 }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary }}>
            <input type="checkbox" checked={oftForm.enabled} onChange={(e) => patchOft({ enabled: e.target.checked })} />
            {translate('실패 시 → 수정 티켓 자동 생성')}</label>
          <div style={{ fontSize: 12, color: tokens.colors.textMuted, margin: '4px 0 0 24px' }}>
            {translate('run 이 failed/error 로 끝나면 실패 증거(스텝 로그 + 스크린샷 링크)를 담은 수정 티켓을 자동 생성합니다.')}</div>
          {oftForm.enabled && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10, paddingLeft: 24 }}>
              <OnFailureTicketTargetFields
                accountId={accountId}
                form={oftForm}
                onChange={patchOft}
                defaultTagsHint={translate('비우면 qa-failure, auto 태그로 생성됩니다.')}
              />
              <div style={{ fontSize: 12 }}>{translate('수정 티켓 담당자 (비우면 프로젝트 기본 담당자 → QA 실행 담당자)')}</div>
              <DeclareRuntimeSection accountId={accountId} initialValue={oftForm.assigneeRuntime} onResolved={(spec) => patchOft({ assigneeRuntime: spec })} />
              {oftForm.assigneeRuntime && <div style={{ fontSize: 12 }}>{oftForm.assigneeRuntime.label || oftForm.assigneeRuntime.cli} <button type="button" onClick={() => patchOft({ assigneeRuntime: null })}>{translate('초기화')}</button></div>}

              {/* QA → fix → QA 닫힌 루프 (재실행) */}
              <div style={{ borderTop: `1px solid ${tokens.colors.border}`, paddingTop: 10, marginTop: 2 }}>
                <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, fontWeight: 600, color: tokens.colors.textPrimary }}>
                  <input type="checkbox" checked={oftRerunOnFix} onChange={(e) => setOftRerunOnFix(e.target.checked)} />
                  {translate('수정 티켓 Done 시 → 시나리오 자동 재실행')}</label>
                <div style={{ fontSize: 12, color: tokens.colors.textMuted, margin: '4px 0 0 24px' }}>
                  {translate('자동 생성된 수정 티켓이 Done 이 되면 서버가 같은 시나리오를 결정적으로 재실행합니다. pass 면 종료(새 티켓 없음), 재실패면 새 수정 티켓 + 세대 카운터 증가, max 도달 시 중단 코멘트.')}{' '}{translate('⚠️ QA 는')} <b>{translate('돌고 있는 서버')}</b>{translate('를 검증합니다 — main→prod auto-deploy 지연이 있으면 재실행 지연(초)을 배포 시간만큼 주세요.')}</div>
                {oftRerunOnFix && (
                  <div className="awb-inspection-form-row" style={{ display: 'flex', gap: 10, marginTop: 10 }}>
                    <div style={{ flex: 1 }}>
                      <Input
                        label={translate('최대 재실행 횟수 (max_rerun_attempts)')}
                        type="number"
                        value={oftMaxRerun}
                        onChange={(e) => setOftMaxRerun((e.target as HTMLInputElement).value)}
                      />
                    </div>
                    <div style={{ flex: 1 }}>
                      <Input
                        label={translate('재실행 지연 (초 — fallback cap)')}
                        type="number"
                        value={oftRerunDelay}
                        onChange={(e) => setOftRerunDelay((e.target as HTMLInputElement).value)}
                      />
                    </div>
                  </div>
                )}
                {oftRerunOnFix && (
                  <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, color: tokens.colors.textSecondary, marginTop: 6 }}>
                    <input type="checkbox" checked={oftDeploymentGate} onChange={(e) => setOftDeploymentGate(e.target.checked)} style={{ marginTop: 3 }} />
                    <span>
                      {translate('배포 사실에 게이팅 (deployment_gate)')}<span style={{ display: 'block', fontSize: 12, color: tokens.colors.textMuted }}>
                        {translate('시간 지연 대신, 위')} <b>{translate('Target environment')}</b> {translate('에 fix commit 이 실제로 배포되는 순간 재실행합니다 (fix-commit 라벨 ancestry / 없으면 배포시각 ≥ Done). 재실행 지연은 fallback cap 으로만 사용.')}{!targetEnvironment.trim() && <span style={{ color: tokens.colors.danger }}> {translate('⚠ Target environment 미설정 시 게이트 미작동(즉시/지연 경로).')}</span>}
                      </span>
                    </span>
                  </label>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ── Schedule create / edit modal (ticket b6bb7efd) ───────────────────────────

interface ScheduleEditorProps {
  schedule: QaSchedule | null;
  accountId: string;
  scenarios: QaScenarioListItem[];
  onClose: () => void;
  onSaved: () => void;
}

function ScheduleEditor({ schedule, accountId, scenarios, onClose, onSaved }: ScheduleEditorProps) {
  const { projects } = useProjects(accountId);
  const [projectId, setProjectId] = useState(schedule?.project_id || '');
  const projectScenarios = scenarios.filter(s => !projectId || s.project_id === projectId);
  useLocale();
  const { showToast } = useToast();
  const [name, setName] = useState(schedule?.name ?? '');
  const [scope, setScope] = useState<QaScheduleScope>(schedule?.scope ?? 'all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set(schedule?.scenario_ids ?? []));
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
  const [stopOnFail, setStopOnFail] = useState(schedule?.stop_on_fail ?? false);
  const [saving, setSaving] = useState(false);

  const toggleScenario = (id: string) => {
    setSelectedIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const intervalMs = (() => {
    const n = parseInt(intervalValue, 10);
    if (!Number.isFinite(n) || n <= 0) return NaN;
    const factor = intervalUnit === 'hours' ? 3_600_000 : intervalUnit === 'minutes' ? 60_000 : 1_000;
    return n * factor;
  })();

  const handleSave = async () => {
    if (!name.trim()) { showToast(translate('이름을 입력하세요'), 'error'); return; }
    // scope='selected' 는 시나리오 순서를 화면 목록 순서로 보존.
    const orderedIds = projectScenarios.filter((s) => selectedIds.has(s.id)).map((s) => s.id);
    if (scope === 'selected' && orderedIds.length === 0) {
      showToast(translate('scope=\'selected\' 는 시나리오를 1개 이상 선택해야 합니다'), 'error'); return;
    }
    if (cadenceKind === 'cron') {
      if (cron.trim().split(/\s+/).length !== 5) { showToast(translate('cron 은 5개 필드여야 합니다 (예: "0 3 * * *")'), 'error'); return; }
    } else if (!Number.isFinite(intervalMs) || intervalMs < 1000) {
      showToast(translate('주기는 1초 이상이어야 합니다'), 'error'); return;
    }

    const base = {
      account_id: accountId,
      name: name.trim(),
      scope,
      project_id: projectId || null,
      scenario_ids: scope === 'selected' ? orderedIds : [],
      enabled,
      stop_on_fail: stopOnFail,
      // Send exactly one cadence; null the other so a kind-switch clears it.
      cron: cadenceKind === 'cron' ? cron.trim() : null,
      interval_ms: cadenceKind === 'interval' ? intervalMs : null,
    };

    setSaving(true);
    try {
      if (schedule) {
        await api.updateQaSchedule(schedule.id, base);
      } else {
        await api.createQaSchedule(base);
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

  return (
    <Modal
      className="awb-inspection-dialog"
      isOpen={true}
      onClose={onClose}
      title={schedule ? translate('QA 스케줄 수정') : translate('새 QA 스케줄')}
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

        <Select aria-label={translate('프로젝트')} label={translate('프로젝트')} value={projectId}
          options={projectSelectOptions(projects, projectId, translate('모든 프로젝트'))}
          onChange={e => setProjectId(e.target.value)} />

        {/* Scope: 전체 vs 선택 시나리오 토글 */}
        <div>
          <label style={fieldLabel}>{translate('대상 시나리오')}</label>
          <div className="awb-inspection-choice-row" style={{ display: 'flex', gap: 16, marginBottom: scope === 'selected' ? 8 : 0 }}>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary, cursor: 'pointer' }}>
              <input type="radio" name="qa-sched-scope" checked={scope === 'all'} onChange={() => setScope('all')} />
              {translate('전체 (실행 시점 enabled 시나리오로 자동 확장)')}</label>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary, cursor: 'pointer' }}>
              <input type="radio" name="qa-sched-scope" checked={scope === 'selected'} onChange={() => setScope('selected')} />
              {translate('선택')}</label>
          </div>
          {scope === 'selected' && (
            <div style={{ maxHeight: 180, overflowY: 'auto', border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.sm, padding: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {projectScenarios.length === 0 && <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{translate('시나리오가 없습니다.')}</div>}
              {projectScenarios.map((s) => (
                <label key={s.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, color: tokens.colors.textPrimary, cursor: 'pointer' }}>
                  <input type="checkbox" checked={selectedIds.has(s.id)} onChange={() => toggleScenario(s.id)} />
                  {s.name}
                  {!s.enabled && <Badge variant="warning" size="sm">{translate('disabled')}</Badge>}
                </label>
              ))}
            </div>
          )}
        </div>

        {/* Cadence: interval vs cron */}
        <div>
          <label style={fieldLabel}>{translate('실행 주기')}</label>
          <div className="awb-inspection-choice-row" style={{ display: 'flex', gap: 16, marginBottom: 8 }}>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary, cursor: 'pointer' }}>
              <input type="radio" name="qa-sched-cadence" checked={cadenceKind === 'interval'} onChange={() => setCadenceKind('interval')} />
              {translate('주기 (interval)')}</label>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary, cursor: 'pointer' }}>
              <input type="radio" name="qa-sched-cadence" checked={cadenceKind === 'cron'} onChange={() => setCadenceKind('cron')} />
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
          <input type="checkbox" checked={stopOnFail} onChange={(e) => setStopOnFail(e.target.checked)} />
          {translate('첫 실패에서 batch 중단 (stop on fail)')}</label>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, color: tokens.colors.textSecondary }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          {translate('Enabled')}</label>

        <div style={{ fontSize: 12, color: tokens.colors.textMuted, borderTop: `1px solid ${tokens.colors.border}`, paddingTop: 10 }}>
          {translate('⚠️ 자동 실행은')} <b>{translate('돌고 있는 서버')}</b>{translate('를 검증합니다. main→prod auto-deploy 지연이 있으면, 주기를 배포 지연보다 넉넉히 잡거나(혹은 고정 시각 cron) 옛 코드를 검증하지 않도록 운영상 주의하세요. cron 은 모두')} <b>UTC</b> {translate('기준입니다.')}</div>
      </div>
    </Modal>
  );
}
