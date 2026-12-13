import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { bucketLabel, decodePolyline, formatDay, formatDuration, formatNumber, formatTick, niceTicks, routePath, weekdayShort, type Bucket } from './logic';
import type { SleepNight } from './types';

/*
 * Charts for the Health workspace, drawn as plain SVG from the data (no chart library).
 * Marks follow the data-viz specs: columns ≤ 24px with 4px rounded data ends square at the baseline,
 * 2px lines, ≥ 8px end dots with a 2px surface ring, hairline solid grid, one axis, selective direct
 * labels (the latest value only). Every chart has a table twin; hover and keyboard focus show the
 * same readout. Colours come from the --wl-* tokens (single series: one hue; sleep stages: one ordinal ramp).
 */

export interface SeriesPoint { date: string; value: number | null }

function useWidth<T extends HTMLElement>(fallback = 320): [React.RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setWidth(Math.round(element.getBoundingClientRect().width) || element.clientWidth || fallback);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fallback]);
  return [ref, width || fallback];
}

/** Column path: 4px rounded data end, square at the baseline. */
function columnPath(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, w / 2, h);
  return `M${x} ${y + h}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + h}Z`;
}

export interface TrendChartProps {
  /** What the chart shows ("Daily steps") — its accessible name and the table caption. */
  title: string;
  points: SeriesPoint[];
  format(value: number): string;
  kind?: 'columns' | 'line';
  /** Plot height; the x-axis band is added below it so the card never scrolls. */
  height?: number;
  /** Highlight one date (today) with a label. Defaults to the latest value. */
  labelDate?: string;
  /** Unit written above the value axis (bpm, kg, hours …); none for counts such as steps. */
  unit?: string;
  /** What one point stands for: a day, or the average of a week or a month (logic.ts bucketPoints). */
  bucket?: Bucket;
  /** Write the latest value on the chart. Off where the card's summary already says it differently (averaged points). */
  valueLabel?: boolean;
}

/** Rough text width for placing a label: CJK glyphs are about one em wide, Latin about 0.6 em. */
function textWidth(text: string, size: number): number {
  let width = 0;
  for (const ch of text) width += /[ᄀ-ᇿ⺀-鿿가-힯豈-﫿＀-￯]/.test(ch) ? size : size * 0.6;
  return width;
}

