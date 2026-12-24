/**
 * Play analytics projection — stored events of one session → the session row and its section visits
 * (docs/play-analytics.md "투영").
 *
 * Pure and total: the same set of events gives the same rows whatever order they arrived in and however often
 * a batch was resent, because the rows are rebuilt from the whole set every time rather than patched.
 * Heartbeats are not stored, so the caller passes the latest one it has seen.
 *
 * Every length comes from the game's monotonic session clock (`ms`, `act`, `vact`, `vdur`). Wall-clock times
 * are derived as `session start + ms`, so a player PC whose clock jumps mid-session still gets consistent rows.
 */

export const PLAY_SESSION_CLOSE_AFTER_MS = 24 * 3_600_000;

export interface ProjectionEvent {
  event_id: string;
  source: string;
  seq: number;
  type: string;
  event_time: string;
  ms: number;
  act: number;
  data: Record<string, any> | null;
}

export interface HeartbeatState {
  seq: number;
  ms: number;
  act: number;
  idle_ms: number | null;
  bg_ms: number | null;
  pause_ms: number | null;
  state: string;
  main: string | null;
  place: string | null;
  event_time: string | null;
}

export interface ProjectionInput {
  events: ProjectionEvent[];
  heartbeat: HeartbeatState | null;
  /** Server time the session was last heard from. Decides when a session without an end record is closed. */
  lastSeenAt: string;
  now: number;
  /** Old section id → current id (catalog aliases). */
  alias?: (sectionId: string) => string;
}

export interface SessionProjection {
  gap_ms: number; early_steps: string[]; hitches: number | null;
  launch_id: string; n: number; has_start: boolean;
  started_at: string; ended_at: string | null; local_day: string; tz_min: number;
  end_reason: string; end_synthetic: boolean;
  dur_ms: number; active_ms: number; idle_ms: number; bg_ms: number; pause_ms: number;
  version: string; commit_sha: string; build_number: number | null; channel: string; config: string; engine: string;
  actor_kind: string; actor_via: string; internal: boolean; consent: string;
  client: string; os: string; os_ver: string; arch: string; device: string; cpu_cores: number | null; ram_gb: number | null;
  gpu: string; gpu_vendor: string; screen: string; browser: string; locale: string; tags: string[] | null;
  dropped: number; events: number; fails: number; fps_avg: number | null; fps_p05: number | null;
  end_main: string | null; end_place: string | null;
}

export interface VisitProjection {
  enter_act: number; gap_ms: number; last_step: string | null; fail_causes: string;
  visit: string; section_id: string; lane: string; via: string; source: string; local_day: string;
  entered_at: string; exited_at: string | null; enter_ms: number; exit_ms: number | null;
  active_ms: number; dur_ms: number; outcome: string; closed_by: string; synthetic: boolean; fails: number;
}

const iso = (at: number): string => new Date(at).toISOString();
const dayOf = (at: number, tzMin: number): string => iso(at + tzMin * 60_000).slice(0, 10);
const sourceRank = (source: string): number => (source === 'client' ? 0 : 1);
/** Session order: the session clock first. seq only orders events of one source (each source counts its own). */
function inOrder(a: ProjectionEvent, b: ProjectionEvent): number {
  return a.ms - b.ms || sourceRank(a.source) - sourceRank(b.source) || a.seq - b.seq || (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0);
}
/** Of several end records keep the one the game wrote itself; a journal-built (synthetic) one only fills a gap. */
function pickEnd<T extends ProjectionEvent>(candidates: T[]): T | null {
  if (candidates.length === 0) return null;
  const real = candidates.filter(event => event.data?.synthetic !== true);
  const pool = real.length > 0 ? real : candidates;
  return pool[pool.length - 1];
}
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** How many visits without an exit one session is followed in at a time. */
export const PLAY_OPEN_VISITS = 32;

