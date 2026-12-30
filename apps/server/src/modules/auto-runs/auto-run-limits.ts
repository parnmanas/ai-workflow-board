import { nextReportRun, isValidTimeZone } from '../reports/report-schedule';

/**
 * 실패한 턴의 문장에서 사용 한도와 로그인 문제를 알아본다(docs/auto-runs.md "사용 한도"). CLI 마다 말이 다르고 구조화된
 * 신호는 codex 의 `usage_limits` 이벤트뿐이라, 나머지는 CLI 가 사람에게 보여 주는 문장을 읽는다. 풀리는 때를 못 읽으면
 * 모른다고 두고 부르는 쪽이 잠깐만 쉬게 한다 — 틀린 시각을 지어내지 않는다.
 */

export type TurnFailure =
  | { kind: 'limit'; resets_at: number | null }
  | { kind: 'login' }
  | { kind: 'error' };

const LIMIT = /(?:hit|reached|exceeded) your [^.\n]{0,40}?limit|usage limit|(?:session|weekly|monthly|daily|\d+-hour) limit|insufficient_quota|quota (?:has been )?exceeded|exceeded your [^.\n]{0,30}?quota|credit balance is too low/i;
const LOGIN = /not logged in|login required|please (?:run )?[a-z/ -]{0,20}log ?in\b|\/login\b|invalid (?:api key|x-api-key|bearer token|authentication)|authentication(?:_error| failed| error)|(?:oauth|access|refresh) token (?:has |was |is )?(?:been )?(?:expired|revoked|invalid)|token (?:has |is )?(?:expired|revoked)|\bHTTP 40[13]\b|\b401\b|unauthorized/i;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MINUTE = 60_000;
const UNIT_MS: Record<string, number> = { d: 24 * 60 * MINUTE, h: 60 * MINUTE, m: MINUTE, s: 1000 };

/** 한도가 풀리는 때로 믿는 가장 먼 앞날 — 주간 한도보다 조금 길다. */
const MAX_AHEAD_MS = 8 * 24 * 60 * MINUTE;

/** "resets 9am", "resets Dec 23, 9am (Asia/Seoul)", "try again at 3:05 PM", "try again in 2 days 3 hours" → 그 때(ms). */
export function parseResetTime(text: string, now: number, zone: string): number | null {
  const iso = /(?:resets?|try again)(?:\s+(?:at|on))?\s+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))/i.exec(text);
  if (iso) return sane(Date.parse(iso[1]), now);

  const relative = /(?:resets?|try again) in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (relative) {
    let ms = 0;
    for (const part of relative[1].matchAll(/(\d+)\s*([dhms])/gi)) ms += Number(part[1]) * UNIT_MS[part[2].toLowerCase()];
    return ms ? sane(now + ms, now) : null;
  }

  const clock = new RegExp(
    '(?:resets?|try again)(?:\\s+(?:at|on))?\\s+'
    + `(?:(${WEEKDAYS.join('|')})[a-z]*\\.?,?\\s+(?:at\\s+)?)?`
    + `(?:(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?,?\\s+(?:at\\s+)?)?`
    + '(\\d{1,2})(?::(\\d{2}))?(?:\\s*([ap])\\.?m\\b\\.?)?(?:\\s*\\(([A-Za-z0-9_+/-]+)\\))?',
    'i',
  ).exec(text);
  if (!clock) return null;
  const [, weekday, month, day, rawHour, rawMinute, meridiem, namedZone] = clock;
  // 오전/오후도 분도 없으면 시각이 아니라 다른 수일 수 있다("resets 3 …").
  if (!meridiem && rawMinute === undefined) return null;
  let hour = Number(rawHour);
  const minute = Number(rawMinute ?? 0);
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (meridiem.toLowerCase() === 'p' ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return null;
  const timezone = isValidTimeZone(namedZone) ? namedZone : zone;
  const date = month ? `${day} ${MONTHS.indexOf(month.toLowerCase()) + 1}` : '* *';
  const dow = weekday && !month ? String(WEEKDAYS.indexOf(weekday.toLowerCase())) : '*';
  try {
    return sane(nextReportRun({ cron: `${minute} ${hour} ${date} ${dow}`, timezone }, new Date(now))?.getTime() ?? null, now);
  } catch {
    return null;
  }
}

function sane(at: number | null, now: number): number | null {
  return at !== null && Number.isFinite(at) && at > now && at - now <= MAX_AHEAD_MS ? at : null;
}

/** codex 의 `usage_limits` 이벤트 — 다 쓴 창 가운데 가장 늦게 풀리는 때. */
export function resetOfWindows(payload: unknown, now: number): number | null {
  const windows = Array.isArray((payload as any)?.windows) ? (payload as any).windows : [];
  let latest: number | null = null;
  for (const window of windows) {
    if (!(Number(window?.used_percent) >= 100)) continue;
    const raw = window?.resets_at;
    const at = sane(typeof raw === 'number' ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(String(raw ?? '')), now);
    if (at !== null && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

/** 화면과 보고에 보일 오류 — 매니저가 덧붙인, 읽는 사람에게 뜻이 없는 ACP 의 말을 뺀다. */
export function failureText(text: string): string {
  const lines = text.split('\n').map((line) => line.replace(/(?:^| · )ACP code: -?\d+$/, '')).filter((line) => line.trim());
  return lines.join('\n').replace(/^Internal error:\s+/i, '').trim() || text.trim();
}

export function classifyFailure(text: string, now: number, zone: string, windows?: unknown): TurnFailure {
  if (LIMIT.test(text)) return { kind: 'limit', resets_at: resetOfWindows(windows, now) ?? parseResetTime(text, now, zone) };
  return LOGIN.test(text) ? { kind: 'login' } : { kind: 'error' };
}
