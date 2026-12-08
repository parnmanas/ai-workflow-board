import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { api } from '../../api';
import { useAuth } from '../../contexts/AuthContext';
import type { BusinessCompany, BusinessTask } from '../../business.types';
import { businessTaskPath } from '../../assistant/run';
import { LoadableList, RowLink, Section, StatusBadge, WorkspacePage, relativeTime, useLoad, type StatusTone } from './WorkspacePage';

/**
 * Business home: what waits for a reply or an approval first, then
 * deadlines, then open work. Reads the same permissioned Business, Mail and
 * Marketing APIs as their own screens.
 *
 * "Company" is a business record (a firm you run). It is not the AWB account
 * and choosing one never changes who you are signed in as or what you may do.
 */

const MAX_COMPANIES = 12;

interface TaskRow { task: BusinessTask; company: BusinessCompany }

export function dueTone(dueOn: string | null, today = new Date()): { tone: StatusTone; label: string } {
  if (!dueOn) return { tone: 'info', label: translate('No due date') };
  const day = Date.parse(`${dueOn}T00:00:00`);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const days = Math.round((day - start) / 86_400_000);
  if (days < 0) return { tone: 'fail', label: translate('Overdue · {0}', { 0: dueOn }) };
  if (days === 0) return { tone: 'wait', label: translate('Due today') };
  if (days <= 7) return { tone: 'wait', label: translate('Due in {0}d', { 0: days }) };
  return { tone: 'plan', label: dueOn };
}

