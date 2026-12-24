/**
 * Play analytics wire format v1 — the checker the ingest route runs (docs/play-analytics.md "이벤트 형식").
 *
 * Hand-written so the public route pulls in no validation dependency. `schema/v1.json` states the same
 * structural rules for SDK authors, and `schema/v1.vectors.json` holds batches both must agree on
 * (test/play-schema.test.mjs runs every vector through this file and through the JSON Schema).
 *
 * Pure: no I/O, no clock. The caller passes the receive time. Only known properties are copied into the
 * result, so a property this file does not name can never reach the database.
 */

export const PLAY_WIRE_VERSION = 1;

export const PLAY_LIMITS = {
  bodyBytes: 256 * 1024,
  bodyBytesInflated: 1024 * 1024,
  eventsPerBatch: 200,
  /** Sessions one batch may touch. An SDK sends one session at a time; a spool flush after time offline, a few. */
  sessionsPerBatch: 8,
  storedEventsPerSession: 2000,
  /** End records kept past that cap: the game's own and one rebuilt from its journal. */
  endsPastSessionCap: 2,
  /** A batch nests envelope → events → event → data → build/platform → tags. */
  jsonDepth: 8,
  clockToleranceMs: 2000,
  maxMs: 1_209_600_000,
  pastWindowMs: 45 * 86_400_000,
  futureWindowMs: 10 * 60_000,
  warnings: 20,
} as const;

export const PLAY_EVENT_TYPES = ['session_start', 'session_end', 'heartbeat', 'section_enter', 'section_exit', 'progress', 'fail', 'mark', 'perf'] as const;
export type PlayEventType = typeof PLAY_EVENT_TYPES[number];
export const PLAY_CHANNELS = ['dev', 'playtest', 'release'] as const;
export type PlayChannel = typeof PLAY_CHANNELS[number];
export const PLAY_ACTOR_KINDS = ['human', 'agent', 'bot'] as const;
export type PlayActorKind = typeof PLAY_ACTOR_KINDS[number];
export const PLAY_LANES = ['main', 'side', 'place'] as const;
export type PlayLane = typeof PLAY_LANES[number];
export const PLAY_END_REASONS = ['menu_quit', 'window_close', 'engine_exit', 'page_hide', 'timeout', 'crash', 'abnormal'] as const;
export const PLAY_OUTCOMES = ['completed', 'failed', 'abandoned', 'left', 'interrupted'] as const;
export const PLAY_RESERVED_SECTIONS = ['@boot', '@menu', '@none'] as const;
/** Session lifecycle belongs to the client; a game server reports only what happened inside one. */
const CLIENT_ONLY_TYPES: readonly string[] = ['session_start', 'session_end', 'heartbeat'];

export const PLAY_KEY_RE = /^pa_[cs]_[A-Za-z0-9_-]{32,64}$/;
export const PLAY_APP_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const PLAY_ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const PLAY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIMESTAMP_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const PRINTABLE_RE = /^[\x20-\x7E]{0,128}$/;
const SIZE_RE = /^[0-9]{1,5}x[0-9]{1,5}$/;
const VISIT_RE = /^[a-z0-9]{1,16}$/;
const ATTR_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const ATTR_TOKEN_RE = /^[A-Za-z0-9_.:+-]{0,64}$/;

export type PlayEventCode =
  | 'not_object' | 'unknown_type' | 'missing_field' | 'bad_field' | 'inconsistent_time' | 'time_out_of_range' | 'type_not_allowed'
  // Decided by the ingest service, which knows keys and stored sessions:
  | 'channel_not_allowed' | 'session_event_cap';

export interface PlayRejection { i: number; code: PlayEventCode; field?: string }
/** A property the checker ignored. `i` is the event index, or -1 for the envelope. */
export interface PlayWarning { i: number; field: string }

export interface PlayEnvelope {
  key: string;
  app: string;
  batch: string;
  sentAt: number;
  install: string;
  source: 'client' | 'server';
  sdk: string;
}

