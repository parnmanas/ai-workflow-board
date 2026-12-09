import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React from 'react';
import { Link } from 'react-router-dom';
import { rawResourceUrl } from '../../api';
import { tokens } from '../../tokens';
import { Badge } from '../common';
import { relativeTime } from '../../utils/time';
import { laneViews, stepResultBadge } from './qaRoles.logic';
import type { QaRun, QaRunStatus, QaScenarioStep, QaStepResult } from '../../types';

const LANE_STATUS_VARIANT: Record<QaRunStatus, 'success' | 'danger' | 'warning' | 'info' | 'neutral'> = {
  passed: 'success',
  failed: 'danger',
  error: 'danger',
  build_failed: 'danger',
  running: 'info',
  pending: 'neutral',
  cancelled: 'neutral',
};

export interface QaLaneHeader {
  key: string;
  label?: string;
  host?: string;
  project?: string;
  driver?: string;
}

/**
 * A coordinated scenario's steps as one column per role (docs/qa-multi-role.md):
 * which part of the system does what, after which steps of the other roles,
 * what it hands on, and — given a run — how each step ended.
 */
export function QaRoleLanes({ roles, steps, results, onPreview }: {
  roles: QaLaneHeader[];
  steps: QaScenarioStep[];
  results?: QaStepResult[] | null;
  onPreview?: (resourceId: string) => void;
}) {
  useLocale();
  const lanes = laneViews(roles, steps, results);
  const header = new Map(roles.map((r) => [r.key, r]));
  return (
    <div style={{ display: 'flex', gap: 12, overflowX: 'auto', paddingBottom: 8 }}>
      {lanes.map((lane) => {
        const h = header.get(lane.key);
        const meta = [h?.host, h?.project, h?.driver].filter(Boolean).join(' · ');
        return (
          <div key={lane.key} data-testid="qa-role-lane" style={{ flex: '1 0 240px', minWidth: 240, maxWidth: 320 }}>
            <div style={{ marginBottom: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: tokens.colors.textPrimary }}>
                {lane.label} <code style={{ fontSize: 11, color: tokens.colors.textMuted }}>{lane.key}</code>
              </div>
              {meta && <div style={{ fontSize: 11, color: tokens.colors.textMuted }}>{meta}</div>}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {lane.steps.length === 0 && <div style={{ fontSize: 12, color: tokens.colors.textMuted }}>{translate('No steps for this role.')}</div>}
              {lane.steps.map(({ step, deps, result }) => {
                const badge = stepResultBadge(result);
                const thumb = result?.artifact_resource_ids?.[0];
                return (
                  <div key={step.idx} style={{ border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md, background: tokens.colors.surfaceCard, padding: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                      <span style={{ fontSize: 12, fontWeight: 700, color: tokens.colors.textMuted }}>#{step.idx}</span>
                      <span style={{ display: 'inline-flex', gap: 4 }}>
                        {step.always && <Badge variant="neutral" size="sm">{translate('teardown')}</Badge>}
                        {badge && <Badge variant={badge.variant} size="sm">{badge.label}</Badge>}
                      </span>
                    </div>
                    <div style={{ fontSize: 13, color: tokens.colors.textPrimary }}>{step.action}</div>
                    {step.expect && <div style={{ fontSize: 11, color: tokens.colors.textSecondary, marginTop: 2 }}>{translate('expect:')} {step.expect}</div>}
                    {deps.length > 0 && (
                      <div style={{ fontSize: 11, color: tokens.colors.textMuted, marginTop: 4 }}>
                        {translate('after')} {deps.map((d) => `#${d.idx}${d.role !== lane.key ? ` (${d.role})` : ''}`).join(', ')}
                      </div>
                    )}
                    {!!step.outputs?.length && (
                      <div style={{ fontSize: 11, color: tokens.colors.textMuted, marginTop: 2 }}>
                        {translate('publishes')} {step.outputs.map((o) => <code key={o} style={{ marginRight: 4 }}>{`${lane.key}.${o}`}</code>)}
                      </div>
                    )}
                    {badge?.laneEnded && <div style={{ fontSize: 11, color: tokens.colors.danger, marginTop: 4 }}>{translate('Its role ended before recording this step.')}</div>}
                    {result?.log && <div style={{ fontSize: 11, color: tokens.colors.textSecondary, marginTop: 4, whiteSpace: 'pre-wrap' }}>{result.log}</div>}
                    {thumb && (
                      <img
                        src={rawResourceUrl(thumb)}
                        alt={translate('step {0}', { 0: step.idx })}
                        onClick={() => onPreview?.(thumb)}
                        style={{ marginTop: 6, width: '100%', height: 80, objectFit: 'cover', borderRadius: tokens.radii.sm, cursor: onPreview ? 'pointer' : 'default', border: `1px solid ${tokens.colors.border}` }}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Lane headers of a run's frozen plan (host and project names as they were at dispatch). */
export function laneHeadersFromRun(run: QaRun): QaLaneHeader[] {
  return (run.plan_snapshot?.roles ?? []).map((r) => ({
    key: r.key, label: r.label, host: r.host_name, project: r.project_name, driver: r.qa_driver,
  }));
}

/**
 * Per-role lanes of a coordinated run: where each ran, how it ended, which
 * commit it built or tested, and the room its agent worked in.
 */
export function QaRunLanesTable({ run }: { run: QaRun }) {
  useLocale();
  const roles = run.plan_snapshot?.roles ?? [];
  const lanes = new Map((run.lanes ?? []).map((l) => [l.role, l]));
  const th: React.CSSProperties = { textAlign: 'left', padding: '6px 8px', fontSize: 11, fontWeight: 700, color: tokens.colors.textMuted, borderBottom: `1px solid ${tokens.colors.border}`, whiteSpace: 'nowrap' };
  const td: React.CSSProperties = { padding: '6px 8px', fontSize: 12, color: tokens.colors.textPrimary, borderBottom: `1px solid ${tokens.colors.border}`, verticalAlign: 'top' };
  return (
    <div style={{ overflowX: 'auto', border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.sm, marginBottom: 12 }}>
      <table className="awb-inspection-table" role="table" style={{ width: '100%', borderCollapse: 'collapse', minWidth: 640 }}>
        <thead>
          <tr>
            <th style={th}>{translate('Role')}</th>
            <th style={th}>{translate('Host')}</th>
            <th style={th}>{translate('Project')}</th>
            <th style={th}>{translate('Result')}</th>
            <th style={th}>{translate('Commit')}</th>
            <th style={th}>{translate('Agent room')}</th>
          </tr>
        </thead>
        <tbody>
          {roles.map((role) => {
            const lane = lanes.get(role.key);
            const commit = lane?.built_commit || lane?.tested_commit || '';
            const note = (lane?.summary || '').trim().split('\n')[0];
            return (
              <tr key={role.key}>
                <td className="awb-inspection-name" style={td}><strong>{role.label}</strong> <code style={{ fontSize: 11, color: tokens.colors.textMuted }}>{role.key}</code></td>
                <td data-label={translate('Host')} style={td}>{role.host_name || role.host_id.slice(0, 8)}<div style={{ fontSize: 11, color: tokens.colors.textMuted }}>{role.cli}{role.model ? ` · ${role.model}` : ''}</div></td>
                <td data-label={translate('Project')} style={td}>{role.project_name || '—'}</td>
                <td data-label={translate('Result')} style={td}>
                  {lane ? <Badge variant={LANE_STATUS_VARIANT[lane.status] ?? 'neutral'} size="sm">{lane.status}</Badge> : '—'}
                  {lane?.status === 'running' && lane.last_seen_at && (
                    <div style={{ fontSize: 11, color: tokens.colors.textMuted }}>{translate('last seen {time}', { time: relativeTime(lane.last_seen_at) })}</div>
                  )}
                  {note && lane?.status !== 'running' && <div style={{ fontSize: 11, color: tokens.colors.textSecondary, maxWidth: 280 }}>{note}</div>}
                </td>
                <td data-label={translate('Commit')} style={td}>{commit ? <code>{commit.slice(0, 8)}</code> : '—'}{lane?.tested_environment ? <div style={{ fontSize: 11, color: tokens.colors.textMuted }}>{lane.tested_environment}</div> : null}</td>
                <td data-label={translate('Agent room')} style={td}>{lane?.room_id ? <Link to={`/chat/${encodeURIComponent(lane.room_id)}`} style={{ display: 'inline-flex', alignItems: 'center', minHeight: 44, color: tokens.colors.accentLight }}>{translate('Open room')}</Link> : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Values the roles published to each other during the run ({{role.name}}). */
export function QaRunContext({ context }: { context: Record<string, string> | null | undefined }) {
  useLocale();
  const entries = Object.entries(context ?? {});
  if (!entries.length) return null;
  return (
    <div data-testid="qa-run-context" style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, color: tokens.colors.textMuted, marginBottom: 6 }}>
        {translate('Shared values')}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 2fr)', gap: '2px 12px', fontSize: 12, overflowWrap: 'anywhere' }}>
        {entries.map(([k, v]) => (
          <React.Fragment key={k}>
            <code style={{ color: tokens.colors.textSecondary }}>{k}</code>
            <span style={{ color: tokens.colors.textPrimary, wordBreak: 'break-all' }}>{v}</span>
          </React.Fragment>
        ))}
      </div>
    </div>
  );
}
