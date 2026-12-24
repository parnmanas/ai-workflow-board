import type { PlaySection } from '../../entities/PlaySection';
import type { PlaySectionVisit } from '../../entities/PlaySectionVisit';
import type { PlaySession } from '../../entities/PlaySession';
import type { PlayAnalysis, PlayPerformanceRow, PlayRate, PlaySectionStats } from './play-analysis.types';
import { playInsights } from './play-insights.logic';
import { addDays, lengthBucket, median, percentile, PLAY_ABNORMAL_ENDS, PLAY_LENGTH_EDGES_MS } from './play-rollup.logic';

const DAY = 86_400_000;
const HORIZONS = [1, 3, 7, 14, 30];
const abnormal = (s: Session) => PLAY_ABNORMAL_ENDS.some(reason => reason === s.end_reason);
export type Session = Pick<PlaySession, 'session_id' | 'install_id' | 'local_day' | 'started_at' | 'ended_at' | 'end_reason' |
  'end_main' | 'end_place' | 'active_ms' | 'version' | 'os' | 'channel' | 'internal' | 'actor_kind' | 'gpu_vendor' |
  'screen' | 'fps_avg' | 'fps_p05' | 'dropped' | 'gap_ms' | 'early_steps' | 'hitches' | 'tz_min'>;
export type Visit = Pick<PlaySectionVisit, 'session_id' | 'section_id' | 'lane' | 'active_ms' | 'outcome' | 'enter_act' |
  'entered_at' | 'enter_ms' | 'exit_ms' | 'gap_ms' | 'last_step' | 'fails' | 'fail_causes' | 'local_day'>;
type Arrival = { session: Session; visit: Visit };
type Follow = Pick<Session, 'local_day' | 'started_at' | 'session_id' | 'channel' | 'actor_kind' | 'internal' | 'version' | 'os'>;
export interface PlayHistory {
  catalog: PlaySection[];
  firstSessions: Set<string>;
  /** Earliest known entry per install and canonical section, including visits before the selected period. */
  earliest: Map<string, Map<string, string>>;
  following: Map<string, Follow[]>;
  visits: Map<string, Visit[]>;
  canonical: (id: string) => string;
}
export interface PlayPeriod { from: string; to: string; now: number; churnDays: number }

/** Two-sided 95% Wilson score interval, including at zero and 100%. */
export function rate(count: number, n: number): PlayRate {
  const small = n < 30;
  if (!n) return { count: 0, n, rate: null, low: null, high: null, small };
  const p = count / n;
  const z = 1.96;
  const mid = (p + z * z / (2 * n)) / (1 + z * z / n);
  const radius = z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n) / (1 + z * z / n);
  return { count, n, rate: p, low: count === 0 ? 0 : mid - radius, high: count === n ? 1 : mid + radius, small };
}

export function group<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (!map.has(id)) map.set(id, []);
    map.get(id)!.push(row);
  }
  return map;
}

function ranked(names: string[]) {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, 30);
}
const known = (n: number | null): n is number => n !== null;
const distribution = (times: number[]) => {
  const buckets: number[] = new Array(PLAY_LENGTH_EDGES_MS.length + 1).fill(0);
  for (const ms of times) buckets[lengthBucket(ms)]++;
  return { edges_ms: [...PLAY_LENGTH_EDGES_MS], buckets };
};
const lowFps = (sessions: Session[]) => {
  const measured = sessions.map(s => s.fps_p05).filter(known);
  return rate(measured.filter(fps => fps < 30).length, measured.length);
};

function cohortMember(s: Session, history: PlayHistory, now: number) {
  const today = new Date(now + s.tz_min * 60_000).toISOString().slice(0, 10);
  const days = new Set((history.following.get(s.install_id) ?? []).filter(row => row.started_at > s.started_at).map(row => row.local_day));
  const latest = [...days].sort().at(-1) ?? '';
  return { session: s, points: HORIZONS.map(day => {
    const target = addDays(s.local_day, day);
    return { mature: today >= addDays(target, 2), exact: days.has(target), rolling: latest >= target };
  }) };
}
type Member = ReturnType<typeof cohortMember>;
function retention(rows: Member[]) {
  return HORIZONS.map((day, i) => {
    const mature = rows.map(row => row.points[i]).filter(p => p.mature);
    return {
      day, ...rate(mature.filter(p => p.exact).length, mature.length), pending: rows.length - mature.length,
      rolling: rate(mature.filter(p => p.rolling).length, mature.length),
    };
  });
}

