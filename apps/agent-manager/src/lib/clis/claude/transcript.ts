// Claude Code 기록(`projects/<cwd>/<id>.jsonl`) → 전사 이벤트. 줄을 차례로 받는 상태 기계다 — 파일을 처음부터 읽을 때도
// 중간부터 읽을 때도 이 규칙 하나를 쓴다(`transcript-pages.ts`).

import { operatorInstructionsEventPayload, type OperatorInstructionsBlock } from '../../operator-instructions.js';
import {
  cleanTitle,
  isRecord,
  isSyntheticPrompt,
  splitManagerPromptPrefix,
  textOfBlocks,
  TOOL_TEXT_MAX,
  truncate,
} from '../../agent-session-history.js';
import { addSessionUsage, normalizeSessionUsage, type SessionUsage } from '../../session-usage.js';
import type { TranscriptFile, TranscriptLine } from '../../transcript-file.js';
import type {
  TranscriptMemo,
  TranscriptOutput,
  TranscriptParser,
  TranscriptPlace,
  TranscriptSource,
  TranscriptTurn,
  TurnBefore,
  TurnScan,
} from '../../transcript-pages.js';

/**
 * claude 기록의 `message.usage` → 공용 계약.
 *
 * `input_tokens` 는 캐시를 **제외한** 신규 입력이다(전형적으로 1~5). 그래서 이 값만
 * 화면에 내면 "2 토큰 썼다"가 되어 실제 컨텍스트(수만 토큰)를 완전히 감춘다 —
 * 운영자가 보고한 "claude 는 제대로 안 나온다"가 정확히 이것이다. 캐시 읽기/쓰기를
 * 함께 실어야 합이 맞는다.
 */
export function claudeUsageFromMessage(message: Record<string, any> | null): SessionUsage | null {
  const usage = message && isRecord(message.usage) ? message.usage : null;
  if (!usage) return null;
  const details = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : {};
  return normalizeSessionUsage({
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cachedReadTokens: usage.cache_read_input_tokens,
    cacheWriteTokens: usage.cache_creation_input_tokens,
    reasoningTokens: details.thinking_tokens,
  });
}

/**
 * 압축(compaction) 카드의 제목·kind — 라이브 어댑터(claude-agent-acp)가 보내는 카드와 같게 해서, 진행 중에 본
 * 카드가 기록을 다시 읽어도 같은 카드로 남는다.
 */
const COMPACTION_TITLE = 'Compact conversation';
const COMPACT_SUMMARY_PREAMBLE = /^\s*This session is being continued from a previous conversation[^\n]*\n+Summary:[ \t]*\r?\n/;
const COMPACT_SUMMARY_TRAILERS = [
  '\nIf you need specific details from before compaction',
  '\nContinue the conversation from where it left off',
];

/**
 * 압축 요약(`isCompactSummary`)에서 모델에게 하는 말을 떼고 요약 본문만 남긴다. 기록은 요약을 머리말
 * ("This session is being continued … Summary:")과 꼬리(원본 기록 경로 안내, "Continue the conversation …" 지시,
 * 보존한 메시지 안내)로 감싼다. 꼬리는 **마지막** 등장에서 자른다 — 요약이 이 문구를 인용해도 본문이 잘리지 않게.
 * 모르는 틀이면 그대로 둔다(요약을 잃는 것보다 지시문이 남는 편이 낫다).
 */
function compactSummaryText(raw: string): string {
  let text = raw.replace(COMPACT_SUMMARY_PREAMBLE, '');
  for (const marker of COMPACT_SUMMARY_TRAILERS) {
    const at = text.lastIndexOf(marker);
    if (at >= 0) {
      text = text.slice(0, at);
      break;
    }
  }
  return text.trim();
}

