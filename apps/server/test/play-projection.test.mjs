import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeHeartbeat, projectSession, PLAY_OPEN_VISITS, PLAY_SESSION_CLOSE_AFTER_MS } from '../dist/modules/play-analytics/play-projection.js';
import {
  createDayRollup, isLocalDay, lengthBucket, matchesFilters, median, percentile, PLAY_CELLS_PER_GROUP, PLAY_DEFAULT_FILTERS, PLAY_OTHER, rollupDay, sumCells,
} from '../dist/modules/play-analytics/play-rollup.logic.js';
import { PlayRateLimiter } from '../dist/modules/play-analytics/play-rate-limit.js';
import { rng } from './play-analytics/fake-sessions.mjs';

// docs/play-analytics.md "투영", "집계" — the pure half: events of one session → session row and visits, and
// one day of sessions → rollup cells. Nothing here touches a database.

const START = Date.parse('2026-03-10T01:00:00.000Z');
const at = ms => new Date(START + ms).toISOString();
let serial = 0;
const event = (type, ms, act, data = {}, more = {}) => ({
  event_id: `e${String(serial++).padStart(4, '0')}`, source: 'client', seq: serial, type, event_time: at(ms), ms, act, data, ...more,
});
const START_DATA = {
  launch: 'l1', n: 3, build: { version: '1.2.0', channel: 'release', commit: 'abc1234' }, actor: { kind: 'human', via: 'default' }, internal: false,
  platform: { client: 'ue', os: 'windows' }, tz_min: 540, consent: 'granted',
};
/** A session with two finished visits, one left open, two fails and a real end. */
function fullSession() {
  return [
    event('session_start', 0, 0, START_DATA),
    event('section_enter', 1_000, 1_000, { sec: 'ch01', lane: 'main', visit: 'a', via: 'start' }),
    event('fail', 30_000, 28_000, { cause: 'hull_lost', sec: 'ch01' }),
    event('section_exit', 60_000, 50_000, { sec: 'ch01', lane: 'main', visit: 'a', outcome: 'completed', vact: 49_000, vdur: 59_000 }),
    event('section_enter', 60_000, 50_000, { sec: 'ch02', lane: 'main', visit: 'b', via: 'start' }),
    event('section_enter', 61_000, 51_000, { sec: 'harbor', lane: 'place', visit: 'c', via: 'travel' }),
    event('fail', 70_000, 60_000, { cause: 'hull_lost', sec: 'ch02' }),
    event('section_exit', 90_000, 80_000, { sec: 'harbor', lane: 'place', visit: 'c', outcome: 'left', vact: 29_000, vdur: 29_000 }),
    event('perf', 80_000, 70_000, { win_s: 60, fps_avg: 60, fps_p05: 40 }),
    event('perf', 95_000, 85_000, { win_s: 20, fps_avg: 30, fps_p05: 22 }),
    event('session_end', 100_000, 88_000, { reason: 'menu_quit', dur_ms: 100_000, idle_ms: 12_000, bg_ms: 0, pause_ms: 0 }),
  ];
}
const project = (events, more = {}) => projectSession({ events, heartbeat: null, lastSeenAt: at(100_000), now: START + 200_000, ...more });
const shuffle = (items, seed) => {
  const random = rng(seed);
  const out = [...items];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [out[index], out[other]] = [out[other], out[index]];
  }
  return out;
};

