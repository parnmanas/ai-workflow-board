// Play analytics wire v1 — shared batches for the server checker and every SDK.
//
//   node test/play-analytics/build-vectors.mjs          rewrite schema/v1.vectors.json
//   node test/play-analytics/build-vectors.mjs --check  exit 1 when the committed file is stale
//
// Each vector is a whole ingest body plus what the server must answer. The expectations are written by
// hand below — they are never produced by running the checker — so test/play-schema.test.mjs compares two
// independent statements of the rules. `json_schema` says whether the body also passes schema/v1.json;
// it is true for bodies refused only by a rule a JSON Schema cannot express (see x-rules there).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const VECTORS_PATH = path.join(here, '..', '..', 'src', 'modules', 'play-analytics', 'schema', 'v1.vectors.json');

const RECEIVED_AT = '2026-12-24T10:15:31.000Z';
const SENT_AT = '2026-12-24T10:15:30.120Z';
const START = Date.parse('2026-12-24T10:00:00.000Z');
const SID = '11111111-2222-4333-8444-555555555555';
const MAIN = 'ch01_first_run';
const iso = at => new Date(at).toISOString();
const eventId = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** One 10.5-minute session that uses all nine event types. Indexes are referred to by name below. */
function fullEvents() {
  const at = (seq, type, ms, act, more) => ({ id: eventId(seq), sid: SID, seq, type, t: iso(START + ms), ms, act, ...more });
  return [
    at(0, 'session_start', 0, 0, {
      launch: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', n: 3,
      build: { version: '0.3.1', commit: '2bdeb90f', number: 412, channel: 'playtest', config: 'Shipping', engine: '5.9.0' },
      actor: { kind: 'human', via: 'default' }, internal: false,
      platform: {
        client: 'ue', os: 'windows', os_ver: '10.0.26100', arch: 'x64', device: 'desktop', cpu_cores: 12, ram_gb: 32,
        gpu: 'NVIDIA GeForce RTX 4070', gpu_vendor: 'nvidia', screen: '2560x1440',
      },
      locale: 'ko-KR', tz_min: 540, tags: ['modded'], consent: 'granted',
      secret_hash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      prev: { sid: '99999999-8888-4777-8666-555555555555', end: 'window_close' }, dropped: 0,
    }),
    at(1, 'section_enter', 1200, 1000, { sec: '@menu', lane: 'place', visit: '1', via: 'auto' }),
    at(2, 'section_exit', 25200, 21000, { sec: '@menu', lane: 'place', visit: '1', outcome: 'left', vact: 20000, vdur: 24000 }),
    at(3, 'section_enter', 25200, 21000, { sec: MAIN, lane: 'main', visit: '2', via: 'start', attrs: { difficulty: 'normal' } }),
    at(4, 'progress', 180000, 170000, { step: 'scan3', sec: MAIN }),
    at(5, 'fail', 240000, 228000, { cause: 'hull_lost', sec: MAIN, attrs: { depth: 120.5, boss: true, weapon: 'harpoon_mk2' } }),
    at(6, 'mark', 300000, 286000, { name: 'docked', value: 3, sec: MAIN }),
    at(7, 'perf', 300000, 286000, { sec: MAIN, win_s: 300, fps_avg: 58.4, fps_p05: 41.2, ft_p95_ms: 22.5, hitch: 2, mem_mb: 6144, quality: 'High', res: '2560x1440' }),
    at(8, 'heartbeat', 360000, 344000, { state: 'active', main: MAIN, place: null, side: [], idle_ms: 4000, bg_ms: 12000, pause_ms: 0 }),
    at(9, 'section_exit', 625200, 581000, { sec: MAIN, lane: 'main', visit: '2', outcome: 'completed', vact: 560000, vdur: 600000 }),
    // 583000 active + 30000 idle + 12000 background + 5000 paused = 630000
    at(10, 'session_end', 630000, 583000, { reason: 'menu_quit', dur_ms: 630000, idle_ms: 30000, bg_ms: 12000, pause_ms: 5000 }),
  ];
}
const I = { start: 0, enterMenu: 1, exitMenu: 2, enter: 3, progress: 4, fail: 5, mark: 6, perf: 7, heartbeat: 8, exit: 9, end: 10 };
const ALL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const except = (...skip) => ALL.filter(i => !skip.includes(i));