/** One-series trend: columns for daily totals, a line for measurements. */
export function TrendChart({ title, points, format, kind = 'columns', height = 160, labelDate, unit, bucket = 'day', valueLabel = true }: TrendChartProps) {
  useLocale();
  const [wrapRef, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const descId = useId();
  const n = points.length;
  const values = points.map(p => p.value).filter((v): v is number => v !== null && Number.isFinite(v));
  const margin = { top: 22, right: 12, bottom: 26, left: 44 };
  const plotW = Math.max(40, width - margin.left - margin.right);
  const ticks = useMemo(() => {
    if (!values.length) return [0, 1];
    return kind === 'columns' ? niceTicks(0, Math.max(...values), 4) : niceTicks(Math.min(...values), Math.max(...values), 4);
  }, [values.join(','), kind]); // eslint-disable-line react-hooks/exhaustive-deps
  const lo = ticks[0]; const hi = ticks[ticks.length - 1];
  const compact = Math.max(Math.abs(lo), Math.abs(hi)) >= 10_000;
  const y = (v: number) => margin.top + height - ((v - lo) / (hi - lo || 1)) * height;
  const band = plotW / Math.max(1, n);
  const x = (i: number) => kind === 'columns' ? margin.left + band * (i + 0.5) : margin.left + (n === 1 ? plotW / 2 : (plotW * i) / (n - 1));
  const barW = Math.max(2, Math.min(24, band * 0.62));
  const lastIndex = (() => { for (let i = n - 1; i >= 0; i--) if (points[i].value !== null) return i; return -1; })();
  const labelIndex = labelDate ? points.findIndex(p => p.date === labelDate && p.value !== null) : lastIndex;
  const weekdays = bucket === 'day' && n <= 7;
  const maxLabels = Math.max(2, Math.floor(plotW / (weekdays ? 28 : bucket === 'month' ? 44 : 64)));
  const labelEvery = Math.max(1, Math.ceil(n / maxLabels));
  const xLabel = (i: number) => weekdays ? weekdayShort(points[i].date)
    : formatDay(points[i].date, bucket === 'month' ? { month: 'short' } : { month: 'numeric', day: 'numeric' });
  const showX = (i: number) => weekdays || i === 0 || i === n - 1 || (i % labelEvery === 0 && i < n - labelEvery / 2 && i > labelEvery / 2);

  // Measurements are not taken every day (people weigh in now and then), so the line joins the values there are.
  // Each value gets a dot while there is room for one.
  const linePoints: Array<[number, number]> = kind === 'line' ? points.flatMap((p, i) => p.value === null ? [] : [[x(i), y(p.value)] as [number, number]]) : [];
  const dotted = linePoints.length <= Math.max(2, Math.floor(plotW / 24));

  // The latest value is labelled once, above every mark it would otherwise cover.
  const labelText = labelIndex >= 0 ? format(points[labelIndex].value!) : '';
  const labelW = textWidth(labelText, 12) + 6;
  const labelX = labelIndex >= 0 ? Math.min(Math.max(x(labelIndex), margin.left + labelW / 2), width - margin.right - labelW / 2) : 0;
  let labelY = 0;
  if (labelIndex >= 0) {
    const reach = labelW / 2 + (kind === 'columns' ? barW / 2 : plotW / Math.max(1, n - 1));
    let top = y(points[labelIndex].value!);
    points.forEach((p, i) => { if (p.value !== null && Math.abs(x(i) - labelX) <= reach) top = Math.min(top, y(p.value)); });
    labelY = Math.max(12, top - 8);
  }
  const pick = (clientX: number, rect: DOMRect) => {
    const px = clientX - rect.left - margin.left;
    const index = kind === 'columns' ? Math.floor(px / band) : Math.round((px / plotW) * (n - 1));
    return Math.max(0, Math.min(n - 1, index));
  };
  const shown = active ?? (focused ? (labelIndex >= 0 ? labelIndex : n - 1) : null);
  const onKey = (event: React.KeyboardEvent) => {
    const from = shown ?? (labelIndex >= 0 ? labelIndex : n - 1);
    if (event.key === 'ArrowLeft') { event.preventDefault(); setActive(Math.max(0, from - 1)); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); setActive(Math.min(n - 1, from + 1)); }
    else if (event.key === 'Home') { event.preventDefault(); setActive(0); }
    else if (event.key === 'End') { event.preventDefault(); setActive(n - 1); }
    else if (event.key === 'Escape') setActive(null);
  };
  const totalH = margin.top + height + margin.bottom;
  const tipLeft = shown !== null ? Math.min(Math.max(x(shown), 64), width - 64) : 0;
  const range = values.length ? { n, min: format(Math.min(...values)), max: format(Math.max(...values)) } : null;
  const summary = !range ? t('No records in this period')
    : bucket === 'week' ? t('{n} weeks, {min} to {max}', range) : bucket === 'month' ? t('{n} months, {min} to {max}', range) : t('{n} days, {min} to {max}', range);
  const reading = (i: number) => `${bucketLabel(points[i].date, bucket)}: ${points[i].value === null ? t('No record') : format(points[i].value!)}`;

  return <div className="wl-chart" ref={wrapRef}>
    <div className="wl-chart-plot" tabIndex={0} role="img" aria-label={`${title}. ${summary}`} aria-describedby={descId}
      onKeyDown={onKey} onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setActive(null); }}
      onPointerMove={event => setActive(pick(event.clientX, event.currentTarget.getBoundingClientRect()))} onPointerLeave={() => setActive(null)}>
      <svg width={width} height={totalH} viewBox={`0 0 ${width} ${totalH}`} aria-hidden="true" focusable="false">
        {unit && <text className="wl-axis" x={margin.left - 8} y={10} textAnchor="end">{unit}</text>}
        {ticks.map(tick => <g key={tick}>
          <line className="wl-grid" x1={margin.left} x2={width - margin.right} y1={y(tick)} y2={y(tick)} />
          <text className="wl-axis" x={margin.left - 8} y={y(tick)} dy="0.32em" textAnchor="end">{formatTick(tick, compact)}</text>
        </g>)}
        {points.map((p, i) => showX(i) && <text key={p.date} className="wl-axis" x={x(i)} y={margin.top + height + 18}
          textAnchor={!weekdays && i === 0 ? 'start' : !weekdays && i === n - 1 ? 'end' : 'middle'}
          dx={!weekdays && i === 0 ? -Math.min(band / 2, 8) : !weekdays && i === n - 1 ? Math.min(band / 2, 8) : 0}>{xLabel(i)}</text>)}
        {kind === 'columns' && points.map((p, i) => p.value !== null && p.value > 0 && <path key={p.date}
          className={`wl-mark${shown === i ? ' is-active' : ''}`} d={columnPath(x(i) - barW / 2, y(p.value), barW, Math.max(1, y(lo) - y(p.value)))} />)}
        {linePoints.length > 1 && <polyline className="wl-line" points={linePoints.map(([px, py]) => `${px},${py}`).join(' ')} />}
        {kind === 'line' && dotted && linePoints.map(([px, py]) => <circle key={`${px}`} className="wl-dot" cx={px} cy={py} r={4} />)}
        {kind === 'line' && !dotted && labelIndex >= 0 && <circle className="wl-dot" cx={x(labelIndex)} cy={y(points[labelIndex].value!)} r={4} />}
        {kind === 'line' && shown !== null && <line className="wl-crosshair" x1={x(shown)} x2={x(shown)} y1={margin.top} y2={margin.top + height} />}
        {kind === 'line' && shown !== null && points[shown].value !== null && <circle className="wl-dot is-active" cx={x(shown)} cy={y(points[shown].value!)} r={5} />}
        {valueLabel && labelIndex >= 0 && shown === null && <text className="wl-value-label" x={labelX} y={labelY} textAnchor="middle">{labelText}</text>}
      </svg>
      {shown !== null && <div className="wl-tooltip" style={{ left: tipLeft }} role="presentation">
        <strong>{points[shown].value === null ? t('No record') : format(points[shown].value!)}</strong>
        <span>{bucketLabel(points[shown].date, bucket)}</span>
      </div>}
    </div>
    <p className="wl-visually-hidden" id={descId}>{bucket === 'day' ? t('Use the left and right arrow keys to read each day.') : t('Use the left and right arrow keys to read each value.')}</p>
    <p className="wl-visually-hidden" aria-live="polite">{focused && shown !== null ? reading(shown) : ''}</p>
  </div>;
}