test('a session is rebuilt from its events: lengths, local day, visits and what was open at the end', () => {
  const { session, visits } = project(fullSession());
  assert.equal(session.started_at, at(0));
  assert.equal(session.ended_at, at(100_000));
  assert.equal(session.local_day, '2026-03-10', '01:00 UTC is 10:00 on the same day at UTC+9');
  assert.deepEqual([session.dur_ms, session.active_ms, session.idle_ms], [100_000, 88_000, 12_000]);
  assert.deepEqual([session.end_reason, session.end_synthetic, session.has_start, session.n], ['menu_quit', false, true, 3]);
  assert.deepEqual([session.version, session.channel, session.actor_kind, session.os, session.commit_sha], ['1.2.0', 'release', 'human', 'windows', 'abc1234']);
  assert.deepEqual([session.events, session.fails], [11, 2]);
  assert.equal(session.fps_avg, (60 * 60 + 30 * 20) / 80, 'frame rate is weighted by the seconds each sample covers');
  assert.equal(session.fps_p05, 22);
  assert.deepEqual(visits.map(v => [v.visit, v.section_id, v.lane, v.active_ms, v.dur_ms, v.outcome, v.closed_by, v.fails]), [
    ['a', 'ch01', 'main', 49_000, 59_000, 'completed', 'client', 1],
    // No exit arrived for ch02: the end of the session ends it, with the active time since it was entered.
    ['b', 'ch02', 'main', 38_000, 40_000, 'interrupted', 'server', 1],
    ['c', 'harbor', 'place', 29_000, 29_000, 'left', 'client', 0],
  ]);
  assert.equal(session.end_main, 'ch02');
  assert.equal(session.end_place, null, 'the place visit was closed before the end');
});

test('the result does not depend on the order events arrived in', () => {
  const events = fullSession();
  const expected = JSON.stringify(project(events));
  const random = rng(11);
  for (let round = 0; round < 200; round += 1) {
    const shuffled = [...events];
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const other = Math.floor(random() * (index + 1));
      [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
    }
    assert.equal(JSON.stringify(project(shuffled)), expected);
  }
  assert.equal(JSON.stringify(project([...events].reverse())), expected);
});

test('a session nobody ended stays open, then closes as unknown 24 hours after it was last heard from', () => {
  const events = fullSession().slice(0, 5);
  const heartbeat = { seq: 40, ms: 75_000, act: 64_000, idle_ms: 11_000, bg_ms: 0, pause_ms: 0, state: 'active', main: 'ch02', place: null, event_time: at(75_000) };
  const open = project(events, { heartbeat, lastSeenAt: at(75_000), now: START + 75_000 + PLAY_SESSION_CLOSE_AFTER_MS });
  assert.deepEqual([open.session.end_reason, open.session.ended_at, open.session.dur_ms, open.session.active_ms, open.session.idle_ms], ['', null, 75_000, 64_000, 11_000]);
  assert.deepEqual(open.visits.map(v => [v.visit, v.outcome, v.exit_ms, v.active_ms, v.dur_ms]), [['a', 'completed', 60_000, 49_000, 59_000], ['b', '', null, 14_000, 15_000]]);
  assert.equal(open.session.end_main, 'ch02');

  const closed = project(events, { heartbeat, lastSeenAt: at(75_000), now: START + 75_000 + PLAY_SESSION_CLOSE_AFTER_MS + 1 });
  assert.deepEqual([closed.session.end_reason, closed.session.ended_at, closed.session.dur_ms, closed.session.active_ms], ['unknown', at(75_000), 75_000, 64_000]);
  assert.deepEqual(closed.visits.map(v => [v.visit, v.outcome, v.closed_by, v.exit_ms, v.active_ms]), [['a', 'completed', 'client', 60_000, 49_000], ['b', 'interrupted', 'server', 75_000, 14_000]]);
});

test('an end the game wrote itself beats one rebuilt from the journal on the next launch', () => {
  const events = fullSession();
  const synthetic = event('session_end', 96_000, 86_000, { reason: 'abnormal', synthetic: true, dur_ms: 96_000, idle_ms: 10_000, bg_ms: 0, pause_ms: 0 });
  assert.equal(project([...events, synthetic]).session.end_reason, 'menu_quit');
  const withoutReal = [...events.slice(0, -1), synthetic];
  const result = project(withoutReal);
  assert.deepEqual([result.session.end_reason, result.session.end_synthetic, result.session.dur_ms, result.session.active_ms], ['abnormal', true, 96_000, 86_000]);
});

