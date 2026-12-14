import { getLocale, getLocaleTag, t as translate } from '../i18n/core';
import type { ActivityView } from '../activity';
import type { StatusTone } from '../components/workspace/WorkspacePage';
import type {
  ReportAccess, ReportSchedule, ReportScheduleInput, ReportScheduleKind, ReportStatus, ReportSummary, ReportTopic,
} from './types';

/**
 * Reports (docs/reports.md) — pure helpers shared by the Assistant sidebar and the report screens:
 * the sidebar group (my topics, then topics shared with me), access rules, the schedule form and
 * status words. Kept free of React so tests can assert them directly.
 */

export const REPORTS_PATH = '/assistant/reports';
export const NEW_REPORT_TOPIC_PATH = `${REPORTS_PATH}/new`;
/** Window event a report screen fires after it changed a topic, so the sidebar list re-reads at once. */
export const REPORT_TOPICS_CHANGED_EVENT = 'awb-report-topics-changed';
export const DEFAULT_REPORT_TIMEZONE = 'Asia/Seoul';

export function writingTimeLabel(minutes: number | null): string {
  if (minutes == null) return translate('Server default');
  if (minutes === 60) return translate('1 hour');
  return minutes % 60 === 0 ? translate('{0} hours', { 0: minutes / 60 }) : translate('{0} minutes', { 0: minutes });
}

export function reportTopicPath(topicId: string, reportId?: string | null): string {
  const base = `${REPORTS_PATH}/${encodeURIComponent(topicId)}`;
  return reportId ? `${base}?report=${encodeURIComponent(reportId)}` : base;
}

export function notifyReportTopicsChanged(): void {
  try { window.dispatchEvent(new Event(REPORT_TOPICS_CHANGED_EVENT)); } catch { /* no window (tests) */ }
}

// ─── Access ──────────────────────────────────────────────────────────────────

export const isTopicOwner = (access: ReportAccess | null | undefined) => access === 'owner';
export const canEditTopic = (access: ReportAccess | null | undefined) => access === 'owner' || access === 'edit';

export function accessLabel(access: ReportAccess): string {
  if (access === 'owner') return translate('Owner');
  return access === 'edit' ? translate('Can edit') : translate('View only');
}

// ─── Sidebar group ───────────────────────────────────────────────────────────

export type ReportNavTopic = Pick<ReportTopic, 'id' | 'name' | 'access' | 'owner' | 'last_status' | 'enabled'>;

export interface ReportNavChild {
  id: string;
  label: string;
  path: string;
  active: boolean;
  /** Someone else's topic, shared with this user — the row says so. */
  shared: boolean;
  title: string;
  activity?: ActivityView;
}

export interface ReportNavGroup {
  key: 'reports';
  label: string;
  icon: string;
  path: string;
  active: boolean;
  children: ReportNavChild[];
  emptyLabel: string;
  loading: boolean;
}

function topicActivity(topic: ReportNavTopic): ActivityView | undefined {
  if (topic.last_status === 'running') return { label: translate('Writing a report'), tone: 'live', live: true };
  if (!topic.enabled) return { label: translate('Paused'), tone: 'stalled', live: false };
  if (topic.last_status === 'failed') return { label: translate('Last run failed'), tone: 'failed', live: false };
  return undefined;
}

/**
 * The Assistant's "Reports" group: the user's own topics first, then topics shared with them, each part
 * by name. Shared rows are marked (and their tooltip names the owner) so the two kinds never blur.
 */
export function buildReportNavGroup(input: { pathname: string; topics: ReportNavTopic[]; loading: boolean }): ReportNavGroup {
  const byName = (a: ReportNavTopic, b: ReportNavTopic) => a.name.localeCompare(b.name, getLocale()) || a.id.localeCompare(b.id);
  const own = input.topics.filter((topic) => topic.access === 'owner').sort(byName);
  const shared = input.topics.filter((topic) => topic.access !== 'owner').sort(byName);
  const children = [...own, ...shared].map((topic): ReportNavChild => {
    const path = reportTopicPath(topic.id);
    const isShared = topic.access !== 'owner';
    return {
      id: topic.id,
      label: topic.name,
      path,
      active: input.pathname === path || input.pathname.startsWith(`${path}/`),
      shared: isShared,
      title: isShared ? `${topic.name} — ${translate('Shared by {0}', { 0: topic.owner.name || translate('another user') })}` : topic.name,
      activity: topicActivity(topic),
    };
  });
  return {
    key: 'reports',
    label: translate('Reports'),
    icon: 'R',
    path: REPORTS_PATH,
    active: input.pathname === REPORTS_PATH || input.pathname.startsWith(`${REPORTS_PATH}/`),
    children,
    emptyLabel: translate('No report topics yet'),
    loading: input.loading,
  };
}