function performance(rows: Session[], by: (s: Session) => string, d1: Map<string, boolean>): PlayPerformanceRow[] {
  return [...group(rows, by)].sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b)).slice(0, 50).map(([name, sessions]) => {
    const newHere = sessions.filter(s => d1.has(s.session_id));
    return {
      name, sessions: sessions.length, installs: new Set(sessions.map(s => s.install_id)).size,
      median_active_ms: median(sessions.map(s => s.active_ms)), median_fps: median(sessions.map(s => s.fps_avg).filter(known)),
      low_fps: lowFps(sessions), abnormal: rate(sessions.filter(abnormal).length, sessions.length),
      d1: rate(newHere.filter(s => d1.get(s.session_id)).length, newHere.length),
      hitches: sessions.some(s => s.hitches !== null) ? sessions.reduce((sum, s) => sum + (s.hitches ?? 0), 0) : null,
    };
  });
}

// First closed session ending here on the first local day, at most one stop per install.
// A later session the same day counts as a return. An open session cannot be a stop.
function stopStats(arrivals: Arrival[], id: string, history: PlayHistory, period: PlayPeriod) {
  const first = new Map<string, string>();
  const stops = new Map<string, Arrival>();
  for (const a of arrivals) {
    const { session: s, visit: v } = a;
    const earliest = history.earliest.get(s.install_id)?.get(id);
    if (earliest && earliest < v.entered_at && !first.has(s.install_id)) continue;
    if (!first.has(s.install_id)) first.set(s.install_id, v.local_day);
    if (!s.ended_at || !s.end_reason || stops.has(s.install_id) || history.canonical(s.end_main || s.end_place || '') !== id) continue;
    const endDay = new Date(Date.parse(s.ended_at) + s.tz_min * 60_000).toISOString().slice(0, 10);
    if (endDay === first.get(s.install_id) && v.outcome === 'interrupted' && v.exit_ms != null
      && Date.parse(s.started_at) + v.exit_ms === Date.parse(s.ended_at)) stops.set(s.install_id, a);
  }
  const lost: Visit[] = [];
  let pending = 0, returned_1d = 0, returned_7d = 0;
  for (const { session: s, visit } of stops.values()) {
    const end = Date.parse(s.ended_at!);
    const next = history.following.get(s.install_id)?.find(f => f.session_id !== s.session_id && f.started_at >= s.ended_at!);
    const delay = next ? Date.parse(next.started_at) - end : Infinity;
    if (delay <= DAY) returned_1d++;
    if (delay <= 7 * DAY) returned_7d++;
    // A short observation window would admit only fast returns and bias churn downward.
    if (end + period.churnDays * DAY > period.now) pending++;
    else if (delay > period.churnDays * DAY) lost.push(visit);
  }
  const ended = [...stops.values()];
  return {
    first_reaches: first.size, stopped: rate(stops.size, first.size), churn: rate(lost.length, stops.size - pending),
    pending, returned_1d, returned_7d, abnormal_stops: ended.filter(a => abnormal(a.session)).length,
    lost_steps: ranked(lost.map(v => v.last_step).filter((v): v is string => !!v)),
    lost_causes: ranked(lost.flatMap(v => v.fail_causes ? [...new Set(v.fail_causes.split(','))] : [])),
    last_steps: ranked(ended.map(a => a.visit.last_step).filter((v): v is string => !!v)),
    end_reasons: ranked(ended.map(a => a.session.end_reason)),
  };
}
const completion = (rows: Arrival[]) => {
  const closed = rows.filter(r => r.visit.outcome);
  return rate(closed.filter(r => r.visit.outcome === 'completed').length, closed.length);
};