test('events without their start still make a session; the start fills it in when it arrives', () => {
  const events = fullSession();
  const late = project(events.slice(1));
  assert.equal(late.session.has_start, false);
  assert.equal(late.session.started_at, at(0), 'derived from an event time minus its session clock');
  assert.deepEqual([late.session.channel, late.session.version, late.session.local_day], ['', '', '2026-03-10']);
  assert.deepEqual([late.session.dur_ms, late.session.active_ms, late.session.end_reason], [100_000, 88_000, 'menu_quit']);
  // The visit whose enter is missing is rebuilt from what its exit says.
  const exitOnly = project([events[0], events[3], events[10]]);
  assert.deepEqual(exitOnly.visits.map(v => [v.visit, v.enter_ms, v.exit_ms, v.active_ms, v.dur_ms, v.via]), [['a', 1_000, 60_000, 49_000, 59_000, '']]);
  assert.equal(projectSession({ events: [], heartbeat: null, lastSeenAt: at(0), now: START }), null);
});

test('a renamed section counts under its current id, and a game server may add to a client session', () => {
  const events = fullSession();
  const alias = id => (id === 'ch01' ? 'chapter-1' : id);
  const renamed = project(events, { alias });
  assert.deepEqual(renamed.visits.map(v => [v.section_id, v.fails]), [['chapter-1', 1], ['ch02', 1], ['harbor', 0]]);
  // Each source numbers its own events, so equal seq values from two sources must not collide or reorder.
  const fromServer = event('section_enter', 62_000, 52_000, { sec: 'raid', lane: 'side', visit: 's1', via: 'auto' }, { source: 'server', seq: 1 });
  const both = project([...events, fromServer]);
  assert.deepEqual(both.visits.find(v => v.visit === 's1') && [both.visits.find(v => v.visit === 's1').source, both.visits.find(v => v.visit === 's1').outcome], ['server', 'interrupted']);
});

test('the later heartbeat is kept, whatever order they arrive in', () => {
  const older = { seq: 5, ms: 1, act: 1, idle_ms: 0, bg_ms: 0, pause_ms: 0, state: 'active', main: null, place: null, event_time: at(1) };
  const newer = { ...older, seq: 9, ms: 9 };
  assert.equal(mergeHeartbeat(null, older), older);
  assert.equal(mergeHeartbeat(older, newer), newer);
  assert.equal(mergeHeartbeat(newer, older), newer);
  assert.equal(mergeHeartbeat(newer, { ...newer }), newer, 'a repeat of the same heartbeat changes nothing');
});

test('one day rolls up into cells; a new install is counted once, where its first session of the day is', () => {
  const session = (id, install, startedAt, more = {}) => ({
    session_id: id, install_id: install, started_at: startedAt, version: '1.0.0', channel: 'release', actor_kind: 'human', os: 'windows', internal: false,
    active_ms: 100_000, dur_ms: 120_000, end_reason: 'menu_quit', ...more,
  });
  const sessions = [
    session('s1', 'A', '2026-03-10T05:00:00.000Z'),
    session('s2', 'A', '2026-03-10T03:00:00.000Z', { version: '1.1.0', active_ms: 30_000, end_reason: 'crash' }),
    session('s3', 'B', '2026-03-10T04:00:00.000Z', { active_ms: 7_200_000, end_reason: '' }),
    session('s4', 'C', '2026-03-10T04:00:00.000Z', { os: 'linux', internal: true, actor_kind: 'agent', channel: 'dev' }),
  ];
  const cells = rollupDay(sessions, install => install !== 'B');
  const cell = (version, os) => cells.find(c => c.version === version && c.os === os);
  assert.equal(cells.length, 3);
  assert.deepEqual([cell('1.0.0', 'windows').sessions, cell('1.0.0', 'windows').active_installs, cell('1.0.0', 'windows').new_installs], [2, 2, 0]);
  assert.deepEqual([cell('1.1.0', 'windows').sessions, cell('1.1.0', 'windows').new_installs], [1, 1], 'A is new in the cell of its earliest session');
  assert.deepEqual(cell('1.0.0', 'windows').end_reasons, { menu_quit: 1, open: 1 });
  assert.deepEqual(cell('1.0.0', 'windows').length_buckets, [0, 1, 0, 0, 0, 0, 1]);
  assert.deepEqual(rollupDay([...sessions].reverse(), install => install !== 'B'), cells, 'row order does not matter');

  const everything = sumCells(cells);
  assert.deepEqual([everything.sessions, everything.new_installs, everything.active_ms_sum, everything.abnormal_sessions], [4, 2, 7_430_000, 1]);
  const shown = sumCells(cells.filter(c => matchesFilters(c, PLAY_DEFAULT_FILTERS)));
  assert.deepEqual([shown.sessions, shown.new_installs, shown.end_reasons], [3, 1, { menu_quit: 1, open: 1, crash: 1 }]);
  assert.equal(matchesFilters(cell('1.0.0', 'linux'), { ...PLAY_DEFAULT_FILTERS, channels: [], actors: [], internal: 'only' }), true);
  assert.equal(matchesFilters(cell('1.0.0', 'linux'), { ...PLAY_DEFAULT_FILTERS, channels: [], actors: [], internal: 'include', os: ['windows'] }), false);
});

