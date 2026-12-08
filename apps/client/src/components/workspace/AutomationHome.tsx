import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { api } from '../../api';
import { useAuth } from '../../contexts/AuthContext';
import type { AutomationSchedule, OrchestrationMissionListItem, WorkflowFunctionRun } from '../../types';
import { EmptyRows, LoadableList, RowLink, Section, StatusBadge, WorkspacePage, relativeTime, useLoad, type StatusTone } from './WorkspacePage';

/**
 * Automation & AI home — the run list is the default view. Runs of every kind
 * (missions, function runs) share one status vocabulary: plan, run, wait,
 * fail, done — each shown as icon + text. Side lists: what waits for a person,
 * recent failures and the next scheduled runs.
 */

export type RunPhase = 'plan' | 'run' | 'wait' | 'fail' | 'done';

export interface RunRow {
  key: string;
  kind: 'mission' | 'function';
  title: string;
  phase: RunPhase;
  label: string;
  at: string;
  finishedAt: string | null;
  path: string;
  detail: string;
}

export function phaseLabel(phase: RunPhase): string {
  switch (phase) {
    case 'plan': return translate('Planned');
    case 'run': return translate('Running');
    case 'wait': return translate('Waiting');
    case 'fail': return translate('Failed');
    case 'done': return translate('Done');
  }
}

export function missionRun(m: OrchestrationMissionListItem): RunRow {
  const phase: RunPhase = m.status === 'draft' || m.status === 'planning' ? 'plan'
    : m.status === 'running' ? 'run'
      : m.status === 'paused' ? 'wait'
        : m.status === 'completed' ? 'done' : 'fail';
  return {
    key: `mission-${m.id}`,
    kind: 'mission',
    title: m.title,
    phase,
    label: m.status === 'cancelled' ? translate('Cancelled') : phaseLabel(phase),
    at: m.started_at || m.created_at,
    finishedAt: m.finished_at,
    path: `/missions/${encodeURIComponent(m.id)}`,
    detail: `${m.team_name} · ${m.counts.done}/${m.counts.total}`,
  };
}

export function functionRun(r: WorkflowFunctionRun): RunRow {
  const phase: RunPhase = r.status === 'running' ? 'run' : r.status === 'succeeded' ? 'done' : 'fail';
  return {
    key: `function-${r.id}`,
    kind: 'function',
    title: r.function_key,
    phase,
    label: phaseLabel(phase),
    at: r.started_at || '',
    finishedAt: r.completed_at,
    path: '/functions',
    detail: r.error_message || r.actor_name || '',
  };
}

