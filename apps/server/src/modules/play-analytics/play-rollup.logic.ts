/**
 * Play analytics daily rollup and the numbers built on it (docs/play-analytics.md "집계", "지표의 정의").
 * Pure functions over plain rows, so the same code answers on sql.js and PostgreSQL and a test can feed it
 * a hand-computed scenario. "Session length" everywhere means active play time, not wall time.
 */

/** Upper edges of the session-length buckets, in active ms: <1 min, <5, <15, <30, <60, <120, 120+. */
export const PLAY_LENGTH_EDGES_MS = [60_000, 300_000, 900_000, 1_800_000, 3_600_000, 7_200_000] as const;
/** Session ends that mean the game did not close the session itself. */
export const PLAY_ABNORMAL_ENDS = ['crash', 'abnormal', 'unknown'] as const;

export function lengthBucket(activeMs: number): number {
  const index = PLAY_LENGTH_EDGES_MS.findIndex(edge => activeMs < edge);
  return index === -1 ? PLAY_LENGTH_EDGES_MS.length : index;
}

export interface RollupSession {
  session_id: string;
  install_id: string;
  started_at: string;
  version: string;
  channel: string;
  actor_kind: string;
  os: string;
  internal: boolean;
  active_ms: number;
  dur_ms: number;
  end_reason: string;
}

export interface DailyCell {
  version: string; channel: string; actor_kind: string; os: string; internal: boolean;
  sessions: number; active_installs: number; new_installs: number;
  active_ms_sum: number; dur_ms_sum: number;
  length_buckets: number[]; end_reasons: Record<string, number>;
}

const cellKey = (row: Pick<RollupSession, 'version' | 'channel' | 'actor_kind' | 'os' | 'internal'>): string =>
  JSON.stringify([row.version, row.channel, row.actor_kind, row.os, row.internal]);

/**
 * How many (version, system) pairs one day keeps apart inside each channel × actor × team-machine group.
 * Versions and systems are text the sender chooses; past this many, the least-played pairs of the group are
 * counted together under PLAY_OTHER, so a day's rollup has a ceiling whatever is sent.
 */
export const PLAY_CELLS_PER_GROUP = 60;
export const PLAY_OTHER = '(other)';

type OpenCell = DailyCell & { installs: Set<string> };
function mergeCell(into: OpenCell, from: OpenCell): void {
  into.sessions += from.sessions;
  into.new_installs += from.new_installs;
  into.active_ms_sum += from.active_ms_sum;
  into.dur_ms_sum += from.dur_ms_sum;
  from.length_buckets.forEach((count, index) => { into.length_buckets[index] += count; });
  for (const [reason, count] of Object.entries(from.end_reasons)) into.end_reasons[reason] = (into.end_reasons[reason] || 0) + count;
  for (const install of from.installs) into.installs.add(install);
}

/**
 * One local day of sessions → its cells, fed a page of sessions at a time so a day is never held in memory
 * whole. `finish` is told which installs of the day are new (their first day is this day); a new install is
 * counted once, in the cell of its earliest session of the day.
 */
export function createDayRollup() {
  const cells = new Map<string, OpenCell>();
  const firstOfInstall = new Map<string, { started_at: string; session_id: string; cell: string }>();
  return {
    add(sessions: readonly RollupSession[]): void {
      for (const session of sessions) {
        const key = cellKey(session);
        let cell = cells.get(key);
        if (!cell) {
          cell = {
            version: session.version, channel: session.channel, actor_kind: session.actor_kind, os: session.os, internal: session.internal,
            sessions: 0, active_installs: 0, new_installs: 0, active_ms_sum: 0, dur_ms_sum: 0,
            length_buckets: new Array(PLAY_LENGTH_EDGES_MS.length + 1).fill(0), end_reasons: {}, installs: new Set(),
          };
          cells.set(key, cell);
        }
        cell.sessions += 1;
        cell.active_ms_sum += session.active_ms;
        cell.dur_ms_sum += session.dur_ms;
        cell.length_buckets[lengthBucket(session.active_ms)] += 1;
        const reason = session.end_reason || 'open';
        cell.end_reasons[reason] = (cell.end_reasons[reason] || 0) + 1;
        cell.installs.add(session.install_id);
        const first = firstOfInstall.get(session.install_id);
        if (!first || session.started_at < first.started_at || (session.started_at === first.started_at && session.session_id < first.session_id)) {
          firstOfInstall.set(session.install_id, { started_at: session.started_at, session_id: session.session_id, cell: key });
        }
      }
    },
    installs(): string[] { return [...firstOfInstall.keys()]; },
    finish(isNewInstall: (installId: string) => boolean): DailyCell[] {
      for (const [installId, first] of firstOfInstall) {
        if (isNewInstall(installId)) cells.get(first.cell)!.new_installs += 1;
      }
      // Fold the long tail of each group. Ties break on the key, so the same sessions always fold the same way.
      const groups = new Map<string, Array<[string, OpenCell]>>();
      for (const entry of cells) {
        const group = JSON.stringify([entry[1].channel, entry[1].actor_kind, entry[1].internal]);
        groups.set(group, [...(groups.get(group) ?? []), entry]);
      }
      const kept: Array<[string, OpenCell]> = [];
      for (const members of groups.values()) {
        if (members.length <= PLAY_CELLS_PER_GROUP) { kept.push(...members); continue; }
        members.sort(([aKey, a], [bKey, b]) => b.sessions - a.sessions || (aKey < bKey ? -1 : 1));
        kept.push(...members.slice(0, PLAY_CELLS_PER_GROUP - 1));
        const [, head] = members[PLAY_CELLS_PER_GROUP - 1];
        const other: OpenCell = { ...head, version: PLAY_OTHER, os: PLAY_OTHER, length_buckets: [...head.length_buckets], end_reasons: { ...head.end_reasons }, installs: new Set(head.installs) };
        for (const [, cell] of members.slice(PLAY_CELLS_PER_GROUP)) mergeCell(other, cell);
        kept.push([cellKey(other), other]);
      }
      return kept
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, { installs, ...cell }]) => ({ ...cell, active_installs: installs.size }));
    },
  };
}