test('a session is followed in a few open visits at a time; older ones close where they began', () => {
  const extra = 5;
  const enters = Array.from({ length: PLAY_OPEN_VISITS + extra }, (_, index) => event('section_enter', 1_000 + index * 100, 1_000 + index * 100, {
    sec: `room${index}`, lane: 'place', visit: `v${String(index).padStart(3, '0')}`, via: 'travel',
  }));
  const events = [event('session_start', 0, 0, START_DATA), ...enters];
  const heartbeat = { seq: 900, ms: 60_000, act: 50_000, idle_ms: 0, bg_ms: 0, pause_ms: 0, state: 'active', main: null, place: null, event_time: at(60_000) };
  const { visits } = project(events, { heartbeat });
  assert.equal(visits.length, PLAY_OPEN_VISITS + extra, 'every visit is still a row');
  const dropped = visits.slice(0, extra);
  const followed = visits.slice(extra);
  assert.ok(dropped.every(visit => visit.outcome === 'interrupted' && visit.closed_by === 'server' && visit.dur_ms === 0 && visit.active_ms === 0 && visit.exit_ms === visit.enter_ms));
  assert.ok(followed.every(visit => !(visit.closed_by === 'server' && visit.dur_ms === 0)), 'the latest are still followed');
  // The rows that were closed do not move when the session goes on, so a long session rewrites a bounded number of rows.
  const later = project(events, { heartbeat: { ...heartbeat, seq: 901, ms: 120_000, act: 100_000, event_time: at(120_000) } }).visits;
  assert.deepEqual(later.slice(0, extra), dropped);
  assert.notDeepEqual(later.slice(extra), followed);
  // An exit that does arrive is still honoured, wherever the visit is in the list.
  const exited = project([...events, event('section_exit', 30_000, 25_000, { sec: 'room0', lane: 'place', visit: 'v000', outcome: 'left', vact: 20_000, vdur: 29_000 })], { heartbeat }).visits;
  assert.deepEqual([exited[0].outcome, exited[0].active_ms], ['left', 20_000]);
  assert.equal(project(shuffle(events, 5), { heartbeat }).visits.length, visits.length);
  assert.deepEqual(project(shuffle(events, 5), { heartbeat }).visits, visits, 'whatever order they arrived in');
});

test('a day keeps a bounded number of cells: the long tail of versions is counted together', () => {
  const session = (index, more = {}) => ({
    session_id: `s${String(index).padStart(4, '0')}`, install_id: `i${index}`, started_at: '2026-03-10T05:00:00.000Z', version: `1.0.${index}`, channel: 'release',
    actor_kind: 'human', os: 'windows', internal: false, active_ms: 60_000, dur_ms: 90_000, end_reason: 'menu_quit', ...more,
  });
  // 200 made-up versions of one session each, one real version played ten times, and another group left alone.
  const tail = Array.from({ length: 200 }, (_, index) => session(index));
  const real = Array.from({ length: 10 }, (_, index) => session(1_000 + index, { version: '2.0.0' }));
  const dev = [session(2_000, { channel: 'dev', version: '9.9.9' })];
  const sessions = [...tail, ...real, ...dev];
  const cells = rollupDay(sessions, () => true);
  const release = cells.filter(cell => cell.channel === 'release');
  assert.equal(release.length, PLAY_CELLS_PER_GROUP);
  assert.equal(cells.length, PLAY_CELLS_PER_GROUP + 1, 'a group under the limit is untouched');
  const other = release.find(cell => cell.version === PLAY_OTHER);
  assert.deepEqual([other.os, other.sessions, other.active_installs, other.new_installs], [PLAY_OTHER, 200 - (PLAY_CELLS_PER_GROUP - 2), 200 - (PLAY_CELLS_PER_GROUP - 2), 200 - (PLAY_CELLS_PER_GROUP - 2)]);
  assert.equal(release.find(cell => cell.version === '2.0.0').sessions, 10, 'the versions people actually play keep their own cell');
  // Nothing is lost by folding: every total is what it was.
  const totals = sumCells(cells);
  assert.deepEqual([totals.sessions, totals.new_installs, totals.active_ms_sum, totals.dur_ms_sum], [211, 211, 211 * 60_000, 211 * 90_000]);
  assert.deepEqual(rollupDay(shuffle(sessions, 9), () => true), cells, 'the same sessions fold the same way in any order');
  // Fed a page at a time, as the server does, the result is the same.
  const paged = createDayRollup();
  for (let from = 0; from < sessions.length; from += 37) paged.add(sessions.slice(from, from + 37));
  assert.equal(paged.installs().length, 211);
  assert.deepEqual(paged.finish(() => true), cells);
});

