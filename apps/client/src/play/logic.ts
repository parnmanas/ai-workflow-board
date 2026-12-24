import { getLocaleTag, t } from '../i18n/core';
import type { PlayQuery } from './api';

/**
 * Pure helpers for the play analytics screens (docs/play-analytics.md "화면", "지표의 정의"): the views a reader
 * can pick, the request each one makes, and how lengths, ends and outcomes are worded.
 */

// ─── Period ───────────────────────────────────────────────────────────────

export const PLAY_RANGES = [7, 30, 90] as const;
export type PlayRange = typeof PLAY_RANGES[number];
export function parseRange(value: string | null): PlayRange {
  const days = Number(value);
  return (PLAY_RANGES as readonly number[]).includes(days) ? days as PlayRange : 30;
}
const addDays = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/**
 * The last `days` days, ending today. Days are each player's local day, so "today" is taken in UTC plus one
 * day ahead: a player east of UTC is already in tomorrow.
 */
export function rangeDays(days: PlayRange, now: Date = new Date()): { from: string; to: string } {
  const today = now.toISOString().slice(0, 10);
  return { from: addDays(today, -(days - 1)), to: addDays(today, 1) };
}

// ─── Who is counted ───────────────────────────────────────────────────────

/**
 * A view answers "whose play is this?". The default leaves out everything that is not a player: development
 * builds, team machines, and agents or bots driving the game.
 */
export const PLAY_VIEWS = ['players', 'team', 'agents', 'everyone'] as const;
export type PlayView = typeof PLAY_VIEWS[number];
export function parseView(value: string | null): PlayView {
  return (PLAY_VIEWS as readonly string[]).includes(value || '') ? value as PlayView : 'players';
}
export function viewLabel(view: PlayView): string {
  return {
    players: t('Players (shipped builds)'), team: t('Team machines'), agents: t('Agents and bots'), everyone: t('Everything received'),
  }[view];
}
export function viewHint(view: PlayView): string {
  return {
    players: t('People playing playtest and release builds. Team machines, development builds, agents and bots are left out.'),
    team: t('People playing on team machines, on any build.'),
    agents: t('Sessions an agent or a bot played, on any build.'),
    everyone: t('Every session received: players, team, agents and bots, on any build.'),
  }[view];
}
/** The request filters of a view. "all" widens a filter to every value (the server's word for it). */
function viewQuery(view: PlayView): PlayQuery {
  if (view === 'team') return { channel: 'all', actor: 'human', internal: 'only' };
  if (view === 'agents') return { channel: 'all', actor: 'agent,bot', internal: 'include' };
  if (view === 'everyone') return { channel: 'all', actor: 'all', internal: 'include' };
  return {};
}

export interface PlaySelection { range: PlayRange; view: PlayView; version: string; os: string }
export function selectionOf(params: URLSearchParams): PlaySelection {
  return { range: parseRange(params.get('range')), view: parseView(params.get('who')), version: params.get('version') || '', os: params.get('os') || '' };
}
export function selectionQuery(selection: PlaySelection, now: Date = new Date()): PlayQuery {
  return { ...rangeDays(selection.range, now), ...viewQuery(selection.view), version: selection.version || undefined, os: selection.os || undefined };
}

// ─── Words ────────────────────────────────────────────────────────────────

