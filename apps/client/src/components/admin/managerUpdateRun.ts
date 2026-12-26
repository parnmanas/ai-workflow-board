// Agent Manager 업데이트 버튼을 누른 뒤, 그 결과를 끝까지 따라간다.
//
// 예전에는 명령을 보냈다는 토스트만 띄우고 끝냈다. 매니저가 나중에 보낸 실패(ack)는 서버 로그에만
// 남아, 누른 사람은 왜 버전이 그대로인지 알 수 없었다(PC.VX 2026-12-27: 두 번 눌렀고 두 번 다 조용히
// 실패했다). 이제 ack 를 기다리고, 재시작하는 업데이트면 호스트가 돌아와 어떤 버전을 도는지까지 본다.
//
// 결과는 **호스트(agent_id)별 스토어**에 둔다 — 재시작한 매니저는 instance_id 가 바뀌고, 결과가 나올
// 때 사용자는 다른 호스트를 보고 있을 수 있다(instanceOps.ts 와 같은 이유).

import { useSyncExternalStore } from 'react';
import { api } from '../../api';
import { t as translate } from '../../i18n/core';
import type { AgentManagerInstance } from '../../types';
import { waitForCommandAck } from './agentManagerModelRefresh';

export type ManagerUpdateOutcome =
  | { kind: 'updated'; version: string }
  | { kind: 'up_to_date' }
  | { kind: 'in_flight' }
  /** 매니저가 미뤘다(설치 실패 뒤의 대기, 같은 장비의 다른 설치). */
  | { kind: 'waiting'; detail: string; version: string }
  /** `version` 은 그때 돌던 버전 — 다른 길로 버전이 바뀌면 이 알림은 낡은 것이다. */
  | { kind: 'failed'; code: string | null; detail: string; version: string }
  | { kind: 'unanswered'; restarting: boolean; version: string };

const ACK_POLL_MS = 2_000;
/** 서버가 update_manager 의 ack 를 기억하는 시간(45분) 안에서 멈춘다. */
const ACK_LIMIT_MS = 40 * 60_000;
const RETURN_LIMIT_MS = 20 * 60_000;
/** 하트비트(30초)가 이만큼 끊긴 호스트는 명령을 받지 못한 것으로 본다. */
const HOST_SILENT_MS = 3 * 60_000;

/** 코드를 보내지 않는 예전 매니저의 ack 를 문장으로 가린다. */
function codeOf(code: string | null | undefined, detail: string): string | null {
  if (code) return code;
  if (/npm is not reachable/.test(detail)) return 'npm_short_wait';
  if (/already in flight/.test(detail)) return 'in_flight';
  if (/skipped: already running v/.test(detail)) return 'up_to_date';
  if (/; restarting manager|then restarts/.test(detail)) return 'restarting';
  return null;
}

/** 보낸 update_manager 하나의 결과를 기다린다. 던지지 않는다. */
export async function followManagerUpdate(
  inst: Pick<AgentManagerInstance, 'instance_id' | 'agent_id' | 'plugin_version'>,
  commandId: string,
  { pollMs = ACK_POLL_MS }: { pollMs?: number } = {},
): Promise<ManagerUpdateOutcome> {
  const version = inst.plugin_version;
  const listed = () => api.listAgentManagerInstances().catch(() => null);

  let ack = await waitForCommandAck(commandId, { attempts: 10, intervalMs: pollMs });
  for (const until = Date.now() + ACK_LIMIT_MS; ack.state === 'timeout' && Date.now() < until; ) {
    const rows = await listed();
    const row = rows?.find((r) => r.instance_id === inst.instance_id);
    if (rows && (!row || Date.now() - new Date(row.last_seen_at).getTime() > HOST_SILENT_MS)) break;
    ack = await waitForCommandAck(commandId, { attempts: 10, intervalMs: pollMs });
  }
  if (ack.state === 'timeout' || ack.state === 'unknown') return { kind: 'unanswered', restarting: false, version };

  const code = codeOf(ack.code, ack.detail);
  if (code === 'in_flight' || code === 'up_to_date') return { kind: code };
  if (ack.state === 'error') return { kind: 'failed', code, detail: ack.detail, version };
  if (code !== 'restarting') return { kind: 'waiting', detail: ack.detail, version };

  // 재시작한 매니저는 새 instance_id 로 돌아온다. Windows 는 내려간 뒤에 설치하므로, 설치가 됐는지는
  // 돌아온 버전으로만 알 수 있다.
  for (const until = Date.now() + RETURN_LIMIT_MS; Date.now() < until; ) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const back = (await listed())?.find((r) => r.agent_id === inst.agent_id && r.instance_id !== inst.instance_id);
    if (!back) continue;
    if (back.plugin_version !== version) return { kind: 'updated', version: back.plugin_version };
    return { kind: 'failed', code: 'not_applied', detail: back.update_failure_reason || '', version };
  }
  return { kind: 'unanswered', restarting: true, version };
}

