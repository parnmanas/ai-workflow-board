import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { wellnessApi } from './api';
import { RouteOutline } from './charts';
import {
  ACTIVITY_TYPES, activityGlyph, activityLabel, appName, formatClock, formatDay, formatDistance, formatDuration, formatNumber, formatPace, routeName, workoutTitle,
} from './logic';
import { WorkoutRow, useCatalog } from './parts';
import type { Workout } from './types';
import { LoadError, PageHeader, StateView, useLoad, useWellness } from './ui';

/** Workouts from every app, newest first. The same workout reported by several apps is one row. */
export function WorkoutsPage() {
  useLocale();
  const { accountId } = useWellness();
  const { apps } = useCatalog();
  const [params, setParams] = useSearchParams();
  const type = ACTIVITY_TYPES.includes(params.get('type') || '') ? params.get('type')! : '';
  const first = useLoad(() => wellnessApi.workouts(accountId, { type: type || undefined, limit: 30 }), [accountId, type]);
  const [more, setMore] = useState<{ workouts: Workout[]; next: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState('');
  useEffect(() => { setMore(null); setMoreError(''); }, [first.data]);
  const workouts = [...(first.data?.workouts ?? []), ...(more?.workouts ?? [])];
  const next = more ? more.next : first.data?.next_before ?? null;
  const loadMore = async () => {
    if (!next) return;
    setLoadingMore(true); setMoreError('');
    try {
      const page = await wellnessApi.workouts(accountId, { type: type || undefined, before: next, limit: 30 });
      setMore(previous => ({ workouts: [...(previous?.workouts ?? []), ...page.workouts], next: page.next_before }));
    } catch (error) { setMoreError((error as Error).message); }
    finally { setLoadingMore(false); }
  };

  return <div className="wl-page" data-testid="wellness-workouts">
    <PageHeader title={t('Workouts')} description={t('From every connected app. A workout that reached AWB through several apps is shown once.')} />
    <div className="wl-filter-row">
      <label className="wl-select-label">
        <span>{t('Activity type')}</span>
        <select className="wl-input wl-select" value={type} onChange={event => setParams(previous => {
          const nextParams = new URLSearchParams(previous);
          if (event.target.value) nextParams.set('type', event.target.value); else nextParams.delete('type');
          return nextParams;
        }, { replace: true })}>
          <option value="">{t('All activities')}</option>
          {ACTIVITY_TYPES.filter(key => key !== 'other').map(key => <option key={key} value={key}>{activityLabel(key)}</option>)}
          <option value="other">{activityLabel('other')}</option>
        </select>
      </label>
    </div>
    {first.error && !first.data ? <LoadError error={first.error} onRetry={first.reload} />
      : !first.data ? <StateView kind="loading" title={t('Loading health data…')} />
        : !workouts.length ? <StateView kind="empty" title={type ? t('No {activity} workouts yet', { activity: activityLabel(type) }) : t('No workouts yet.')}
          message={t('Workouts arrive from connected apps and imported files.')} action={<Link className="wl-btn" to="/wellness/apps">{t('Connected apps')}</Link>} />
          : <>
            <ul className={`wl-list${first.loading ? ' is-refreshing' : ''}`}>{workouts.map(workout => <WorkoutRow key={workout.id} workout={workout} apps={apps} />)}</ul>
            {moreError && <p className="wl-form-error" role="alert">{moreError}</p>}
            {next && <button type="button" className="wl-btn wl-load-more" onClick={loadMore} disabled={loadingMore}>{loadingMore ? t('Loading…') : t('Show older workouts')}</button>}
          </>}
  </div>;
}

function Fact({ label, value }: { label: string; value: string }) {
  if (!value || value === '—') return null;
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

export function WorkoutDetailPage() {
  useLocale();
  const { accountId } = useWellness();
  const { workoutId = '' } = useParams();
  const { apps, routes } = useCatalog();
  const loaded = useLoad(() => wellnessApi.workout(accountId, workoutId), [accountId, workoutId]);
  const workout = loaded.data;
  const back = <Link className="wl-back" to="/wellness/workouts"><span aria-hidden="true">←</span> {t('Workouts')}</Link>;
  if (loaded.error && !workout) return <div className="wl-page">{back}<LoadError error={loaded.error} onRetry={loaded.reload} /></div>;
  if (!workout) return <div className="wl-page">{back}<StateView kind="loading" title={t('Loading health data…')} /></div>;
  const when = `${formatDay(workout.local_date, { month: 'long', day: 'numeric', weekday: 'short' })} ${formatClock(workout.start_at, workout.utc_offset_minutes)}–${formatClock(workout.end_at, workout.utc_offset_minutes)}`;
  const moving = workout.moving_seconds && Math.abs(workout.moving_seconds - workout.duration_seconds) > 30 ? formatDuration(workout.moving_seconds) : '';

  return <div className="wl-page" data-testid="wellness-workout">
    <PageHeader back={back} title={workoutTitle(workout)} description={<>
      <span className="wl-activity-glyph is-inline" aria-hidden="true">{activityGlyph(workout.activity_type)}</span>
      {activityLabel(workout.activity_type)} · {when}
    </>} />
    <dl className="wl-stats is-wide">
      <Fact label={t('Duration')} value={formatDuration(workout.duration_seconds)} />
      <Fact label={t('Moving time')} value={moving} />
      <Fact label={t('Distance')} value={formatDistance(workout.distance_m)} />
      <Fact label={workout.activity_type === 'ride' ? t('Average speed') : t('Pace')} value={formatPace(workout)} />
      <Fact label={t('Calories')} value={workout.calories_kcal ? `${formatNumber(workout.calories_kcal)} kcal` : ''} />
      <Fact label={t('Average heart rate')} value={workout.avg_hr ? t('{n} bpm', { n: formatNumber(workout.avg_hr) }) : ''} />
      <Fact label={t('Max heart rate')} value={workout.max_hr ? t('{n} bpm', { n: formatNumber(workout.max_hr) }) : ''} />
      <Fact label={t('Elevation gain')} value={workout.elevation_gain_m ? `${formatNumber(workout.elevation_gain_m)} m` : ''} />
      <Fact label={t('Average cadence')} value={workout.avg_cadence ? formatNumber(workout.avg_cadence) : ''} />
      <Fact label={t('Power')} value={workout.avg_power_w ? `${formatNumber(workout.avg_power_w)} W` : ''} />
      <Fact label={t('Steps')} value={workout.steps ? formatNumber(workout.steps) : ''} />
    </dl>
    <div className="wl-grid-2">
      {workout.route && <section className="wl-card" aria-labelledby="wl-route-title">
        <div className="wl-card-head"><h2 id="wl-route-title">{t('Route')}</h2></div>
        <RouteOutline polyline={workout.route} />
        <p className="wl-footnote">{t('Only the shape is drawn. The location is not sent to a map service.')}</p>
      </section>}
      <section className="wl-card" aria-labelledby="wl-sources-title">
        <div className="wl-card-head"><h2 id="wl-sources-title">{t('Sources')}</h2></div>
        <p className="wl-muted">{workout.sources.length > 1 ? t('{n} records of this workout were merged into one.', { n: workout.sources.length }) : t('One record.')}</p>
        <ul className="wl-source-list">
          {workout.sources.map(source => { const app = appName(source.source_app, apps); const via = routeName(source.provider, routes); return <li key={source.id}>
            <strong>{app}</strong>
            {/* A direct connection is the app itself ("Garmin Connect through Garmin Connect" says nothing). */}
            {via !== app && <span className="wl-muted">{t('through {route}', { route: via })}</span>}
            {source.source_url && /^https:\/\//.test(source.source_url) && <a href={source.source_url} target="_blank" rel="noopener noreferrer">{t('Open in the app')}</a>}
          </li>; })}
        </ul>
        {workout.device && <p className="wl-muted">{t('Device: {device}', { device: workout.device })}</p>}
      </section>
    </div>
  </div>;
}