export function analyzePlay(rows: Session[], history: PlayHistory, period: PlayPeriod): PlayAnalysis {
  const { from, to, now, churnDays } = period;
  const catalog = new Map(history.catalog.filter(c => !c.alias_of).map(c => [c.section_id, c]));
  const installs = new Set(rows.map(s => s.install_id));
  const members = rows.filter(s => history.firstSessions.has(s.session_id)).map(s => cohortMember(s, history, now));
  const d1 = new Map(members.filter(m => m.points[0].mature).map(m => [m.session.session_id, m.points[0].exact]));
  const d1Returns = [...d1.values()].filter(Boolean).length;
  const early = new Map<string, Set<string>>();
  const elapsed = new Map<string, number>();
  const steps: string[] = [];
  const groups = new Map<string, Arrival[]>();
  for (const c of catalog.values()) if (c.source === 'catalog') groups.set(c.section_id, []);
  const unknown = new Set<string>();
  let partial = false;
  for (const session of rows) {
    const install = session.install_id;
    if (history.firstSessions.has(session.session_id)) elapsed.set(install, 0);
    const offset = elapsed.get(install);
    if (offset === 0 && history.firstSessions.has(session.session_id)) steps.push(...(session.early_steps ?? []));
    for (const visit of history.visits.get(session.session_id) ?? []) {
      let id = history.canonical(visit.section_id);
      if (!catalog.has(id) && !unknown.has(id)) {
        if (unknown.size < 200) unknown.add(id);
        else { id = '@overflow'; partial = true; }
      }
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id)!.push({ session, visit });
      if (offset != null && visit.enter_act != null && offset + visit.enter_act <= 900_000) {
        if (!early.has(id)) early.set(id, new Set());
        early.get(id)!.add(install);
      }
    }
    if (offset != null) elapsed.set(install, offset + session.active_ms);
  }

  const sections: PlaySectionStats[] = [];
  for (const [id, arrivals] of groups) {
    const c = catalog.get(id);
    arrivals.sort((a, b) => a.visit.entered_at.localeCompare(b.visit.entered_at));
    const visits = arrivals.map(a => a.visit);
    const times = visits.map(v => v.active_ms);
    const typical = median(times);
    const threshold = Math.max(300_000, (typical ?? 0) * 3);
    const measured = visits.filter(v => v.gap_ms != null);
    const sessions = [...new Map(arrivals.map(a => [a.session.session_id, a.session])).values()];
    const reached = sessions.filter(s => d1.has(s.session_id));
    const back = reached.filter(s => d1.get(s.session_id)).length;
    const count = new Set(sessions.map(s => s.install_id)).size;
    sections.push({
      section_id: id, titles: c?.titles ?? {}, lane: c?.lane || visits[0]?.lane || 'main',
      sort_order: c?.sort_order ?? Number.MAX_SAFE_INTEGER, expect_seconds: c?.expect_seconds ?? null, source: c?.source ?? 'observed',
      installs: count, visits: visits.length, revisits: visits.length - count, active_ms_sum: times.reduce((a, b) => a + b, 0),
      median_active_ms: typical, p90_active_ms: percentile(times, 90), length: distribution(times),
      reach: rate(count, installs.size), completion: completion(arrivals), outcomes: ranked(visits.map(v => v.outcome || 'open')),
      fails: visits.reduce((n, v) => n + v.fails, 0), fail_causes: ranked(visits.flatMap(v => v.fail_causes ? v.fail_causes.split(',') : [])),
      stuck: rate(measured.filter(v => v.gap_ms! > threshold).length, measured.length), stuck_threshold_ms: threshold,
      ...stopStats(arrivals, id, history, period), low_fps: lowFps(sessions),
      reached_d1: rate(back, reached.length), missed_d1: rate(d1Returns - back, d1.size - reached.length),
      first_15m: rate(early.get(id)?.size ?? 0, members.length),
      versions: [...group(arrivals, a => a.session.version)].sort((a, b) => b[1].length - a[1].length).slice(0, 50)
        .map(([version, items]) => ({ version, visits: items.length, completion: completion(items), median_active_ms: median(items.map(a => a.visit.active_ms)) })),
    });
  }
  sections.sort((a, b) => a.sort_order - b.sort_order || a.section_id.localeCompare(b.section_id));
  const closed = members.filter(m => !!m.session.ended_at);
  const gaps = rows.map(s => s.gap_ms).filter(known);
  const versions = performance(rows, s => s.version, d1);
  const result: PlayAnalysis = {
    from, to, as_of: new Date(now).toISOString(), churn_days: churnDays, installs: installs.size, new_installs: members.length,
    catalog_size: history.catalog.filter(c => c.source === 'catalog').length, partial,
    dropped: rows.reduce((n, s) => n + s.dropped, 0), event_sessions: gaps.length,
    sections, retention: retention(members), insights: [],
    cohorts: [...group(members, m => m.session.local_day)].sort(([a], [b]) => a.localeCompare(b))
      .map(([day, items]) => ({ day, installs: items.length, points: retention(items) })),
    early_exit: rate(closed.filter(m => m.session.active_ms < 300_000).length, closed.length), first_steps: ranked(steps), gaps: distribution(gaps),
    performance: {
      os: performance(rows, s => s.os, d1), gpu: performance(rows, s => s.gpu_vendor, d1), screen: performance(rows, s => s.screen, d1),
      fps: performance(rows, s => s.fps_p05 == null ? 'unknown' : s.fps_p05 < 30 ? 'low' : 'normal', d1),
    },
    versions,
  };
  if (!partial) result.insights = playInsights(result, rows);
  return result;
}
