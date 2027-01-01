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

/**
 * 이 프로젝트를 번갈아 맡는 에이전트 — 따로 골랐으면 고른 것끼리만, 아니면 공통 에이전트다. 꺼졌거나 쉬는 것도 들어 있다. 고른 것을 모두
 * 쓸 수 없어도 공통 에이전트가 대신 맡지 않는다.
 */
export function projectAgents<T extends { id: string; common: boolean }>(agents: readonly T[], project: { auto_agent_ids?: readonly string[] | null }): T[] {
  const own = project.auto_agent_ids;
  // 고른 차례대로 둔다. SQLite 는 만든 때를 초까지만 적어서, DB 가 주는 차례는 잇달아 만든 둘을 뒤바꿀 수 있다.
  return own ? own.flatMap((id) => agents.find((agent) => agent.id === id) ?? []) : agents.filter((agent) => agent.common);
}

/** 이 에이전트 하나만 골라 둔 프로젝트 — 에이전트를 지우면 다시 고를 때까지 아무것도 시작하지 않는다. */
export function projectsLeftBy<T extends { auto_agent_ids?: readonly string[] | null }>(agentId: string, agents: ReadonlyArray<{ id: string }>, projects: readonly T[]): T[] {
  return projects.filter(({ auto_agent_ids: own }) => own?.includes(agentId) && !agents.some((agent) => agent.id !== agentId && own.includes(agent.id)));
}

/** 프로젝트의 두 옵션 → 이번 실행이 할 일. 둘 다 꺼져 있으면 null. */
export function autoRunKind(project: { auto_improve?: unknown; auto_qa?: unknown }): AutoRunKind | null {
  const improve = project.auto_improve === true || project.auto_improve === 1;
  const qa = project.auto_qa === true || project.auto_qa === 1;
  if (improve && qa) return 'both';
  if (improve) return 'improve';
  return qa ? 'qa' : null;
}
