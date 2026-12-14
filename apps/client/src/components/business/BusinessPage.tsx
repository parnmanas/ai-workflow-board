import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, type ApiError } from '../../api';
import type { BusinessCompany, BusinessConnection, BusinessConnector, BusinessDetail, BusinessMcpConnection, BusinessStage, BusinessTask } from '../../business.types';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/ToastContext';
import { Button, ConfirmDialog, ErrorState, PermissionNotice } from '../common';
import { BusinessIcon } from './BusinessIcon';
import { CompanyForm, ConnectorForm, TaskForm } from './BusinessForms';
import { dateTime, isOperating, showFormation, missingProfileFields, money, nextTasks, operationalOrder, overdue, PROFILE_FIELDS, STAGES, TASK_STATUS } from './business.logic';
import { CompanyPicker, companyPath, useBusinessCompany } from './CompanyContext';
import { BusinessStageGuide } from './BusinessGuide';
import { BusinessSelfServiceForm, BusinessSelfServiceSummary } from './BusinessSelfService';
import { BusinessCashbook } from './BusinessCashbook';
import { BusinessCatalog, BusinessConnectorCard } from './BusinessCatalog';
import { BusinessMcpConnectForm } from './BusinessMcpConnectForm';
import { BusinessTrademarks } from './BusinessTrademarks';
import { BusinessPageHeader } from './BusinessPageHeader';
import { BusinessExecutionStatus, BusinessWorkStartForm } from './BusinessWorkExecution';
import { BusinessTaskWorkspace } from './BusinessTaskWorkspace';

type View = 'overview' | 'operations' | 'connectors' | 'cashbook' | 'trademarks';

function ProgressRing({ done, total }: { done: number; total: number }) {
  useLocale();
  const percent = total ? Math.round(done / total * 100) : 0;
  return <div className="business-ring" role="img" aria-label={translate('업무 완료율 {0}%', { 0: percent })}>
    <svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="42" className="business-ring-track" /><circle cx="50" cy="50" r="42" className="business-ring-value" pathLength="100" strokeDasharray={`${percent} 100`} /></svg>
    <span><strong>{percent}<small>%</small></strong><small>{translate('업무 완료')}</small></span>
  </div>;
}

function TaskRow({ task, busy, onOpen, onToggle }: { task: BusinessTask; busy: boolean; onOpen(): void; onToggle(): void }) {
  useLocale();
  const stage = STAGES.find(s => s.id === task.stage)!;
  const blocked = task.blocked_by.length > 0 && task.status !== 'done';
  return <div className={`business-task ${task.status === 'done' ? 'is-done' : ''}`}>
    <button type="button" className={`business-check ${task.status === 'done' ? 'checked' : ''}`} aria-label={`${task.title} ${task.status === 'done' ? translate('완료 취소') : translate('완료로 표시')}`} disabled={busy || blocked} onClick={onToggle} title={blocked ? translate('선행 업무를 먼저 완료하세요') : undefined}>
      {task.status === 'done' ? <BusinessIcon name="check" size={15} /> : blocked ? <BusinessIcon name="lock" size={13} /> : null}
    </button>
    <button type="button" className="business-task-body" title={translate('과정·결과 보기')} onClick={onOpen}>
      <span className="business-task-title">{task.title}</span>
      <span className="business-task-meta"><span style={{ color: stage.color }}>{stage.label}</span>{task.owner && <span>◉ {task.owner}</span>}{task.due_on && <span className={overdue(task) ? 'business-overdue' : ''}><BusinessIcon name="clock" size={12} />{task.due_on}{overdue(task) ? translate(' · 기한 지남') : ''}</span>}</span>
      <span className={`business-pill ${blocked ? 'blocked' : task.status}`}>{blocked ? translate('선행 {0}건 대기', { 0: task.blocked_by.length }) : TASK_STATUS[task.status]}</span>
      <BusinessIcon name="arrow" size={16} />
    </button>
  </div>;
}