/** `compact_boundary.compactMetadata` 중 카드에 보일 사실 — 이름은 라이브 카드 출력과 같다. */
function compactionFacts(meta: unknown): Record<string, unknown> | null {
  if (!isRecord(meta)) return null;
  const facts: Record<string, unknown> = {};
  if (typeof meta.trigger === 'string') facts.trigger = meta.trigger === 'auto' ? 'automatic' : meta.trigger;
  for (const key of ['preTokens', 'postTokens', 'durationMs']) {
    if (typeof meta[key] === 'number') facts[key] = meta[key];
  }
  return Object.keys(facts).length ? facts : null;
}

/** Claude 툴 이름 → ACP 툴 kind 근사치. */
export function claudeToolKind(name: string): string {
  switch (name) {
    case 'Read': case 'Glob': case 'NotebookRead': case 'LS': return 'read';
    case 'Grep': case 'WebSearch': return 'search';
    case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit': return 'edit';
    case 'Bash': case 'BashOutput': case 'KillShell': return 'execute';
    case 'WebFetch': return 'fetch';
    case 'Task': case 'Agent': return 'delegate';
    case 'TodoWrite': case 'ExitPlanMode': case 'EnterPlanMode': return 'think';
    default: return name.startsWith('mcp__') ? 'other' : 'other';
  }
}

/** 이 사용자 기록이 새 턴을 여는가 — `after-assistant` 는 모델이 말을 마친 뒤일 때만. 파서와 거꾸로 찾기가 같이 쓴다. */
function opensTurn(rec: Record<string, any>): 'yes' | 'after-assistant' | 'no' {
  if (rec.type !== 'user' || rec.isSidechain || rec.isCompactSummary === true || !isRecord(rec.message)) return 'no';
  if (rec.isMeta === true) return 'after-assistant';
  const { content } = rec.message;
  const texts = typeof content === 'string' ? [content]
    : Array.isArray(content) ? content.filter((b) => isRecord(b) && b.type === 'text' && typeof b.text === 'string').map((b) => b.text as string) : [];
  return texts.some((raw) => {
    const { text, operatorInstructions } = splitManagerPromptPrefix(raw);
    return !!operatorInstructions || !isSyntheticPrompt(text);
  }) ? 'yes' : 'no';
}

const turnIdOf = (rec: Record<string, any>, offset: number): string => (typeof rec.uuid === 'string' ? rec.uuid : `turn-b${offset}`);

class ClaudeTranscriptParser implements TranscriptParser {
  cwd = '';
  createdAt: string | null;
  turn: TranscriptTurn;
  #title = '';
  #firstPrompt = '';
  // claude 는 한 턴에 여러 API 호출을 한다(툴 왕복마다 하나). 호출마다 usage 를
  // 뿌리면 전사가 숫자로 뒤덮이므로 턴 단위로 합쳐 턴이 끝날 때 한 번 낸다.
  #turnUsage: SessionUsage | null = null;
  #turnUsageAt: string | undefined;
  /** 턴의 앞부분을 못 봤다 — 지금까지 센 것이 전부가 아닐 수 있다. */
  #usageOpen: boolean;
  // 바로 앞 대화 행의 역할 — 모델에게만 보낸 글(isMeta)이 모델이 말을 마친 뒤에 왔는지 가린다.
  #lastRole = '';
  // 압축 경계(`compact_boundary`)의 사실 — 뒤따르는 요약 행이 카드에 싣는다.
  #compaction: { id: string; facts: Record<string, unknown> | null } | null = null;

  constructor(private readonly out: TranscriptOutput, opts: { fromStart: boolean; createdAt: string | null }) {
    this.turn = { id: opts.fromStart ? '' : null };
    this.#usageOpen = !opts.fromStart;
    this.createdAt = opts.createdAt;
  }

  get title(): string {
    return cleanTitle(this.#title || this.#firstPrompt);
  }

  settled(): boolean {
    return true; // 뒤에 오는 줄이 앞 이벤트를 고치지 않는다.
  }

  #flushUsage(place: TranscriptPlace): void {
    this.out.usage(place, this.turn, this.#turnUsage, this.#turnUsageAt, this.#usageOpen);
    this.#turnUsage = null;
    this.#turnUsageAt = undefined;
    this.#usageOpen = false;
  }

  /** 이전 턴의 합계를 새 턴 앞에 남기고 새 턴을 연다. */
  #openTurn(place: TranscriptPlace, rec: Record<string, any>): void {
    this.#flushUsage(place);
    this.turn = { id: turnIdOf(rec, place.offset), start: place.offset };
  }