export interface PlayEvent {
  /** Index in the batch the sender posted. */
  i: number;
  id: string;
  sid: string;
  seq: number;
  type: PlayEventType;
  /** Sender wall clock, epoch ms. */
  t: number;
  ms: number;
  act: number;
  /** received_at − (sent_at − t), never after received_at. */
  eventTime: number;
  /** Known type-specific properties only. */
  data: Record<string, any>;
}

export type PlayBatchCheck =
  | { ok: false; status: 400 | 413; code: 'bad_batch' | 'too_many_events'; field?: string }
  | { ok: true; envelope: PlayEnvelope; events: PlayEvent[]; rejected: PlayRejection[]; warnings: PlayWarning[] };

type Failure = { ok: false; code: 'missing_field' | 'bad_field'; field: string };
type Result = { ok: true; value: any } | Failure;
type Check = (value: unknown, path: string, unknown: string[]) => Result;
interface Field { name: string; required?: boolean; check: Check }

const good = (value: unknown): Result => ({ ok: true, value });
const bad = (field: string): Failure => ({ ok: false, code: 'bad_field', field });
const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (re: RegExp): Check => (value, path) => typeof value === 'string' && re.test(value) ? good(value) : bad(path);
const integer = (min: number, max: number): Check => (value, path) =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? good(value) : bad(path);
const number = (min: number, max: number): Check => (value, path) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? good(value) : bad(path);
const boolean: Check = (value, path) => typeof value === 'boolean' ? good(value) : bad(path);
const oneOf = (values: readonly string[]): Check => (value, path) => typeof value === 'string' && values.includes(value) ? good(value) : bad(path);
const orNull = (check: Check): Check => (value, path, unknown) => value === null ? good(null) : check(value, path, unknown);
const list = (check: Check, max: number): Check => (value, path, unknown) => {
  if (!Array.isArray(value) || value.length > max) return bad(path);
  const out: unknown[] = [];
  for (const item of value) {
    const result = check(item, path, unknown);
    if (!result.ok) return result;
    out.push(result.value);
  }
  return good(out);
};
/** Epoch ms, only when the text is the canonical form of a real instant (2026-02-30 is not). */
const timestamp: Check = (value, path) => {
  if (typeof value !== 'string' || !TIMESTAMP_RE.test(value)) return bad(path);
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() === value ? good(at) : bad(path);
};
const object = (fields: readonly Field[]): Check => (value, path, unknown) => {
  if (!isPlain(value)) return bad(path);
  return readFields(value, fields, path ? `${path}.` : '', unknown);
};
const attrs: Check = (value, path) => {
  if (!isPlain(value)) return bad(path);
  const keys = Object.keys(value);
  if (keys.length > 8) return bad(path);
  const out: Record<string, number | boolean | string> = {};
  for (const key of keys) {
    const item = value[key];
    const fine = ATTR_KEY_RE.test(key) && (
      typeof item === 'boolean'
      || (typeof item === 'number' && Number.isFinite(item))
      || (typeof item === 'string' && ATTR_TOKEN_RE.test(item)));
    if (!fine) return bad(`${path}.${key.slice(0, 40)}`);
    out[key] = item as number | boolean | string;
  }
  return good(out);
};

/** Copies the named fields of `source`; every other own property is recorded in `unknown` and dropped. */
function readFields(source: Record<string, unknown>, fields: readonly Field[], prefix: string, unknown: string[]): Result {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const value = source[field.name];
    if (value === undefined || !Object.prototype.hasOwnProperty.call(source, field.name)) {
      if (field.required) return { ok: false, code: 'missing_field', field: prefix + field.name };
      continue;
    }
    const result = field.check(value, prefix + field.name, unknown);
    if (!result.ok) return result;
    out[field.name] = result.value;
  }
  if (unknown.length < PLAY_LIMITS.warnings) {
    const known = new Set(fields.map(field => field.name));
    for (const key of Object.keys(source)) {
      if (known.has(key)) continue;
      unknown.push(prefix + key.slice(0, 40));
      if (unknown.length >= PLAY_LIMITS.warnings) break;
    }
  }
  return good(out);
}

