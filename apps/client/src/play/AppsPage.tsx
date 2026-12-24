import { getLocaleTag, t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { relativeAge } from '../wellness/logic';
import { PageHeader, StateView, Tag, useLoad } from '../wellness/ui';
import { playApi } from './api';
import { formatCount, formatLength } from './logic';
import { Rate } from './metrics';
import { PlayEmpty, PlayLoadError } from './parts';
import type { PlayAppRow } from './types';

const WEEK_MS = 7 * 86_400_000;

/** What a game's collection is doing right now, as a glyph and words. */
function collectionState(app: PlayAppRow): { tone: 'ok' | 'wait' | 'off' | 'neutral'; glyph: string; label: string; hint: string } {
  if (!app.enabled) return { tone: 'off', glyph: '○', label: t('Collection is off'), hint: t('This game is registered but set not to collect.') };
  if (app.keys.client + app.keys.server === 0) {
    return { tone: 'wait', glyph: '…', label: t('No ingest key yet'), hint: t('Ask an AWB session on your Runtime Host to issue an ingest key for this game, then build the game with it.') };
  }
  if (!app.last_event_at) {
    return { tone: 'wait', glyph: '…', label: t('Waiting for the first session'), hint: t('Nothing has arrived yet. Run a build that has the play analytics SDK and this game\'s key.') };
  }
  if (Date.now() - Date.parse(app.last_event_at) > WEEK_MS) {
    return { tone: 'neutral', glyph: '◷', label: t('Last received {age}', { age: relativeAge(app.last_event_at) }), hint: '' };
  }
  return { tone: 'ok', glyph: '●', label: t('Receiving · last {age}', { age: relativeAge(app.last_event_at) }), hint: '' };
}

/** How to get the first game in: registration is done by the account owner's own session, not on this page. */
function GettingStarted() {
  useLocale();
  return <PlayEmpty title={t('No game is collecting play data yet')}>
    <p className="pa-steps-lead">{t('Three steps bring a game here:')}</p>
    <ol className="pa-steps">
      <li>{t('In an AWB session on your Runtime Host, ask the agent to register the game for play analytics. Only the account owner\'s session can register one.')}</li>
      <li>{t('Ask the same session for an ingest key for development builds, and add the play analytics SDK to the game with that key.')}</li>
      <li>{t('Run the game once. The session appears here within a minute. Development builds show when "Counted" is set to "Everything received".')}</li>
    </ol>
  </PlayEmpty>;
}

export default function AppsPage({ projectId, accountId }: { projectId?: string; accountId?: string }) {
  useLocale();
  const { availableAccounts } = useAuth();
  const apps = useLoad(() => playApi.apps(), []);
  const date = new Intl.DateTimeFormat(getLocaleTag(), { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const rows = (apps.data ?? []).filter(app => !projectId || (app.project_id === projectId && app.account_id === accountId));
  // The owning account is named only when the list spans more than one.
  const manyAccounts = new Set(rows.map(app => app.account_id)).size > 1;
  const accountName = (id: string) => availableAccounts.find(account => account.id === id)?.name ?? '';

  return <div className={projectId ? 'wl-stack' : 'wl-page'} data-testid="play-apps">
    {!projectId && <PageHeader title={t('Play analytics')}
      description={t('See where players stop and who comes back. Each install counts as one player.')} />}
    {apps.error && !apps.data ? <PlayLoadError error={apps.error} onRetry={apps.reload} />
      : !apps.data ? <StateView kind="loading" title={t('Loading play analytics…')} />
        : rows.length === 0 ? <GettingStarted />
          : <ul className={`pa-apps${apps.loading ? ' is-refreshing' : ''}`} aria-busy={apps.loading || undefined}>
            {rows.map(app => {
              const state = collectionState(app);
              const others = app.week.all_sessions - app.week.sessions;
              return <li key={app.id} className="wl-card pa-app" data-testid={`play-app-${app.app_key}`}>
                <div className="pa-app-head">
                  <div className="pa-app-titles">
                    <h2><Link to={`/play/${app.id}`}>{app.name}</Link></h2>
                    <p className="pa-app-meta">
                      <span className="wl-mono">{app.app_key}</span>
                      {app.project_name && <span>{app.project_name}</span>}
                      {manyAccounts && accountName(app.account_id) && <span>{accountName(app.account_id)}</span>}
                    </p>
                  </div>
                  <Tag tone={state.tone} glyph={state.glyph}>{state.label}</Tag>
                </div>
                {state.hint && <p className="wl-muted">{state.hint}</p>}
                <div className="pa-app-figures">
                  <p className="pa-app-caption" id={`play-week-${app.id}`}>{t('Last 7 days, players on shipped builds')}</p>
                  <dl className="pa-app-week" aria-labelledby={`play-week-${app.id}`}>
                    <div><dt>{t('Sessions')}</dt><dd>{formatCount(app.week.sessions)}</dd></div>
                    <div><dt>{t('Players')}</dt><dd>{formatCount(app.week.active_installs)}</dd></div>
                    <div><dt>{t('Play time')}</dt><dd>{app.week.sessions ? formatLength(app.week.active_ms_sum) : '—'}</dd></div>
                  </dl>
                </div>
                {app.retention && <div className="pa-app-figures pa-app-retention" data-testid="play-list-retention">
                  <p className="pa-app-caption" id={`play-return-${app.id}`}>{t('New players · 30 days through {date}', { date: date.format(new Date(app.retention.to)) })}</p>
                  <dl aria-labelledby={`play-return-${app.id}`}>
                    <div><dt>D1</dt><dd><Rate value={app.retention.d1} /></dd></div>
                    <div><dt>D7</dt><dd><Rate value={app.retention.d7} /></dd></div>
                  </dl>
                </div>}
                <div className="pa-app-foot">
                  {others > 0 && <p className="wl-footnote">
                    {app.week.sessions === 0
                      ? t('No player sessions this week. {n} came from team machines, development builds or agents.', { n: formatCount(others) })
                      : t('{n} more came from team machines, development builds or agents.', { n: formatCount(others) })}
                  </p>}
                  <Link className="wl-btn is-small" to={`/play/${app.id}${app.week.sessions === 0 && others > 0 ? '?who=everyone' : ''}`}>
                    {t('Open')}<span className="wl-visually-hidden"> {app.name}</span>
                  </Link>
                </div>
              </li>;
            })}
          </ul>}
  </div>;
}