export function ChartTable({ title, points, format, bucket = 'day' }: { title: string; points: SeriesPoint[]; format(value: number): string; bucket?: Bucket }) {
  useLocale();
  const rows = points.filter(p => p.value !== null).slice().reverse();
  return <div className="wl-table-wrap">
    <table className="wl-table">
      <caption className="wl-visually-hidden">{title}</caption>
      <thead><tr><th scope="col">{bucket === 'day' ? t('Date') : t('Period')}</th><th scope="col" className="is-num">{bucket === 'day' ? t('Value') : t('Daily average')}</th></tr></thead>
      <tbody>
        {rows.length ? rows.map(p => <tr key={p.date}><th scope="row">{bucketLabel(p.date, bucket)}</th><td className="is-num">{format(p.value!)}</td></tr>)
          : <tr><td colSpan={2}>{t('No records in this period')}</td></tr>}
      </tbody>
    </table>
  </div>;
}

/** A chart card: title, one-line summary, the chart, and a switch to its table twin. */
export function ChartCard({ title, summary, children, table, testId }: { title: string; summary?: React.ReactNode; children: React.ReactNode; table: React.ReactNode; testId?: string }) {
  useLocale();
  const [asTable, setAsTable] = useState(false);
  return <figure className="wl-chart-card" data-testid={testId}>
    <figcaption className="wl-chart-head">
      <div className="wl-chart-titles">
        <h3>{title}</h3>
        {summary && <p>{summary}</p>}
      </div>
      <button type="button" className="wl-btn is-quiet is-small" aria-pressed={asTable} onClick={() => setAsTable(v => !v)}>
        {asTable ? t('Show chart') : t('Show table')}
      </button>
    </figcaption>
    {asTable ? table : children}
  </figure>;
}