const uuid = text(PLAY_UUID_RE);
const id = text(PLAY_ID_RE);
const ms = integer(0, PLAY_LIMITS.maxMs);
const section: Check = (value, path) =>
  typeof value === 'string' && (PLAY_ID_RE.test(value) || (PLAY_RESERVED_SECTIONS as readonly string[]).includes(value)) ? good(value) : bad(path);
const lane = oneOf(PLAY_LANES);
const visit = text(VISIT_RE);
const printable = text(PRINTABLE_RE);
const size = text(SIZE_RE);
const endReason = oneOf(PLAY_END_REASONS);

const ENVELOPE: readonly Field[] = [
  { name: 'v', required: true, check: (value, path) => value === PLAY_WIRE_VERSION ? good(value) : bad(path) },
  { name: 'key', required: true, check: text(PLAY_KEY_RE) },
  { name: 'app', required: true, check: text(PLAY_APP_KEY_RE) },
  { name: 'batch', required: true, check: uuid },
  { name: 'sent_at', required: true, check: timestamp },
  { name: 'install', required: true, check: uuid },
  { name: 'source', required: true, check: oneOf(['client', 'server']) },
  { name: 'sdk', required: true, check: text(/^[a-z0-9]{1,16}\/[0-9A-Za-z.+_-]{1,32}$/) },
  { name: 'events', required: true, check: (value, path) => Array.isArray(value) ? good(value) : bad(path) },
];

const COMMON: readonly Field[] = [
  { name: 'id', required: true, check: uuid },
  { name: 'sid', required: true, check: uuid },
  { name: 'seq', required: true, check: integer(0, 1_000_000) },
  { name: 'type', required: true, check: (value, path) => typeof value === 'string' ? good(value) : bad(path) },
  { name: 't', required: true, check: timestamp },
  { name: 'ms', required: true, check: ms },
  { name: 'act', required: true, check: ms },
];
const COMMON_NAMES = new Set(COMMON.map(field => field.name));

