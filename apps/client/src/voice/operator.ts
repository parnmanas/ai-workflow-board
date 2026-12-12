import { useEffect, useState } from 'react';
import { t as translate } from '../i18n/core';
import { api } from '../api';
import type { VoiceOperator } from '../types';
import { RetainedList } from '../utils/retainedList';

/**
 * Operators — 사이트를 관리하는 에이전트들(docs/voice-operator.md "Operator").
 *
 * 하나하나의 실체는 이름 붙은 Agent Session 이다. 운영자가 원하는 Runtime Host · CLI 로 세션을 열고
 * (실행은 agent-manager) 세션 화면에서 이름을 붙여 등록하면, 사이드바의 OPERATORS 가 어디서든 그 세션을
 * 열고, "헤이 <이름>" 으로 부르면 깨어난다. CLI 를 바꾸고 싶으면 다른 CLI 로 세션을 열어 등록한다.
 */

export const OPERATORS_CHANGED_EVENT = 'awb:voice-operators-changed';

/**
 * 탭 하나가 같이 쓰는 operator 목록. 불러오기에 실패하면 마지막으로 받은 목록을 유지하고 잠시 뒤 다시 묻는다 —
 * 예전에는 실패를 빈 목록으로 캐시해서, 배포 재시작 중 한 번 실패하면 새로고침할 때까지 사이드바의 OPERATORS 가
 * 통째로 사라졌다(2026-12-11).
 */
const operatorList = new RetainedList<VoiceOperator>(() => api.listVoiceOperators().then((r) => r.operators));

export function loadVoiceOperators(force = false): Promise<VoiceOperator[]> {
  return operatorList.load(force);
}

/** 다른 단말·탭에서 바꾼 목록을 이 탭이 다시 보일 때 받아 온다 — 이 간격보다 자주는 묻지 않는다. */
const REFRESH_ON_VISIBLE_MS = 30_000;

export function useVoiceOperators(enabled = true): VoiceOperator[] {
  const [operators, setOperators] = useState<VoiceOperator[]>(() => (enabled ? operatorList.current : []));
  useEffect(() => {
    if (!enabled) { setOperators([]); return; }
    // 목록은 탭 하나에 하나다 — 바뀌었다는 알림(announceOperatorsChanged)이 목록을 무효화하면 처음 묻는 훅만
    // 받아 오고, 응답(재시도 포함)은 구독한 훅 모두에 간다.
    setOperators(operatorList.current);
    const unsubscribe = operatorList.subscribe(setOperators);
    const load = () => { void operatorList.load(); };
    load();
    const onChanged = () => load();
    // 음성 지원은 이 목록으로 듣는다 — 다른 단말에서 등록한 이름도 새로고침 없이 알아듣게.
    // 마지막 요청이 실패했으면 간격과 상관없이 다시 묻는다.
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (!operatorList.isFresh || Date.now() - operatorList.lastRequestAt > REFRESH_ON_VISIBLE_MS) announceOperatorsChanged();
    };
    window.addEventListener(OPERATORS_CHANGED_EVENT, onChanged);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      unsubscribe();
      window.removeEventListener(OPERATORS_CHANGED_EVENT, onChanged);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled]);
  return operators;
}

export function announceOperatorsChanged(): void {
  operatorList.invalidate();
  window.dispatchEvent(new Event(OPERATORS_CHANGED_EVENT));
}

/** 이 세션이 operator 인가 — (Host, CLI, 세션 id) 셋이 모두 같아야 한다. */
export function operatorForSession(list: readonly VoiceOperator[], managerId: string, cli: string, sessionId: string): VoiceOperator | null {
  return list.find((op) => op.manager_id === managerId && op.cli === cli && op.session_id === sessionId) ?? null;
}

/** 프로젝트 점검 주기(docs/project-check.md) — 서버 기본값과 화면이 내놓는 선택지(시간). */
export const PROJECT_CHECK_DEFAULT_HOURS = 24;
export const PROJECT_CHECK_INTERVAL_HOURS = [6, 12, 24, 72, 168] as const;

export function projectCheckIntervalLabel(hours: number): string {
  if (hours === 24) return translate('Every day');
  if (hours === 168) return translate('Every week');
  if (hours > 24 && hours % 24 === 0) return translate('Every {0} days', { 0: hours / 24 });
  return translate('Every {0} hours', { 0: hours });
}

/** 주기 선택지 — 저장된 값이 목록에 없으면(API 로 정한 값) 그 값도 함께 보여 준다. */
export function projectCheckIntervalOptions(current: number): Array<{ value: string; label: string }> {
  const hours = [...new Set([...PROJECT_CHECK_INTERVAL_HOURS, current])].filter((h) => Number.isFinite(h) && h > 0).sort((a, b) => a - b);
  return hours.map((h) => ({ value: String(h), label: projectCheckIntervalLabel(h) }));
}

/** 별칭 입력칸(쉼표 구분) → 목록. */
export function parseAliasInput(value: string): string[] {
  return value.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
}

/**
 * operator 로 등록한 직후 그 세션에 보내는 짧은 알림. 지침 전문은 여기 없다 — 원본은 서버에 있고
 * (`apps/server/src/modules/voice/operator-instructions.ts`), Agent Manager 가 이 턴 앞에 지침 블록을 붙이거나
 * 세션을 띄울 때 시스템 지침으로 넣는다(docs/voice-operator.md "지침"). 알림은 operator 가 그 지침을 지금 읽고
 * 준비됐다고 답하게 할 뿐이다. 보내지 않아도 다음 턴에 지침이 함께 간다.
 */
export function operatorRegistrationNotice(name: string): string {
  return `이 세션이 AWB operator "${name}" 로 등록됐다. operator 지침은 AWB 가 시스템 지침으로 넣거나 이 턴 앞에 "[AWB operator 지침 v…]" 블록으로 붙여 보낸다. 그 지침을 읽고, 준비됐다고 한 문장으로 답하라.`;
}