  // 이미지 블록 → 보관 후 참조만 이벤트로. 바이트를 payload 에 실으면 상한에 걸려 잘리고, 창 안에
  // 원본 blob 이 남아 메모리도 먹는다. 보관 통로가 없으면(테스트·구버전 호출자) 건너뛴다.
  async #image(place: TranscriptPlace, block: unknown, toolCallId: string, ts: string | undefined, from: 'agent' | 'user' = 'agent'): Promise<void> {
    if (!isRecord(block) || block.type !== 'image') return;
    const source = isRecord(block.source) ? block.source : null;
    if (!source || source.type !== 'base64' || typeof source.data !== 'string' || !source.data) return;
    await this.out.image(place, this.turn, source.data, from, (stored) => ({
      image_ref: stored.ref,
      mime_type: typeof source.media_type === 'string' ? source.media_type : 'application/octet-stream',
      size: stored.size,
      ...(toolCallId ? { tool_call_id: toolCallId } : {}),
    }), ts);
  }

  async record(rec: Record<string, any>, offset: number): Promise<void> {
    const place: TranscriptPlace = { offset, tail: false, k: 0 };
    if (!this.cwd && typeof rec.cwd === 'string') this.cwd = rec.cwd;
    if (!this.createdAt && typeof rec.timestamp === 'string') this.createdAt = rec.timestamp;
    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') { this.#title = rec.customTitle; return; }
    if (rec.type === 'summary' && typeof rec.summary === 'string' && !this.#title) { this.#title = rec.summary; return; }
    if (rec.isSidechain) return;
    if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
      this.#compaction = { id: typeof rec.uuid === 'string' ? rec.uuid : '', facts: compactionFacts(rec.compactMetadata) };
      return;
    }
    const message = isRecord(rec.message) ? rec.message : null;
    if (!message) return;
    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
    const afterAssistant = this.#lastRole === 'assistant';
    this.#lastRole = typeof rec.type === 'string' ? rec.type : '';
    if (rec.type === 'user' && rec.isCompactSummary === true) {
      // 컨텍스트가 차서 Claude Code 가 앞 대화를 요약한 것 — 이후 모델은 이 요약만 본다. 모델에게 넘기느라 user 행으로
      // 남지만 사람이 친 말이 아니다. 예전에는 "This session is being continued …" 전문이 사용자 말풍선으로 나오고
      // 그 자리에서 턴이 갈렸다. 라이브와 같은 카드로 그린다(입력: 압축 사실, 출력: 요약). 턴은 그대로 잇는다.
      const compaction = this.#compaction;
      const id = compaction?.id || (typeof rec.uuid === 'string' ? rec.uuid : '') || `compact-${offset}`;
      const summary = compactSummaryText(textOfBlocks(message.content));
      this.out.push(place, this.turn, 'tool_call', { tool_call_id: id, title: COMPACTION_TITLE, kind: 'think', ...(compaction?.facts ? { input: compaction.facts } : {}) }, ts);
      this.out.push(place, this.turn, 'tool_update', { tool_call_id: id, status: 'completed', ...(summary ? { output: summary } : {}) }, ts);
      this.#compaction = null;
      return;
    }
    if (rec.type === 'user') {
      await this.#user(rec, message, place, ts, afterAssistant);
      return;
    }
    if (rec.type !== 'assistant') return;
    const usage = claudeUsageFromMessage(message);
    if (usage) {
      this.#turnUsage = addSessionUsage(this.#turnUsage, usage);
      this.#turnUsageAt = ts || this.#turnUsageAt;
    }
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        this.out.push(place, this.turn, 'text', { text: block.text }, ts);
      } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
        this.out.push(place, this.turn, 'reasoning', { text: truncate(block.thinking, TOOL_TEXT_MAX) }, ts);
      } else if (block.type === 'tool_use') {
        const name = typeof block.name === 'string' ? block.name : 'tool';
        this.out.push(place, this.turn, 'tool_call', {
          tool_call_id: typeof block.id === 'string' ? block.id : '',
          title: name,
          kind: claudeToolKind(name),
          input: block.input,
        }, ts);
      }
    }
  }

  async #user(rec: Record<string, any>, message: Record<string, any>, place: TranscriptPlace, ts: string | undefined, afterAssistant: boolean): Promise<void> {
    // Claude Code 가 모델에게만 보낸 글(`isMeta` — 이미지 주석, skill 본문, hook 피드백, 다른 세션의 메시지,
    // "Continue from where you left off.")은 CLI 화면처럼 그리지 않는다. 사람이 친 말로 보이면 안 된다.
    // 모델이 말을 마친 뒤에 온 것이면 그 뒤의 답은 새 턴이다 — 같은 턴에 두면 앞 답과 한 말풍선으로 붙는다.
    const meta = rec.isMeta === true;
    if (meta && afterAssistant) this.#openTurn(place, rec);
    const prompt = (raw: string) => {
      const { text, operatorInstructions } = splitManagerPromptPrefix(raw);
      if (meta) return;
      // 매니저가 턴 앞에 붙인 operator 지침 블록은 사용자 말이 아니다 — 떼어서 system 이벤트로 남긴다.
      if (operatorInstructions) this.#instructions(rec, operatorInstructions, place, ts);
      if (isSyntheticPrompt(text)) return;
      this.#openTurn(place, rec);
      if (!this.#firstPrompt) this.#firstPrompt = text;
      this.out.push(place, this.turn, 'user_prompt', { text }, ts);
    };
    const { content } = message;
    if (typeof content === 'string') { prompt(content); return; }
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        prompt(block.text);
      } else if (block.type === 'image') {
        // 사용자가 붙여 넣은 이미지.
        await this.#image(place, block, '', ts, 'user');
      } else if (block.type === 'tool_result') {
        const toolCallId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
        this.out.push(place, this.turn, 'tool_update', {
          tool_call_id: toolCallId,
          status: block.is_error ? 'failed' : 'completed',
          output: truncate(textOfBlocks(block.content), TOOL_TEXT_MAX),
        }, ts);
        // tool 결과 이미지(PNG 를 Read 한 경우 등). 예전에는 textOfBlocks 가 텍스트만 뽑아 이미지는
        // 사라지고 모델용 주석(`[Image: original 3437x674 …]`)만 전사에 남았다.
        if (Array.isArray(block.content)) {
          for (const inner of block.content) await this.#image(place, inner, toolCallId, ts);
        }
      }
    }
  }

  #instructions(rec: Record<string, any>, block: OperatorInstructionsBlock, place: TranscriptPlace, ts: string | undefined): void {
    this.#openTurn(place, rec);
    this.out.push(place, this.turn, 'system', operatorInstructionsEventPayload(block), ts);
  }

  async end(offset: number): Promise<void> {
    this.#flushUsage({ offset, tail: true, k: 0 });
  }
}

