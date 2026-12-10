import { useEffect, useState } from 'react';
import { api } from '../api';
import type { VoiceOperator } from '../types';

/**
 * Operators — 사이트를 관리하는 에이전트들(docs/voice-operator.md "Operator").
 *
 * 하나하나의 실체는 이름 붙은 Agent Session 이다. 운영자가 원하는 Runtime Host · CLI 로 세션을 열고
 * (실행은 agent-manager) 세션 화면에서 이름을 붙여 등록하면, 사이드바의 OPERATORS 가 어디서든 그 세션을
 * 열고, "헤이 <이름>" 으로 부르면 깨어난다. CLI 를 바꾸고 싶으면 다른 CLI 로 세션을 열어 등록한다.
 */

export const OPERATORS_CHANGED_EVENT = 'awb:voice-operators-changed';

let cache: Promise<VoiceOperator[]> | null = null;

export function loadVoiceOperators(force = false): Promise<VoiceOperator[]> {
  if (!cache || force) cache = api.listVoiceOperators().then((r) => r.operators).catch(() => []);
  return cache;
}

/** 다른 단말·탭에서 바꾼 목록을 이 탭이 다시 보일 때 받아 온다 — 이 간격보다 자주는 묻지 않는다. */
const REFRESH_ON_VISIBLE_MS = 30_000;
let loadedAt = 0;

export function useVoiceOperators(enabled = true): VoiceOperator[] {
  const [operators, setOperators] = useState<VoiceOperator[]>([]);
  useEffect(() => {
    if (!enabled) { setOperators([]); return; }
    let alive = true;
    // 캐시는 탭 하나에 하나다 — 바뀌었다는 알림(announceOperatorsChanged)이 캐시를 비우면 처음 묻는 훅만 받아 오고
    // 나머지는 그 응답을 같이 쓴다.
    const load = () => {
      if (!cache) loadedAt = Date.now();
      void loadVoiceOperators().then((list) => { if (alive) setOperators(list); });
    };
    load();
    const onChanged = () => load();
    // 음성 지원은 이 목록으로 듣는다 — 다른 단말에서 등록한 이름도 새로고침 없이 알아듣게.
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - loadedAt > REFRESH_ON_VISIBLE_MS) announceOperatorsChanged();
    };
    window.addEventListener(OPERATORS_CHANGED_EVENT, onChanged);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      window.removeEventListener(OPERATORS_CHANGED_EVENT, onChanged);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled]);
  return operators;
}

export function announceOperatorsChanged(): void {
  cache = null;
  window.dispatchEvent(new Event(OPERATORS_CHANGED_EVENT));
}

/** 이 세션이 operator 인가 — (Host, CLI, 세션 id) 셋이 모두 같아야 한다. */
export function operatorForSession(list: readonly VoiceOperator[], managerId: string, cli: string, sessionId: string): VoiceOperator | null {
  return list.find((op) => op.manager_id === managerId && op.cli === cli && op.session_id === sessionId) ?? null;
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
