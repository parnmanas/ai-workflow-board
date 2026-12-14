import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import { useConfirm } from '../contexts/ConfirmContext';
import { useBoardStreamEvent } from '../contexts/BoardStreamContext';
import Markdown from '../components/common/Markdown';
import { EmptyRows, ErrorRows, LoadingRows, StatusBadge, WorkspacePage, relativeTime } from '../components/workspace/WorkspacePage';
import { reportsApi } from './api';
import {
  accessLabel, canEditTopic, describeSchedule, writingTimeLabel, formatReportTime, isTopicOwner, mergeFirstPage, notifyReportTopicsChanged,
  pickReport, REPORTS_PATH, reportErrorText, reportStatusView, reportTitle, topicStatusView,
} from './logic';
import { AgentText, ReportTopicForm } from './ReportTopicForm';
import { ReportSharing } from './ReportSharing';
import { ReportReadAloud } from './ReportReadAloud';
import type { ReportDetail, ReportSummary, ReportTopic, ReportTopicInput, ReportUpdateEvent } from './types';
import './reports.css';

/**
 * One report topic (docs/reports.md): its reports (list + reader), its settings and — for the owner — its
 * sharing. What a reader may do follows the server's `access` (owner / edit / view); the server enforces it.
 */

type Tab = 'reports' | 'settings' | 'sharing';
const PAGE = 30;

type Detail = { state: 'loading' } | { state: 'ready'; report: ReportDetail } | { state: 'error'; message: string };

/** A fresh page per topic: nothing from the previous topic (selection, in-flight flags) carries over. */
export default function ReportTopicRoute() {
  const { topicId = '' } = useParams();
  return <ReportTopicPage key={topicId} topicId={topicId} />;
}