export function formatCount(value: number): string {
  return new Intl.NumberFormat(getLocaleTag(), { maximumFractionDigits: 0 }).format(value);
}
export function formatPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  return new Intl.NumberFormat(getLocaleTag(), { style: 'percent', maximumFractionDigits: ratio > 0 && ratio < 0.1 ? 1 : 0 }).format(ratio);
}
/** A length of play: seconds under a minute, minutes and seconds under an hour, hours and minutes beyond. */
export function formatLength(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return t('{s} s', { s: seconds });
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60); const s = seconds % 60;
    return s ? t('{m} min {s} s', { m, s }) : t('{m} min', { m });
  }
  const minutes = Math.round(seconds / 60);
  const h = Math.floor(minutes / 60); const m = minutes % 60;
  return m ? t('{h} h {m} min', { h, m }) : t('{h} h', { h });
}
/** A point inside a session, as m:ss or h:mm:ss from its start. */
export function formatOffset(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(seconds / 3600); const m = Math.floor((seconds % 3600) / 60); const s = seconds % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}
/** When a session began, on the player's own clock (their UTC offset), not the viewer's. */
export function formatStart(iso: string, tzMin: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '';
  return new Intl.DateTimeFormat(getLocaleTag(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(new Date(at + tzMin * 60_000));
}
export function formatUtcOffset(tzMin: number): string {
  const sign = tzMin < 0 ? '−' : '+';
  const abs = Math.abs(tzMin);
  const m = abs % 60;
  return `UTC${sign}${Math.floor(abs / 60)}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
}

/** Ends that mean the game did not close the session itself. Mirrors the server's list. */
export const ABNORMAL_ENDS = ['crash', 'abnormal', 'unknown'];
export function endLabel(reason: string): string {
  switch (reason || 'open') {
    case 'menu_quit': return t('Quit from the menu');
    case 'window_close': return t('Window closed');
    case 'engine_exit': return t('Game exited');
    case 'page_hide': return t('Page closed or hidden');
    case 'timeout': return t('Left idle');
    case 'crash': return t('Crashed');
    case 'abnormal': return t('No end record');
    case 'unknown': return t('Lost contact');
    case 'open': return t('In progress (session)');
    default: return reason;
  }
}
/** Longer wording for the ends whose short name needs it. */
export function endHint(reason: string): string {
  switch (reason || 'open') {
    case 'timeout': return t('The game ended the session after a long time without input.');
    case 'crash': return t('The game found a crash report from this session when it next started.');
    case 'abnormal': return t('The session had no end record; the game rebuilt one when it next started. Power loss, a killed process or a crash without a report look like this.');
    case 'unknown': return t('No end record arrived and nothing was heard for 24 hours, so the server closed it with the last known length.');
    case 'open': return t('No end record yet. Its length is what the last message reported.');
    default: return '';
  }
}
/** Ends in a fixed reading order: the game's own ends first, then the ones that went wrong, then open. */
const END_ORDER = ['menu_quit', 'window_close', 'engine_exit', 'page_hide', 'timeout', 'crash', 'abnormal', 'unknown', 'open'];
export function endRows(reasons: Record<string, number>): Array<{ reason: string; count: number; abnormal: boolean }> {
  return Object.entries(reasons).filter(([, count]) => count > 0)
    .map(([reason, count]) => ({ reason, count, abnormal: ABNORMAL_ENDS.includes(reason) }))
    .sort((a, b) => b.count - a.count || END_ORDER.indexOf(a.reason) - END_ORDER.indexOf(b.reason));
}

export function outcomeLabel(outcome: string): string {
  switch (outcome) {
    case 'completed': return t('Completed (section)');
    case 'failed': return t('Failed (section)');
    case 'abandoned': return t('Gave up (section)');
    case 'left': return t('Left (section)');
    case 'interrupted': return t('Cut off by the session ending');
    case '': return t('Still inside');
    default: return outcome;
  }
}
export function laneLabel(lane: string): string {
  return lane === 'main' ? t('Main path') : lane === 'side' ? t('Side content') : lane === 'place' ? t('Place (section lane)') : lane;
}
export function channelLabel(channel: string): string {
  return channel === 'release' ? t('Release build') : channel === 'playtest' ? t('Playtest build') : channel === 'dev' ? t('Development build') : channel || t('Unknown build');
}
export function actorLabel(actor: string): string {
  return actor === 'human' ? t('Person (who played)') : actor === 'agent' ? t('Agent (who played)') : actor === 'bot' ? t('Bot (who played)') : actor || t('Unknown');
}

/** Session-length bands from the server's edges: "under 1 min", "1–5 min", …, "2 h or more". */
export function lengthBands(edgesMs: readonly number[]): string[] {
  const word = (ms: number) => (ms >= 3_600_000 && ms % 3_600_000 === 0 ? t('{h} h', { h: ms / 3_600_000 }) : t('{m} min', { m: Math.round(ms / 60_000) }));
  return [
    ...edgesMs.map((edge, index) => index === 0 ? t('Under {limit}', { limit: word(edge) }) : t('{from} to {to}', { from: word(edgesMs[index - 1]), to: word(edge) })),
    t('{limit} or more', { limit: word(edgesMs[edgesMs.length - 1]) }),
  ];
}
