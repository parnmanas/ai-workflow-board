/**
 * 자동 개선 · 자동 QA 의 값 범위와 기본값(docs/auto-runs.md) — 프로젝트 옵션 · 계정 설정 · MCP 스키마가 모두 여기서 가져간다.
 */

export const AUTO_RUN_KINDS = ['improve', 'qa', 'both'] as const;
export type AutoRunKind = (typeof AUTO_RUN_KINDS)[number];

export const AUTO_INTERVAL_DEFAULT_HOURS = 72;
export const AUTO_INTERVAL_MIN_HOURS = 1;
export const AUTO_INTERVAL_MAX_HOURS = 365 * 24;

export const AUTO_MIN_FREE_GB_DEFAULT = 30;
export const AUTO_MIN_FREE_GB_MAX = 10_000;

/** 에이전트 하나가 동시에 돌 수 있는 개수의 상한. */
export const AUTO_MAX_CONCURRENT_LIMIT = 8;

/** 한 호스트에서 동시에 도는 자동 실행 수로 정할 수 있는 가장 큰 값. 정하지 않으면(null) 제한이 없다. */
export const AUTO_MAX_PER_HOST_LIMIT = 32;

export const AUTO_DIGEST_HOUR_DEFAULT = 9;
export const AUTO_DIGEST_TIMEZONE_DEFAULT = 'Asia/Seoul';

function wholeNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}

/** 범위 안의 정수면 그 값, 아니면 null — 멋대로 자르지 않는다(부르는 쪽이 범위를 알려 준다). */
export function integerWithin(value: unknown, min: number, max: number): number | null {
  const n = wholeNumber(value);
  return n !== null && n >= min && n <= max ? n : null;
}

export function autoIntervalHours(value: unknown): number | null {
  return integerWithin(value, AUTO_INTERVAL_MIN_HOURS, AUTO_INTERVAL_MAX_HOURS);
}

/** 프로젝트의 두 옵션 → 이번 실행이 할 일. 둘 다 꺼져 있으면 null. */
export function autoRunKind(project: { auto_improve?: unknown; auto_qa?: unknown }): AutoRunKind | null {
  const improve = project.auto_improve === true || project.auto_improve === 1;
  const qa = project.auto_qa === true || project.auto_qa === 1;
  if (improve && qa) return 'both';
  if (improve) return 'improve';
  return qa ? 'qa' : null;
}
