import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import { reportsApi } from './api';
import { notifyReportTopicsChanged, REPORTS_PATH, reportErrorText, reportTopicPath } from './logic';
import { ReportTopicForm } from './ReportTopicForm';
import type { ReportTopicInput } from './types';
import { ReportsPage } from './ReportsPage';

/** Assistant › Reports › New topic (docs/reports.md). The topic belongs to the current Account. */
export default function ReportTopicNew() {
  useLocale();
  const navigate = useNavigate();
  const { currentAccountId } = useAuth();
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async (input: ReportTopicInput) => {
    setBusy(true);
    setError(null);
    try {
      const topic = await reportsApi.createTopic(currentAccountId, input);
      notifyReportTopicsChanged();
      showToast(translate('Topic added. Its first report comes on schedule — or run it now.'), 'success');
      navigate(reportTopicPath(topic.id), { replace: true });
    } catch (err) {
      setError(reportErrorText(err));
      setBusy(false);
    }
  };

  return (
    <ReportsPage
      eyebrow={<><span aria-hidden="true">✦</span><Link className="rp-crumb" to={REPORTS_PATH}>{translate('Reports')}</Link></>}
      title={translate('New report topic')}
      testId="report-topic-new"
    >
      <section className="ui-section rp-editor" aria-label={translate('New report topic')}>
        <ReportTopicForm
          accountId={currentAccountId}
          busy={busy}
          error={error}
          submitLabel={translate('Add topic')}
          onSubmit={(input) => { void create(input); }}
          onCancel={() => navigate(REPORTS_PATH)}
        />
      </section>
    </ReportsPage>
  );
}
