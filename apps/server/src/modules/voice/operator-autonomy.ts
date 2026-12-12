/**
 * operator 가 사용자의 말이 없는 턴에서도 작업 지시를 **바로** 보낼 수 있는가(docs/voice-operator.md "자동 전송").
 *
 * 판단 근거는 그 operator 세션이 **지금 도는 권한 모드** 하나다. 사람에게 묻지 않는 모드(claude
 * `bypassPermissions`, codex `agent-full-access` — `cli-catalog.ts` `sessions.unattended_modes`)로 도는 세션은
 * 이미 확인 없이 명령을 실행하고 파일을 고친다. 그 세션이 다른 세션에 일을 보낼 때만 사람의 Send 를 기다리게
 * 하는 것은 막는 것이 없는 확인이다(2026-12-12 사용자 결정). 그 밖의 모드에서는 제안을 거친다.
 *
 * 값의 출처는 매니저가 보고한 라이브 상태뿐이다 — 어댑터의 mode(`current_mode`)와 category 'mode' 설정값.
 * 저장된 실행 설정(`__permission_mode`)은 보지 않는다: 그것은 "띄울 때 걸 값" 이고, 사용자가 세션 화면에서
 * 모드를 바꾸면 프로세스의 실제 모드와 달라진다. 라이브 값을 모르거나(서버가 방금 다시 떴다) 두 값이 서로
 * 다르면 묻지 않는 모드가 **아닌 것**으로 본다 — 모를 때는 제안으로 돌아간다.
 */
import { cliDescriptor } from '../../common/cli-catalog';

/** `AgentSessionLiveSnapshot` 중 모드를 읽는 데 쓰는 부분. */
export interface LiveSessionMode {
  current_mode?: string | null;
  config_options?: ReadonlyArray<{ category?: string; current_value?: string | boolean | null }> | null;
}

/** 이 세션이 지금 사람에게 묻지 않는 권한 모드로 돌고 있으면 그 mode id, 아니면(모르는 경우 포함) null. */
export function unattendedSessionMode(cli: string, live: LiveSessionMode | null | undefined): string | null {
  const unattended = cliDescriptor(cli)?.sessions.unattended_modes ?? [];
  if (!live || !unattended.length) return null;
  const reported = [
    live.current_mode,
    ...(live.config_options ?? []).filter((o) => o?.category === 'mode').map((o) => o.current_value),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  if (!reported.length) return null;
  return reported.every((value) => unattended.includes(value)) ? reported[0] : null;
}
