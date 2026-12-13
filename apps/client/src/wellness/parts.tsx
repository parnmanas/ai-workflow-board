import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React from 'react';
import { Link } from 'react-router-dom';
import { wellnessApi } from './api';
import { activityGlyph, appName, distinctApps, formatClock, formatDay, formatDistance, formatDuration, formatPace, workoutTitle } from './logic';
import type { AppsResponse, WellnessApp, WellnessRoute, Workout } from './types';
import { useLoad, useWellness } from './ui';

/** The app catalog (names and routes) is product data shared by every page; one request per visit. */
let catalog: Promise<Pick<AppsResponse, 'apps' | 'routes'>> | null = null;
export function loadCatalog(accountId: string): Promise<Pick<AppsResponse, 'apps' | 'routes'>> {
  if (!catalog) catalog = wellnessApi.apps(accountId).then(({ apps, routes }) => ({ apps, routes })).catch(error => { catalog = null; throw error; });
  return catalog;
}
/** Tests reset the cached catalog between mounts. */
export function resetCatalog(): void { catalog = null; }

export function useCatalog(): { apps: WellnessApp[]; routes: WellnessRoute[] } {
  const { accountId } = useWellness();
  const loaded = useLoad(() => loadCatalog(accountId), [accountId]);
  return { apps: loaded.data?.apps ?? [], routes: loaded.data?.routes ?? [] };
}

/** "Garmin Connect · Samsung Health" — where the values on a card came from. */
export function SourceLine({ sources, apps, prefix }: { sources: ReadonlyArray<{ source_app: string }>; apps: readonly WellnessApp[]; prefix?: string }) {
  useLocale();
  const names = distinctApps(sources).map(id => appName(id, apps));
  if (!names.length) return null;
  return <p className="wl-source-line"><span className="wl-visually-hidden">{prefix ?? t('Source apps:')} </span>{names.join(' · ')}</p>;
}

export function WorkoutRow({ workout, apps, showDate = true }: { workout: Workout; apps: readonly WellnessApp[]; showDate?: boolean }) {
  useLocale();
  const pace = formatPace(workout);
  const facts = [
    showDate ? `${formatDay(workout.local_date, { month: 'short', day: 'numeric', weekday: 'short' })} ${formatClock(workout.start_at, workout.utc_offset_minutes)}` : formatClock(workout.start_at, workout.utc_offset_minutes),
    formatDuration(workout.moving_seconds || workout.duration_seconds),
    workout.distance_m ? formatDistance(workout.distance_m) : '',
    pace,
  ].filter(Boolean);
  const names = distinctApps(workout.sources).map(id => appName(id, apps));
  return <li className="wl-workout-row">
    <span className="wl-activity-glyph" aria-hidden="true">{activityGlyph(workout.activity_type)}</span>
    <div className="wl-workout-main">
      <Link className="wl-workout-title" to={`/wellness/workouts/${encodeURIComponent(workout.id)}`}>{workoutTitle(workout)}</Link>
      {/* Each fact wraps as a whole, so a pace never splits into "4:56" and "/km". */}
      <p className="wl-workout-facts">{facts.map((fact, i) => <React.Fragment key={i}>{i > 0 && ' · '}<span className="wl-fact">{fact}</span></React.Fragment>)}</p>
    </div>
    <div className="wl-workout-side">
      {workout.avg_hr ? <span className="wl-workout-hr"><span aria-hidden="true">♥ </span>{t('{n} bpm', { n: Math.round(workout.avg_hr) })}</span> : null}
      <span className="wl-workout-apps">{names.join(' · ')}</span>
    </div>
  </li>;
}