function fullBatch() {
  return {
    v: 1, key: 'pa_c_EXAMPLEexampleEXAMPLEexample0000', app: 'sample-game', batch: 'bbbbbbbb-0000-4000-8000-000000000001',
    sent_at: SENT_AT, install: '7b1d2c9e-3f4a-4b5c-8d6e-9f0a1b2c3d4e', source: 'client', sdk: 'ue/1.0.0', events: fullEvents(),
  };
}

const accepted = (indexes, more = {}) => ({ status: 200, accepted: indexes, rejected: [], warnings: [], ...more });
const refusedBatch = (field, status = 400, code = 'bad_batch') => (field ? { status, code, field } : { status, code });
/** Everything accepted except one event. */
const oneRefused = (i, code, field) => ({ status: 200, accepted: except(i), rejected: [field ? { i, code, field } : { i, code }], warnings: [] });

/** [name, why, change(batch) → batch | undefined, expect, json_schema, receivedAt?] */
const CASES = [
  // ── accepted ────────────────────────────────────────────────────────────────────────────────
  ['full_session', 'All nine event types with every optional field.', () => {}, accepted(ALL, {
    // received 10:15:31.000 − (sent 10:15:30.120 − t)
    event_time: { 0: '2026-12-24T10:00:00.880Z', 10: '2026-12-24T10:10:30.880Z' },
  }), true],
  ['required_fields_only', 'Optional fields left out everywhere.', b => {
    const e = b.events;
    e[I.start] = { ...pick(e[I.start], COMMON), launch: e[I.start].launch, n: 1, build: { version: '0.1.0', channel: 'dev' }, actor: { kind: 'agent' },
      internal: true, platform: { client: 'web', os: 'linux' }, consent: 'dev', secret_hash: e[I.start].secret_hash };
    delete e[I.enter].attrs;
    e[I.progress] = { ...pick(e[I.progress], COMMON), step: 'scan3' };
    e[I.fail] = { ...pick(e[I.fail], COMMON), cause: 'hull_lost' };
    e[I.mark] = { ...pick(e[I.mark], COMMON), name: 'docked' };
    e[I.perf] = { ...pick(e[I.perf], COMMON), win_s: 300, fps_avg: 60 };
    e[I.heartbeat] = { ...pick(e[I.heartbeat], COMMON), state: 'idle' };
  }, accepted(ALL), true],
  ['game_server_batch', 'A game server reports what only it knows, with its own seq counter and visit ids, on the client session clock.', b => {
    b.key = 'pa_s_EXAMPLEexampleEXAMPLEexample0000'; b.source = 'server'; b.sdk = 'node/1.0.0';
    const at = (seq, type, ms, act, more) => ({ id: eventId(100 + seq), sid: SID, seq, type, t: iso(START + ms), ms, act, ...more });
    b.events = [
      at(0, 'section_enter', 60000, 55000, { sec: 'contract.haven_shortage', lane: 'side', visit: 's1', via: 'start', attrs: { serial: 17 } }),
      at(1, 'fail', 90000, 84000, { cause: 'timer_out', sec: 'contract.haven_shortage' }),
      at(2, 'section_exit', 120000, 112000, { sec: 'contract.haven_shortage', lane: 'side', visit: 's1', outcome: 'failed', vact: 57000, vdur: 60000 }),
      at(3, 'mark', 120000, 112000, { name: 'contract_paid', value: 0 }),
    ];
  }, accepted([0, 1, 2, 3]), true],
  ['unknown_properties_ignored', 'Properties this version does not name are dropped, reported as warnings, and never refuse anything.', b => {
    b.debug = true;
    b.events[I.start].platform.hostname = 'DESKTOP-1';
    b.events[I.enterMenu].note = 'x';
  }, accepted(ALL, { warnings: [{ i: -1, field: 'debug' }, { i: 0, field: 'platform.hostname' }, { i: 1, field: 'note' }] }), true],
  ['spool_sent_three_days_late', 'Played offline, sent three days later: the gap between sent_at and t is kept.', b => {
    b.sent_at = '2026-12-27T08:00:00.000Z';
  }, accepted(ALL, {
    // received 2026-12-27T08:00:02.000 − (sent 2026-12-27T08:00:00.000 − t 2026-12-24T10:00:00.000) = t + 2 s
    event_time: { 0: '2026-12-24T10:00:02.000Z', 10: '2026-12-24T10:10:32.000Z' },
  }), true, '2026-12-27T08:00:02.000Z'],
  ['sender_clock_a_year_behind', 'The PC clock is wrong by a year; t and sent_at are wrong together, so nothing is lost.', b => {
    b.sent_at = '2025-12-24T10:15:30.120Z';
    for (const e of b.events) e.t = e.t.replace('2026-', '2025-');
  }, accepted(ALL, { event_time: { 0: '2026-12-24T10:00:00.880Z', 10: '2026-12-24T10:10:30.880Z' } }), true],
  ['t_five_minutes_after_sent_at', 'A clock stepped back mid-session: up to 10 minutes "from the future" takes the receive time.', b => {
    b.events[I.end].t = '2026-12-24T10:20:30.120Z';
  }, accepted(ALL, { event_time: { 10: RECEIVED_AT } }), true],
  ['tolerance_edges', 'Exactly 2000 ms of slack on each clock rule is still fine.', b => {
    b.events[I.enterMenu].act = b.events[I.enterMenu].ms + 2000;
    b.events[I.exit].vact = b.events[I.exit].vdur + 2000;
    b.events[I.end].dur_ms = 632000;
  }, accepted(ALL), true],
  ['heartbeat_with_reserved_place', 'The built-in sections are place sections.', b => {
    b.events[I.heartbeat].main = null; b.events[I.heartbeat].place = '@menu'; b.events[I.heartbeat].side = ['contract.haven_shortage'];
  }, accepted(ALL), true],

  // ── whole batch refused ─────────────────────────────────────────────────────────────────────
  ['body_is_an_array', 'The body must be one object.', b => [b], refusedBatch(), false],
  ['wrong_version', 'v is exactly 1.', b => { b.v = 2; }, refusedBatch('v'), false],
  ['missing_key', 'No key.', b => { delete b.key; }, refusedBatch('key'), false],
  ['key_wrong_shape', 'A key is pa_c_ or pa_s_ plus 32 to 64 URL-safe characters.', b => { b.key = 'pa_c_short'; }, refusedBatch('key'), false],
  ['install_uppercase', 'UUIDs are lowercase.', b => { b.install = b.install.toUpperCase(); }, refusedBatch('install'), false],
  ['sent_at_with_offset', 'Timestamps are UTC with a trailing Z.', b => { b.sent_at = '2026-12-24T19:15:30.120+09:00'; }, refusedBatch('sent_at'), false],
  ['sent_at_without_milliseconds', 'Exactly three fraction digits.', b => { b.sent_at = '2026-12-24T10:15:30Z'; }, refusedBatch('sent_at'), false],
  // The pattern cannot know February has no 30th, so the JSON Schema lets this one through.
  ['sent_at_not_a_real_date', 'The date must exist.', b => { b.sent_at = '2026-02-30T10:15:30.120Z'; }, refusedBatch('sent_at'), true],
  ['source_unknown', 'client or server.', b => { b.source = 'bot'; }, refusedBatch('source'), false],
  ['events_empty', 'At least one event.', b => { b.events = []; }, refusedBatch('events'), false],
  ['events_not_a_list', 'events is an array.', b => { b.events = { 0: b.events[0] }; }, refusedBatch('events'), false],
  ['events_201', 'More than 200 events: split the batch in half and send again.', b => {
    b.events = Array.from({ length: 201 }, (_, n) => ({ id: eventId(1000 + n), sid: SID, seq: n, type: 'mark', t: iso(START + n * 1000), ms: n * 1000, act: n * 1000, name: 'tick' }));
  }, refusedBatch(undefined, 413, 'too_many_events'), false],

  // ── one event refused, the rest stored ──────────────────────────────────────────────────────
  ['event_is_a_string', 'An event is an object.', b => { b.events[I.mark] = 'docked'; }, oneRefused(I.mark, 'not_object'), false],
  ['unknown_type', 'Only the nine types exist.', b => { b.events[I.mark].type = 'level_up'; }, oneRefused(I.mark, 'unknown_type', 'type'), false],
  ['missing_common_field', 'Every event carries id, sid, seq, type, t, ms and act.', b => { delete b.events[I.progress].act; }, oneRefused(I.progress, 'missing_field', 'act'), false],
  ['missing_type_field', 'section_enter needs its lane.', b => { delete b.events[I.enter].lane; }, oneRefused(I.enter, 'missing_field', 'lane'), false],
  ['missing_nested_field', 'build.channel is required.', b => { delete b.events[I.start].build.channel; }, oneRefused(I.start, 'missing_field', 'build.channel'), false],
  ['enum_value_unknown', 'outcome is one of five words.', b => { b.events[I.exit].outcome = 'won'; }, oneRefused(I.exit, 'bad_field', 'outcome'), false],
  ['integer_given_as_fraction', 'ms is a whole number.', b => { b.events[I.progress].ms = 180000.5; }, oneRefused(I.progress, 'bad_field', 'ms'), false],
  ['integer_given_as_text', 'Numbers are JSON numbers.', b => { b.events[I.progress].seq = '4'; }, oneRefused(I.progress, 'bad_field', 'seq'), false],
  ['negative_duration', 'Durations are not negative.', b => { b.events[I.exitMenu].vact = -1; }, oneRefused(I.exitMenu, 'bad_field', 'vact'), false],
  ['optional_field_null', 'Leave an optional field out; null is not "absent" (heartbeat main and place excepted).', b => { b.events[I.start].locale = null; }, oneRefused(I.start, 'bad_field', 'locale'), false],
  ['event_id_uppercase', 'Event ids are lowercase UUIDs.', b => { b.events[I.mark].id = b.events[I.mark].id.replace('8000', 'A000'); }, oneRefused(I.mark, 'bad_field', 'id'), false],
  ['section_id_uppercase', 'Section ids are lowercase tokens, not display names.', b => { b.events[I.progress].sec = 'Ch01'; }, oneRefused(I.progress, 'bad_field', 'sec'), false],
  ['section_id_unknown_builtin', 'Only @boot, @menu and @none start with @.', b => { b.events[I.enterMenu].sec = '@lobby'; }, oneRefused(I.enterMenu, 'bad_field', 'sec'), false],
  ['visit_wrong_shape', 'visit is 1 to 16 lowercase letters or digits.', b => { b.events[I.enter].visit = 'Visit-2'; }, oneRefused(I.enter, 'bad_field', 'visit'), false],
  ['attrs_sentence', 'attrs values are numbers, booleans or short tokens — no spaces, so typed text cannot ride along.', b => { b.events[I.fail].attrs.save = 'my first save'; }, oneRefused(I.fail, 'bad_field', 'attrs.save'), false],
  ['attrs_nine_keys', 'At most eight attrs.', b => { b.events[I.fail].attrs = Object.fromEntries(Array.from({ length: 9 }, (_, n) => [`k${n}`, n])); }, oneRefused(I.fail, 'bad_field', 'attrs'), false],
  ['attrs_nested_object', 'attrs are flat.', b => { b.events[I.fail].attrs = { pos: { x: 1 } }; }, oneRefused(I.fail, 'bad_field', 'attrs.pos'), false],
  ['attrs_key_uppercase', 'attrs keys are lowercase snake_case.', b => { b.events[I.fail].attrs = { Depth: 1 }; }, oneRefused(I.fail, 'bad_field', 'attrs.Depth'), false],
  ['gpu_not_ascii', 'Free-text platform fields are printable ASCII; replace other characters before sending.', b => { b.events[I.start].platform.gpu = 'Видеокарта'; }, oneRefused(I.start, 'bad_field', 'platform.gpu'), false],
  ['tags_five', 'At most four session tags.', b => { b.events[I.start].tags = ['a', 'b', 'c', 'd', 'e']; }, oneRefused(I.start, 'bad_field', 'tags'), false],
  ['tz_out_of_range', 'tz_min is minutes east of UTC, −720 to 840.', b => { b.events[I.start].tz_min = 900; }, oneRefused(I.start, 'bad_field', 'tz_min'), false],
  ['heartbeat_main_builtin', 'heartbeat.main is a main section; the built-ins are place sections.', b => { b.events[I.heartbeat].main = '@menu'; }, oneRefused(I.heartbeat, 'bad_field', 'main'), false],
  ['perf_fps_out_of_range', 'fps_avg is 0 to 1000.', b => { b.events[I.perf].fps_avg = 100000; }, oneRefused(I.perf, 'bad_field', 'fps_avg'), false],
  ['two_bad_one_batch', 'Each event is judged alone and reported by its index.', b => {
    b.events[I.progress].step = 'Scan 3'; b.events[I.mark].name = '';
  }, { status: 200, accepted: except(I.progress, I.mark), rejected: [{ i: I.progress, code: 'bad_field', field: 'step' }, { i: I.mark, code: 'bad_field', field: 'name' }], warnings: [] }, false],

  // ── refused by rules a JSON Schema cannot state ─────────────────────────────────────────────
  ['builtin_section_on_main_lane', '@menu is valid on the place lane only.', b => { b.events[I.enterMenu].lane = 'main'; }, oneRefused(I.enterMenu, 'bad_field', 'sec'), true],
  ['server_sends_session_start', 'Sessions are opened and closed by the client.', b => {
    b.key = 'pa_s_EXAMPLEexampleEXAMPLEexample0000'; b.source = 'server'; b.events = [b.events[I.start], b.events[I.mark]];
  }, { status: 200, accepted: [1], rejected: [{ i: 0, code: 'type_not_allowed', field: 'type' }], warnings: [] }, true],
  ['server_sends_heartbeat', 'Heartbeats come from the client.', b => {
    b.key = 'pa_s_EXAMPLEexampleEXAMPLEexample0000'; b.source = 'server'; b.events = [b.events[I.heartbeat]];
  }, { status: 200, accepted: [], rejected: [{ i: 0, code: 'type_not_allowed', field: 'type' }], warnings: [] }, true],
  ['consent_dev_on_playtest_build', 'Only a dev-channel build may skip asking.', b => { b.events[I.start].consent = 'dev'; }, oneRefused(I.start, 'bad_field', 'consent'), true],
  ['active_longer_than_session', 'act may exceed ms by at most 2000.', b => { b.events[I.progress].act = b.events[I.progress].ms + 2001; }, oneRefused(I.progress, 'inconsistent_time', 'act'), true],
  ['session_end_parts_do_not_add_up', 'act + idle_ms + bg_ms + pause_ms must equal dur_ms within 2000.', b => { b.events[I.end].idle_ms = 90000; }, oneRefused(I.end, 'inconsistent_time', 'dur_ms'), true],
  ['visit_active_longer_than_visit', 'vact may exceed vdur by at most 2000.', b => { b.events[I.exit].vact = b.events[I.exit].vdur + 2001; }, oneRefused(I.exit, 'inconsistent_time', 'vact'), true],
  ['event_46_days_old', 'Older than 45 days before sending is refused.', b => { b.events[I.start].t = '2026-11-08T10:00:00.000Z'; }, oneRefused(I.start, 'time_out_of_range', 't'), true],
  ['t_eleven_minutes_after_sent_at', 'More than 10 minutes after sent_at is refused.', b => { b.events[I.end].t = '2026-12-24T10:26:30.121Z'; }, oneRefused(I.end, 'time_out_of_range', 't'), true],
];