export interface ManagerUpdateNotice {
  title: string;
  /** 이유와 할 일. 화면이 아는 코드가 아니면 null 이고 detail 만 보인다. */
  body: string | null;
  /** 매니저가 보낸 원문. 이유를 이미 다 말한 코드에서는 null. */
  detail: string | null;
}

/** 호스트 화면에 남길 알림. 남길 것이 없는 결과(성공 · 이미 최신 · 진행 중)는 null. */
export function managerUpdateNotice(outcome: ManagerUpdateOutcome | null): ManagerUpdateNotice | null {
  if (!outcome) return null;
  if (outcome.kind === 'waiting') return { title: translate('Update is waiting'), body: null, detail: outcome.detail };
  if (outcome.kind === 'unanswered') {
    return {
      title: translate('Update did not finish'),
      body: outcome.restarting
        ? translate('The host has not come back after the restart. Check that it is on and connected.')
        : translate('No answer from the host yet. If the version changes, the update worked.'),
      detail: null,
    };
  }
  if (outcome.kind !== 'failed') return null;
  const title = translate('Update did not finish');
  const detail = outcome.detail.replace(/^update_manager: /, '') || null;
  switch (outcome.code) {
    case 'npm_slow':
      return { title, body: translate('npm on this host did not answer in time. Try again when the host is less busy.'), detail: null };
    case 'npm_short_wait':
      return { title, body: translate('This version waits only 10 seconds for npm. Try again when the host is less busy.'), detail: null };
    case 'npm_missing':
      return { title, body: translate('npm was not found on this host. Install Node.js with npm there, then try again.'), detail: null };
    case 'npm_failed':
      return { title, body: translate('npm on this host reported the error below. Fix it there, then try again.'), detail };
    case 'rolled_back':
      return { title, body: translate('The new version did not start, so the host went back to v{0}.', { 0: outcome.version }), detail };
    case 'not_applied':
      return { title, body: translate('The host restarted but still runs v{0}. Try again.', { 0: outcome.version }), detail };
    default:
      return { title, body: null, detail };
  }
}

const outcomes = new Map<string, ManagerUpdateOutcome>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setManagerUpdateOutcome(agentId: string, outcome: ManagerUpdateOutcome | null): void {
  if (outcome) outcomes.set(agentId, outcome);
  else outcomes.delete(agentId);
  for (const listener of listeners) listener();
}

/** 이 호스트에 남아 있는 알림. 그 뒤 버전이 바뀌었으면 낡은 것이라 보이지 않는다. */
export function useManagerUpdateNotice(inst: Pick<AgentManagerInstance, 'agent_id' | 'plugin_version'>): ManagerUpdateNotice | null {
  const outcome = useSyncExternalStore(subscribe, () => outcomes.get(inst.agent_id) ?? null, () => null);
  if (!outcome || !('version' in outcome) || outcome.version !== inst.plugin_version) return null;
  return managerUpdateNotice(outcome);
}
