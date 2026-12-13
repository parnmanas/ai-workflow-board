import React from 'react';
import { Link } from 'react-router-dom';
import { getLocale, t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { useAuth } from '../contexts/AuthContext';
import { EmptyRows, ErrorRows, LoadingRows, RowLink, Section, StatusBadge, WorkspacePage, relativeTime } from '../components/workspace/WorkspacePage';
import { accessLabel, describeSchedule, NEW_REPORT_TOPIC_PATH, reportTopicPath, topicStatusView } from './logic';
import { useReportTopics } from './useReportTopics';
import type { ReportTopic } from './types';
import './reports.css';

/**
 * Assistant › Reports (docs/reports.md): the user's own report topics, then the topics others shared
 * with them. Each row opens the topic's page (its reports, settings and sharing).
 */
export default function ReportsHome() {
  useLocale();
  const { currentAccountId } = useAuth();
  const { topics, loaded, error, reload } = useReportTopics(currentAccountId, true);
  const byName = (a: ReportTopic, b: ReportTopic) => a.name.localeCompare(b.name, getLocale());
  const own = topics.filter((topic) => topic.access === 'owner').sort(byName);
  const shared = topics.filter((topic) => topic.access !== 'owner').sort(byName);
  const newTopic = <Link className="ui-btn ui-btn-primary" to={NEW_REPORT_TOPIC_PATH}>{translate('New topic')}</Link>;

  return (
    <WorkspacePage
      workspace="assistant"
      eyebrow={<><span aria-hidden="true">✦</span>{translate('Assistant')}</>}
      title={translate('Reports')}
      description={translate('An agent writes a report on each topic on its schedule. New reports appear here and in your notifications.')}
      actions={newTopic}
      testId="reports-home"
    >
      {!loaded ? (
        <Section title={translate('My topics')}><LoadingRows /></Section>
      ) : error && topics.length === 0 ? (
        <Section title={translate('My topics')}><ErrorRows message={error} onRetry={reload} /></Section>
      ) : (
        <>
          <Section title={translate('My topics')} count={own.length} testId="reports-own">
            {own.length > 0 ? (
              <ul className="ui-list">{own.map((topic) => <TopicRow key={topic.id} topic={topic} />)}</ul>
            ) : (
              <EmptyRows title={translate('No topics yet. Add one and its agent writes the first report on schedule.')} />
            )}
          </Section>
          {shared.length > 0 && (
            <Section title={translate('Shared with me')} count={shared.length} testId="reports-shared">
              <ul className="ui-list">{shared.map((topic) => <TopicRow key={topic.id} topic={topic} />)}</ul>
            </Section>
          )}
        </>
      )}
    </WorkspacePage>
  );
}

function TopicRow({ topic }: { topic: ReportTopic }) {
  const status = topicStatusView(topic);
  const lastRun = topic.last_run_at ? translate('Last report {0}', { 0: relativeTime(topic.last_run_at) }) : null;
  return (
    <RowLink
      to={reportTopicPath(topic.id)}
      title={topic.name}
      aside={<StatusBadge tone={status.tone} label={status.label} />}
      meta={(
        <>
          <span>{describeSchedule(topic.schedule)}</span>
          {lastRun && <span>{lastRun}</span>}
          {topic.access !== 'owner' && (
            <span>{translate('Shared by {0}', { 0: topic.owner.name || translate('another user') })} · {accessLabel(topic.access)}</span>
          )}
        </>
      )}
    />
  );
}