const BY_TYPE: Record<PlayEventType, readonly Field[]> = {
  session_start: [
    { name: 'launch', required: true, check: uuid },
    { name: 'n', required: true, check: integer(1, 1_000_000) },
    { name: 'build', required: true, check: object([
      { name: 'version', required: true, check: text(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,31}$/) },
      { name: 'commit', check: text(/^[0-9a-f]{7,40}$/) },
      { name: 'number', check: integer(0, 2_147_483_647) },
      { name: 'channel', required: true, check: oneOf(PLAY_CHANNELS) },
      { name: 'config', check: text(/^[A-Za-z0-9_.-]{1,24}$/) },
      { name: 'engine', check: text(/^[A-Za-z0-9_.+-]{1,32}$/) },
    ]) },
    { name: 'actor', required: true, check: object([
      { name: 'kind', required: true, check: oneOf(PLAY_ACTOR_KINDS) },
      { name: 'via', check: oneOf(['arg', 'env', 'flag', 'unattended', 'awb_session', 'default']) },
    ]) },
    { name: 'internal', required: true, check: boolean },
    { name: 'platform', required: true, check: object([
      { name: 'client', required: true, check: text(/^[a-z0-9]{1,16}$/) },
      { name: 'os', required: true, check: text(/^[a-z0-9_]{1,24}$/) },
      { name: 'os_ver', check: printable },
      { name: 'arch', check: text(/^[a-z0-9_]{1,16}$/) },
      { name: 'device', check: text(/^[a-z0-9_]{1,24}$/) },
      { name: 'cpu_cores', check: integer(1, 1024) },
      { name: 'ram_gb', check: number(0, 4096) },
      { name: 'gpu', check: printable },
      { name: 'gpu_vendor', check: text(/^[a-z0-9_]{1,24}$/) },
      { name: 'screen', check: size },
      { name: 'browser', check: printable },
    ]) },
    { name: 'locale', check: text(/^[A-Za-z]{2,3}([_-][A-Za-z0-9]{1,8}){0,3}$/) },
    { name: 'tz_min', check: integer(-720, 840) },
    { name: 'tags', check: list(text(/^[a-z0-9][a-z0-9_.-]{0,31}$/), 4) },
    { name: 'consent', required: true, check: oneOf(['granted', 'notice', 'dev']) },
    { name: 'secret_hash', required: true, check: text(/^[0-9a-f]{64}$/) },
    { name: 'prev', check: object([
      { name: 'sid', required: true, check: uuid },
      { name: 'end', required: true, check: endReason },
    ]) },
    { name: 'dropped', check: integer(0, 10_000_000) },
  ],
  session_end: [
    { name: 'reason', required: true, check: endReason },
    { name: 'synthetic', check: boolean },
    { name: 'dur_ms', required: true, check: ms },
    { name: 'idle_ms', required: true, check: ms },
    { name: 'bg_ms', required: true, check: ms },
    { name: 'pause_ms', required: true, check: ms },
  ],
  heartbeat: [
    { name: 'state', required: true, check: oneOf(['active', 'idle', 'background', 'paused']) },
    { name: 'main', check: orNull(id) },
    { name: 'place', check: orNull(section) },
    { name: 'side', check: list(id, 8) },
    { name: 'idle_ms', check: ms },
    { name: 'bg_ms', check: ms },
    { name: 'pause_ms', check: ms },
  ],
  section_enter: [
    { name: 'sec', required: true, check: section },
    { name: 'lane', required: true, check: lane },
    { name: 'visit', required: true, check: visit },
    { name: 'via', required: true, check: oneOf(['start', 'resume', 'retry', 'travel', 'auto']) },
    { name: 'attrs', check: attrs },
  ],
  section_exit: [
    { name: 'sec', required: true, check: section },
    { name: 'lane', required: true, check: lane },
    { name: 'visit', required: true, check: visit },
    { name: 'outcome', required: true, check: oneOf(PLAY_OUTCOMES) },
    { name: 'vact', required: true, check: ms },
    { name: 'vdur', required: true, check: ms },
    { name: 'synthetic', check: boolean },
    { name: 'attrs', check: attrs },
  ],
  progress: [
    { name: 'step', required: true, check: id },
    { name: 'sec', check: section },
    { name: 'attrs', check: attrs },
  ],
  fail: [
    { name: 'cause', required: true, check: id },
    { name: 'sec', check: section },
    { name: 'attrs', check: attrs },
  ],
  mark: [
    { name: 'name', required: true, check: id },
    { name: 'value', check: number(-Number.MAX_VALUE, Number.MAX_VALUE) },
    { name: 'sec', check: section },
  ],
  perf: [
    { name: 'sec', check: section },
    { name: 'win_s', required: true, check: integer(1, 3600) },
    { name: 'fps_avg', required: true, check: number(0, 1000) },
    { name: 'fps_p05', check: number(0, 1000) },
    { name: 'ft_p95_ms', check: number(0, 60_000) },
    { name: 'hitch', check: integer(0, 1_000_000) },
    { name: 'mem_mb', check: number(0, 1_048_576) },
    { name: 'quality', check: text(/^[A-Za-z0-9_.-]{1,24}$/) },
    { name: 'res', check: size },
  ],
};

/**
 * When the event happened by the server's clock. The sender's clock may be days off, and a spooled batch may
 * arrive days late; only the gap between `sent_at` and `t`, both from the same clock, is trusted.
 * null = outside the accepted window.
 */
export function resolvePlayEventTime(sentAt: number, t: number, receivedAt: number): number | null {
  const age = sentAt - t;
  if (age < -PLAY_LIMITS.futureWindowMs || age > PLAY_LIMITS.pastWindowMs) return null;
  return age <= 0 ? receivedAt : receivedAt - age;
}

const isReserved = (value: unknown): boolean => typeof value === 'string' && value.startsWith('@');