function SnapshotPanel({ connector, connection }: { connector: BusinessConnector; connection: BusinessConnection }) {
  useLocale();
  const [expanded, setExpanded] = useState(false);
  const snapshot = connection.snapshot;
  if (!snapshot) return null;
  return <section className="business-panel business-snapshot" aria-label={translate('{0} 조회 데이터', { 0: connector.name })}>
    <div className="business-section-heading"><h3><span className="business-provider-mark" style={{ color: connector.color }}>{connector.monogram}</span>{connector.name}</h3><span className="business-muted">{connection.environment === 'sandbox' && translate('테스트 · ')}{dateTime(connection.synced_at)} {translate('기준')}</span></div>
    {connection.status !== 'connected' && <p className="business-stale">{translate('최근 조회가 완료되지 않아 이전 데이터를 표시합니다.')}</p>}
    <div className="business-live-metrics">{snapshot.metrics.map((metric, i) => <div key={i}><small>{metric.label}{metric.currency ? ` · ${metric.currency}` : ''}</small><strong>{metric.amount_minor === undefined ? metric.value : money(metric.amount_minor, metric.currency)}</strong></div>)}</div>
    {snapshot.records.length > 0 && <div className="business-data-table"><table><thead><tr><th>{translate('항목')}</th><th>{translate('상태')}</th><th>{translate('일시 / 기한')}</th><th>{translate('금액')}</th></tr></thead><tbody>{snapshot.records.slice(0, expanded ? 50 : 6).map((record, i) => <tr key={`${record.id}-${i}`}><td>{record.label}</td><td><span className="business-pill">{record.status}</span></td><td>{record.date ? (/^\d{4}-\d{2}-\d{2}$/.test(record.date) ? record.date : dateTime(record.date)) : '—'}</td><td className="business-money">{record.amount_minor === undefined ? '—' : money(record.amount_minor, record.currency)}</td></tr>)}</tbody></table></div>}
    {snapshot.records.length > 6 && <Button variant="ghost" onClick={() => setExpanded(!expanded)}>{expanded ? translate('접기') : translate('조회된 {0}건 펼치기', { 0: snapshot.records.length })}</Button>}
    <p className="business-source-note">{snapshot.note}</p>
  </section>;
}