const SCANS_MAX = 16;

/**
 * `offset` 앞의 턴을 거꾸로 찾는다 — 시작한 프롬프트의 uuid 와, 거기서부터 쌓인 사용량. 사용량은 턴의 모든 API 호출을 더한
 * 값이라 턴의 시작까지 읽어야 한다(실측: 한 턴이 462MB). 그래서 훑은 구간을 기억해 두고, 세션이 자란 만큼만 이어 읽는다.
 */
async function turnBefore(file: TranscriptFile, offset: number, need: { usage: boolean }, memo: TranscriptMemo, giveUp: () => boolean): Promise<TurnBefore | null> {
  if (offset === 0) return { id: '', start: 0, usage: null, usageAt: undefined };
  if (!need.usage) {
    const inside = memo.scans.find((s) => s.start !== null && s.start < offset && offset <= s.from);
    if (inside) return { id: inside.id, start: inside.start!, usage: null, usageAt: undefined };
  }
  const scan: TurnScan = { from: offset, reached: offset, start: null, id: null, usage: null, usageAt: undefined };
  const save = () => {
    // 이 구간이 삼킨 앞선 기억은 지운다.
    memo.scans = [scan, ...memo.scans.filter((s) => s !== scan && !(s.from <= scan.from && s.reached >= scan.reached))].slice(0, SCANS_MAX);
  };
  /** 앞서 훑은 구간에 닿았다 — 그 결과를 이어 붙인다. */
  const join = (): boolean => {
    const known = memo.scans.find((s) => s.from === scan.reached);
    if (!known) return false;
    scan.usage = addSessionUsage(known.usage, scan.usage);
    scan.usageAt = scan.usageAt ?? known.usageAt;
    scan.reached = known.reached;
    scan.start = known.start;
    scan.id = known.id;
    return true;
  };
  // 모델에게만 보낸 글(isMeta)은 바로 앞 대화 행이 모델의 말일 때만 턴을 연다 — 앞 행을 볼 때까지 미뤄 둔다.
  let pending: { offset: number; id: string } | null = null;
  const found = (): TurnBefore => ({ id: scan.id, start: scan.start ?? undefined, usage: scan.usage, usageAt: scan.usageAt });
  const begin = (start: number, id: string): TurnBefore => {
    Object.assign(scan, { reached: start, start, id });
    save();
    return found();
  };
  while (join()) if (scan.start !== null) { save(); return found(); }
  while (scan.reached > 0) {
    const from = scan.reached;
    for await (const lines of file.backward(from)) {
      let joined = false;
      for (const line of lines) {
        const relevant = line.mayInclude('"message"') && (pending || line.mayInclude('"usage"') || line.mayInclude('"user"'));
        const rec = relevant && !line.tooLong ? await line.parse() : null;
        if (rec && !rec.isSidechain && isRecord(rec.message) && rec.type !== 'custom-title') {
          if (pending) {
            if (rec.type === 'assistant') return begin(pending.offset, pending.id);
            pending = null;
          }
          const opens = opensTurn(rec);
          if (opens === 'yes') return begin(line.offset, turnIdOf(rec, line.offset));
          if (opens === 'after-assistant') pending = { offset: line.offset, id: turnIdOf(rec, line.offset) };
          if (rec.type === 'assistant') {
            const usage = claudeUsageFromMessage(rec.message);
            if (usage) {
              scan.usage = addSessionUsage(usage, scan.usage);
              scan.usageAt = scan.usageAt ?? (typeof rec.timestamp === 'string' ? rec.timestamp : undefined);
            }
          }
        }
        scan.reached = line.offset;
        // 미뤄 둔 것이 있으면 앞 행을 직접 본 뒤에 이어 붙인다.
        if (!pending && join()) { joined = true; break; }
      }
      if (joined) break;
      if (giveUp()) {
        if (!pending) save();
        return null;
      }
    }
    if (scan.start !== null) { save(); return found(); }
    if (scan.reached >= from) break;
  }
  // 파일의 처음까지 사람의 말이 없다.
  return begin(0, '');
}

export const claudeTranscript: TranscriptSource = {
  createParser: (out, opts) => new ClaudeTranscriptParser(out, opts),
  irrelevant: () => false,
  // 대화 행 하나를 보면 그 뒤의 상태(앞 행의 역할, 압축 경계)는 온전하다.
  settles: (head) => head.includes('"type":"assistant"') || head.includes('"role":"assistant"') || head.includes('"role":"user"'),
  turnBefore,
  async titleOf(line: TranscriptLine): Promise<string | undefined> {
    if (!line.head().includes('"custom-title"')) return undefined;
    const rec = await line.parse();
    return rec?.type === 'custom-title' && typeof rec.customTitle === 'string' ? cleanTitle(rec.customTitle) : undefined;
  },
};
