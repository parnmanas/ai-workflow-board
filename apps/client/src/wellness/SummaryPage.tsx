import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { wellnessApi } from './api';
import { ChartCard, ChartTable, SleepStages, TrendChart, type SeriesPoint } from './charts';
import { addDays, appName, distinctApps, formatClock, formatDay, formatDistance, formatDuration, formatNumber, localToday } from './logic';
import { SourceLine, WorkoutRow, useCatalog } from './parts';
import type { Overview, ResolvedValue, WellnessApp } from './types';
import { LoadError, PageHeader, StateView, useLoad, useWellness } from './ui';

interface TileDef { key: string; label: () => string; format(value: number): string }
const TILES: TileDef[] = [
  { key: 'steps', label: () => t('Steps'), format: v => formatNumber(v) },
  { key: 'active_minutes', label: () => t('Active time'), format: v => formatDuration(v * 60) },
  { key: 'active_kcal', label: () => t('Active calories'), format: v => `${formatNumber(v)} kcal` },
  { key: 'resting_hr', label: () => t('Resting heart rate'), format: v => t('{n} bpm', { n: formatNumber(v) }) },
  { key: 'hrv', label: () => t('HRV'), format: v => `${formatNumber(v)} ms` },
];
const BODY: TileDef[] = [
  { key: 'weight', label: () => t('Weight'), format: v => `${formatNumber(v, 1)} kg` },
  { key: 'body_fat', label: () => t('Body fat'), format: v => `${formatNumber(v, 1)}%` },
  { key: 'muscle_mass', label: () => t('Muscle mass'), format: v => `${formatNumber(v, 1)} kg` },
  { key: 'lean_mass', label: () => t('Lean mass'), format: v => `${formatNumber(v, 1)} kg` },
  { key: 'bone_mass', label: () => t('Bone mass'), format: v => `${formatNumber(v, 1)} kg` },
  { key: 'bmi', label: () => t('BMI'), format: v => formatNumber(v, 1) },
  { key: 'vo2max', label: () => t('VO2 max'), format: v => formatNumber(v, 1) },
];

/**
 * One figure with where it came from. Several apps → the list of each app's value (`value`), or just their
 * names when only one value is known (`names`, e.g. the chosen night of sleep).
 */
function Tile({ label, value, format, apps, names }: { label: string; value: ResolvedValue | undefined; format(value: number): string; apps: readonly WellnessApp[]; names?: string[] }) {
  useLocale();
  const sources = value?.sources ?? [];
  const sourceText = names ?? (sources.length <= 1 ? [appName(sources[0]?.source_app ?? '', apps)] : null);
  return <div className="wl-tile">
    <span className="wl-tile-label">{label}</span>
    <span className={`wl-tile-value${value ? '' : ' is-empty'}`}>{value ? format(value.value) : '—'}</span>
    {!value ? <span className="wl-tile-source">{t('No record')}</span>
      : sourceText ? <span className="wl-tile-source">{sourceText.join(' · ')}</span>
        : <details className="wl-tile-sources">
          <summary>{t('{app} and {n} more', { app: appName(sources[0].source_app, apps), n: sources.length - 1 })}</summary>
          <ul>{sources.map(source => <li key={`${source.connection_id}|${source.source_app}`}>
            <span>{appName(source.source_app, apps)}</span><span className="wl-num">{format(source.value)}</span>
          </li>)}</ul>
        </details>}
  </div>;
}

function SleepCard({ overview, apps }: { overview: Overview; apps: readonly WellnessApp[] }) {
  useLocale();
  const night = overview.sleep;
  return <section className="wl-card" aria-labelledby="wl-sleep-title">
    <div className="wl-card-head">
      <h2 id="wl-sleep-title">{t('Last night')}</h2>
      {night && <span className="wl-muted">{formatClock(night.start_at, night.utc_offset_minutes)}–{formatClock(night.end_at, night.utc_offset_minutes)}</span>}
    </div>
    {!night ? <p className="wl-muted">{t('No sleep recorded for last night.')}</p> : <>
      <div className="wl-figure-row">
        <div><span className="wl-figure">{formatDuration(night.asleep_seconds)}</span><span className="wl-figure-label">{t('Asleep')}</span></div>
        {night.score !== null && <div><span className="wl-figure is-small">{formatNumber(night.score)}</span><span className="wl-figure-label">{t('Sleep score')}</span></div>}
        {night.avg_hr !== null && <div><span className="wl-figure is-small">{formatNumber(night.avg_hr)}</span><span className="wl-figure-label">{t('Average heart rate')}</span></div>}
      </div>
      <SleepStages night={night} />
      <SourceLine sources={night.sources} apps={apps} />
    </>}
  </section>;
}