/** One local day of sessions → its cells, when the sessions are already in hand. */
export function rollupDay(sessions: readonly RollupSession[], isNewInstall: (installId: string) => boolean): DailyCell[] {
  const day = createDayRollup();
  day.add(sessions);
  return day.finish(isNewInstall);
}

/** Middle value; the mean of the two middle values for an even count. null when empty. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Nearest-rank percentile: the smallest value with at least p percent of the values at or below it. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

export interface PlayTotals {
  sessions: number;
  new_installs: number;
  active_ms_sum: number;
  dur_ms_sum: number;
  length_buckets: number[];
  end_reasons: Record<string, number>;
  /** Sessions that ended by crash, were found unfinished, or were closed by the server. */
  abnormal_sessions: number;
}

export function sumCells(cells: ReadonlyArray<Pick<DailyCell, 'sessions' | 'new_installs' | 'active_ms_sum' | 'dur_ms_sum' | 'length_buckets' | 'end_reasons'>>): PlayTotals {
  const totals: PlayTotals = {
    sessions: 0, new_installs: 0, active_ms_sum: 0, dur_ms_sum: 0,
    length_buckets: new Array(PLAY_LENGTH_EDGES_MS.length + 1).fill(0), end_reasons: {}, abnormal_sessions: 0,
  };
  for (const cell of cells) {
    totals.sessions += cell.sessions;
    totals.new_installs += cell.new_installs;
    totals.active_ms_sum += cell.active_ms_sum;
    totals.dur_ms_sum += cell.dur_ms_sum;
    (cell.length_buckets || []).forEach((count, index) => { if (index < totals.length_buckets.length) totals.length_buckets[index] += count; });
    for (const [reason, count] of Object.entries(cell.end_reasons || {})) totals.end_reasons[reason] = (totals.end_reasons[reason] || 0) + count;
  }
  totals.abnormal_sessions = PLAY_ABNORMAL_ENDS.reduce((sum, reason) => sum + (totals.end_reasons[reason] || 0), 0);
  return totals;
}

export interface PlayFilters {
  /** Empty = every value. */
  versions: string[];
  channels: string[];
  actors: string[];
  os: string[];
  /** exclude: team machines left out (default). include: everything. only: team machines alone. */
  internal: 'exclude' | 'include' | 'only';
}

/** The view a game owner wants by default: real players on shipped builds. */
export const PLAY_DEFAULT_FILTERS: PlayFilters = { versions: [], channels: ['release', 'playtest'], actors: ['human'], os: [], internal: 'exclude' };

export function matchesFilters(row: { version: string; channel: string; actor_kind: string; os: string; internal: boolean }, filters: PlayFilters): boolean {
  if (filters.versions.length > 0 && !filters.versions.includes(row.version)) return false;
  if (filters.channels.length > 0 && !filters.channels.includes(row.channel)) return false;
  if (filters.actors.length > 0 && !filters.actors.includes(row.actor_kind)) return false;
  if (filters.os.length > 0 && !filters.os.includes(row.os)) return false;
  if (filters.internal === 'exclude' && row.internal) return false;
  if (filters.internal === 'only' && !row.internal) return false;
  return true;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const isLocalDay = (value: unknown): value is string =>
  typeof value === 'string' && DAY_RE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))
  && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
export const addDays = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** Every day from `from` to `to`, both included. */
export function daysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to && days.length < 800; day = addDays(day, 1)) days.push(day);
  return days;
}
