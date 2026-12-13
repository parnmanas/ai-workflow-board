import { parseCron, type CronFields } from '../qa/qa-cron';

/**
 * Report topic cadence (docs/reports.md "주기").
 *
 * A topic stores a schedule kind, a 5-field cron and an IANA time zone. Daily,
 * weekly and monthly topics are compiled to a cron here, so every topic runs on
 * the same evaluator; a `cron` topic stores the user's own expression.
 *
 * Unlike AutomationSchedule (whose cron is UTC — modules/qa/qa-cron.ts), the
 * fields are read as **wall-clock time in the topic's time zone**: "매일 09:00
 * (Asia/Seoul)" is `0 9 * * *` + `Asia/Seoul`. The grammar and the
 * day-of-month/day-of-week rule are qa-cron's (`parseCron` is reused), so a
 * cron that is valid there is valid here.
 *
 * DST: a wall-clock time that does not exist (spring forward) runs at the same
 * clock reading after the jump (02:30 → 03:30); a repeated one (fall back) runs
 * once, at the earlier instant. Asia/Seoul has no DST.
 */

export const REPORT_DEFAULT_TIMEZONE = 'Asia/Seoul';
export const REPORT_SCHEDULE_KINDS = ['daily', 'weekly', 'monthly', 'cron'] as const;
export type ReportScheduleKind = typeof REPORT_SCHEDULE_KINDS[number];
/** A report run starts an agent; anything more frequent than this is refused. */
export const REPORT_MIN_INTERVAL_MINUTES = 60;

/** How far the evaluator looks for the next run — an impossible cron (Feb 30) yields null. */
const MAX_DAYS_LOOKAHEAD = 5 * 366;

export interface ReportScheduleInput {
  kind?: unknown;
  /** `HH:MM`, 24h, for daily / weekly / monthly. */
  time?: unknown;
  /** 0 (Sun) … 6 (Sat), weekly only. */
  weekdays?: unknown;
  /** 1 … 28, monthly only — every month has it. */
  month_day?: unknown;
  /** Own 5-field expression, kind `cron` only. */
  cron?: unknown;
  timezone?: unknown;
}

export interface ReportSchedule {
  kind: ReportScheduleKind;
  cron: string;
  timezone: string;
}

/** The form fields a stored schedule decomposes into (null where the kind has none). */
export interface ReportScheduleFields extends ReportSchedule {
  time: string | null;
  weekdays: number[] | null;
  month_day: number | null;
}

export class ReportScheduleError extends Error {
  readonly status = 400;
}

export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone.trim() || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function parseTime(value: unknown): { hour: number; minute: number } {
  const match = typeof value === 'string' ? /^(\d{1,2}):(\d{2})$/.exec(value.trim()) : null;
  const hour = match ? Number(match[1]) : NaN;
  const minute = match ? Number(match[2]) : NaN;
  if (!match || hour > 23 || minute > 59) throw new ReportScheduleError('time must be HH:MM (00:00–23:59)');
  return { hour, minute };
}

function parseWeekdays(value: unknown): number[] {
  const list = Array.isArray(value) ? value : [value];
  const days = [...new Set(list.map(v => Number(v)))].filter(v => Number.isInteger(v) && v >= 0 && v <= 6).sort((a, b) => a - b);
  if (days.length === 0 || days.length !== new Set(list.map(v => String(v))).size) {
    throw new ReportScheduleError('weekdays must be one or more of 0 (Sun) … 6 (Sat)');
  }
  return days;
}

function parseMonthDay(value: unknown): number {
  const day = Number(value);
  if (!Number.isInteger(day) || day < 1 || day > 28) throw new ReportScheduleError('month_day must be 1–28 (every month has it)');
  return day;
}

/**
 * Validate a schedule from the form (or MCP) and compile it to cron + zone.
 * Throws ReportScheduleError (status 400) with a message the form can show.
 */
export function compileReportSchedule(input: ReportScheduleInput, now: Date = new Date()): ReportSchedule {
  const kind = (typeof input.kind === 'string' ? input.kind.trim() : '') as ReportScheduleKind;
  if (!REPORT_SCHEDULE_KINDS.includes(kind)) throw new ReportScheduleError('schedule kind must be daily, weekly, monthly or cron');
  const timezone = input.timezone === undefined || input.timezone === null || input.timezone === ''
    ? REPORT_DEFAULT_TIMEZONE
    : String(input.timezone).trim();
  if (!isValidTimeZone(timezone)) throw new ReportScheduleError(`unknown time zone: ${String(input.timezone)}`);

  let cron: string;
  if (kind === 'cron') {
    cron = typeof input.cron === 'string' ? input.cron.trim().split(/\s+/).join(' ') : '';
    try {
      parseCron(cron);
    } catch (e: any) {
      throw new ReportScheduleError(`invalid cron: ${e?.message || cron}`);
    }
  } else {
    const { hour, minute } = parseTime(input.time);
    if (kind === 'daily') cron = `${minute} ${hour} * * *`;
    else if (kind === 'weekly') cron = `${minute} ${hour} * * ${parseWeekdays(input.weekdays).join(',')}`;
    else cron = `${minute} ${hour} ${parseMonthDay(input.month_day)} * *`;
  }

  const first = nextReportRun({ cron, timezone }, now);
  if (!first) throw new ReportScheduleError('this schedule never runs');
  const gap = shortestGapMinutes({ cron, timezone }, first);
  if (gap !== null && gap < REPORT_MIN_INTERVAL_MINUTES) {
    throw new ReportScheduleError(`a report can run at most once an hour (this schedule runs every ${gap} minutes)`);
  }
  return { kind, cron, timezone };
}

