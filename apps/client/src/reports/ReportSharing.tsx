import React, { useEffect, useId, useState } from 'react';
import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { useToast } from '../contexts/ToastContext';
import { EmptyRows, ErrorRows, LoadingRows } from '../components/workspace/WorkspacePage';
import { reportsApi } from './api';
import { notifyReportTopicsChanged, reportErrorText } from './logic';
import type { ReportShare, ReportShareCandidate, ReportTopic } from './types';

type Permission = 'view' | 'edit';

/**
 * Owner-only Sharing tab (docs/reports.md): who else may read the topic (view) or also change its settings
 * and run it (edit). Sharing never hands over deleting the topic or managing its shares.
 */
export function ReportSharing({ topic, accountId, onChanged }: { topic: ReportTopic; accountId: string | null; onChanged(): void }) {
  useLocale();
  const ids = useId();
  const { showToast } = useToast();
  const [shares, setShares] = useState<ReportShare[] | null>(null);
  const [candidates, setCandidates] = useState<ReportShareCandidate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState('');
  const [permission, setPermission] = useState<Permission>('view');
  const [busy, setBusy] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    Promise.all([reportsApi.listShares(accountId, topic.id), reportsApi.shareCandidates(accountId)]).then(
      ([list, users]) => { if (!cancelled) { setShares(list); setCandidates(users); } },
      (err) => { if (!cancelled) setError(reportErrorText(err)); },
    );
    return () => { cancelled = true; };
  }, [accountId, topic.id, attempt]);

  const apply = async (key: string, action: () => Promise<ReportShare[]>, done: string) => {
    setBusy(key);
    try {
      setShares(await action());
      notifyReportTopicsChanged();
      onChanged();
      showToast(done, 'success');
      return true;
    } catch (err) {
      showToast(reportErrorText(err), 'error');
      return false;
    } finally {
      setBusy(null);
    }
  };

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!pick) return;
    if (await apply('add', () => reportsApi.setShare(accountId, topic.id, pick, permission), translate('Topic shared'))) setPick('');
  };

  if (error) return <section className="ui-section"><ErrorRows message={error} onRetry={() => setAttempt((n) => n + 1)} /></section>;
  if (!shares || !candidates) return <section className="ui-section"><LoadingRows /></section>;

  const sharedIds = new Set(shares.map((share) => share.user_id));
  const open = candidates.filter((user) => !sharedIds.has(user.id));

  return (
    <section className="ui-section" aria-labelledby={`${ids}-title`} data-testid="report-sharing">
      <div className="ui-section-head">
        <h2 id={`${ids}-title`}>{translate('Shared with')}</h2>
        <span className="ui-count">{shares.length}</span>
      </div>
      <div className="ui-section-note">
        {translate('Can view: read the settings and reports. Can edit: also change the settings and run it now — on your agent and Runtime Host. Only you can delete the topic or change who it is shared with.')}
      </div>
      {shares.length === 0 ? (
        <EmptyRows title={translate('Not shared with anyone yet.')} />
      ) : (
        <ul className="ui-list">
          {shares.map((share) => (
            <li key={share.user_id}>
              <div className="rp-share-row">
                <span className="rp-share-name">
                  {share.name || translate('another user')}
                  {!share.active && <span className="rp-hint"> · {translate('Inactive')}</span>}
                </span>
                <select
                  className="ui-select rp-select-compact"
                  aria-label={translate('Permission for {0}', { 0: share.name || translate('another user') })}
                  value={share.permission}
                  disabled={busy !== null}
                  onChange={(e) => {
                    const next = e.target.value as Permission;
                    void apply(share.user_id, () => reportsApi.setShare(accountId, topic.id, share.user_id, next), translate('Permission changed'));
                  }}
                >
                  <option value="view">{translate('Can view')}</option>
                  <option value="edit">{translate('Can edit')}</option>
                </select>
                <button
                  type="button"
                  className="ui-btn"
                  disabled={busy !== null}
                  onClick={() => { void apply(share.user_id, () => reportsApi.removeShare(accountId, topic.id, share.user_id), translate('Sharing removed')); }}
                >
                  {translate('Remove')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {open.length > 0 ? (
        <form className="rp-share-add" onSubmit={add}>
          <div className="ui-field">
            <label htmlFor={`${ids}-person`}>{translate('Share with')}</label>
            <select id={`${ids}-person`} className="ui-select" value={pick} onChange={(e) => setPick(e.target.value)}>
              <option value="">{translate('Choose a person')}</option>
              {open.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
            </select>
          </div>
          <select className="ui-select rp-select-compact" aria-label={translate('Permission')} value={permission}
            onChange={(e) => setPermission(e.target.value as Permission)}>
            <option value="view">{translate('Can view')}</option>
            <option value="edit">{translate('Can edit')}</option>
          </select>
          <button type="submit" className="ui-btn ui-btn-primary" disabled={!pick || busy !== null}>{translate('Share')}</button>
        </form>
      ) : (
        <div className="ui-section-note">
          {candidates.length === 0 ? translate('There is no one else to share with yet.') : translate('Everyone who can be added already has access.')}
        </div>
      )}
    </section>
  );
}