const COMMON = ['id', 'sid', 'seq', 'type', 't', 'ms', 'act'];
function pick(source, names) { return Object.fromEntries(names.map(name => [name, source[name]])); }

export function buildVectors() {
  const names = new Set();
  const vectors = CASES.map(([name, why, change, expect, jsonSchema, receivedAt]) => {
    if (names.has(name)) throw new Error(`duplicate vector name: ${name}`);
    names.add(name);
    const base = fullBatch();
    const batch = change(base) ?? base;
    return { name, why, ...(receivedAt ? { received_at: receivedAt } : {}), batch, expect, json_schema: jsonSchema };
  });
  return {
    schema: 1,
    about: 'Generated by apps/server/test/play-analytics/build-vectors.mjs — edit that file, not this one. '
      + 'Each vector: POST `batch` as the body at `received_at` (default below). expect.status 200 lists the indexes of stored events, '
      + 'the refused ones as {i, code, field} and the ignored properties as warnings {i, field} (i = -1 for the envelope); '
      + 'event_time gives the server-side time of some events. Other statuses give {code, field}. '
      + 'json_schema tells whether the whole body passes v1.json. Keys, apps and duplicates are not covered here.',
    received_at: RECEIVED_AT,
    vectors,
  };
}

export function renderVectors() { return `${JSON.stringify(buildVectors(), null, 2)}\n`; }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = renderVectors();
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(VECTORS_PATH) ? fs.readFileSync(VECTORS_PATH, 'utf8') : '';
    if (current !== text) { console.error('v1.vectors.json is stale — run node test/play-analytics/build-vectors.mjs'); process.exit(1); }
  } else {
    fs.writeFileSync(VECTORS_PATH, text);
    console.log(`${buildVectors().vectors.length} vectors → ${path.relative(process.cwd(), VECTORS_PATH)}`);
  }
}