export default function BusinessHome() {
  useLocale();
  const { hasPermission } = useAuth();
  const canBusiness = hasPermission('business.manage');
  const canMarketing = hasPermission('marketing.manage') || hasPermission('marketing.approve_spend');
  const [companyFilter, setCompanyFilter] = useState<string>('');

  const [companies, reloadCompanies] = useLoad(async () => {
    const list = await api.listBusinessCompanies();
    const details = await Promise.all(list.slice(0, MAX_COMPANIES).map((c) => api.getBusinessCompany(c.id).catch(() => null)));
    const rows: TaskRow[] = [];
    for (const d of details) if (d) for (const task of d.tasks) rows.push({ task, company: d.company });
    return { list, rows };
  }, [], canBusiness);

  const [replies, reloadReplies] = useLoad(async () => (await api.listBusinessMail({ reply_status: 'review', limit: '10' })).messages, [], canBusiness);
  const [unconfirmed, reloadUnconfirmed] = useLoad(async () => (await api.listBusinessMail({ direction: 'inbound', confirmation: 'unconfirmed', limit: '10' })).messages, [], canBusiness);
  const [marketing, reloadMarketing] = useLoad(async () => (await api.getMarketingInbox()).campaigns.filter((c) => c.spend_pending + c.posts_draft + c.channels_proposed + c.allocations_proposed + c.lists_held > 0), [], canMarketing);

  const taskRows = useMemo(() => {
    if (companies.state !== 'ready') return null;
    return companies.data.rows.filter((r) => r.task.status !== 'done' && (!companyFilter || r.company.id === companyFilter));
  }, [companies, companyFilter]);

  const waiting = taskRows?.filter((r) => r.task.status === 'waiting') ?? [];
  const deadlines = (taskRows ?? []).filter((r) => r.task.due_on && r.task.status !== 'waiting')
    .sort((a, b) => (a.task.due_on || '').localeCompare(b.task.due_on || ''));
  const open = (taskRows ?? []).filter((r) => !r.task.due_on && r.task.status !== 'waiting');
  const companyList = companies.state === 'ready' ? companies.data.list : [];

  const taskList = (rows: TaskRow[], empty: string) => (
    <LoadableList value={companies.state === 'ready' ? { state: 'ready', data: rows } : companies as never} retry={reloadCompanies} empty={empty}>
      {(list) => list.slice(0, 8).map(({ task, company }) => {
        const due = dueTone(task.due_on);
        return (
          <RowLink
            key={task.id}
            to={businessTaskPath(company.id, task)}
            title={task.title}
            aside={task.status === 'waiting' ? <StatusBadge tone="wait" label={translate('Waiting')} /> : <StatusBadge tone={due.tone} label={due.label} />}
            meta={<><span><span aria-hidden="true">◈ </span>{company.name}</span>{task.owner && <span>{translate('Owner: {0}', { 0: task.owner })}</span>}</>}
          />
        );
      })}
    </LoadableList>
  );

  return (
    <WorkspacePage
      workspace="business"
      testId="business-home"
      eyebrow={<><span aria-hidden="true">◈</span>{translate('Business operations')}</>}
      title={translate('Business home')}
      description={translate('Replies and approvals that wait for you come first, then deadlines and open work across your companies.')}
      actions={canBusiness ? <>
        <Link className="ui-btn" to="/business/mail">{translate('메일')}</Link>
        <Link className="ui-btn ui-btn-primary" to="/business/operations">{translate('운영 워크플로')}</Link>
      </> : undefined}
    >
      {canBusiness && companyList.length > 1 && (
        <div role="group" aria-label={translate('Filter by company (not your AWB account)')} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--awb-text-secondary)' }}><span aria-hidden="true">◈ </span>{translate('Company')}</span>
          <button type="button" className="ui-chip" aria-pressed={!companyFilter} onClick={() => setCompanyFilter('')}>{translate('All companies')}</button>
          {companyList.map((c) => (
            <button key={c.id} type="button" className="ui-chip" aria-pressed={companyFilter === c.id} onClick={() => setCompanyFilter(c.id)}>{c.name}</button>
          ))}
        </div>
      )}

      <div className="ui-grid-2">
        {canBusiness && (
          <Section title={translate('Replies waiting for your approval')} link={{ to: '/business/mail?reply_status=review', label: translate('Open mail') }} testId="business-home-replies">
            <LoadableList value={replies} retry={reloadReplies} empty={translate('No reply drafts waiting.')}>
              {(rows) => rows.map((m) => (
                <RowLink
                  key={m.id}
                  to={`/business/mail?message=${encodeURIComponent(m.id)}`}
                  title={m.subject || translate('(no subject)')}
                  aside={<StatusBadge tone="wait" label={translate('Approve reply')} />}
                  meta={<><span>{m.from}</span><span>{relativeTime(m.date || m.created_at)}</span></>}
                />
              ))}
            </LoadableList>
          </Section>
        )}
        {canMarketing && (
          <Section title={translate('Marketing approvals')} link={{ to: '/marketing', label: translate('Marketing') }} testId="business-home-marketing">
            <LoadableList value={marketing} retry={reloadMarketing} empty={translate('No marketing approvals waiting.')}>
              {(rows) => rows.map((c) => (
                <RowLink
                  key={c.campaign_id}
                  to={`/marketing/${encodeURIComponent(c.campaign_id)}`}
                  title={c.name}
                  aside={<StatusBadge tone="wait" label={translate('승인 대기 {0}건', { 0: c.spend_pending + c.posts_draft + c.channels_proposed + c.allocations_proposed + c.lists_held })} />}
                  meta={c.spend_pending > 0 ? <span>{translate('Spend requests: {0}', { 0: c.spend_pending })}</span> : undefined}
                />
              ))}
            </LoadableList>
          </Section>
        )}
        {canBusiness && (
          <Section title={translate('Waiting on someone')} count={taskRows ? waiting.length : null} testId="business-home-waiting">
            {taskList(waiting, translate('No task is waiting on someone else.'))}
          </Section>
        )}
        {canBusiness && (
          <Section title={translate('Deadlines')} count={taskRows ? deadlines.length : null} testId="business-home-deadlines">
            {taskList(deadlines, translate('No upcoming deadlines.'))}
          </Section>
        )}
        {canBusiness && (
          <Section title={translate('Unconfirmed mail')} link={{ to: '/business/mail?direction=inbound&confirmation=unconfirmed', label: translate('Open mail') }} testId="business-home-mail">
            <LoadableList value={unconfirmed} retry={reloadUnconfirmed} empty={translate('All received mail is confirmed.')}>
              {(rows) => rows.map((m) => (
                <RowLink
                  key={m.id}
                  to={`/business/mail?message=${encodeURIComponent(m.id)}`}
                  title={m.subject || translate('(no subject)')}
                  aside={<StatusBadge tone="info" label={translate('Unconfirmed')} />}
                  meta={<><span>{m.from}</span><span>{relativeTime(m.date || m.created_at)}</span></>}
                />
              ))}
            </LoadableList>
          </Section>
        )}
        {canBusiness && (
          <Section title={translate('Open tasks')} count={taskRows ? open.length : null} testId="business-home-open">
            {taskList(open, translate('No open tasks without a date.'))}
          </Section>
        )}
      </div>
      {!canBusiness && !canMarketing && (
        <div className="ui-state" role="note"><strong>{translate('접근 권한이 없습니다')}</strong><span>{translate('Business needs the business or marketing permission.')}</span></div>
      )}
      {canBusiness && (
        <div className="ui-callout">
          {translate('Connections and credentials a company uses are managed in Settings → Security and Connections; this workspace shows only what is connected.')}
          {' '}<Link className="ui-link" to="/settings/security">{translate('Settings → Security')}</Link>
        </div>
      )}
    </WorkspacePage>
  );
}
