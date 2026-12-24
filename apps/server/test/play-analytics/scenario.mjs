// Play analytics test scenarios → wire batches (docs/play-analytics.md "검증").
//
// A scenario lists sessions in plain terms (which install, which local day and clock time, how many seconds of
// each kind, how it ended, optional section visits). expandScenario() turns each session into one ingest
// batch in wire format v1. Used by the server tests, the browser test and the local demo server, so they all
// post exactly the same bytes.
import { createHash } from 'node:crypto';

/** A stable lowercase UUID for a name — the same scenario always produces the same ids. */
export function uuidFrom(name) {
  const hex = createHash('sha256').update(name).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const iso = at => new Date(at).toISOString();
export const addDays = (day, days) => new Date(Date.parse(`${day}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** Day 0 of a scenario: seven UTC days before `now`, so day 6 ended before `now`. */
export const anchorDay = (now = Date.now()) => addDays(iso(now).slice(0, 10), -7);

/** When a session started, as epoch ms: local wall clock on scenario day `day`, at `tz_min` east of UTC. */
export function sessionStart(anchor, session, install) {
  return Date.parse(`${addDays(anchor, session.day)}T${session.local}:00.000Z`) - install.tz_min * 60_000;
}

/**
 * @returns one entry per session: { id, install, sid, body } where body is the JSON to POST.
 * `tag` separates runs that must not share ids (two apps fed the same scenario).
 */
export function expandScenario(scenario, { anchor, key, app, sentAt = Date.now(), tag = '', source = 'client' }) {
  return scenario.sessions.map(session => {
    const install = scenario.installs[session.install];
    const start = sessionStart(anchor, session, install);
    const sid = uuidFrom(`${tag}session:${session.id}`);
    const raw = [];
    const push = (type, atS, actS, more) => raw.push({ type, ms: Math.round(atS * 1000), act: Math.round(actS * 1000), more });
    push('session_start', 0, 0, {
      launch: uuidFrom(`${tag}launch:${session.id}`), n: session.n,
      build: { version: install.version, channel: install.channel, commit: 'abc1234', number: 7 },
      actor: { kind: install.actor, via: 'default' }, internal: install.internal,
      platform: { client: 'ue', os: install.os, arch: 'x64', gpu_vendor: 'nvidia' },
      locale: 'en-US', tz_min: install.tz_min, consent: install.channel === 'dev' ? 'dev' : 'granted',
      secret_hash: createHash('sha256').update(`${tag}secret:${session.install}`).digest('hex'),
    });
    for (const visit of session.visits || []) {
      push('section_enter', visit.enter[0], visit.enter[1], { sec: visit.sec, lane: visit.lane, visit: visit.visit, via: 'start' });
      if (visit.exit) {
        push('section_exit', visit.exit[0], visit.exit[1], {
          sec: visit.sec, lane: visit.lane, visit: visit.visit, outcome: visit.exit[2],
          vact: Math.round((visit.exit[1] - visit.enter[1]) * 1000), vdur: Math.round((visit.exit[0] - visit.enter[0]) * 1000),
        });
      }
    }
    for (const fail of session.fails || []) push('fail', fail.at[0], fail.at[1], { cause: fail.cause, sec: fail.sec });
    if (session.last) {
      push('heartbeat', session.last.at_s, session.last.active_s, {
        state: 'active', idle_ms: (session.last.idle_s || 0) * 1000, bg_ms: 0, pause_ms: 0,
        main: (session.visits || []).find(visit => visit.lane === 'main' && !visit.exit)?.sec ?? null,
      });
    }
    if (session.end !== 'none') {
      const dur = session.active_s + session.idle_s + session.bg_s + session.pause_s;
      push('session_end', dur, session.active_s, {
        reason: session.end, ...(session.end === 'crash' || session.end === 'abnormal' ? { synthetic: true } : {}),
        dur_ms: dur * 1000, idle_ms: session.idle_s * 1000, bg_ms: session.bg_s * 1000, pause_ms: session.pause_s * 1000,
      });
    }
    // Stable order by session clock; the start first and the end last when clocks tie.
    const rank = type => (type === 'session_start' ? 0 : type === 'session_end' ? 3 : type === 'section_exit' ? 1 : 2);
    raw.sort((a, b) => a.ms - b.ms || rank(a.type) - rank(b.type));
    const events = raw.map((event, seq) => ({
      id: uuidFrom(`${tag}event:${session.id}:${seq}`), sid, seq, type: event.type, t: iso(start + event.ms), ms: event.ms, act: event.act, ...event.more,
    }));
    return {
      id: session.id, install: session.install, sid, stale: session.stale === true,
      body: {
        v: 1, key, app, batch: uuidFrom(`${tag}batch:${session.id}`), sent_at: iso(sentAt),
        install: uuidFrom(`${tag}install:${session.install}`), source, sdk: 'test/1.0.0', events,
      },
    };
  });
}
