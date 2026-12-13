import { getLocaleTag, t } from '../i18n/core';
import type { ConnectionError, WellnessApp, WellnessConnection, WellnessRoute, Workout } from './types';

/**
 * Pure helpers for the Health workspace (docs/wellness.md): dates, units, names and chart scales.
 * Nothing here logs or stores a value — health numbers stay on screen only.
 */

// ─── Dates ────────────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, '0');
/** The viewer's local date (YYYY-MM-DD). The server reads "today" as the date the screen sends. */
export function localToday(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
export function isDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
/** A calendar date label (12월 13일 (토) / Sat, Dec 13). Calendar dates carry no time zone, so format them in UTC. */
export function formatDay(date: string, options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', weekday: 'short' }): string {
  return new Intl.DateTimeFormat(getLocaleTag(), { ...options, timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));
}
export function weekdayShort(date: string): string { return formatDay(date, { weekday: 'narrow' }); }
/** Wall-clock time where the record happened (its own UTC offset), not the viewer's zone. */
export function formatClock(iso: string, offsetMinutes: number | null | undefined): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '';
  const zone = offsetMinutes ?? -new Date(at).getTimezoneOffset();
  return new Intl.DateTimeFormat(getLocaleTag(), { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(new Date(at + zone * 60_000));
}
export function relativeAge(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return t('not yet');
  const minutes = Math.round((now - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return t('not yet');
  if (minutes < 1) return t('just now');
  if (minutes < 60) return t('{n} min ago', { n: minutes });
  if (minutes < 48 * 60) return t('{n} h ago', { n: Math.round(minutes / 60) });
  return t('{n} days ago', { n: Math.round(minutes / 1440) });
}

// ─── Numbers & units ──────────────────────────────────────────────────────

export function formatNumber(value: number, digits = 0): string {
  return new Intl.NumberFormat(getLocaleTag(), { maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(value);
}
/** Axis ticks: in full under 10,000, compact on an axis that reaches it (0 / 10K / 20K). */
export function formatTick(value: number, compact: boolean): string {
  return compact ? new Intl.NumberFormat(getLocaleTag(), { notation: 'compact', maximumFractionDigits: 1 }).format(value) : formatNumber(value, value % 1 ? 1 : 0);
}
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.round(seconds / 60));
  const h = Math.floor(total / 60); const m = total % 60;
  if (!h) return t('{m} min', { m });
  return m ? t('{h} h {m} min', { h, m }) : t('{h} h', { h });
}
export function formatDistance(meters: number | null | undefined): string {
  if (meters === null || meters === undefined || !Number.isFinite(meters) || meters <= 0) return '—';
  return meters >= 1000 ? `${formatNumber(meters / 1000, meters >= 100_000 ? 0 : 2)} km` : `${formatNumber(meters)} m`;
}
const PACE_TYPES = new Set(['run', 'walk', 'hike']);
/** Pace for running, walking and hiking; speed for everything else that moves; per 100 m for swimming. */
export function formatPace(workout: Pick<Workout, 'activity_type' | 'avg_speed_mps' | 'distance_m' | 'duration_seconds' | 'moving_seconds'>): string {
  const seconds = workout.moving_seconds || workout.duration_seconds;
  const speed = workout.avg_speed_mps || (workout.distance_m && seconds ? workout.distance_m / seconds : 0);
  if (!speed || !Number.isFinite(speed) || speed <= 0) return '';
  const clock = (s: number) => { const total = Math.round(s); return `${Math.floor(total / 60)}:${pad(total % 60)}`; };
  if (workout.activity_type === 'swim') return `${clock(100 / speed)} /100 m`;
  if (PACE_TYPES.has(workout.activity_type)) return `${clock(1000 / speed)} /km`;
  return `${formatNumber(speed * 3.6, 1)} km/h`;
}

// ─── Names ────────────────────────────────────────────────────────────────

const ACTIVITY: Record<string, { label: () => string; glyph: string }> = {
  run: { label: () => t('Run (activity)'), glyph: '↗' }, walk: { label: () => t('Walk'), glyph: '→' }, hike: { label: () => t('Hike'), glyph: '⛰' },
  ride: { label: () => t('Ride'), glyph: '◎' }, swim: { label: () => t('Swim'), glyph: '≈' }, strength: { label: () => t('Strength'), glyph: '▮' },
  hiit: { label: () => t('HIIT'), glyph: '⚡' }, yoga: { label: () => t('Yoga'), glyph: '◡' }, rowing: { label: () => t('Rowing'), glyph: '⇄' },
  elliptical: { label: () => t('Elliptical'), glyph: '∞' }, stairs: { label: () => t('Stairs'), glyph: '⌐' }, snow: { label: () => t('Snow sports'), glyph: '❄' },
  paddle: { label: () => t('Paddling'), glyph: '⌇' }, dive: { label: () => t('Dive'), glyph: '▿' }, climb: { label: () => t('Climbing'), glyph: '▲' },
  golf: { label: () => t('Golf'), glyph: '⛳' }, racket: { label: () => t('Racket sports'), glyph: '◍' }, team: { label: () => t('Team sports'), glyph: '◆' },
  dance: { label: () => t('Dance'), glyph: '♪' }, martial_arts: { label: () => t('Martial arts'), glyph: '✕' }, skate: { label: () => t('Skating'), glyph: '⌁' },
  other: { label: () => t('Workout'), glyph: '•' },
};
export const ACTIVITY_TYPES = Object.keys(ACTIVITY);
export function activityLabel(type: string): string { return (ACTIVITY[type] || ACTIVITY.other).label(); }
export function activityGlyph(type: string): string { return (ACTIVITY[type] || ACTIVITY.other).glyph; }
/** The workout's own title when it has one, else the activity name. */
export function workoutTitle(workout: Pick<Workout, 'title' | 'activity_type'>): string { return workout.title.trim() || activityLabel(workout.activity_type); }

/** Catalog name for a source app id; an unknown source (an Android package, a device name) is shown as received. */
export function appName(id: string, apps: readonly WellnessApp[] | undefined): string {
  if (!id) return t('Unknown app');
  return apps?.find(app => app.id === id)?.name || id;
}
export function routeName(id: string, routes?: readonly WellnessRoute[]): string {
  if (id === 'file') return t('File import');
  return routes?.find(route => route.id === id)?.name || id;
}
/** Distinct source apps in first-seen order. */
export function distinctApps(sources: ReadonlyArray<{ source_app: string }>): string[] {
  return [...new Set(sources.map(source => source.source_app).filter(Boolean))];
}

// ─── Connections ──────────────────────────────────────────────────────────

export function connectionError(code: ConnectionError | string): string {
  switch (code) {
    case '': return '';
    case 'key_rejected': return t('The service rejected the key. Create a new key and replace it.');
    case 'invalid_key': return t('That does not look like a personal API key. Copy the whole key.');
    case 'rate_limited': return t('The service asked us to slow down. Collection resumes automatically.');
    case 'provider_unavailable': return t('The service did not answer. Collection retries automatically.');
    default: return t('Collection failed. It retries automatically.');
  }
}
export type StatusTone = 'ok' | 'wait' | 'alert' | 'off';
export function connectionStatus(connection: Pick<WellnessConnection, 'status' | 'last_error' | 'kind'>): { tone: StatusTone; glyph: string; label: string } {
  if (connection.status === 'disconnected') return { tone: 'off', glyph: '○', label: t('Disconnected') };
  if (connection.status === 'error') return { tone: 'alert', glyph: '!', label: t('Needs attention') };
  if (connection.status === 'pending') return { tone: 'wait', glyph: '◌', label: connection.kind === 'push' ? t('Waiting for the first send') : t('Waiting for data') };
  if (connection.last_error === 'rate_limited') return { tone: 'wait', glyph: '◌', label: t('Paused by the service') };
  return { tone: 'ok', glyph: '●', label: t('Connected') };
}
export const SYNC_INTERVALS = [15, 30, 60, 180, 360, 720, 1440];
export function intervalLabel(minutes: number): string {
  return minutes < 60 ? t('Every {n} min', { n: minutes }) : minutes < 1440 ? t('Every {n} h', { n: minutes / 60 }) : t('Once a day');
}

// ─── Route outline ────────────────────────────────────────────────────────

/** Encoded polyline (precision 5) → [lat, lng] points. Malformed input stops at the last whole point. */
export function decodePolyline(text: string): Array<[number, number]> {
  const points: Array<[number, number]> = [];
  let index = 0; let lat = 0; let lng = 0;
  const next = (): number | null => {
    let result = 0; let shift = 0; let byte: number;
    do {
      if (index >= text.length) return null;
      byte = text.charCodeAt(index++) - 63;
      if (byte < 0 || byte > 63) return null;
      result |= (byte & 0x1f) << shift; shift += 5;
    } while (byte >= 0x20 && shift < 35);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < text.length && points.length < 5000) {
    const dLat = next(); const dLng = next();
    if (dLat === null || dLng === null) break;
    lat += dLat; lng += dLng;
    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}
/** SVG path for a route outline in a w×h box, keeping the shape (longitude shrinks with latitude). */
export function routePath(points: Array<[number, number]>, width: number, height: number, padding = 12): { d: string; start: [number, number]; end: [number, number] } | null {
  if (points.length < 2) return null;
  const meanLat = points.reduce((sum, p) => sum + p[0], 0) / points.length;
  const kx = Math.cos((meanLat * Math.PI) / 180);
  const xs = points.map(p => p[1] * kx); const ys = points.map(p => -p[0]);
  const minX = Math.min(...xs); const maxX = Math.max(...xs); const minY = Math.min(...ys); const maxY = Math.max(...ys);
  const spanX = maxX - minX || 1e-9; const spanY = maxY - minY || 1e-9;
  const scale = Math.min((width - padding * 2) / spanX, (height - padding * 2) / spanY);
  const offX = (width - spanX * scale) / 2; const offY = (height - spanY * scale) / 2;
  const at = (i: number): [number, number] => [Math.round((offX + (xs[i] - minX) * scale) * 10) / 10, Math.round((offY + (ys[i] - minY) * scale) * 10) / 10];
  const d = points.map((_, i) => `${i ? 'L' : 'M'}${at(i)[0]} ${at(i)[1]}`).join('');
  return { d, start: at(0), end: at(points.length - 1) };
}

// ─── Chart scales ─────────────────────────────────────────────────────────

/** Round axis ticks from the data's range: 3–5 clean values that cover it. */
export function niceTicks(min: number, max: number, target = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0];
  if (min === max) { const spread = Math.abs(max) * 0.1 || 1; min -= spread; max += spread; }
  const raw = (max - min) / Math.max(1, target - 1);
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(f => f * power).find(s => s >= raw) || 10 * power;
  const start = Math.floor(min / step) * step; const end = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= end + step / 1e6 && ticks.length < 12; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return ticks;
}

/**
 * What one chart point stands for. A year of daily values is a barcode, not a trend, so long periods are drawn
 * as weekly or monthly points: each is the average of the days with a record in it (weeks start on Monday).
 */
export type Bucket = 'day' | 'week' | 'month';
export function bucketStart(date: string, bucket: Bucket): string {
  if (bucket === 'month') return `${date.slice(0, 7)}-01`;
  if (bucket === 'week') return addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
  return date;
}
export function bucketPoints(points: ReadonlyArray<{ date: string; value: number | null }>, bucket: Bucket): Array<{ date: string; value: number | null }> {
  if (bucket === 'day') return points.map(p => ({ date: p.date, value: p.value }));
  const groups = new Map<string, number[]>();
  for (const point of points) {
    const key = bucketStart(point.date, bucket);
    const list = groups.get(key) ?? [];
    if (point.value !== null && Number.isFinite(point.value)) list.push(point.value);
    groups.set(key, list);
  }
  return [...groups].map(([date, values]) => ({ date, value: values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null }));
}
/** "Sat, Dec 13" · "Week of Dec 8" · "December 2026". */
export function bucketLabel(date: string, bucket: Bucket): string {
  if (bucket === 'week') return t('Week of {date}', { date: formatDay(date, { month: 'short', day: 'numeric' }) });
  if (bucket === 'month') return formatDay(date, { year: 'numeric', month: 'long' });
  return formatDay(date);
}