test('length buckets, median and percentile follow the stated definitions', () => {
  assert.deepEqual([0, 59_999, 60_000, 299_999, 300_000, 899_999, 900_000, 1_800_000, 3_600_000, 7_199_999, 7_200_000, 99_000_000].map(lengthBucket), [0, 0, 1, 1, 2, 2, 3, 4, 5, 5, 6, 6]);
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(percentile([], 90), null);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 90), 10);
  assert.equal(percentile([7], 90), 7);
  assert.deepEqual(['2026-02-28', '2026-02-30', '2026-2-3', '', null, '2026-13-01'].map(isLocalDay), [true, false, false, false, false, false]);
});

test('the rate limiter counts per minute window and stays bounded under a flood of distinct keys', () => {
  const limiter = new PlayRateLimiter(60_000, 100);
  for (let n = 0; n < 5; n += 1) assert.equal(limiter.hit('a', 5, 1_000 + n), 0);
  assert.equal(limiter.hit('a', 5, 2_000), 59, 'refused, with the seconds until the window reopens');
  assert.equal(limiter.hit('b', 5, 2_000), 0, 'another bucket is unaffected');
  assert.equal(limiter.hit('a', 5, 61_000), 0, 'a new window starts a minute after the first hit');
  for (let n = 0; n < 5_000; n += 1) limiter.hit(`flood-${n}`, 5, 61_001);
  assert.ok(limiter.size <= 100, `the map stays bounded (${limiter.size})`);
});

test('pace uses active time, resets on progress, and avoids attributing an old interruption to a later exit', () => {
  const input = [
    event('session_start', 0, 0, START_DATA),
    event('section_enter', 0, 0, { sec: 'a', visit: '1', lane: 'main' }),
    event('fail', 100_000, 100_000, { sec: 'a', cause: 'drop' }),
    event('progress', 300_000, 110_000, { sec: 'a', step: 'turn' }),
    event('section_exit', 700_000, 500_000, { sec: 'a', visit: '1', lane: 'main', vact: 500_000, vdur: 700_000, outcome: 'interrupted' }),
    event('section_enter', 700_000, 500_000, { sec: 'b', visit: '2', lane: 'main' }),
    event('section_exit', 710_000, 510_000, { sec: 'b', visit: '2', lane: 'main', vact: 10_000, vdur: 10_000, outcome: 'completed' }),
    event('session_end', 800_000, 520_000, { dur_ms: 800_000, reason: 'menu_quit' }),
  ];
  const { visits, session } = project(input);
  assert.deepEqual([visits[0].gap_ms, visits[0].last_step, visits[0].fail_causes], [390_000, 'turn', 'drop']);
  assert.deepEqual([session.gap_ms, session.early_steps, session.end_main], [390_000, ['turn'], null]);
});