// ─── Schedule form ───────────────────────────────────────────────────────────

export interface ScheduleForm {
  kind: ReportScheduleKind;
  time: string;
  weekdays: number[];
  monthDay: number;
  cron: string;
  timezone: string;
}

export function defaultScheduleForm(): ScheduleForm {
  return { kind: 'daily', time: '09:00', weekdays: [1], monthDay: 1, cron: '0 9 * * 1-5', timezone: DEFAULT_REPORT_TIMEZONE };
}

export function scheduleFormFrom(schedule: ReportSchedule): ScheduleForm {
  const base = defaultScheduleForm();
  return {
    kind: schedule.kind,
    time: schedule.time ?? base.time,
    weekdays: schedule.weekdays?.length ? [...schedule.weekdays] : base.weekdays,
    monthDay: schedule.month_day ?? base.monthDay,
    cron: schedule.kind === 'cron' ? schedule.cron : base.cron,
    timezone: schedule.timezone || DEFAULT_REPORT_TIMEZONE,
  };
}

/** What the server receives: only the fields of the chosen kind. */
export function scheduleInput(form: ScheduleForm): ReportScheduleInput {
  const timezone = form.timezone.trim() || DEFAULT_REPORT_TIMEZONE;
  if (form.kind === 'cron') return { kind: 'cron', cron: form.cron.trim().split(/\s+/).join(' '), timezone };
  if (form.kind === 'weekly') return { kind: 'weekly', time: form.time, weekdays: [...form.weekdays].sort((a, b) => a - b), timezone };
  if (form.kind === 'monthly') return { kind: 'monthly', time: form.time, month_day: form.monthDay, timezone };
  return { kind: 'daily', time: form.time, timezone };
}

/** First problem the form can see before asking the server (which checks everything again). */
export function scheduleFormProblem(form: ScheduleForm): string | null {
  if (form.kind === 'cron') {
    return form.cron.trim().split(/\s+/).length === 5 ? null : translate('A custom schedule needs 5 cron fields (minute hour day month weekday).');
  }
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(form.time)) return translate('Choose a time.');
  if (form.kind === 'weekly' && form.weekdays.length === 0) return translate('Choose at least one day.');
  if (form.kind === 'monthly' && !(form.monthDay >= 1 && form.monthDay <= 28)) return translate('Choose a day between 1 and 28.');
  return null;
}

/** Short localized weekday name, 0 = Sunday. */
export function weekdayName(day: number, style: 'short' | 'long' = 'short'): string {
  try {
    return new Intl.DateTimeFormat(getLocale(), { weekday: style, timeZone: 'UTC' }).format(new Date(Date.UTC(2026, 0, 4 + day)));
  } catch {
    return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day] ?? String(day);
  }
}

export function browserTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; }
}

/**
 * The cadence in the reader's language: "Every day at 09:00", "Every Mon, Thu at 08:00",
 * "Monthly on day 1 at 09:00", "Custom (cron 0 9 * * 1-5)". The zone is added only when it is not
 * the reader's own, so a Seoul user reading a Seoul topic sees no noise.
 */
export function describeSchedule(schedule: Pick<ReportSchedule, 'kind' | 'cron' | 'timezone' | 'time' | 'weekdays' | 'month_day'>, readerZone = browserTimeZone()): string {
  let text: string;
  if (schedule.kind === 'daily' && schedule.time) text = translate('Every day at {0}', { 0: schedule.time });
  else if (schedule.kind === 'weekly' && schedule.time && schedule.weekdays?.length) {
    text = translate('Every {0} at {1}', { 0: schedule.weekdays.map((d) => weekdayName(d)).join(', '), 1: schedule.time });
  } else if (schedule.kind === 'monthly' && schedule.time && schedule.month_day) {
    text = translate('Monthly on day {0} at {1}', { 0: schedule.month_day, 1: schedule.time });
  } else text = translate('Custom (cron {0})', { 0: schedule.cron });
  return schedule.timezone && schedule.timezone !== readerZone ? `${text} (${schedule.timezone})` : text;
}