// ─── Sleep stages ─────────────────────────────────────────────────────────

const STAGES = [
  { key: 'deep_seconds', label: () => t('Deep (sleep stage)'), token: 'deep' },
  { key: 'light_seconds', label: () => t('Light (sleep stage)'), token: 'light' },
  { key: 'rem_seconds', label: () => t('REM (sleep stage)'), token: 'rem' },
  { key: 'awake_seconds', label: () => t('Awake (sleep stage)'), token: 'awake' },
] as const;

/** One night split into stages: a thin segmented bar beside the stage list that carries the figures. */
export function SleepStages({ night }: { night: Pick<SleepNight, 'deep_seconds' | 'light_seconds' | 'rem_seconds' | 'awake_seconds'> }) {
  useLocale();
  const parts = STAGES.map(stage => ({ ...stage, seconds: night[stage.key] ?? 0 })).filter(part => part.seconds > 0);
  const total = parts.reduce((sum, part) => sum + part.seconds, 0);
  if (!total) return <p className="wl-muted">{t('This night has no stage breakdown.')}</p>;
  const label = parts.map(part => `${part.label()} ${formatDuration(part.seconds)}`).join(', ');
  return <div className="wl-stages">
    <div className="wl-stage-bar" role="img" aria-label={t('Sleep stages: {list}', { list: label })}>
      {parts.map(part => <span key={part.token} className={`wl-stage is-${part.token}`} style={{ flexGrow: part.seconds }} title={`${part.label()} · ${formatDuration(part.seconds)}`} />)}
    </div>
    <ul className="wl-stage-list">
      {parts.map(part => <li key={part.token}>
        <span className={`wl-swatch is-${part.token}`} aria-hidden="true" />
        <span className="wl-stage-name">{part.label()}</span>
        <span className="wl-stage-value">{formatDuration(part.seconds)}</span>
        <span className="wl-stage-share">{formatNumber(Math.round((part.seconds / total) * 100))}%</span>
      </li>)}
    </ul>
  </div>;
}

// ─── Route outline ────────────────────────────────────────────────────────

/** The route's shape only — no map tiles, so the location is never sent to a map service. */
export function RouteOutline({ polyline }: { polyline: string }) {
  useLocale();
  const [wrapRef, width] = useWidth<HTMLDivElement>(320);
  const height = Math.round(Math.min(320, Math.max(180, width * 0.56)));
  const path = useMemo(() => routePath(decodePolyline(polyline), width, height, 16), [polyline, width, height]);
  if (!path) return null;
  return <div className="wl-route" ref={wrapRef}>
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={t('Route outline (shape only, no map)')}>
      <path className="wl-route-line" d={path.d} />
      <circle className="wl-route-end is-start" cx={path.start[0]} cy={path.start[1]} r={5} />
      <circle className="wl-route-end" cx={path.end[0]} cy={path.end[1]} r={5} />
    </svg>
    <p className="wl-route-legend"><span className="wl-route-key is-start" aria-hidden="true" />{t('Start (route)')}<span className="wl-route-key" aria-hidden="true" />{t('Finish')}</p>
  </div>;
}