/** Read the form fields back from a stored schedule (the shapes compileReportSchedule writes). */
export function reportScheduleFields(schedule: ReportSchedule): ReportScheduleFields {
  const fields: ReportScheduleFields = { ...schedule, time: null, weekdays: null, month_day: null };
  if (schedule.kind === 'cron') return fields;
  const [m, h, dom, , dow] = schedule.cron.split(' ');
  const pad = (v: string) => v.padStart(2, '0');
  if (/^\d+$/.test(m) && /^\d+$/.test(h)) fields.time = `${pad(h)}:${pad(m)}`;
  if (schedule.kind === 'weekly' && dow && dow !== '*') fields.weekdays = dow.split(',').map(Number);
  if (schedule.kind === 'monthly' && /^\d+$/.test(dom ?? '')) fields.month_day = Number(dom);
  return fields;
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Plain-English cadence for prompts and MCP results ("every Mon, Thu at 09:00 (Asia/Seoul)"). */
export function describeReportSchedule(schedule: ReportSchedule): string {
  const f = reportScheduleFields(schedule);
  const zone = ` (${schedule.timezone})`;
  if (schedule.kind === 'daily' && f.time) return `daily at ${f.time}${zone}`;
  if (schedule.kind === 'weekly' && f.time && f.weekdays) return `every ${f.weekdays.map(d => WEEKDAY_NAMES[d]).join(', ')} at ${f.time}${zone}`;
  if (schedule.kind === 'monthly' && f.time && f.month_day) return `monthly on day ${f.month_day} at ${f.time}${zone}`;
  return `cron "${schedule.cron}"${zone}`;
}

/** "2026-12-14 09:00" — an instant read in a zone. */
export function formatLocal(instant: Date, zone: string): string {
  const w = wallClock(instant.getTime(), zone);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${w.y}-${p(w.mo)}-${p(w.d)} ${p(w.h)}:${p(w.mi)}`;
}

// ─── Evaluation in a time zone ───────────────────────────────────────────────

interface WallClock { y: number; mo: number; d: number; h: number; mi: number }

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formatters.set(zone, f);
  }
  return f;
}

/** Wall-clock reading of an instant in a zone. */
export function wallClock(instantMs: number, zone: string): WallClock & { s: number } {
  const parts: Record<string, number> = {};
  for (const p of formatter(zone).formatToParts(new Date(instantMs))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return { y: parts.year, mo: parts.month, d: parts.day, h: parts.hour === 24 ? 0 : parts.hour, mi: parts.minute, s: parts.second };
}

/** Zone offset (ms east of UTC) at an instant. */
function offsetAt(instantMs: number, zone: string): number {
  const w = wallClock(instantMs, zone);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(instantMs / 1000) * 1000;
}

function sameClock(instantMs: number, zone: string, w: WallClock): boolean {
  const r = wallClock(instantMs, zone);
  return r.y === w.y && r.mo === w.mo && r.d === w.d && r.h === w.h && r.mi === w.mi;
}

/** The instant a wall-clock reading denotes in a zone (see the DST note at the top). */
export function zonedInstant(w: WallClock, zone: string): number {
  const naive = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
  const before = naive - offsetAt(naive - 12 * 3600_000, zone);
  const after = naive - offsetAt(naive + 12 * 3600_000, zone);
  const valid = [before, after].filter(t => sameClock(t, zone, w));
  if (valid.length) return Math.min(...valid);
  return before; // nonexistent local time: the same reading on the far side of the jump
}

function dayMatches(f: CronFields, y: number, mo: number, d: number): boolean {
  if (!f.month.has(mo)) return false;
  const domOk = f.dom.has(d);
  const dowOk = f.dow.has(new Date(Date.UTC(y, mo - 1, d)).getUTCDay());
  if (f.domRestricted && f.dowRestricted) return domOk || dowOk;
  if (f.domRestricted) return domOk;
  if (f.dowRestricted) return dowOk;
  return true;
}

/** Next run strictly after `from`, or null when the cron never fires. Minute resolution. */
export function nextReportRun(schedule: Pick<ReportSchedule, 'cron' | 'timezone'>, from: Date): Date | null {
  const f = parseCron(schedule.cron);
  const zone = schedule.timezone || REPORT_DEFAULT_TIMEZONE;
  const fromMs = from.getTime();
  const hours = [...f.hour].sort((a, b) => a - b);
  const minutes = [...f.minute].sort((a, b) => a - b);
  const start = wallClock(fromMs, zone);
  // Walk local calendar days; Date.UTC normalises month/year overflow.
  for (let i = 0; i <= MAX_DAYS_LOOKAHEAD; i++) {
    const day = new Date(Date.UTC(start.y, start.mo - 1, start.d + i));
    const y = day.getUTCFullYear();
    const mo = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    if (!dayMatches(f, y, mo, d)) continue;
    for (const h of hours) {
      for (const mi of minutes) {
        const t = zonedInstant({ y, mo, d, h, mi }, zone);
        if (t > fromMs) return new Date(t);
      }
    }
  }
  return null;
}

/** Shortest gap (minutes) among the next few runs after `first` — the frequency guard. */
function shortestGapMinutes(schedule: Pick<ReportSchedule, 'cron' | 'timezone'>, first: Date, samples = 6): number | null {
  let previous = first;
  let shortest: number | null = null;
  for (let i = 0; i < samples; i++) {
    const next = nextReportRun(schedule, previous);
    if (!next) break;
    const gap = Math.round((next.getTime() - previous.getTime()) / 60_000);
    shortest = shortest === null ? gap : Math.min(shortest, gap);
    previous = next;
  }
  return shortest;
}
