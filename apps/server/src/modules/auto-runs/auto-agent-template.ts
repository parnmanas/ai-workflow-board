import type { EntityManager } from 'typeorm';
import { AgentTemplate } from '../../entities/AgentTemplate';
import { AutoAgent } from '../../entities/AutoAgent';
import { activityEvents } from '../../services/activity.service';

/**
 * Agent 템플릿을 따르는 자동 실행 에이전트(docs/auto-runs.md "맡을 에이전트").
 *
 * 따르는 에이전트의 이름 · 호스트 · CLI · 모델 · effort 는 늘 템플릿과 같다. 일정 · 실행 · 화면은 에이전트만 읽으므로, 템플릿을 고치거나
 * 지우는 요청이 같은 트랜잭션에서 에이전트도 옮긴다. 도는 실행은 시작할 때의 값을 자기 행과 세션에 들고 있어 그대로 끝까지 간다.
 */

/** 템플릿이 정하는 값. 로그인 · 동시에 맡을 수 · 켜고 끄기는 에이전트의 것이다. */
export const FOLLOWED = ['name', 'host_id', 'cli', 'model', 'effort'] as const;
export type FollowedValues = Pick<AutoAgent, (typeof FOLLOWED)[number]>;

export const followedValues = ({ name, host_id, cli, model, effort }: AgentTemplate): FollowedValues => ({ name, host_id, cli, model: model ?? '', effort: effort ?? '' });

/** 이 템플릿의 값이 그것과 모두 같은가. */
export const sameValues = (a: FollowedValues, b: FollowedValues): boolean => FOLLOWED.every((key) => a[key] === b[key]);

/** 더 쉴 까닭이 없다. */
export const RESTED: Partial<AutoAgent> = { rest_until: null, rest_code: null, rest_reason: null, start_failures: 0 };

/** 호스트나 CLI 를 옮길 때 함께 바뀌는 것 — 예전 것 때문에 쉬던 것은 끝나고, 로그인은 CLI 마다 다르므로 호스트에 설정된 것으로 돌아간다. */
export function movedValues(from: Pick<AutoAgent, 'host_id' | 'cli'>, to: Pick<AutoAgent, 'host_id' | 'cli'>): Partial<AutoAgent> {
  if (from.cli !== to.cli) return { ...RESTED, credential_id: null };
  return from.host_id === to.host_id ? {} : RESTED;
}

/**
 * 트랜잭션이 끝날 때까지 템플릿이 바뀌지 않게 잡고 읽는다 — 템플릿을 고르는 요청과 고치는 요청이 겹쳐도 옛 값을 따르는 에이전트가 남지
 * 않는다. sql.js 는 트랜잭션을 하나씩만 연다.
 */
export function holdTemplate(tx: EntityManager, id: string): Promise<AgentTemplate | null> {
  return tx.findOne(AgentTemplate, { where: { id }, ...(tx.connection.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
}

/** 템플릿을 따르던 에이전트에 생긴 일. */
export interface FollowerChange {
  account_id: string;
  agent_id: string;
  name: string;
  what: 'changed' | 'removed';
}

/**
 * 템플릿을 고쳤거나(`to`) 지웠다(null) — 따르는 에이전트를 옮긴다. 지웠거나 다른 계정의 호스트로 옮겼으면 에이전트도 없앤다. 따르는
 * 에이전트가 없으면 null.
 */
export async function moveFollower(tx: EntityManager, templateId: string, to: (FollowedValues & { account_id: string | null }) | null): Promise<FollowerChange | null> {
  const agent = await tx.findOneBy(AutoAgent, { template_id: templateId });
  if (!agent) return null;
  const change = { account_id: agent.account_id, agent_id: agent.id, name: agent.name };
  // 그 사이에 따르지 않게 된 에이전트는 건드리지 않는다.
  const follower = { id: agent.id, template_id: templateId };
  if (to?.account_id !== agent.account_id) {
    await tx.delete(AutoAgent, follower);
    return { ...change, what: 'removed' };
  }
  const { account_id: _same, ...next } = to;
  if (!sameValues(agent, next)) await tx.update(AutoAgent, follower, { ...next, ...movedValues(agent, next) });
  return { ...change, what: 'changed' };
}

const FOLLOWER_CHANGED = 'auto_agent_followed';

/** 커밋한 뒤에 부른다 — 일정이 그 계정을 다음 점검에서 바로 본다. 템플릿을 다루는 곳은 자동 실행 모듈을 모른다. */
export function announceFollower(change: FollowerChange | null): void {
  if (change) activityEvents.emit(FOLLOWER_CHANGED, change);
}

export function onFollowerChange(listener: (change: FollowerChange) => void): () => void {
  activityEvents.on(FOLLOWER_CHANGED, listener);
  return () => { activityEvents.removeListener(FOLLOWER_CHANGED, listener); };
}
