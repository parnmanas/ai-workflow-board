import React from 'react';
import { BusinessPageHeader } from '../business/BusinessPageHeader';
import { BusinessIcon } from '../business/BusinessIcon';
import { CompanyPicker, companyPath, useBusinessCompany } from '../business/CompanyContext';
import { Link } from 'react-router-dom';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { api } from '../../api';
import { useAuth } from '../../contexts/AuthContext';
import type { BusinessCompany, BusinessTask } from '../../business.types';
import { businessTaskPath } from '../../assistant/run';
import { LoadableList, RowLink, Section, StatusBadge, relativeTime, useLoad, type StatusTone } from './WorkspacePage';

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
  const company = useBusinessCompany()?.company;
  const id = company?.id;
  const path = (route: string) => companyPath(route, id);
  const [tasks, reloadTasks] = useLoad(async () => {
    const detail = await api.getBusinessCompany(id!);
    return detail.tasks.filter(task => task.status !== 'done').map(task => ({ task, company: detail.company }));
  }, [id], canBusiness && !!id);
  const [replies, reloadReplies] = useLoad(async () => (await api.listBusinessMail({ company_id: id!, reply_status: 'review', limit: '5' })).messages, [id], canBusiness && !!id);
  const [unconfirmed, reloadUnconfirmed] = useLoad(async () => (await api.listBusinessMail({ company_id: id!, direction: 'inbound', confirmation: 'pending', limit: '5' })).messages, [id], canBusiness && !!id);
  const [marketing, reloadMarketing] = useLoad(async () => (await api.getMarketingInbox()).campaigns.filter(c =>
    (!company || company.campaign_ids?.includes(c.campaign_id)) && c.actionable > 0), [id], canMarketing);
  const taskRows = tasks.state === 'ready' ? tasks.data : null;
  const waiting = taskRows?.filter((r) => r.task.status === 'waiting') ?? [];
  const deadlines = (taskRows ?? []).filter((r) => r.task.due_on && r.task.status !== 'waiting')
    .sort((a, b) => (a.task.due_on || '').localeCompare(b.task.due_on || ''));
  const open = (taskRows ?? []).filter((r) => !r.task.due_on && r.task.status !== 'waiting');

  const taskList = (rows: TaskRow[], empty: string) => (
    <LoadableList value={tasks.state === 'ready' ? { state: 'ready', data: rows } : tasks} retry={reloadTasks} empty={empty}>
      {(list) => list.slice(0, 8).map(({ task, company }) => {
        const due = dueTone(task.due_on);
        return (
          <RowLink
            key={task.id}
            to={businessTaskPath(company.id, task)}
            title={task.title}
            aside={task.status === 'waiting' ? <StatusBadge tone="wait" label={translate('Waiting')} /> : <StatusBadge tone={due.tone} label={due.label} />}
            meta={task.owner || undefined}
          />
        );
      })}
    </LoadableList>
  );

  return (
    <div className="business-page business-dashboard" data-testid="business-home">
      <BusinessPageHeader title={translate('Business home')} context={company && <CompanyPicker />}
        actions={company && <Link className="ui-btn ui-btn-primary" to={path('/business/operations')}>{translate('업무 열기')}</Link>}
        moreActions={close => <button onClick={() => { close(); reloadTasks(); reloadReplies(); reloadUnconfirmed(); reloadMarketing(); }}>{translate('워크플로 새로고침')}</button>} />
      {company && <nav className="business-shortcuts" aria-label={translate('운영 바로가기')}>
        {[
          ['/business/mail', 'mail', translate('메일')], ['/business/cashbook', 'accounting', translate('현금출납부')],
          ['/business/trademarks', 'trademark', translate('상표')], ['/business/connectors', 'connector', translate('커넥터')],
        ].map(([route, icon, title]) => <Link key={route} to={path(route)}><BusinessIcon name={icon} /><span>{title}</span><BusinessIcon name="arrow" size={16} /></Link>)}
      </nav>}
      <div className="ui-grid-2">
        {canBusiness && (
          <Section title={translate('Replies waiting for your approval')} link={{ to: path('/business/mail?reply_status=review'), label: translate('Open mail') }} testId="business-home-replies">
            <LoadableList value={replies} retry={reloadReplies} empty={translate('No reply drafts waiting.')}>
              {(rows) => rows.map((m) => (
                <RowLink
                  key={m.id}
                  to={path(`/business/mail?message=${encodeURIComponent(m.id)}`)}
                  title={m.subject || translate('(no subject)')}
                  aside={<StatusBadge tone="wait" label={translate('Approve reply')} />}
                  meta={<><span>{m.from}</span><span>{relativeTime(m.date || m.created_at)}</span></>}
                />
              ))}
            </LoadableList>
          </Section>
        )}
        {canBusiness && (
          <Section title={translate('Deadlines')} count={taskRows ? deadlines.length : null} testId="business-home-deadlines">
            {taskList(deadlines, translate('No upcoming deadlines.'))}
          </Section>
        )}
        {canBusiness && (
          <Section title={translate('Unconfirmed mail')} link={{ to: path('/business/mail?direction=inbound&confirmation=pending'), label: translate('Open mail') }} testId="business-home-mail">
            <LoadableList value={unconfirmed} retry={reloadUnconfirmed} empty={translate('All received mail is confirmed.')}>
              {(rows) => rows.map((m) => (
                <RowLink
                  key={m.id}
                  to={path(`/business/mail?message=${encodeURIComponent(m.id)}`)}
                  title={m.subject || translate('(no subject)')}
                  aside={<StatusBadge tone="info" label={translate('Unconfirmed')} />}
                  meta={<><span>{m.from}</span><span>{relativeTime(m.date || m.created_at)}</span></>}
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
          <Section title={translate('Open tasks')} count={taskRows ? open.length : null} testId="business-home-open">
            {taskList(open, translate('No open tasks without a date.'))}
          </Section>
        )}
        {canMarketing && (
          <Section title={translate('Marketing approvals')} link={{ to: path('/marketing'), label: translate('Marketing') }} testId="business-home-marketing">
            <LoadableList value={marketing} retry={reloadMarketing} empty={translate('No marketing approvals waiting.')}>
              {(rows) => rows.map((c) => (
                <RowLink
                  key={c.campaign_id}
                  to={path(`/marketing/${encodeURIComponent(c.campaign_id)}`)}
                  title={c.name}
                  aside={<StatusBadge tone="wait" label={translate('승인 대기 {0}건', { 0: c.spend_pending + c.posts_draft + c.channels_proposed + c.allocations_proposed + c.lists_held })} />}
                  meta={c.spend_pending > 0 ? <span>{translate('Spend requests: {0}', { 0: c.spend_pending })}</span> : undefined}
                />
              ))}
            </LoadableList>
          </Section>
        )}

      </div>
      {!canBusiness && !canMarketing && (
        <div className="ui-state" role="note"><strong>{translate('접근 권한이 없습니다')}</strong><span>{translate('Business needs the business or marketing permission.')}</span></div>
      )}
    </div>
  );
}