/**
 * Zones the browser knows (Intl), with the current value and the reader's zone always present.
 * No hand-kept list: the server validates the zone again.
 */
export function timezoneOptions(current: string): string[] {
  let zones: string[] = [];
  try {
    const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    zones = supported ? supported('timeZone') : [];
  } catch { zones = []; }
  const set = new Set(zones);
  for (const zone of [current, DEFAULT_REPORT_TIMEZONE, browserTimeZone(), 'UTC']) if (zone) set.add(zone);
  return [...set].sort((a, b) => a.localeCompare(b));
}

// ─── Status words ────────────────────────────────────────────────────────────

export function reportStatusView(status: ReportStatus): { tone: StatusTone; label: string } {
  if (status === 'running') return { tone: 'run', label: translate('Writing') };
  if (status === 'cancelled') return { tone: 'wait', label: translate('Stopped') };
  if (status === 'failed') return { tone: 'fail', label: translate('Failed') };
  return { tone: 'done', label: translate('Written') };
}

/** The topic's state for lists and headers: paused first, then the latest run. */
export function topicStatusView(topic: Pick<ReportTopic, 'enabled' | 'last_status'>): { tone: StatusTone; label: string } {
  if (topic.last_status === 'running') return reportStatusView('running');
  if (!topic.enabled) return { tone: 'wait', label: translate('Paused') };
  if (topic.last_status) return reportStatusView(topic.last_status);
  return { tone: 'plan', label: translate('No reports yet') };
}

export function reportTitle(report: Pick<ReportSummary, 'title' | 'status'>): string {
  if (report.title) return report.title;
  if (report.status === 'running') return translate('Report being written…');
  if (report.status === 'cancelled') return translate('Report stopped');
  return report.status === 'failed' ? translate('Run failed') : translate('Report');
}

/** The report to open: the one in the address if it is listed, else the newest finished one, else the newest. */
export function pickReport(reports: Array<Pick<ReportSummary, 'id' | 'status'>>, requested: string | null): string | null {
  if (requested && reports.some((r) => r.id === requested)) return requested;
  return reports.find((r) => r.status === 'succeeded')?.id ?? reports[0]?.id ?? null;
}

/** Date and time in the reader's language; the year only when it is not this year. */
export function formatReportTime(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const sameYear = date.getFullYear() === now.getFullYear();
  try {
    return date.toLocaleString(getLocaleTag(), {
      ...(sameYear ? {} : { year: 'numeric' }), month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return date.toISOString();
  }
}

/**
 * A fresh first page merged with what the reader already paged in: the new page wins, older rows
 * loaded with "Show older" stay below it (so a run starting does not collapse the list).
 */
export function mergeFirstPage<T extends { id: string; created_at: string | null }>(current: T[] | null, page: T[]): T[] {
  if (!current || page.length === 0) return page;
  const ids = new Set(page.map((row) => row.id));
  const oldest = page[page.length - 1].created_at ?? '';
  return [...page, ...current.filter((row) => !ids.has(row.id) && (row.created_at ?? '') < oldest)];
}

/**
 * What to tell the reader when the server refuses: the refusals it names by code are said in the reader's
 * language; anything else keeps the server's own words.
 */
export function reportErrorText(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown } | null;
  switch (e?.code) {
    case 'host_offline': return translate("The agent's Runtime Host is offline. Try again when it is connected.");
    case 'already_running': return translate('A report is already being written for this topic.');
    case 'run_budget_exceeded': return translate("This account's run budget is used up, so no report was started.");
    case 'agent_without_mcp': return translate('This CLI has no AWB MCP connection on its Runtime Host, so it cannot hand in a report. Choose a CLI that has one.');
    default: return typeof e?.message === 'string' && e.message ? e.message : translate('문제가 발생했습니다');
  }
}