/** Rules across fields. Returns the refusal, or null. */
function crossCheck(source: 'client' | 'server', type: PlayEventType, common: Record<string, any>, data: Record<string, any>): Omit<PlayRejection, 'i'> | null {
  if (source === 'server' && CLIENT_ONLY_TYPES.includes(type)) return { code: 'type_not_allowed', field: 'type' };
  const slack = PLAY_LIMITS.clockToleranceMs;
  if (common.act > common.ms + slack) return { code: 'inconsistent_time', field: 'act' };
  if (type === 'session_start' && data.consent === 'dev' && data.build.channel !== 'dev') return { code: 'bad_field', field: 'consent' };
  if (type === 'session_end' && Math.abs(common.act + data.idle_ms + data.bg_ms + data.pause_ms - data.dur_ms) > slack) {
    return { code: 'inconsistent_time', field: 'dur_ms' };
  }
  if ((type === 'section_enter' || type === 'section_exit') && isReserved(data.sec) && data.lane !== 'place') return { code: 'bad_field', field: 'sec' };
  if (type === 'section_exit' && data.vact > data.vdur + slack) return { code: 'inconsistent_time', field: 'vact' };
  return null;
}

/**
 * Checks one parsed ingest body. An envelope fault refuses the batch; an event fault refuses that event only.
 * Does not look at keys, apps or stored sessions — the ingest service does.
 */
export function checkPlayBatch(body: unknown, receivedAt: number): PlayBatchCheck {
  if (!isPlain(body)) return { ok: false, status: 400, code: 'bad_batch' };
  const envelopeUnknown: string[] = [];
  const envelope = readFields(body, ENVELOPE, '', envelopeUnknown);
  if (!envelope.ok) return { ok: false, status: 400, code: 'bad_batch', field: envelope.field };
  const raw = envelope.value.events as unknown[];
  if (raw.length === 0) return { ok: false, status: 400, code: 'bad_batch', field: 'events' };
  if (raw.length > PLAY_LIMITS.eventsPerBatch) return { ok: false, status: 413, code: 'too_many_events' };

  const warnings: PlayWarning[] = envelopeUnknown.map(field => ({ i: -1, field }));
  const rejected: PlayRejection[] = [];
  const events: PlayEvent[] = [];
  const source = envelope.value.source as 'client' | 'server';
  const sentAt = envelope.value.sent_at as number;

  raw.forEach((item, i) => {
    if (!isPlain(item)) { rejected.push({ i, code: 'not_object' }); return; }
    const ignored: string[] = [];
    const common = readFields(item, COMMON, '', []);
    if (!common.ok) { rejected.push({ i, code: common.code, field: common.field }); return; }
    const type = common.value.type as PlayEventType;
    const fields = Object.prototype.hasOwnProperty.call(BY_TYPE, type) ? BY_TYPE[type] : null;
    if (!fields) { rejected.push({ i, code: 'unknown_type', field: 'type' }); return; }
    const data = readFields(item, fields, '', ignored);
    if (!data.ok) { rejected.push({ i, code: data.code, field: data.field }); return; }
    const refusal = crossCheck(source, type, common.value, data.value);
    if (refusal) { rejected.push({ i, ...refusal }); return; }
    const eventTime = resolvePlayEventTime(sentAt, common.value.t, receivedAt);
    if (eventTime === null) { rejected.push({ i, code: 'time_out_of_range', field: 't' }); return; }
    for (const field of ignored) {
      if (COMMON_NAMES.has(field) || warnings.length >= PLAY_LIMITS.warnings) continue;
      warnings.push({ i, field });
    }
    events.push({
      i, id: common.value.id, sid: common.value.sid, seq: common.value.seq, type,
      t: common.value.t, ms: common.value.ms, act: common.value.act, eventTime, data: data.value,
    });
  });

  return {
    ok: true,
    envelope: {
      key: envelope.value.key, app: envelope.value.app, batch: envelope.value.batch, sentAt,
      install: envelope.value.install, source, sdk: envelope.value.sdk,
    },
    events, rejected, warnings,
  };
}
