/**
 * operator 지침의 전달(docs/voice-operator.md "지침"). 지침의 원본은 서버에 있다 — 서버가 세션을 (다시) 띄울 수 있는
 * 요청마다 `operator_instructions { version, text }` 를 싣고(등록된 operator 세션이 아니면 `null`), 매니저는:
 *
 *   1. 세션을 띄울 때 그 CLI 의 시스템 지침 통로로 넣는다 — claude `_meta.systemPrompt.append`
 *      (`CliSessionSpec.systemInstructions`). 통로가 없는 CLI 는 프로세스의 첫 턴 앞에 전문을 붙인다. codex 가
 *      여기에 든다: `developer_instructions` 는 새 스레드에만 적용되고 재개한 스레드에는 들어가지 않는다.
 *   2. 프로세스가 받은 판(version)을 기억해 두고, 요청의 판이 다르면 다음 새 턴 앞에 "지침이 바뀌었다" 와 새 전문을
 *      한 번 붙인다. 이미 떠 있던 세션이 처음 operator 로 등록될 때도 같은 길이다(받은 판이 없다 → 전문을 붙인다).
 *
 * 턴 앞에 붙이는 글은 여기서 만든 **블록**이다. 화면은 첫 줄로 이 블록을 알아보고 접어서 보여 준다
 * (`apps/client/src/components/sessions/sessionTranscript.logic.ts` — 같은 표시를 계약 테스트가 고정한다).
 * 대화에서 가장 나중에 받은 블록이 지금 따를 판이다: 시스템 지침으로 다시 뜬 프로세스는 첫 턴에 한 줄짜리
 * "시스템 지침 적용" 블록을 받는다 — 대화 기록에 남은 예전 판 전문 대신 시스템 지침을 따르라는 표시다.
 */

/** 서버 payload `operator_instructions` 의 사본(agent-manager 는 별도 패키지라 타입을 import 할 수 없다). */
export interface OperatorInstructions {
  version: string;
  text: string;
}

/** 블록의 첫 줄 머리와 끝 줄 — manager·client 계약. */
export const OPERATOR_INSTRUCTIONS_BLOCK_OPEN = '[AWB operator 지침';
export const OPERATOR_INSTRUCTIONS_BLOCK_CLOSE = '[/AWB operator 지침]';

/**
 * 요청의 `operator_instructions` → 지침 · `null`(operator 가 아니다) · `undefined`(서버가 말하지 않았다).
 * 모양이 틀린 값은 "말하지 않았다" 로 본다 — 틀린 값 하나로 operator 를 해제하지 않는다.
 */
export function parseOperatorInstructions(raw: unknown): OperatorInstructions | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') return undefined;
  const { version, text } = raw as Record<string, unknown>;
  if (typeof version !== 'string' || !version.trim() || typeof text !== 'string' || !text.trim()) return undefined;
  return { version: version.trim(), text };
}

/**
 * `initial` — 이 프로세스가 지침을 받은 적이 없다(시스템 통로가 없는 CLI 의 첫 턴, 떠 있던 세션의 첫 등록).
 * `changed` — 받은 판과 서버의 판이 다르다.
 * `applied` — 시스템 지침으로 들어가 있다(전문은 싣지 않는다).
 * `released` — 더 이상 operator 가 아니다.
 */
export type OperatorInstructionsNotice = 'initial' | 'changed' | 'applied' | 'released';