export default function BusinessPage({ view }: { view: View }) {
  useLocale();
  const { hasPermission, user } = useAuth();
  const canUse = hasPermission('business.manage');
  const canMarketing = hasPermission('marketing.manage') || hasPermission('marketing.approve_spend');
  const { showToast } = useToast();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { companies, company: selected, reloadCompanies } = useBusinessCompany()!;
  const [connectors, setConnectors] = useState<BusinessConnector[]>([]);
  const [detail, setDetail] = useState<BusinessDetail | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  // 'new' asks how the company enters AWB; 'formation' / 'operating' open that form directly.
  const [companyModal, setCompanyModal] = useState<'new' | 'formation' | 'operating' | 'edit' | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BusinessCompany | null>(null);
  const [taskModal, setTaskModal] = useState<BusinessTask | 'new' | null>(null);
  const [connectorModal, setConnectorModal] = useState<BusinessConnector | null>(null);
  const [startWork, setStartWork] = useState(false);
  const [busy, setBusy] = useState('');
  const [filter, setFilter] = useState('all');
  const [mcpModal, setMcpModal] = useState<BusinessConnector | null>(null);
  const [mcp, setMcp] = useState<BusinessMcpConnection[]>([]);
  const [selfModal, setSelfModal] = useState<{ connector: BusinessConnector; plan: string } | null>(null);
  const selectedId = selected?.id || '';
  const selectedRef = useRef(selectedId); selectedRef.current = selectedId;
  const generation = useRef(0);
  const stageTabsRef = useRef<HTMLDivElement>(null);
  const operating = isOperating(selected);
  const tasks = detail?.company.id === selectedId ? detail.tasks : [];
  const formation = showFormation(selected, tasks);
  const stages = STAGES.filter(s => formation || s.id !== 'formation');
  const defaultStage = stages[0];
  const requestedStage = stages.find(s => s.id === params.get('stage'));
  const stage = requestedStage || defaultStage;
  const allStages = !requestedStage;

  useEffect(() => {
    // Deep links and browser Back must reveal the selected stage without moving the page vertically.
    const tabs = stageTabsRef.current;
    const selected = tabs?.querySelector<HTMLElement>('[aria-pressed=true]');
    if (!tabs || !selected) return;
    const reveal = () => {
      const parent = tabs.getBoundingClientRect(); const child = selected.getBoundingClientRect();
      if (child.left < parent.left || child.right > parent.right) tabs.scrollLeft += child.left - parent.left - (parent.width - child.width) / 2;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal); observer.observe(tabs);
    return () => observer.disconnect();
  }, [stage.id, allStages, view, !!detail]);

  const bootstrap = useCallback(async () => {
    if (!canUse) return;
    setError('');
    try { setConnectors(await api.listBusinessConnectors()); }
    catch (e) { setError((e as Error).message); }
  }, [canUse, user?.id]);
  useEffect(() => { void bootstrap(); }, [bootstrap]);
  const loadDetail = useCallback(async () => {
    if (!canUse || !selectedId) return;
    const request = ++generation.current;
    setLoading(true);
    try {
      const [data, mcpRows] = await Promise.all([api.getBusinessCompany(selectedId), api.listBusinessMcp(selectedId)]);
      if (request === generation.current && selectedRef.current === selectedId) { setDetail(data); setMcp(mcpRows); setError(''); }
    } catch (e) { if (request === generation.current) setError((e as Error).message); }
    finally { if (request === generation.current) setLoading(false); }
  }, [selectedId, canUse]);
  useEffect(() => {
    // Adding a company is not tied to the selection, so a list that finishes loading after the tap keeps that form open.
    setDetail(null); setStartWork(false); setTaskModal(null); setConnectorModal(null); setCompanyModal(modal => modal === 'edit' ? null : modal); setDeleteTarget(null); setMcpModal(null); setMcp([]); setSelfModal(null);
    void loadDetail();
    return () => { generation.current++; };
  }, [loadDetail]);
  useEffect(() => {
    if (view !== 'overview' || !detail?.formation_work || startWork || companyModal || deleteTarget) return;
    const timer = window.setInterval(() => { if (!document.hidden) void loadDetail(); }, 10000);
    return () => window.clearInterval(timer);
  }, [view, !!detail?.formation_work, startWork, companyModal, deleteTarget, loadDetail]);
  // The provider callback and an agent's sign-in link land with ?mcp=<provider>; open that panel once.
  useEffect(() => {
    const provider = params.get('mcp'); const connector = provider && connectors.find(c => c.id === provider && c.mode === 'mcp');
    if (!connector || (connector.stage === 'formation' && !formation) || !detail || detail.company.id !== selectedId) return;
    setMcpModal(connector);
    const next = new URLSearchParams(params); next.delete('mcp'); setParams(next, { replace: true });
  }, [params, connectors, detail, selectedId, setParams]);
  const reload = async () => {
    await loadDetail();
    await reloadCompanies();
  };
  const removeCompany = async () => {
    if (!deleteTarget || busy) return;
    const { id, revision } = deleteTarget;
    setCompanyModal(null);
    setDeleteTarget(null);
    setBusy('delete-company');
    try {
      await api.deleteBusinessCompany(id, revision).catch(async (error: ApiError) => {
        if (error.status !== 404) throw error;
        // Another tab may have already deleted the company.
        if ((await api.listBusinessCompanies()).some(row => row.id === id)) throw error;
      });
      const remaining = await reloadCompanies();
      if (selectedRef.current === id) {
        generation.current++;
        setLoading(false);
        setDetail(null);
        setError('');
        setParams(remaining.length ? { company: remaining[0].id } : {}, { replace: true });
      }
      showToast(translate('Company deleted.'), 'success');
    } catch (e) {
      showToast(translate((e as Error).message), 'error');
      if (selectedRef.current === id) await loadDetail();
    } finally { setBusy(''); }
  };
  const path = (target: View, stageId?: BusinessStage) => `/business${target === 'overview' ? '' : `/${target}`}?company=${encodeURIComponent(selectedId)}${stageId ? `&stage=${stageId}` : ''}`;
  const chooseStage = (stageId: BusinessStage) => { setFilter('all'); navigate(path('operations', stageId)); };
  const toggleTask = async (task: BusinessTask) => {
    if (!detail) return;
    setBusy(task.id);
    try { await api.saveBusinessTask(selectedId, task.id, { revision: detail.company.revision, status: task.status === 'done' ? 'todo' : 'done' }); await reload(); }
    catch (e) { showToast((e as Error).message, 'error'); await loadDetail(); }
    finally { setBusy(''); }
  };
  const sync = async (provider: string) => {
    setBusy(provider);
    try {
      const result = await api.syncBusiness(selectedId, provider);
      if (selectedRef.current === selectedId) { await loadDetail(); showToast(result.last_error || translate('최신 데이터를 조회했습니다.'), result.status === 'error' ? 'error' : 'success'); }
    } catch (e) { showToast((e as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  if (!canUse) return <div className="business-page"><PermissionNotice title={translate('Business 권한이 필요합니다')} message={translate('회사와 운영 데이터를 관리하려면 business.manage 권한이 필요합니다.')} /></div>;
  const company = detail?.company.id === selectedId ? detail.company : undefined;
  const done = tasks.filter(t => t.status === 'done').length;
  const upcoming = nextTasks(tasks);
  const late = tasks.filter(t => overdue(t));
  const connected = detail?.connections.filter(c => c.status === 'connected').length || 0;
  const activeStageTasks = allStages ? tasks.filter(t => formation || t.stage !== 'formation').sort(operationalOrder) : tasks.filter(t => t.stage === stage.id);
  const visibleTasks = activeStageTasks.filter(t => filter === 'all' || (filter === 'open' && t.status !== 'done') || (filter === 'attention' && (overdue(t) || t.status === 'waiting')) || (filter === 'done' && t.status === 'done'));
  const openTask = (taskId: string) => {
    const task = tasks.find(item => item.id === taskId);
    navigate(`${path('operations', task?.stage || stage.id)}&task=${encodeURIComponent(taskId)}`);
  };
  const renderTask = (task: BusinessTask) => <TaskRow key={task.id} task={task} busy={!!busy || loading} onOpen={() => openTask(task.id)} onToggle={() => void toggleTask(task)} />;
  const chooseService = async (connector: BusinessConnector, plan: string) => {
    if (!company) return;
    if (connector.mode === 'manual') { setSelfModal({ connector, plan }); return; }
    setBusy(connector.id);
    try { await api.chooseBusinessService(company.id, connector.stage, { provider: connector.id, plan, revision: company.revision }); await reload(); showToast(translate('사용할 서비스를 저장했습니다. 가입·구매는 해당 신청 단계에서 진행하세요.'), 'success'); }
    catch (e) { showToast((e as Error).message, 'error'); await loadDetail(); }
    finally { setBusy(''); }
  };
  const catalog = connectors.filter(c => formation || c.stage !== 'formation');
  const renderConnector = (connector: BusinessConnector, comparing?: boolean, onCompare?: () => void) => company && <BusinessConnectorCard key={connector.id} connector={connector} company={company} connection={detail?.connections.find(c => c.provider === connector.id)} mcpConnection={mcp.find(row => row.provider === connector.id)} busy={!!busy || loading} onSetup={() => setConnectorModal(connector)} onSync={() => void sync(connector.id)} onChoose={plan => void chooseService(connector, plan)} onMcp={() => setMcpModal(connector)} comparing={comparing} onCompare={onCompare} onOpenData={view === 'connectors' ? () => chooseStage(connector.stage) : undefined} />;

  if (company && detail && params.get('task')) return <BusinessTaskWorkspace key={`${company.id}-${params.get('task')}`} detail={detail} taskId={params.get('task')!} onBack={() => navigate(path('operations', stage.id))} onChanged={reload} onOpenTask={openTask} />;

  return <div className="business-page" aria-busy={loading}>
    <BusinessPageHeader
      title={view === 'overview' ? translate('회사 정보') : view === 'operations' ? translate('업무') : view === 'cashbook' ? translate('현금출납부') : view === 'trademarks' ? translate('상표') : translate('커넥터')}
      context={!!companies?.length && <CompanyPicker />}
      actions={view === 'overview' && <Button variant="secondary" aria-label={translate('회사 추가')} title={translate('회사 추가')} onClick={() => setCompanyModal('new')}><BusinessIcon name="plus" size={18} /><span className="business-header-action-label">{translate('회사 추가')}</span></Button>}
      moreActions={selectedId ? close => <>
        <Button variant="ghost" disabled={loading || !!busy} onClick={() => { close(); void reload().catch(e => showToast(e.message, 'error')); }}><BusinessIcon name="refresh" size={16} />{translate('워크플로 새로고침')}</Button>
        {view === 'overview' && company?.id === selectedId && <Button variant="danger" disabled={loading || !!busy} onClick={() => { close(); setDeleteTarget(company); }}>{translate('Delete company')}</Button>}
      </> : undefined}
    />
    {view === 'connectors' && <section className="business-panel business-mail-catalog"><div><h2>{translate('메일 자동화 커넥터')}</h2><p className="business-muted">{translate('SMTP · IMAP · JMAP 연결을 등록하고 여러 업무 주소의 수신·발신 결과를 함께 확인합니다.')}</p></div><Link to={companyPath('/business/mail?connections=1', selectedId)}>{translate('메일 연결 관리 →')}</Link></section>}
    {startWork && company && <BusinessWorkStartForm company={company} onClose={() => setStartWork(false)} onStarted={async run => { await reload(); setStartWork(false); openTask(run.task_id); }} />}
    {error && <ErrorState message={error} onRetry={() => void (companies === null ? bootstrap() : loadDetail())} />}
    {companies === null && !error && <div className="business-loading" role="status">{translate('비즈니스를 불러오는 중…')}</div>}
    {companies?.length === 0 && !error && <section className="business-welcome">
      <BusinessIcon name="formation" size={36} />
      <h2>{translate('먼저 AWB에 관리할 회사를 등록하세요.')}</h2>
      <p>{translate('업무, 메일, 입출금 내역을 회사별로 관리하세요.')}</p>
      <div className="business-welcome-actions" role="group" aria-label={translate('회사 추가 방식')}>
        <Button size="lg" onClick={() => setCompanyModal('operating')}><BusinessIcon name="plus" size={18} />{translate('이미 운영 중인 회사 등록')}</Button>
        <Button size="lg" variant="secondary" onClick={() => setCompanyModal('formation')}>{translate('새 회사 설립')}</Button>
      </div>
    </section>}
    {selectedId && !detail && !error && companies !== null && <div className="business-loading" role="status">{translate('회사의 워크플로를 불러오는 중…')}</div>}
    {company && detail && <>
      {view === 'overview' && <>
        <section className="business-hero">
          <div className="business-hero-copy"><div className="business-company-meta">{operating && <span className="business-pill business-origin-pill">{translate('운영 중인 회사')}</span>}{company.entity_type ? <span className="business-pill">{company.entity_type === 'other' ? translate('회사') : company.entity_type}</span> : null}<span>{[company.country, company.jurisdiction].filter(Boolean).join(' · ') || (operating ? translate('사업자 정보 미입력') : '')}</span></div><h2>{company.name}</h2><p>{company.description || translate('운영 업무와 연결 서비스를 한곳에서 관리하세요.')}</p>
            <div className="business-card-actions">
              <Button onClick={() => navigate(path('operations'))}>{translate('운영 화면 열기')} <BusinessIcon name="arrow" size={16} /></Button>
              <Button variant="ghost" onClick={() => setCompanyModal('edit')}>{translate('회사 정보 · 캠페인 연결')}</Button>
            </div>
          </div><ProgressRing done={done} total={tasks.length} />
        </section>
        {operating && <CompanyProfilePanel company={company} onEdit={() => setCompanyModal('edit')} />}
        {formation && <section className="business-panel business-formation">
          <div className="business-section-heading"><h2>{translate('회사 설립')}</h2>
            <Button variant="secondary" onClick={() => company.formation_task_id ? openTask(company.formation_task_id) : setStartWork(true)}>{company.formation_task_id ? translate('회사 설립 진행 보기') : translate('회사 설립 맡기기')}</Button>
          </div>
          {detail.formation_work && <BusinessExecutionStatus runs={[detail.formation_work]} onReply={() => openTask(detail.formation_work!.task_id)} onConfigure={() => setStartWork(true)} />}
        </section>}
        <div className="business-stats">
          <button onClick={() => navigate(path('operations'))}><span className="business-stat-icon"><BusinessIcon name="check" /></span><div><small>{translate('완료한 업무')}</small><strong>{done}<em> / {tasks.length}</em></strong></div></button>
          <button onClick={() => chooseStage(tasks.find(t => t.status === 'in_progress')?.stage || defaultStage.id)}><span className="business-stat-icon blue"><BusinessIcon name="workflow" /></span><div><small>{translate('진행 중')}</small><strong>{tasks.filter(t => t.status === 'in_progress').length}<em>{translate('건')}</em></strong></div></button>
          <button onClick={() => { chooseStage(late[0]?.stage || 'accounting'); setFilter('attention'); }}><span className={`business-stat-icon ${late.length ? 'amber' : ''}`}><BusinessIcon name="clock" /></span><div><small>{translate('기한 지난 업무')}</small><strong>{late.length}<em>{translate('건')}</em></strong></div></button>
          <button onClick={() => navigate(path('connectors'))}><span className="business-stat-icon mint"><BusinessIcon name="connector" /></span><div><small>{translate('연결된 서비스')}</small><strong>{connected}<em>{translate('개')}</em></strong></div></button>
        </div>
        <section className="business-journey-section"><div className="business-section-heading"><h2>{translate('운영 영역')}</h2><Button variant="ghost" onClick={() => chooseStage(tasks.find(t => t.stage !== 'formation' && t.status === 'in_progress')?.stage || defaultStage.id)}>{translate('단계별 진행 방법')}</Button></div>
          <div className="business-journey">{stages.map((s, index) => {
            const stageTasks = tasks.filter(t => t.stage === s.id); const finished = stageTasks.filter(t => t.status === 'done').length;
            const allDone = stageTasks.length > 0 && finished === stageTasks.length;
            const waiting = stageTasks.filter(t => t.blocked_by.length && t.status !== 'done').length;
            return <button key={s.id} className={`business-stage-card ${allDone ? 'complete' : ''} `} style={{ '--stage-color': s.color } as React.CSSProperties} onClick={() => chooseStage(s.id)}>
              <div className="business-stage-top"><span className="business-stage-icon"><BusinessIcon name={s.id} size={25} /></span><span className="business-stage-number">{allDone ? <BusinessIcon name="check" size={16} /> : `0${index + 1}`}</span></div>
              <small>{s.eyebrow}</small><h3>{s.label}</h3><div className="business-progress-track" role="progressbar" aria-label={translate('{0} 업무 완료', { 0: s.label })} aria-valuenow={finished} aria-valuemin={0} aria-valuemax={stageTasks.length || 1}><span style={{ width: `${stageTasks.length ? finished / stageTasks.length * 100 : 0}%` }} /></div>
              <div className="business-stage-footer"><span>{`${finished} / ${stageTasks.length} ${translate('완료')}`}</span>{waiting > 0 ? <span title={translate('선행 업무 완료 후 진행')}>{translate('대기')} {waiting}</span> : <BusinessIcon name="arrow" size={15} />}</div>
            </button>;
          })}</div>
        </section>
        <div className="business-overview-grid"><section className="business-panel"><div className="business-section-heading"><h2>{translate('지금 할 수 있는 일')} <span className="business-count">{upcoming.length}</span></h2><Button variant="ghost" onClick={() => setTaskModal('new')}><BusinessIcon name="plus" size={14} />{translate('업무 추가')}</Button></div>
          {upcoming.length ? upcoming.slice(0, 5).map(renderTask) : <div className="business-small-empty"><BusinessIcon name="check" size={28} /><p>{done === tasks.length ? translate('등록한 업무를 모두 마쳤습니다.') : translate('선행 업무와 외부 응답을 확인하세요.')}</p><Button variant="ghost" onClick={() => navigate(path('operations'))}>{translate('운영 워크플로 열기')}</Button></div>}
        </section><section className="business-panel"><div className="business-section-heading"><h2>{translate('최근 활동')}</h2><BusinessIcon name="clock" size={16} /></div><ol className="business-timeline">{detail.events.slice(0, 6).map(event => <li key={event.id}><span className="business-timeline-dot" /><div><p>{event.message}</p><time>{dateTime(event.created_at)}</time></div></li>)}</ol></section></div>
        {canMarketing && <GrowthPanel detail={detail} onLink={() => setCompanyModal('edit')} />}
      </>}
      {view === 'operations' && <>
        <div ref={stageTabsRef} className="business-stage-tabs" role="group" aria-label={translate('운영 영역')}>
          <button aria-pressed={allStages} onClick={() => { setFilter('all'); navigate(path('operations')); }}>{translate('전체')}</button>
          {stages.map(s => <button key={s.id} aria-pressed={!allStages && stage.id === s.id} onClick={() => chooseStage(s.id)} style={{ '--stage-color': s.color } as React.CSSProperties}><BusinessIcon name={s.id} size={17} /><span>{s.label}</span><small>{tasks.filter(t => t.stage === s.id && t.status !== 'done').length}</small></button>)}
        </div>
        <div className="business-operations-heading"><div><h2>{allStages ? translate('모든 업무') : stage.label}</h2>{!allStages && <p>{stage.description}</p>}</div><Button onClick={() => setTaskModal('new')}><BusinessIcon name="plus" size={16} />{translate('업무 추가')}</Button></div>
        <section className="business-panel"><div className="business-section-heading"><h3>{translate('업무')} <span className="business-count">{activeStageTasks.length}</span></h3><select className="business-filter" aria-label={translate('업무 필터')} value={filter} onChange={e => setFilter(e.target.value)}><option value="all">{translate('모든 업무')}</option><option value="open">{translate('미완료')}</option><option value="attention">{translate('기한 초과 · 응답 대기')}</option><option value="done">{translate('완료')}</option></select></div>
          {visibleTasks.length ? visibleTasks.map(renderTask) : <div className="business-small-empty"><BusinessIcon name={stage.id} size={28} /><p>{translate('표시할 업무가 없습니다.')}</p><Button variant="ghost" onClick={() => setTaskModal('new')}>{translate('새 업무 추가')}</Button></div>}
        </section>
        {allStages && operating && <CompanyProfilePanel company={company} onEdit={() => setCompanyModal('edit')} />}
        {!allStages && <>
        {stage.id === 'growth' && canMarketing && <GrowthPanel detail={detail} onLink={() => setCompanyModal('edit')} />}
        {stage.id === 'formation' && !operating && company.service_choices?.formation?.provider === 'self_formation' && <BusinessSelfServiceSummary key={company.id} company={company} provider="self_formation" plan={company.service_choices.formation.plan} onReview={() => { const connector = connectors.find(c => c.id === 'self_formation'); if (connector) setSelfModal({ connector, plan: company.service_choices!.formation!.plan }); }} />}
        <BusinessStageGuide stage={stage.id} connectors={catalog} connectorsPath={path('connectors')} canMarketing={canMarketing} />
        <div className="business-section-heading business-spaced"><h2>{translate('연결 서비스')}</h2><Link to={path('connectors')}>{translate('모든 커넥터')} <BusinessIcon name="arrow" size={14} /></Link></div>
        <div className="business-connectors-grid">{catalog.filter(c => c.stage === stage.id).map(c => renderConnector(c))}</div>
        {stage.id === 'growth' && <div className="business-marketing-flow"><BusinessIcon name="growth" size={24} /><span>{translate('채널 탐색 → 콘텐츠 · 예산 승인 → 실행 → 분석 → 제품 개선')}</span>{canMarketing && <Link to={companyPath('/marketing', selectedId)}>{translate('마케팅 열기 ↗')}</Link>}</div>}
        {detail.connections.filter(c => c.snapshot && connectors.find(p => p.id === c.provider)?.stage === stage.id).map(connection => <SnapshotPanel key={connection.id} connection={connection} connector={connectors.find(c => c.id === connection.provider)!} />)}
        </>}
      </>}
        {(view === 'cashbook' || (view === 'operations' && !allStages && stage.id === 'accounting')) && <BusinessCashbook key={company.id} company={company} onChanged={reload} onSetup={() => { const connector = connectors.find(c => c.id === 'self_bookkeeping'); if (connector) setSelfModal({ connector, plan: 'cashbook' }); }} />}
        {(view === 'trademarks' || (view === 'operations' && !allStages && stage.id === 'trademark')) && <BusinessTrademarks key={company.id} company={company} hasTasks={tasks.some(t => t.stage === 'trademark')} onChanged={reload} />}
      {view === 'connectors' && <>
        <div className="business-connectors-intro"><div><h2>{translate('필요한 기능을 연결하세요.')}</h2><p>{translate('가격·기능·진행 방식을 비교하고 우리 회사에 맞는 서비스를 선택하세요. 내부 신청, 외부 처리 후 조회, 외부 서비스와 업무 기록을 한 흐름으로 연결합니다.')}</p></div><div className="business-connector-summary"><BusinessIcon name="connector" size={24} /><strong>{connected}</strong><span>{translate('서비스 연결됨')}</span></div></div>
        <BusinessCatalog key={company.id} company={company} connectors={catalog} initialStage={allStages ? 'all' : stage.id} renderCard={renderConnector} />
        <div className="business-marketing-flow"><BusinessIcon name="growth" size={25} /><div><strong>{translate('마케팅 채널과 결제 커넥터')}</strong><p>{translate('기존 캠페인의 커뮤니티, 메일, 광고 · 결제 연결을 그대로 사용합니다.')}</p></div>{canMarketing && <Link to={companyPath('/marketing', selectedId)}>{translate('캠페인 관리')} <BusinessIcon name="arrow" size={16} /></Link>}</div>
      </>}
    </>}
    {companyModal && <CompanyForm key={companyModal === 'edit' ? `edit-${selectedId}` : companyModal} isOpen={!deleteTarget} company={companyModal === 'edit' ? company : undefined}
      initialOrigin={companyModal === 'formation' || companyModal === 'operating' ? companyModal : undefined}
      onDelete={companyModal === 'edit' && company?.id === selectedId && !busy ? () => setDeleteTarget(company) : undefined}
      onClose={() => setCompanyModal(null)} onSaved={async (id, origin) => {
        const created = companyModal !== 'edit';
        setCompanyModal(null); await reloadCompanies();
        // A registered operating company opens straight on its operations; the URL keeps it there across reloads.
        if (created && origin === 'operating') navigate(`/business/operations?company=${encodeURIComponent(id)}`);
        else if (id !== selectedId) setParams({ company: id }); else await loadDetail();
        showToast(created && origin === 'operating' ? translate('운영 중인 회사로 등록했습니다.') : translate('회사의 워크플로를 저장했습니다.'), 'success');
      }} />}
    {deleteTarget && <ConfirmDialog isOpen title={translate('Delete {0}?', { 0: deleteTarget.name })}
      message={translate('Permanently delete this company’s tasks, activity, cashbook, trademarks and service connections from AWB. Linked tickets, campaigns and mailboxes are kept.')}
      confirmLabel={translate('Delete company')} onCancel={() => setDeleteTarget(null)} onConfirm={() => void removeCompany()} />}
    {company && taskModal && <TaskForm key={typeof taskModal === 'string' ? 'new' : taskModal.id} company={company} task={taskModal === 'new' ? undefined : taskModal} tasks={tasks} stage={stage.id} onClose={() => setTaskModal(null)} onSaved={async () => { setTaskModal(null); await reload(); }} />}
    {company && mcpModal && <BusinessMcpConnectForm key={`${company.id}-${mcpModal.id}`} company={company} connector={mcpModal} connection={mcp.find(row => row.provider === mcpModal.id)} onClose={() => setMcpModal(null)} onChanged={reload} />}
    {company && selfModal && <BusinessSelfServiceForm key={`${company.id}-${selfModal.connector.id}-${selfModal.plan}`} company={company} connector={selfModal.connector} plan={selfModal.plan} onClose={() => setSelfModal(null)} onSaved={async () => { const stageId = selfModal.connector.stage; setSelfModal(null); await reload(); chooseStage(stageId); }} />}
    {company && connectorModal && <ConnectorForm key={connectorModal.id} company={company} connector={connectorModal} connection={detail?.connections.find(c => c.provider === connectorModal.id)} onClose={() => setConnectorModal(null)} onSaved={async () => { setConnectorModal(null); await reload(); }} />}
  </div>;
}

/** Profile details of an operating company. Unfilled values read "not entered" rather than a guessed default. */
function CompanyProfilePanel({ company, onEdit }: { company: BusinessCompany; onEdit(): void }) {
  useLocale();
  const missing = missingProfileFields(company);
  if (!missing.length) return null;
  const value = (key: typeof PROFILE_FIELDS[number]['key']) => key === 'entity_type' && company.entity_type === 'other' ? translate('기타 / 미정') : company[key];
  return <section className="business-panel business-profile-panel" aria-label={translate('회사 정보')}>
    <div className="business-section-heading"><h3>{translate('회사 정보')} <span className="business-count">{translate('미입력 {0}개', { 0: missing.length })}</span></h3><Button variant="ghost" onClick={onEdit}>{translate('회사 정보 입력')}</Button></div>
    <dl>{PROFILE_FIELDS.map(field => <div key={field.key}><dt>{field.label}</dt><dd className={missing.includes(field.key) ? 'is-missing' : ''}>{missing.includes(field.key) ? translate('미입력') : value(field.key)}</dd></div>)}</dl>
  </section>;
}

function GrowthPanel({ detail, onLink }: { detail: BusinessDetail; onLink(): void }) {
  useLocale();
  return <section className="business-panel business-growth-panel"><div className="business-section-heading"><h2><BusinessIcon name="growth" size={20} />{translate('이 회사의 마케팅')}</h2><Button variant="ghost" onClick={onLink}>{translate('캠페인 연결')}</Button></div>
    {detail.campaigns.length ? <div className="business-campaigns">{detail.campaigns.map(c => <Link key={c.id} to={companyPath(`/marketing/${encodeURIComponent(c.id)}`, detail.company.id)}><span className="business-campaign-icon"><BusinessIcon name="growth" /></span><div><strong>{c.name}</strong><p>{c.goal || translate('캠페인 운영 현황 보기')}</p><small>{c.cycle_count}{translate('회 사이클 ·')} {c.status}</small></div><BusinessIcon name="arrow" size={18} /></Link>)}</div> : <div className="business-empty-inline"><span>{translate('캠페인을 연결해 운영과 성장을 함께 관리하세요.')}</span><Link to={companyPath('/marketing', detail.company.id)}>{translate('마케팅 캠페인 열기 ↗')}</Link></div>}
  </section>;
}