export function projectSession(input: ProjectionInput): { session: SessionProjection; visits: VisitProjection[] } | null {
  const events = [...input.events].sort(inOrder);
  const heartbeat = input.heartbeat && input.heartbeat.seq >= 0 ? input.heartbeat : null;
  if (events.length === 0 && !heartbeat) return null;
  const alias = input.alias ?? ((id: string) => id);

  const start = events.find(event => event.type === 'session_start') ?? null;
  const end = pickEnd(events.filter(event => event.type === 'session_end'));

  // When the session began by the server's clock. Without a start record, the earliest "event time − ms".
  let startedAt: number;
  if (start) {
    startedAt = Date.parse(start.event_time) - start.ms;
  } else {
    startedAt = heartbeat?.event_time ? Date.parse(heartbeat.event_time) - heartbeat.ms : Infinity;
    for (const event of events) startedAt = Math.min(startedAt, Date.parse(event.event_time) - event.ms);
  }

  let seenMs = Math.max(0, heartbeat?.ms ?? 0);
  let seenAct = Math.max(0, heartbeat?.act ?? 0);
  for (const event of events) { seenMs = Math.max(seenMs, event.ms); seenAct = Math.max(seenAct, event.act); }
  const closedByServer = !end && input.now - Date.parse(input.lastSeenAt) > PLAY_SESSION_CLOSE_AFTER_MS;
  const closed = !!end || closedByServer;
  const durMs = end ? Number(end.data?.dur_ms ?? end.ms) : seenMs;
  const activeMs = end ? end.act : seenAct;

  const s = start?.data ?? {};
  const tzMin = typeof s.tz_min === 'number' ? s.tz_min : 0;
  const perf = events.filter(event => event.type === 'perf' && typeof event.data?.fps_avg === 'number');
  const perfSeconds = perf.reduce((sum, event) => sum + Number(event.data!.win_s || 0), 0);
  const lowFps = perf.map(event => event.data!.fps_p05).filter((value): value is number => typeof value === 'number');

  // The active clock skips pauses and idle time. Repeated failures, perf samples and
  // heartbeats do not constitute progress. Include the quiet tail up to the last activity.
  const changes = events.filter(e => ['progress', 'section_enter', 'section_exit'].includes(e.type));
  const gap = (start: number, length: number, points: ProjectionEvent[]) => {
    let last = start;
    let longest = 0;
    for (const e of points) {
      const next = Math.min(start + length, Math.max(last, e.act));
      longest = Math.max(longest, next - last);
      last = next;
    }
    return Math.max(longest, start + length - last);
  };

  // ── visits ──
  const byVisit = new Map<string, { enters: ProjectionEvent[]; exits: ProjectionEvent[] }>();
  for (const event of events) {
    if (event.type !== 'section_enter' && event.type !== 'section_exit') continue;
    const visit = text(event.data?.visit);
    if (!visit) continue;
    const entry = byVisit.get(visit) ?? { enters: [], exits: [] };
    (event.type === 'section_enter' ? entry.enters : entry.exits).push(event);
    byVisit.set(visit, entry);
  }
  const fails = events.filter(event => event.type === 'fail');
  const visits: VisitProjection[] = [];
  for (const [visit, { enters, exits }] of byVisit) {
    const enter = enters[0] ?? null;
    const exit = pickEnd(exits);
    const first = (enter ?? exit)!;
    const sectionId = alias(text(first.data?.sec));
    const enterMs = enter ? enter.ms : Math.max(0, exit!.ms - Number(exit!.data?.vdur ?? 0));
    const enterAct = enter ? enter.act : Math.max(0, exit!.act - Number(exit!.data?.vact ?? 0));
    let exitMs: number | null;
    let visitActive: number;
    let visitDur: number;
    let outcome: string;
    let closedBy: string;
    if (exit) {
      exitMs = exit.ms; visitActive = Number(exit.data?.vact ?? 0); visitDur = Number(exit.data?.vdur ?? 0);
      outcome = text(exit.data?.outcome); closedBy = 'client';
    } else {
      // No exit arrived. Once the session is over the visit ended with it; until then it is still open.
      exitMs = closed ? Math.max(enterMs, durMs) : null;
      visitActive = Math.max(0, activeMs - enterAct);
      visitDur = Math.max(0, (closed ? Math.max(enterMs, durMs) : seenMs) - enterMs);
      outcome = closed ? 'interrupted' : ''; closedBy = closed ? 'server' : '';
    }
    const inside = (e: ProjectionEvent) => e.ms >= enterMs && (exitMs === null || e.ms <= exitMs);
    const sameSection = (e: ProjectionEvent) => e.data?.sec && alias(text(e.data.sec)) === sectionId;
    const progress = changes.filter(e => inside(e) && (e.type !== 'progress' || !e.data?.sec || sameSection(e)));
    const causes = fails.filter(e => inside(e) && sameSection(e)).map(e => text(e.data?.cause));
    const lastStep = progress.filter(e => e.type === 'progress').at(-1);
    visits.push({
      enter_act: enterAct, gap_ms: gap(enterAct, visitActive, progress), last_step: text(lastStep?.data?.step) || null,
      fail_causes: causes.join(','),
      visit, section_id: sectionId, lane: text(first.data?.lane), via: text(enter?.data?.via), source: first.source,
      local_day: dayOf(startedAt + enterMs, tzMin),
      entered_at: iso(startedAt + enterMs), exited_at: exitMs === null ? null : iso(startedAt + exitMs),
      enter_ms: enterMs, exit_ms: exitMs, active_ms: visitActive, dur_ms: visitDur, outcome, closed_by: closedBy,
      synthetic: exit?.data?.synthetic === true,
      fails: causes.length,
    });
  }
  visits.sort((a, b) => a.enter_ms - b.enter_ms || (a.visit < b.visit ? -1 : a.visit > b.visit ? 1 : 0));
  // A game has a handful of sections open at once. A visit with no exit moves with every heartbeat, so only
  // the latest few are followed; older ones are closed where they began and never change again.
  const unexited = visits.filter(visit => !byVisit.get(visit.visit)!.exits.length);
  for (const visit of unexited.slice(0, Math.max(0, unexited.length - PLAY_OPEN_VISITS))) {
    Object.assign(visit, { exited_at: visit.entered_at, exit_ms: visit.enter_ms, active_ms: 0, gap_ms: 0, dur_ms: 0, outcome: 'interrupted', closed_by: 'server' });
  }

  // The deepest section still open when the session ended: the one entered last among those the end closed.
  const openAtEnd = (lane: string): string | null => {
    const open = visits.filter(visit => visit.lane === lane && ((visit.outcome === 'interrupted' && visit.exit_ms === durMs) || visit.outcome === ''));
    if (open.length > 0) return open[open.length - 1].section_id;
    const beat = lane === 'main' ? heartbeat?.main : heartbeat?.place;
    return !end && beat ? alias(beat) : null;
  };

  const session: SessionProjection = {
    gap_ms: gap(0, activeMs, events.filter(e => ['progress', 'mark', 'fail', 'section_enter', 'section_exit'].includes(e.type))),
    early_steps: [...new Set(changes.filter(e => e.type === 'progress' && e.act <= 900_000).map(e => text(e.data?.step)))].filter(Boolean),
    hitches: perf.some(e => e.data?.hitch != null) ? perf.reduce((sum, e) => sum + Number(e.data?.hitch || 0), 0) : null,
    launch_id: text(s.launch), n: typeof s.n === 'number' ? s.n : 0, has_start: !!start,
    started_at: iso(startedAt), ended_at: closed ? iso(startedAt + durMs) : null, local_day: dayOf(startedAt, tzMin), tz_min: tzMin,
    end_reason: end ? text(end.data?.reason) : closedByServer ? 'unknown' : '', end_synthetic: end?.data?.synthetic === true,
    dur_ms: durMs, active_ms: activeMs,
    idle_ms: end ? Number(end.data?.idle_ms ?? 0) : heartbeat?.idle_ms ?? 0,
    bg_ms: end ? Number(end.data?.bg_ms ?? 0) : heartbeat?.bg_ms ?? 0,
    pause_ms: end ? Number(end.data?.pause_ms ?? 0) : heartbeat?.pause_ms ?? 0,
    version: text(s.build?.version), commit_sha: text(s.build?.commit), build_number: numberOrNull(s.build?.number),
    channel: text(s.build?.channel), config: text(s.build?.config), engine: text(s.build?.engine),
    actor_kind: text(s.actor?.kind), actor_via: text(s.actor?.via), internal: s.internal === true, consent: text(s.consent),
    client: text(s.platform?.client), os: text(s.platform?.os), os_ver: text(s.platform?.os_ver), arch: text(s.platform?.arch),
    device: text(s.platform?.device), cpu_cores: numberOrNull(s.platform?.cpu_cores), ram_gb: numberOrNull(s.platform?.ram_gb),
    gpu: text(s.platform?.gpu), gpu_vendor: text(s.platform?.gpu_vendor), screen: text(s.platform?.screen), browser: text(s.platform?.browser),
    locale: text(s.locale), tags: Array.isArray(s.tags) ? s.tags : null,
    dropped: typeof s.dropped === 'number' ? s.dropped : 0,
    events: events.length, fails: fails.length,
    fps_avg: perfSeconds > 0 ? perf.reduce((sum, event) => sum + event.data!.fps_avg * Number(event.data!.win_s || 0), 0) / perfSeconds : null,
    fps_p05: lowFps.length > 0 ? lowFps.reduce((low, value) => Math.min(low, value)) : null,
    end_main: openAtEnd('main'), end_place: openAtEnd('place'),
  };
  return { session, visits };
}

/** Keeps the later of two heartbeats. `seq` is the client's own counter, so the larger one is the later one. */
export function mergeHeartbeat(current: HeartbeatState | null, incoming: HeartbeatState): HeartbeatState {
  return !current || incoming.seq > current.seq ? incoming : current;
}
