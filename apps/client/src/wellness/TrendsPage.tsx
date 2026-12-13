import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React from 'react';
import { useSearchParams } from 'react-router-dom';
import { wellnessApi } from './api';
import { ChartCard, ChartTable, TrendChart, type SeriesPoint } from './charts';
import { addDays, bucketPoints, formatDuration, formatNumber, localToday, type Bucket } from './logic';
import type { WellnessDay } from './types';
import { LoadError, PageHeader, StateView, useLoad, useWellness } from './ui';

const RANGES = [7, 30, 90, 365] as const;
type Range = typeof RANGES[number];

interface MetricDef {
  key: string;
  title: () => string;
  /** Columns for daily totals, a line for measurements. */
  kind: 'columns' | 'line';
  value(day: WellnessDay): number | null;
  format(value: number): string;
  /** The one-line summary under the title: an average for totals, the latest value for measurements. */
  summary: 'average' | 'latest';
  /** Unit above the value axis; counts have none. */
  unit: () => string;
}
const hours = (v: number) => formatDuration(v * 3600);
const none = () => '';
const minutes = () => t('min (axis unit)');
const METRICS: MetricDef[] = [
  { key: 'steps', title: () => t('Daily steps'), kind: 'columns', value: d => d.steps, format: v => formatNumber(v), summary: 'average', unit: none },
  { key: 'sleep', title: () => t('Sleep per night'), kind: 'columns', value: d => d.sleep_seconds === null ? null : Math.round(d.sleep_seconds / 36) / 100, format: hours, summary: 'average', unit: () => t('hours (axis unit)') },
  { key: 'active', title: () => t('Active time per day'), kind: 'columns', value: d => d.active_minutes, format: v => formatDuration(v * 60), summary: 'average', unit: minutes },
  { key: 'workouts', title: () => t('Workout time per day'), kind: 'columns', value: d => d.workout_count ? Math.round(d.workout_seconds / 60) : null, format: v => formatDuration(v * 60), summary: 'average', unit: minutes },
  { key: 'resting_hr', title: () => t('Resting heart rate'), kind: 'line', value: d => d.resting_hr, format: v => t('{n} bpm', { n: formatNumber(v) }), summary: 'latest', unit: () => 'bpm' },
  { key: 'hrv', title: () => t('HRV'), kind: 'line', value: d => d.hrv, format: v => `${formatNumber(v)} ms`, summary: 'latest', unit: () => 'ms' },
  { key: 'weight', title: () => t('Weight'), kind: 'line', value: d => d.weight, format: v => `${formatNumber(v, 1)} kg`, summary: 'latest', unit: () => 'kg' },
];

function rangeLabel(days: Range): string {
  return days === 365 ? t('1 year') : t('{n} days', { n: days });
}

export default function TrendsPage() {
  useLocale();
  const { accountId } = useWellness();
  const [params, setParams] = useSearchParams();
  const requested = Number(params.get('range'));
  const range: Range = (RANGES as readonly number[]).includes(requested) ? requested as Range : 30;
  const to = localToday();
  const from = addDays(to, -(range - 1));
  const trends = useLoad(() => wellnessApi.trends(accountId, from, to), [accountId, from, to]);
  const days = trends.data?.days ?? [];
  // A day per point up to a month; 90 days by week and a year by month, each point the average of its days.
  const bucket: Bucket = range >= 365 ? 'month' : range >= 90 ? 'week' : 'day';
  const charts = METRICS.map(metric => {
    const daily: SeriesPoint[] = days.map(day => ({ date: day.date, value: metric.value(day) }));
    const values = daily.map(p => p.value).filter((v): v is number => v !== null);
    return { metric, points: bucketPoints(daily, bucket), values };
  });
  const shown = charts.filter(chart => chart.values.length);
  const empty = charts.filter(chart => !chart.values.length);

  return <div className="wl-page" data-testid="wellness-trends">
    <PageHeader title={t('Trends')} description={t('Daily values from every connected app, one value per day.')} />
    <div className="wl-filter-row">
      <div className="wl-segmented" role="radiogroup" aria-label={t('Period')}>
        {RANGES.map(days => <button key={days} type="button" role="radio" aria-checked={range === days} className={range === days ? 'is-selected' : ''}
          onClick={() => setParams(previous => { const next = new URLSearchParams(previous); next.set('range', String(days)); return next; }, { replace: true })}>
          {rangeLabel(days)}
        </button>)}
      </div>
      {bucket !== 'day' && <p className="wl-muted wl-filter-note">{bucket === 'week'
        ? t('Each value is the average of the days with records in that week.') : t('Each value is the average of the days with records in that month.')}</p>}
    </div>
    {trends.error && !trends.data ? <LoadError error={trends.error} onRetry={trends.reload} />
      : !trends.data ? <StateView kind="loading" title={t('Loading health data…')} />
        : !shown.length ? <StateView kind="empty" title={t('No records in this period')} message={t('Connect apps or pick a longer period.')} />
          : <div className={`wl-stack${trends.loading ? ' is-refreshing' : ''}`} aria-busy={trends.loading || undefined}>
            <div className="wl-chart-grid">
              {shown.map(({ metric, points, values }) => {
                const summary = metric.summary === 'average'
                  ? t('Average {value}', { value: metric.format(values.reduce((sum, v) => sum + v, 0) / values.length) })
                  : t('Latest {value}', { value: metric.format(values[values.length - 1]) });
                return <ChartCard key={metric.key} title={metric.title()} summary={summary} testId={`wl-trend-${metric.key}`}
                  table={<ChartTable title={metric.title()} points={points} format={metric.format} bucket={bucket} />}>
                  <TrendChart title={metric.title()} points={points} format={metric.format} kind={metric.kind} unit={metric.unit()} bucket={bucket} valueLabel={bucket === 'day'} />
                </ChartCard>;
              })}
            </div>
            {empty.length > 0 && <p className="wl-footnote">{t('No records in this period: {list}', { list: empty.map(chart => chart.metric.title()).join(', ') })}</p>}
          </div>}
  </div>;
}