function ReportTopicPage({ topicId }: { topicId: string }) {
  useLocale();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { currentAccountId } = useAuth();
  const { showToast } = useToast();
  const tabsId = useId();

  const [topic, setTopic] = useState<ReportTopic | null>(null);
  const [topicError, setTopicError] = useState<{ message: string; status?: number } | null>(null);
  const [list, setList] = useState<{ rows: ReportSummary[]; hasMore: boolean } | null>(null);
  const [reportsError, setReportsError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const confirm = useConfirm();
  const [details, setDetails] = useState<Record<string, Detail>>({});

  const loadTopic = useCallback(async () => {
    try {
      setTopic(await reportsApi.getTopic(currentAccountId, topicId));
      setTopicError(null);
    } catch (err) {
      const e = err as { message?: string; status?: number };
      setTopicError({ message: e?.message || translate('문제가 발생했습니다'), status: e?.status });
    }
  }, [currentAccountId, topicId]);

  const loadReports = useCallback(async () => {
    try {
      const page = await reportsApi.listReports(currentAccountId, topicId, { limit: PAGE });
      setList((current) => {
        const rows = mergeFirstPage(current?.rows ?? null, page.reports);
        // Older rows the reader paged in stay, and so does what we knew about the rows beyond them.
        return { rows, hasMore: rows.length > page.reports.length ? current?.hasMore ?? page.has_more : page.has_more };
      });
      setReportsError(null);
    } catch (err) {
      setReportsError(reportErrorText(err));
    }
  }, [currentAccountId, topicId]);

  useEffect(() => { void loadTopic(); void loadReports(); }, [loadTopic, loadReports]);

  // The server tells every reader when this topic changes (a run starts or ends, settings, sharing).
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (refreshTimer.current) clearTimeout(refreshTimer.current); }, []);
  useBoardStreamEvent('report_update', (event: ReportUpdateEvent) => {
    if (event?.topic_id !== topicId) return;
    if (event.action === 'topic_deleted') {
      showToast(translate('This topic was deleted.'), 'info');
      navigate(REPORTS_PATH, { replace: true });
      return;
    }
    // Report bodies are cached per id and status, so a run that finishes is read again by itself.
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => { refreshTimer.current = null; void loadTopic(); void loadReports(); }, 400);
  });

  const tab: Tab = params.get('tab') === 'settings' ? 'settings' : params.get('tab') === 'sharing' && isTopicOwner(topic?.access) ? 'sharing' : 'reports';
  const requested = params.get('report');
  const reports = list?.rows ?? null;
  const selectedId = reports ? pickReport(reports, requested) : null;
  const selected = reports?.find((report) => report.id === selectedId) ?? null;
  // Detail cache key: a report that finishes is read again.
  const detailKey = selected ? `${selected.id}:${selected.status}` : null;

  useEffect(() => {
    if (!selected || !detailKey || selected.status === 'running' || details[detailKey]) return;
    setDetails((current) => ({ ...current, [detailKey]: { state: 'loading' } }));
    reportsApi.getReport(currentAccountId, topicId, selected.id).then(
      (report) => setDetails((current) => ({ ...current, [detailKey]: { state: 'ready', report } })),
      (err) => setDetails((current) => ({ ...current, [detailKey]: { state: 'error', message: reportErrorText(err) } })),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailKey, currentAccountId, topicId]);

  const setTab = (next: Tab) => setParams((current) => {
    const out = new URLSearchParams(current);
    if (next === 'reports') out.delete('tab'); else out.set('tab', next);
    out.delete('report');
    return out;
  }, { replace: true });

  const openedHere = useRef(false);
  const openReport = (id: string) => {
    const pushing = !requested;
    openedHere.current = pushing || openedHere.current;
    setParams((current) => { const out = new URLSearchParams(current); out.set('report', id); return out; }, { replace: !pushing });
  };
  const backToList = () => {
    if (openedHere.current) { openedHere.current = false; navigate(-1); return; }
    setParams((current) => { const out = new URLSearchParams(current); out.delete('report'); return out; }, { replace: true });
  };

  const loadOlder = async () => {
    const oldest = reports?.[reports.length - 1];
    if (!oldest?.created_at) return;
    setLoadingOlder(true);
    try {
      const page = await reportsApi.listReports(currentAccountId, topicId, { limit: PAGE, before: oldest.created_at });
      setList((current) => {
        const rows = current?.rows ?? [];
        const known = new Set(rows.map((r) => r.id));
        return { rows: [...rows, ...page.reports.filter((r) => !known.has(r.id))], hasMore: page.has_more };
      });
    } catch (err) {
      showToast(reportErrorText(err), 'error');
    } finally {
      setLoadingOlder(false);
    }
  };

  const stopWriting = async (reportId: string) => {
    const ok = await confirm({
      title: translate('Stop writing this report?'),
      message: translate('This run will end without saving a report. The next scheduled run is unchanged.'),
      confirmLabel: translate('Stop writing'),
      danger: true,
    });
    if (!ok) return;
    setStopping(true);
    try {
      const result = await reportsApi.stopReport(currentAccountId, topicId, reportId);
      if (result.stop_confirmed) showToast(translate('Report stopped'), 'success');
      else showToast(translate('Report cancelled. The host did not confirm that the writer stopped.'), 'error');
      notifyReportTopicsChanged();
    } catch (err) {
      showToast(reportErrorText(err), 'error');
    } finally {
      await Promise.all([loadTopic(), loadReports()]);
      setStopping(false);
    }
  };

  const runNow = async () => {
    setStarting(true);
    try {
      const report = await reportsApi.runNow(currentAccountId, topicId);
      setList((current) => ({ rows: [report, ...(current?.rows ?? []).filter((r) => r.id !== report.id)], hasMore: current?.hasMore ?? false }));
      if (report.status === 'running') showToast(translate('Writing a report. You will be notified when it is ready.'), 'success');
      if (report.status === 'failed') showToast(report.error || translate('Run failed'), 'error');
      notifyReportTopicsChanged();
      void loadTopic();
    } catch (err) {
      showToast(reportErrorText(err), 'error');
      void loadTopic();
      void loadReports();
    } finally {
      setStarting(false);
    }
  };

  const crumb = <><span aria-hidden="true">✦</span><Link className="rp-crumb" to={REPORTS_PATH}>{translate('Reports')}</Link></>;

  if (!topic) {
    const missing = topicError?.status === 404 || topicError?.status === 403;
    return (
      <WorkspacePage workspace="assistant" eyebrow={crumb} title={translate('Report topic')} testId="report-topic">
        <section className="ui-section">
          {!topicError ? <LoadingRows /> : missing ? (
            <EmptyRows
              title={translate('This topic does not exist or is no longer shared with you.')}
              action={<Link className="ui-btn" to={REPORTS_PATH}>{translate('All reports')}</Link>}
            />
          ) : <ErrorRows message={topicError.message} onRetry={() => { void loadTopic(); void loadReports(); }} />}
        </section>
      </WorkspacePage>
    );
  }

  const canEdit = canEditTopic(topic.access);
  const owner = isTopicOwner(topic.access);
  const running = topic.last_status === 'running';
  const status = topicStatusView(topic);
  const nextText = !topic.enabled
    ? translate('Paused')
    : topic.next_run_at ? translate('Next report {0}', { 0: relativeTime(topic.next_run_at) }) : '';
  const description = [describeSchedule(topic.schedule), nextText].filter(Boolean).join(' · ');
  const tabs: Array<{ id: Tab; label: string }> = [
    { id: 'reports', label: translate('Reports') },
    { id: 'settings', label: translate('Settings') },
    ...(owner ? [{ id: 'sharing' as Tab, label: topic.share_count ? translate('Sharing ({0})', { 0: topic.share_count }) : translate('Sharing') }] : []),
  ];

  return (
    <WorkspacePage
      workspace="assistant"
      eyebrow={(
        <>
          {crumb}
          {!owner && (
            <span className="rp-chip-quiet" title={accessLabel(topic.access)}>
              {translate('Shared by {0}', { 0: topic.owner.name || translate('another user') })} · {accessLabel(topic.access)}
            </span>
          )}
        </>
      )}
      title={topic.name}
      description={description}
      actions={(
        <>
          {/* "Paused" is already in the line under the name; the badge is for a run in progress or one that failed. */}
          {(running || topic.last_status === 'failed') && <StatusBadge tone={status.tone} label={status.label} />}
          {canEdit && running && topic.last_report_id && (
            <button type="button" className="ui-btn rp-danger" disabled={stopping}
              onClick={() => { void stopWriting(topic.last_report_id!); }}>
              {stopping ? translate('Stopping…') : translate('Stop writing')}
            </button>
          )}
          {canEdit && !running && (
            <button type="button" className="ui-btn ui-btn-primary" onClick={() => { void runNow(); }} disabled={starting || stopping}>
              {starting ? translate('Starting…') : translate('Run now')}
            </button>
          )}
        </>
      )}
      testId="report-topic"
    >
      <div className="rp-tabs" role="tablist" aria-label={translate('Report topic')}>
        {tabs.map((item) => (
          <button key={item.id} type="button" role="tab" id={`${tabsId}-${item.id}`} className="rp-tab"
            aria-selected={tab === item.id} aria-controls={`${tabsId}-panel`} onClick={() => setTab(item.id)}>
            {item.label}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${tab}`} className="rp-panel">
        {tab === 'reports' && (
          <ReportsTab
            topic={topic}
            accountId={currentAccountId}
            reports={reports}
            error={reportsError}
            hasMore={list?.hasMore ?? false}
            loadingOlder={loadingOlder}
            selected={selected}
            detail={detailKey ? details[detailKey] ?? null : null}
            reading={!!requested}
            onOpen={openReport}
            onBack={backToList}
            onOlder={() => { void loadOlder(); }}
            onRetry={() => { void loadReports(); }}
          />
        )}
        {tab === 'settings' && (
          <SettingsTab topic={topic} accountId={currentAccountId} onSaved={setTopic} onDeleted={() => navigate(REPORTS_PATH, { replace: true })} />
        )}
        {tab === 'sharing' && owner && <ReportSharing topic={topic} accountId={currentAccountId} onChanged={() => { void loadTopic(); }} />}
      </div>
    </WorkspacePage>
  );
}

// ─── Reports tab ─────────────────────────────────────────────────────────────

function ReportsTab({
  topic, accountId, reports, error, hasMore, loadingOlder, selected, detail, reading, onOpen, onBack, onOlder, onRetry,
}: {
  topic: ReportTopic;
  accountId: string | null;
  reports: ReportSummary[] | null;
  error: string | null;
  hasMore: boolean;
  loadingOlder: boolean;
  selected: ReportSummary | null;
  detail: Detail | null;
  reading: boolean;
  onOpen(id: string): void;
  onBack(): void;
  onOlder(): void;
  onRetry(): void;
}) {
  useLocale();
  if (!reports) {
    return <section className="ui-section">{error ? <ErrorRows message={error} onRetry={onRetry} /> : <LoadingRows />}</section>;
  }
  if (reports.length === 0) {
    const due = topic.enabled && topic.next_run_at
      ? translate('No reports yet. The first one is due {0}.', { 0: formatReportTime(topic.next_run_at) })
      : translate('No reports yet.');
    return <section className="ui-section"><EmptyRows title={due} /></section>;
  }
  return (
    <div className="rp-split" data-reading={reading ? 'true' : 'false'}>
      <section className="ui-section rp-list-pane" aria-label={translate('Reports')}>
        <ul className="ui-list">
          {reports.map((report) => {
            const view = reportStatusView(report.status);
            return (
              <li key={report.id}>
                <button type="button" className="rp-list-item" aria-current={selected?.id === report.id ? 'true' : undefined} onClick={() => onOpen(report.id)}>
                  <span className="rp-list-title">{reportTitle(report)}</span>
                  <span className="rp-list-meta">
                    {report.status !== 'succeeded' && <StatusBadge tone={view.tone} label={view.label} />}
                    <span>{formatReportTime(report.finished_at ?? report.started_at ?? report.created_at)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {hasMore && (
          <div className="rp-more">
            <button type="button" className="ui-link" onClick={onOlder} disabled={loadingOlder}>
              {loadingOlder ? translate('Loading…') : translate('Show older reports')}
            </button>
          </div>
        )}
      </section>
      <section className="ui-section rp-reader-pane" aria-label={translate('Report')}>
        {selected && <ReportReader topicId={topic.id} accountId={accountId} report={selected} detail={detail} onBack={onBack} />}
      </section>
    </div>
  );
}

function ReportReader({ topicId, accountId, report, detail, onBack }: {
  topicId: string;
  accountId: string | null;
  report: ReportSummary;
  detail: Detail | null;
  onBack(): void;
}) {
  useLocale();
  const body = useRef<HTMLDivElement | null>(null);
  const view = reportStatusView(report.status);
  const full = detail?.state === 'ready' ? detail.report : null;
  const when = report.finished_at ?? report.started_at ?? report.created_at;
  const agent = [report.agent_label, report.model].filter(Boolean).join(' · ');
  return (
    <article className="rp-reader" aria-live="polite">
      <button type="button" className="ui-link rp-back" onClick={onBack}>← {translate('Report list')}</button>
      <h2 className="rp-reader-title">{reportTitle(full ?? report)}</h2>
      <div className="rp-reader-meta">
        {report.status !== 'succeeded' && <StatusBadge tone={view.tone} label={view.label} />}
        {when && <span>{formatReportTime(when)}</span>}
        <span>{report.trigger_type === 'manual' ? translate('Run by hand') : translate('Scheduled run')}</span>
        {agent && <span>{agent}</span>}
      </div>
      {report.status === 'running' ? (
        <div className="ui-callout">{translate('The agent is writing this report. It appears here when it is ready.')}</div>
      ) : report.status === 'cancelled' ? (
        <div className="ui-callout">{translate('Writing was stopped. The next scheduled run is unchanged.')}</div>
      ) : report.status === 'failed' ? (
        <div className="ui-callout" data-tone="fail">
          <strong>{translate('This run failed.')}</strong> {report.error || translate('No reason was given.')}
          <div className="rp-hint">{translate('The next scheduled run tries again.')}</div>
        </div>
      ) : !detail || detail.state === 'loading' ? (
        <LoadingRows />
      ) : detail.state === 'error' ? (
        <ErrorRows message={detail.message} />
      ) : (
        <>
          {/* Read aloud and the Reporter conversation — one per report, nothing carries over to the next. */}
          {full && report.status === 'succeeded' && (
            <ReportReadAloud key={full.id} topicId={topicId} accountId={accountId} report={full} content={body} />
          )}
          {full?.summary && <p className="rp-summary">{full.summary}</p>}
          <div ref={body}><Markdown text={full?.body || ''} readingUnits /></div>
        </>
      )}
    </article>
  );
}

// ─── Settings tab ────────────────────────────────────────────────────────────

function SettingsTab({ topic, accountId, onSaved, onDeleted }: {
  topic: ReportTopic;
  accountId: string | null;
  onSaved(topic: ReportTopic): void;
  onDeleted(): void;
}) {
  useLocale();
  const { showToast } = useToast();
  const confirm = useConfirm();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [toggling, setToggling] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const canEdit = canEditTopic(topic.access);
  const owner = isTopicOwner(topic.access);

  const save = async (input: ReportTopicInput) => {
    setSaving(true);
    setError(null);
    try {
      onSaved(await reportsApi.updateTopic(accountId, topic.id, input));
      setVersion((n) => n + 1);
      notifyReportTopicsChanged();
      showToast(translate('Settings saved'), 'success');
    } catch (err) {
      setError(reportErrorText(err));
    } finally {
      setSaving(false);
    }
  };

  const toggle = async () => {
    setToggling(true);
    try {
      onSaved(await reportsApi.updateTopic(accountId, topic.id, { enabled: !topic.enabled }));
      notifyReportTopicsChanged();
      showToast(topic.enabled ? translate('Paused') : translate('Resumed'), 'success');
    } catch (err) {
      showToast(reportErrorText(err), 'error');
    } finally {
      setToggling(false);
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: translate('Delete this topic?'),
      message: translate('"{0}" and all of its reports are deleted, and nobody it was shared with can open it any more.', { 0: topic.name }),
      confirmLabel: translate('Delete topic'),
      danger: true,
    });
    if (!ok) return;
    setDeleting(true);
    try {
      await reportsApi.deleteTopic(accountId, topic.id);
      notifyReportTopicsChanged();
      showToast(translate('Topic deleted'), 'success');
      onDeleted();
    } catch (err) {
      showToast(reportErrorText(err), 'error');
      setDeleting(false);
    }
  };

  if (!canEdit) {
    return (
      <section className="ui-section" aria-label={translate('Settings')}>
        <dl className="rp-detail">
          <dt>{translate('Topic')}</dt><dd>{topic.name}</dd>
          <dt>{translate('What to report on')}</dt><dd className="rp-instructions">{topic.instructions}</dd>
          <dt>{translate('Frequency')}</dt><dd>{describeSchedule(topic.schedule)}{!topic.enabled && ` · ${translate('Paused')}`}</dd>
          <dt>{translate('Writing time limit')}</dt><dd>{writingTimeLabel(topic.run_timeout_minutes)}</dd>
          <dt>{translate('Writer agent')}</dt><dd><AgentText agent={topic.agent} /></dd>
          <dt>{translate('Owner')}</dt><dd>{topic.owner.name || translate('another user')}</dd>
        </dl>
        <div className="ui-section-note">{translate('You can read this topic. Ask its owner if you need to change it.')}</div>
      </section>
    );
  }

  return (
    <>
      <section className="ui-section" aria-label={translate('Settings')}>
        <ReportTopicForm key={version} topic={topic} accountId={accountId} busy={saving} error={error}
          submitLabel={translate('Save changes')} onSubmit={(input) => { void save(input); }} />
      </section>
      <section className="ui-section" aria-label={translate('Manage topic')}>
        <div className="rp-manage-row">
          <div>
            <strong>{topic.enabled ? translate('Automatic reports are on') : translate('Automatic reports are paused')}</strong>
            <span className="rp-hint">
              {topic.enabled
                ? translate('Pausing stops scheduled reports. Run now still works.')
                : translate('No scheduled reports are written until you resume.')}
            </span>
          </div>
          <button type="button" className="ui-btn" onClick={() => { void toggle(); }} disabled={toggling}>
            {topic.enabled ? translate('Pause') : translate('Resume')}
          </button>
        </div>
        {owner && (
          <div className="rp-manage-row">
            <div>
              <strong>{translate('Delete topic')}</strong>
              <span className="rp-hint">{translate('Deletes the topic with all of its reports and shares. This cannot be undone.')}</span>
            </div>
            <button type="button" className="ui-btn rp-danger" onClick={() => { void remove(); }} disabled={deleting}>
              {translate('Delete topic')}
            </button>
          </div>
        )}
      </section>
    </>
  );
}
