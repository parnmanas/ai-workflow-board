import React from 'react';
import { Link } from 'react-router-dom';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { api } from '../../api';
import { useAuth } from '../../contexts/AuthContext';
import { useWorkspace } from '../../modes/WorkspaceContext';
import { loadRecentProjects, loadRecentSessions } from '../../modes/memory';
import { ticketStatusLabel } from '../../tickets/status';
import { ticketPath } from '../../utils/ticketPath';
import { sessionPath } from '../sessions/sessionList.logic';
import { runtimeLabel } from '../sessions/sessionTranscript.logic';
import { LoadableList, RowLink, Section, StatusBadge, WorkspacePage, relativeTime, useLoad, type StatusTone } from './WorkspacePage';

/**
 * Dev home: recent projects, tickets in progress, failing tests and sessions
 * to reopen. Every list is read through the same permissioned API its own
 * screen uses; the recent lists keep only ids in this browser (modes/memory.ts).
 */
export default function DevHome() {
  useLocale();
  const { currentAccountId, hasPermission } = useAuth();
  const { scope } = useWorkspace();
  const accountId = currentAccountId ?? '';
  const canSessions = hasPermission('agent_sessions.use');

  const [projects, reloadProjects] = useLoad(async () => {
    const all = await api.listProjects(accountId);
    const recent = loadRecentProjects(scope);
    const byId = new Map(all.map((p) => [p.id, p]));
    const ordered = [...recent.map((id) => byId.get(id)).filter(Boolean), ...all.filter((p) => !recent.includes(p.id))];
    return (ordered as typeof all).slice(0, 6);
  }, [accountId, scope], !!accountId);

  const [tickets, reloadTickets] = useLoad(async () => {
    const [res, all] = await Promise.all([
      api.listTickets(accountId, { status: ['in_progress', 'review'] }),
      api.listProjects(accountId).catch(() => []),
    ]);
    const names = new Map(all.map((p) => [p.id, p.name]));
    return res.tickets.slice(0, 8).map((ticket) => ({ ticket, projectName: ticket.project_id ? names.get(ticket.project_id) ?? '' : '' }));
  }, [accountId], !!accountId);

  const [failing, reloadFailing] = useLoad(async () => {
    const scenarios = await api.listQaScenarios(accountId);
    return scenarios.filter((s) => s.last_run_status === 'failed' || s.last_run_status === 'error').slice(0, 6);
  }, [accountId], !!accountId);

  const sessions = canSessions ? loadRecentSessions(scope).slice(0, 6) : [];

  return (
    <WorkspacePage
      workspace="dev"
      testId="dev-home"
      eyebrow={<><span aria-hidden="true">⌘</span>{translate('Dev')}</>}
      title={translate('Dev home')}
      description={translate('Pick up where you left off: projects, work in progress, failing tests and sessions.')}
      actions={<>
        <Link className="ui-btn" to="/tickets">{translate('Tickets')}</Link>
        {canSessions && <Link className="ui-btn ui-btn-primary" to="/sessions?new=1">{translate('New session')}</Link>}
      </>}
    >
      <div className="ui-grid-2">
        <Section title={translate('In-progress tickets')} link={{ to: '/tickets', label: translate('All tickets') }} testId="dev-home-tickets">
          <LoadableList value={tickets} retry={reloadTickets} empty={translate('Nothing in progress.')}>
            {(rows) => rows.map(({ ticket, projectName }) => (
              <RowLink
                key={ticket.id}
                to={ticketPath(accountId, ticket.id)}
                title={ticket.title}
                aside={<StatusBadge tone={ticket.pending_user_action ? 'wait' : ticket.status === 'review' ? 'wait' : 'run'} label={ticket.pending_user_action ? translate('Needs you') : ticketStatusLabel(ticket.status)} />}
                meta={<><span>{projectName || translate('No project')}</span><span>{relativeTime(ticket.updated_at)}</span></>}
              />
            ))}
          </LoadableList>
        </Section>

        <Section title={translate('Failing tests')} link={{ to: '/qa', label: translate('QA') }} testId="dev-home-failing">
          <LoadableList value={failing} retry={reloadFailing} empty={translate('No failing QA scenarios.')}>
            {(rows) => rows.map((s) => (
              <RowLink
                key={s.id}
                to="/qa"
                title={s.name}
                aside={<StatusBadge tone="fail" label={translate('Failed')} />}
                meta={<span>{translate('Last run {0}', { 0: relativeTime(s.last_run_at) })}</span>}
              />
            ))}
          </LoadableList>
        </Section>

        <Section title={translate('Sessions to reopen')} link={canSessions ? { to: '/sessions', label: translate('Sessions') } : undefined} testId="dev-home-sessions">
          {!canSessions ? (
            <div className="ui-state">{translate('Sessions are not available for your role.')}</div>
          ) : sessions.length === 0 ? (
            <div className="ui-state">{translate('Sessions you open appear here.')}</div>
          ) : (
            <ul className="ui-list">
              {sessions.map((s) => (
                <RowLink
                  key={`${s.managerId}/${s.cli}/${s.sessionId}`}
                  to={sessionPath('', s.managerId, s.cli, s.sessionId)}
                  title={<span className="ui-mono-meta">{runtimeLabel(s.cli)} · {s.sessionId.slice(0, 12)}</span>}
                  meta={<><span className="ui-mono-meta">{s.managerId}</span><span>{relativeTime(s.at)}</span></>}
                />
              ))}
            </ul>
          )}
        </Section>

        <Section title={translate('Recent projects')} link={{ to: '/projects', label: translate('Projects') }} testId="dev-home-projects">
          <LoadableList value={projects} retry={reloadProjects} empty={translate('No projects yet.')}>
            {(rows) => rows.map((p) => (
              <RowLink
                key={p.id}
                to={`/projects?project=${encodeURIComponent(p.id)}`}
                title={p.name}
                meta={<span className="ui-mono-meta">{p.repo_url || p.default_branch || ''}</span>}
              />
            ))}
          </LoadableList>
        </Section>
      </div>
      <div className="ui-callout">
        {translate('Deploys run only from a project’s QA or the project itself. Credentials a project uses are managed in Settings → Security; this workspace shows only which one is assigned.')}
        {' '}<Link className="ui-link" to="/settings/security">{translate('Settings → Security')}</Link>
      </div>
    </WorkspacePage>
  );
}