function BodyCard({ overview, apps }: { overview: Overview; apps: readonly WellnessApp[] }) {
  useLocale();
  const rows = BODY.filter(row => overview.body[row.key]);
  const pressure = overview.body.bp_systolic && overview.body.bp_diastolic ? { sys: overview.body.bp_systolic, dia: overview.body.bp_diastolic } : null;
  return <section className="wl-card" aria-labelledby="wl-body-title">
    <div className="wl-card-head"><h2 id="wl-body-title">{t('Body')}</h2><span className="wl-muted">{t('Latest measurement')}</span></div>
    {!rows.length && !pressure ? <p className="wl-muted">{t('Connect a scale or blood pressure app to see body measurements here.')}</p>
      : <dl className="wl-facts">
        {rows.map(row => { const value = overview.body[row.key]!; return <div key={row.key}>
          <dt>{row.label()}</dt>
          <dd><strong>{row.format(value.value)}</strong><small>{formatDay(value.date, { month: 'short', day: 'numeric' })} · {appName(value.sources[0]?.source_app ?? '', apps)}</small></dd>
        </div>; })}
        {pressure && <div>
          <dt>{t('Blood pressure')}</dt>
          <dd><strong>{formatNumber(pressure.sys.value)}/{formatNumber(pressure.dia.value)} mmHg</strong><small>{formatDay(pressure.sys.date, { month: 'short', day: 'numeric' })} · {appName(pressure.sys.sources[0]?.source_app ?? '', apps)}</small></dd>
        </div>}
      </dl>}
  </section>;
}

function WeekSection({ overview }: { overview: Overview }) {
  useLocale();
  const { week, date } = overview;
  const steps: SeriesPoint[] = week.days.map(day => ({ date: day.date, value: day.steps }));
  const sleep: SeriesPoint[] = week.days.map(day => ({ date: day.date, value: day.sleep_seconds === null ? null : Math.round(day.sleep_seconds / 36) / 100 }));
  const hours = (v: number) => formatDuration(v * 3600);
  return <section className="wl-section" aria-labelledby="wl-week-title">
    <div className="wl-section-head"><h2 id="wl-week-title">{t('Last 7 days')}</h2>
      <Link className="wl-link" to="/wellness/trends">{t('Trends')} →</Link></div>
    <dl className="wl-stats">
      <div><dt>{t('Average steps')}</dt><dd>{week.steps_average === null ? '—' : formatNumber(week.steps_average)}</dd></div>
      <div><dt>{t('Average sleep')}</dt><dd>{week.sleep_average_seconds === null ? '—' : formatDuration(week.sleep_average_seconds)}</dd></div>
      <div><dt>{t('Workouts')}</dt><dd>{formatNumber(week.workout_count)}</dd></div>
      <div><dt>{t('Workout time')}</dt><dd>{week.workout_seconds ? formatDuration(week.workout_seconds) : '—'}</dd></div>
    </dl>
    <div className="wl-chart-grid">
      <ChartCard title={t('Daily steps')} testId="wl-week-steps" table={<ChartTable title={t('Daily steps')} points={steps} format={v => formatNumber(v)} />}>
        <TrendChart title={t('Daily steps')} points={steps} format={v => formatNumber(v)} labelDate={date} height={120} />
      </ChartCard>
      <ChartCard title={t('Sleep per night')} table={<ChartTable title={t('Sleep per night')} points={sleep} format={hours} />}>
        <TrendChart title={t('Sleep per night')} points={sleep} format={hours} labelDate={date} height={120} unit={t('hours (axis unit)')} />
      </ChartCard>
    </div>
    {week.workout_distance_m > 0 && <p className="wl-muted">{t('Distance in workouts: {d}', { d: formatDistance(week.workout_distance_m) })}</p>}
  </section>;
}