/** 턴 앞에 붙일 블록. 전문 안에 끝 줄 표시가 섞여 있어도 블록이 일찍 닫히지 않게 다듬는다. */
export function composeOperatorInstructionsBlock(kind: OperatorInstructionsNotice, instructions?: OperatorInstructions | null): string {
  if (kind === 'released') {
    return `${OPERATOR_INSTRUCTIONS_BLOCK_OPEN} 해제]\n이 세션은 더 이상 AWB operator 가 아니다. 앞서 받은 operator 지침(시스템 지침에 남아 있는 것 포함)은 따르지 않는다.\n${OPERATOR_INSTRUCTIONS_BLOCK_CLOSE}`;
  }
  const version = instructions?.version || '';
  if (kind === 'applied') {
    return `${OPERATOR_INSTRUCTIONS_BLOCK_OPEN} v${version} · 시스템 지침 적용]\n`
      + `이 세션은 operator 지침 v${version} 을 시스템 지침으로 받고 다시 떴다. 대화 기록에 남아 있는 이전 operator 지침 블록 대신 시스템 지침의 전문을 따른다.\n`
      + OPERATOR_INSTRUCTIONS_BLOCK_CLOSE;
  }
  const text = (instructions?.text || '').split(OPERATOR_INSTRUCTIONS_BLOCK_CLOSE).join('[/AWB operator 지침 ]').trim();
  const lead = kind === 'changed'
    ? 'operator 지침이 바뀌었다. 아래가 새 전문이고, 이전에 받은 operator 지침(시스템 지침 포함)을 대신한다.'
    : '이 세션은 AWB operator 로 등록돼 있다. 아래가 operator 지침 전문이다. 이전에 받은 operator 지침이 있으면 이것이 대신한다.';
  return `${OPERATOR_INSTRUCTIONS_BLOCK_OPEN} v${version}${kind === 'changed' ? ' · 변경' : ''}]\n${lead}\n\n${text}\n${OPERATOR_INSTRUCTIONS_BLOCK_CLOSE}`;
}

/** 전사에 남기는 한 줄(라이브) — 기록을 다시 읽으면 접힌 블록이 그 자리에 보인다. */
export function operatorInstructionsSystemText(kind: OperatorInstructionsNotice, version: string | null): string {
  switch (kind) {
    case 'released': return 'This session is no longer an operator — it was told to stop following the operator instructions.';
    case 'applied': return `Operator instructions v${version} are in this session's system prompt.`;
    case 'changed': return `Operator instructions changed — v${version} was sent at the start of this turn.`;
    default: return `Operator instructions v${version} were sent at the start of this turn.`;
  }
}

const BLOCK_RE = /^\[AWB operator 지침([^\]\n]*)\]\n([\s\S]*?)\n\[\/AWB operator 지침\][ \t]*\n*/;

/** 글 머리에 붙어 있던 블록 하나 — 무슨 블록인지, 몇 판인지, 블록 안의 글. */
export interface OperatorInstructionsBlock {
  kind: OperatorInstructionsNotice;
  version: string | null;
  body: string;
}

/**
 * 글 머리의 operator 지침 블록을 읽어 낸다 — 기록(네이티브 전사)을 다시 읽을 때 쓴다. 블록이 없으면 `block: null`
 * 이고 글은 그대로다.
 */
export function splitOperatorInstructionsBlock(text: string): { block: OperatorInstructionsBlock | null; rest: string } {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(OPERATOR_INSTRUCTIONS_BLOCK_OPEN)) return { block: null, rest: text };
  const m = BLOCK_RE.exec(trimmed);
  if (!m) return { block: null, rest: text };
  const header = m[1].trim();
  const version = /^v(\S+)/.exec(header)?.[1] ?? null;
  const kind: OperatorInstructionsNotice = header === '해제' ? 'released'
    : header.endsWith('· 변경') ? 'changed'
      : header.endsWith('· 시스템 지침 적용') ? 'applied'
        : 'initial';
  return { block: { kind, version, body: m[2].trim() }, rest: trimmed.slice(m[0].length) };
}

/** 글 머리의 operator 지침 블록을 떼어 낸다 — 제목을 뽑을 때처럼 사용자가 쓴 글만 필요할 때. */
export function stripOperatorInstructionsBlock(text: string): string {
  return splitOperatorInstructionsBlock(text).rest;
}

/**
 * 전사에 남기는 `system` 이벤트의 payload — 라이브(붙인 턴)와 기록(네이티브 전사에서 떼어 낸 블록)이 같은 모양이다.
 * 화면은 `code` 로 알아보고 접어서 보여 주며 펼치면 `detail`(블록 안의 글)이 보인다.
 */
export function operatorInstructionsEventPayload(block: OperatorInstructionsBlock): Record<string, unknown> {
  return {
    text: operatorInstructionsSystemText(block.kind, block.version),
    code: 'operator_instructions',
    kind: block.kind,
    version: block.version,
    detail: block.body,
  };
}