test('retention and section stops count installs, exclude pending, and keep old first visits out of a new period', async () => {
  const { analyzePlay, rate } = await import('../dist/modules/play-analytics/play-analysis.logic.js');
  const period = { from: '2026-03-10', to: '2026-03-25', now: Date.parse('2026-03-26T12:00:00Z'), churnDays: 14 };
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({
    ...project(fullSession()).session, session_id: id, install_id: id, local_day: i === 3 ? '2026-03-25' : '2026-03-10',
    started_at: i === 3 ? '2026-03-25T09:00:00Z' : at(0), ended_at: i === 3 ? '2026-03-25T09:01:40Z' : at(100_000),
  }));
  const rows = [a, b, c, d, e];
  const future = (session_id, time) => ({ session_id, started_at: time, local_day: time.slice(0, 10) });
  const history = {
    catalog: [], canonical: id => id, firstSessions: new Set(['a', 'b', 'c', 'd']),
    earliest: new Map([['e', new Map([['ch02', '2026-03-04T03:00:00Z']])]]),
    visits: new Map(rows.map(s => [s.session_id, project(fullSession()).visits.map(v => ({ ...v, local_day: s.local_day, entered_at: s.started_at, last_step: s.session_id + '_step', fail_causes: 'jump,jump' }))])),
    following: new Map([
      ['a', [future('a2', '2026-03-10T11:00:00Z'), future('a3', '2026-03-11T11:00:00Z')]],
      ['b', [future('b2', '2026-03-25T10:00:00Z')]],
      ['c', [future('c2', '2026-03-12T01:00:00Z')]],
    ]),
  };
  const r = analyzePlay(rows, history, period);
  const s = r.sections.find(row => row.section_id === 'ch02');
  assert.deepEqual([s.installs, s.first_reaches, s.stopped.count, s.returned_1d, s.returned_7d], [5, 4, 4, 1, 2]);
  assert.deepEqual([s.churn.n, s.churn.count, s.pending], [3, 1, 1], 'day 15 is too late, yesterday is undecided');
  assert.deepEqual(s.lost_steps, [{ name: 'b_step', count: 1 }]);
  assert.deepEqual(s.lost_causes, [{ name: 'jump', count: 1 }], 'repeat failures of the same kind count once per lost install');
  history.following.set('d', [future('d2', '2026-03-25T11:00:00Z')]);
  const recent = analyzePlay(rows, history, period).sections.find(row => row.section_id === 'ch02');
  assert.deepEqual([recent.returned_1d, recent.churn.n, recent.churn.count, recent.pending], [2, 3, 1, 1],
    'fast returns in an incomplete window cannot reduce measured churn');
  const [d1, d3, , , d30] = r.retention;
  assert.deepEqual([d1.n, d1.count, d1.pending, d1.rolling.count, d3.count], [3, 1, 1, 3, 0]);
  assert.deepEqual([d30.n, d30.rate, d30.low, d30.high, d30.pending], [0, null, null, null, 4]);
  assert.deepEqual(r.insights, []);
  assert.equal(rate(0, 30).low, 0);
  assert.equal(rate(30, 30).high, 1);
  assert.ok(Math.abs(rate(5, 10).low - 0.23659) < 0.0001);
});

test('main-path churn and first-session D1 splits require enough observations in both groups', async () => {
  const { rate } = await import('../dist/modules/play-analytics/play-analysis.logic.js');
  const { playInsights } = await import('../dist/modules/play-analytics/play-insights.logic.js');
  const row = { installs: 120, visits: 130, lane: 'main', churn: rate(4, 40), stopped: rate(40, 120), stuck: rate(0, 130),
    low_fps: rate(0, 0), abnormal_stops: 0, reached_d1: rate(0, 0), missed_d1: rate(0, 0), fails: 0, versions: [] };
  const wall = { ...row, section_id: 'wall', churn: rate(30, 40), reached_d1: rate(50, 60), missed_d1: rate(8, 60) };
  const data = { early_exit: rate(0, 120), churn_days: 14, sections: [{ ...row, section_id: 'easy' }, wall, { ...row, section_id: 'exit' }] };
  const insights = () => playInsights(data, []).map(i => [i.section, i.rule]).sort();
  assert.deepEqual(insights(), [['wall', 'churn'], ['wall', 'd1']]);
  wall.missed_d1 = rate(1, 29);
  wall.churn = rate(29, 29);
  assert.deepEqual(insights(), []);
});