function duration(start: string, end: string | null): string {
  const a = Date.parse(start);
  const b = end ? Date.parse(end) : NaN;
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return '';
  const s = Math.round((b - a) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

const FILTERS: Array<RunPhase | 'all'> = ['all', 'run', 'wait', 'fail', 'done'];

export default function AutomationHome() {
  useLocale();
  const { currentAccountId } = useAuth();
  const accountId = currentAccountId ?? '';
  const [filter, setFilter] = useState<RunPhase | 'all'>('all');

  const [runs, reloadRuns] = useLoad(async () => {
    const [missions, fnRuns] = await Promise.all([
      api.listOrchestrationMissions(accountId, { limit: 40 }).catch((e) => { if ((e as { status?: number }).status === 403) return []; throw e; }),
      api.listFunctionRuns(null, { limit: 40 }).catch((e) => { if ((e as { status?: number }).status === 403) return []; throw e; }),
    ]);
    return [...missions.map(missionRun), ...fnRuns.map(functionRun)]
      .sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  }, [accountId], !!accountId);

  const [schedules, reloadSchedules] = useLoad(async () => {
    const list = await api.listAutomationSchedules(accountId);
    return list.filter((s) => s.enabled && s.next_run_at).sort((a, b) => (a.next_run_at || '').localeCompare(b.next_run_at || '')).slice(0, 6);
  }, [accountId], !!accountId);

  const all = runs.state === 'ready' ? runs.data : [];
  const shown = useMemo(() => (filter === 'all' ? all : all.filter((r) => r.phase === filter)).slice(0, 30), [all, filter]);
  const waiting = all.filter((r) => r.phase === 'wait');
  const failures = all.filter((r) => r.phase === 'fail').slice(0, 6);
  const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f, f === 'all' ? all.length : all.filter((r) => r.phase === f).length])), [all]);

  const runRow = (r: RunRow) => (
    <RowLink
      key={r.key}
      to={r.path}
      title={r.title}
      aside={<StatusBadge tone={r.phase as StatusTone} label={r.label} />}
      meta={<>
        <span>{r.kind === 'mission' ? translate('Mission') : translate('Function')}</span>
        <span>{translate('Started {0}', { 0: relativeTime(r.at) || '—' })}</span>
        {r.finishedAt && <span>{translate('took {0}', { 0: duration(r.at, r.finishedAt) || '—' })}</span>}
        {r.detail && <span className={r.kind === 'function' ? 'ui-mono-meta' : undefined}>{r.detail}</span>}
      </>}
    />
  );

  return (
    <WorkspacePage
      workspace="automation"
      testId="automation-home"
      eyebrow={<><span aria-hidden="true">⟳</span>{translate('Automation & AI')}</>}
      title={translate('Runs')}
      description={translate('Every mission and function run in one list. What waits for a person and what failed come first.')}
      actions={<>
        <Link className="ui-btn" to="/schedules">{translate('Schedules')}</Link>
        <Link className="ui-btn ui-btn-primary" to="/missions">{translate('Missions')}</Link>
      </>}
    >
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(min(100%, 300px), 1fr)', gap: 16 }} className="automation-home-grid">
        <Section title={translate('Run list')} count={runs.state === 'ready' ? all.length : null} testId="automation-runs">
          <div role="group" aria-label={translate('Filter runs by state')} style={{ display: 'flex', gap: 6, flexWrap: 'wrap', padding: '8px 16px' }}>
            {FILTERS.map((f) => (
              <button key={f} type="button" className="ui-chip" aria-pressed={filter === f} onClick={() => setFilter(f)}>
                {f === 'all' ? translate('All') : phaseLabel(f)} <span aria-hidden="true">·</span> {counts[f] ?? 0}
              </button>
            ))}
          </div>
          {runs.state === 'ready' && shown.length === 0
            ? <EmptyRows title={filter === 'all' ? translate('No runs yet.') : translate('No runs in this state.')} />
            : <LoadableList value={runs.state === 'ready' ? { state: 'ready', data: shown } : runs} retry={reloadRuns} empty={translate('No runs yet.')}>
                {(rows) => rows.map(runRow)}
              </LoadableList>}
        </Section>
        <div style={{ display: 'grid', gap: 16, alignContent: 'start' }}>
          <Section title={translate('Waiting for a person')} count={runs.state === 'ready' ? waiting.length : null} testId="automation-waiting">
            <LoadableList value={runs.state === 'ready' ? { state: 'ready', data: waiting.slice(0, 6) } : runs} retry={reloadRuns} empty={translate('Nothing is waiting for a decision.')}>
              {(rows) => rows.map(runRow)}
            </LoadableList>
          </Section>
          <Section title={translate('Recent failures')} testId="automation-failures">
            <LoadableList value={runs.state === 'ready' ? { state: 'ready', data: failures } : runs} retry={reloadRuns} empty={translate('No failed runs.')}>
              {(rows) => rows.map(runRow)}
            </LoadableList>
          </Section>
          <Section title={translate('Next runs')} link={{ to: '/schedules', label: translate('Schedules') }} testId="automation-next">
            <LoadableList value={schedules} retry={reloadSchedules} empty={translate('No enabled schedules.')}>
              {(rows: AutomationSchedule[]) => rows.map((s) => (
                <RowLink
                  key={s.id}
                  to="/schedules"
                  title={s.name}
                  aside={<StatusBadge tone="plan" label={translate('Scheduled')} />}
                  meta={<><span>{relativeTime(s.next_run_at)}</span><span className="ui-mono-meta">{s.cron || (s.interval_ms ? `${Math.round(s.interval_ms / 60000)}m` : '')}</span></>}
                />
              ))}
            </LoadableList>
          </Section>
        </div>
      </div>
      <div className="ui-callout">
        {translate('Skills here are the ones assigned to your work. The server-wide Skill Registry is an admin setting.')}
        {' '}<Link className="ui-link" to="/skills">{translate('Skills')}</Link>
      </div>
    </WorkspacePage>
  );
}