export default function SummaryPage() {
  useLocale();
  const { accountId } = useWellness();
  const today = localToday();
  const [date, setDate] = useState(today);
  const overview = useLoad(() => wellnessApi.overview(accountId, date), [accountId, date]);
  const { apps } = useCatalog();
  const data = overview.data;
  const heading = date === today ? t('Today') : formatDay(date, { month: 'long', day: 'numeric', weekday: 'short' });
  const todayApps = data ? distinctApps([
    ...Object.values(data.metrics).flatMap(value => value?.sources ?? []), ...(data.sleep?.sources ?? []), ...data.workouts_today.flatMap(w => w.sources),
  ]).map(id => appName(id, apps)) : [];

  return <div className="wl-page" data-testid="wellness-summary">
    <PageHeader title={heading}
      description={date === today ? formatDay(date, { month: 'long', day: 'numeric', weekday: 'long' }) : undefined}
      actions={<div className="wl-stepper" role="group" aria-label={t('Day')}>
        <button type="button" className="wl-icon-btn is-bordered" onClick={() => setDate(addDays(date, -1))} aria-label={t('Previous day')}>‹</button>
        {date !== today && <button type="button" className="wl-btn" onClick={() => setDate(today)}>{t('Today')}</button>}
        <button type="button" className="wl-icon-btn is-bordered" onClick={() => setDate(addDays(date, 1))} disabled={date >= today} aria-label={t('Next day')}>›</button>
      </div>} />
    {overview.error && !data ? <LoadError error={overview.error} onRetry={overview.reload} />
      : !data ? <StateView kind="loading" title={t('Loading health data…')} />
        : !data.has_data ? <StateView kind="empty" title={t('Nothing gathered yet')}
          message={t('Health gathers what the apps you already use record: Garmin, Samsung Health and other apps through Health Connect, Apple Health (Nike Run Club included), and files exported from Strava and other services.')}
          action={<Link className="wl-btn is-primary" to="/wellness/apps">{t('Connect apps')}</Link>} />
          : <div className={`wl-stack${overview.loading ? ' is-refreshing' : ''}`} aria-busy={overview.loading || undefined}>
            <section aria-labelledby="wl-today-title" className="wl-section">
              <div className="wl-section-head">
                <h2 id="wl-today-title" className="wl-visually-hidden">{t('Daily totals')}</h2>
                {todayApps.length > 0 && <p className="wl-source-summary">{t('Gathered from {apps}', { apps: todayApps.join(' · ') })}</p>}
              </div>
              <div className="wl-tiles">
                {TILES.map(tile => <Tile key={tile.key} label={tile.label()} value={data.metrics[tile.key]} format={tile.format} apps={apps} />)}
                <Tile label={t('Sleep')} value={data.sleep ? { value: data.sleep.asleep_seconds, at: null, date: data.sleep.local_date, sources: [] } : undefined}
                  names={data.sleep ? distinctApps(data.sleep.sources).map(id => appName(id, apps)) : undefined} format={v => formatDuration(v)} apps={apps} />
              </div>
              <p className="wl-footnote">{t('When several apps report the same day, totals use the largest value and measurements the latest one.')}</p>
            </section>
            <div className="wl-grid-2">
              <SleepCard overview={data} apps={apps} />
              <BodyCard overview={data} apps={apps} />
            </div>
            <WeekSection overview={data} />
            <section className="wl-section" aria-labelledby="wl-recent-title">
              <div className="wl-section-head"><h2 id="wl-recent-title">{t('Recent workouts')}</h2>
                <Link className="wl-link" to="/wellness/workouts">{t('All workouts')} →</Link></div>
              {data.recent_workouts.length
                ? <ul className="wl-list">{data.recent_workouts.map(workout => <WorkoutRow key={workout.id} workout={workout} apps={apps} />)}</ul>
                : <p className="wl-muted">{t('No workouts yet.')}</p>}
            </section>
          </div>}
  </div>;
}
