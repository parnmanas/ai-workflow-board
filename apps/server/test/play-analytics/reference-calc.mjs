// Reference calculator (docs/play-analytics.md "검증") — the overview numbers computed a second time, straight
// from the wire batches, without any server code. The server stores, projects, rolls up and queries; this
// file just loops over what was sent. The integration test requires both to agree exactly.
//
// It reads only what a batch says: a session's attributes from its session_start, its lengths from its
// session_end (or, without one, the largest ms/act any of its events carries), its local day from the start
// time shifted by tz_min.

const EDGES_MS = [60_000, 300_000, 900_000, 1_800_000, 3_600_000, 7_200_000];
const ABNORMAL = ['crash', 'abnormal', 'unknown'];

/** bodies: ingest bodies as posted. serverClosed: session ids the server is known to have closed as `unknown`. */
export function referenceOverview(bodies, { from, to, channels = ['release', 'playtest'], actors = ['human'], internal = 'exclude', serverClosed = [] } = {}) {
  const sessions = new Map();
  for (const body of bodies) {
    for (const event of body.events) {
      let session = sessions.get(event.sid);
      if (!session) { session = { install: body.install, maxMs: 0, maxAct: 0 }; sessions.set(event.sid, session); }
      session.maxMs = Math.max(session.maxMs, event.ms);
      session.maxAct = Math.max(session.maxAct, event.act);
      if (event.type === 'session_start') {
        session.startedAt = Date.parse(event.t) - event.ms;
        session.tz = event.tz_min ?? 0;
        session.channel = event.build.channel; session.actor = event.actor.kind; session.internal = event.internal;
      }
      if (event.type === 'session_end') session.end = { reason: event.reason, active: event.act, dur: event.dur_ms };
    }
  }
  const rows = [...sessions.entries()].filter(([, session]) => session.startedAt !== undefined).map(([sid, session]) => ({
    sid, install: session.install, startedAt: session.startedAt,
    day: new Date(session.startedAt + session.tz * 60_000).toISOString().slice(0, 10),
    channel: session.channel, actor: session.actor, internal: session.internal,
    active: session.end ? session.end.active : session.maxAct,
    dur: session.end ? session.end.dur : session.maxMs,
    reason: session.end ? session.end.reason : serverClosed.includes(sid) ? 'unknown' : 'open',
  }));

  // An install is new on the local day of its earliest session, counted in whatever view that session is in.
  const firstOf = new Map();
  for (const row of rows) {
    const first = firstOf.get(row.install);
    if (!first || row.startedAt < first.startedAt) firstOf.set(row.install, row);
  }
  const inView = row => row.day >= from && row.day <= to
    && (channels.length === 0 || channels.includes(row.channel))
    && (actors.length === 0 || actors.includes(row.actor))
    && (internal === 'include' || row.internal === (internal === 'only'));
  const shown = rows.filter(inView);

  const lengths = shown.map(row => row.active).sort((a, b) => a - b);
  const middle = Math.floor(lengths.length / 2);
  const buckets = new Array(EDGES_MS.length + 1).fill(0);
  const reasons = {};
  for (const row of shown) {
    const bucket = EDGES_MS.findIndex(edge => row.active < edge);
    buckets[bucket === -1 ? EDGES_MS.length : bucket] += 1;
    reasons[row.reason] = (reasons[row.reason] || 0) + 1;
  }
  const days = {};
  for (const row of shown) {
    const day = (days[row.day] ??= { sessions: 0, installs: new Set(), new_installs: 0, active_ms_sum: 0 });
    day.sessions += 1; day.installs.add(row.install); day.active_ms_sum += row.active;
  }
  let newInstalls = 0;
  for (const first of firstOf.values()) {
    if (!inView(first)) continue;
    newInstalls += 1;
    days[first.day].new_installs += 1;
  }
  return {
    sessions: shown.length,
    active_installs: new Set(shown.map(row => row.install)).size,
    new_installs: newInstalls,
    active_ms_sum: shown.reduce((sum, row) => sum + row.active, 0),
    dur_ms_sum: shown.reduce((sum, row) => sum + row.dur, 0),
    median_active_ms: lengths.length === 0 ? null : lengths.length % 2 === 1 ? lengths[middle] : (lengths[middle - 1] + lengths[middle]) / 2,
    p90_active_ms: lengths.length === 0 ? null : lengths[Math.min(lengths.length - 1, Math.max(0, Math.ceil(0.9 * lengths.length) - 1))],
    abnormal_sessions: ABNORMAL.reduce((sum, reason) => sum + (reasons[reason] || 0), 0),
    end_reasons: reasons,
    length_buckets: buckets,
    days: Object.fromEntries(Object.entries(days).map(([day, value]) => [day, {
      sessions: value.sessions, active_installs: value.installs.size, new_installs: value.new_installs, active_ms_sum: value.active_ms_sum,
    }])),
  };
}
