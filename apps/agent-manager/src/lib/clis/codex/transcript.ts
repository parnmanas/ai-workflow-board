// Codex 기록(`rollout-*.jsonl`) → 전사 이벤트. 줄을 차례로 받는 상태 기계다 — 파일을 처음부터 읽을 때도 중간부터 읽을
// 때도 이 규칙 하나를 쓴다(`transcript-pages.ts`).

import { operatorInstructionsEventPayload } from '../../operator-instructions.js';
import {
  boundHistoryPayload,
  cleanTitle,
  type HistoryEvent,
  isRecord,
  isSyntheticPrompt,
  parseJsonObject,
  splitManagerPromptPrefix,
  textOfBlocks,
  TOOL_TEXT_MAX,
  truncate,
} from '../../agent-session-history.js';
import { normalizeSessionUsage, sumTokens, type SessionUsage } from '../../session-usage.js';
import type { SessionUsageLimits } from '../../session-usage-limits.js';
import type { TranscriptFile } from '../../transcript-file.js';
import type {
  TranscriptEventRef,
  TranscriptOutput,
  TranscriptParser,
  TranscriptPlace,
  TranscriptSource,
  TranscriptTurn,
  TurnBefore,
} from '../../transcript-pages.js';
import { codexImageData, codexImageView, isInputImage, imageToolId } from './tool-images.js';
import { codexUsageLimits } from './usage-limits.js';

/**
 * codex `token_count` / `token_usage_record` payload → 공용 계약.
 *
 * codex 의 `input_tokens` 는 캐시 히트를 **포함한** 값이고 `cached_input_tokens` 가
 * 그 내역이다(실측: input 15358 / cached 12160 / output 207 / total 15565 =
 * 15358 + 207). 공용 계약의 `input_tokens` 는 캐시 제외이므로 여기서 빼서 넘긴다 —
 * 빼지 않으면 캐시가 두 번 세어져 claude 와 같은 뜻이 되지 않는다.
 *
 * `last_token_usage` 가 그 턴의 값, `total_token_usage` 는 세션 누적이다. 전사는
 * 턴 단위로 보여 주므로 last 를 쓴다.
 *
 * 컨텍스트 점유(`context_tokens`)는 **가장 최근 API 호출 하나**(`call`)의 입력이다 — 누적이 아니다. 누적 total 은
 * 호출마다 같은 컨텍스트를 다시 더해서 긴 세션에서는 창의 천 배를 넘는다(실측: 누적 365,509,828 · 마지막 호출의
 * 입력 149,813 · 창 258,400 — 예전에는 누적을 실어 전사에 "ctx 365.5M/258.4k" 가 찍혔다). `token_count` 는
 * `last_token_usage` 가 곧 그 호출이고, `token_usage_record` 는 턴 값이 그 턴 호출들의 합이라 호출을 따로 받는다.
 */
export function codexUsageFromInfo(info: Record<string, any> | null, call?: Record<string, any> | null): SessionUsage | null {
  if (!info) return null;
  const last = isRecord(info.last_token_usage) ? info.last_token_usage : null;
  const total = isRecord(info.total_token_usage) ? info.total_token_usage : null;
  const turn = last ?? total;
  if (!turn) return null;
  const cached = typeof turn.cached_input_tokens === 'number' ? turn.cached_input_tokens : 0;
  const input = typeof turn.input_tokens === 'number' ? turn.input_tokens : 0;
  return normalizeSessionUsage({
    inputTokens: Math.max(0, input - cached),
    outputTokens: turn.output_tokens,
    cachedReadTokens: cached,
    cacheWriteTokens: turn.cache_write_input_tokens,
    reasoningTokens: turn.reasoning_output_tokens,
    totalTokens: turn.total_tokens,
    contextTokens: codexCallContextTokens(call === undefined ? last : call),
    contextWindow: info.model_context_window,
  });
}

/**
 * API 호출 하나의 usage → 그 호출이 본 컨텍스트 크기. codex 의 `input_tokens` 는 캐시를 포함하므로 그대로가 입력
 * 전부다. 압축 직후에는 호출 없이 `input_tokens: 0 · total_tokens: <압축된 기록의 추정치>` 인 token_count 가 남는다
 * (실측: 압축 전 입력 244,084 → 추정 42,230 → 다음 호출의 입력 34,582) — 그때는 그 추정치가 지금 크기다.
 */
function codexCallContextTokens(call: Record<string, any> | null): number | undefined {
  if (!call) return undefined;
  return sumTokens(call.input_tokens) ?? sumTokens(call.total_tokens);
}

/** 한 레코드에서 usage 를 뽑는다(event_msg `token_count` / `token_usage_record` 둘 다). */
export function codexUsageFromRecord(rec: Record<string, any>): SessionUsage | null {
  const payload = isRecord(rec.payload) ? rec.payload : null;
  if (!payload) return null;
  if (rec.type === 'event_msg' && payload.type === 'token_count') {
    return codexUsageFromInfo(isRecord(payload.info) ? payload.info : null);
  }
  if (rec.type === 'token_usage_record') {
    return codexUsageFromInfo({
      last_token_usage: payload.turn_token_usage ?? payload.usage,
      total_token_usage: payload.total_token_usage ?? payload.thread_token_usage,
    }, isRecord(payload.usage) ? payload.usage : null);
  }
  return null;
}

export function codexToolKind(name: string): string {
  if (/shell|exec|command|bash/i.test(name)) return 'execute';
  if (/read|view|cat|list|ls/i.test(name)) return 'read';
  if (/search|grep|find/i.test(name)) return 'search';
  if (/edit|write|patch|apply/i.test(name)) return 'edit';
  if (/fetch|web|http/i.test(name)) return 'fetch';
  return 'other';
}

export function codexUserPrompt(recordType: unknown, payload: Record<string, any>) {
  let content: unknown;
  if (recordType === 'response_item' && payload.type === 'message' && payload.role === 'user') {
    content = payload.content;
  } else if (recordType === 'event_msg' && payload.type === 'user_message') {
    const urls = Array.isArray(payload.images) ? payload.images : [];
    content = [payload.message, ...urls.map(image_url => ({ type: 'input_image', image_url }))];
  } else {
    return null;
  }
  const blocks = Array.isArray(content) ? content : [content];
  const images = blocks.filter(isInputImage);
  // A pasted local image can precede its caption. Strip only Codex's tags around an actual image.
  const visible = images.length ? blocks.filter((block, i) => {
    if (!isRecord(block) || block.type !== 'input_text' || typeof block.text !== 'string') return true;
    if (isInputImage(blocks[i + 1]) && (block.text === '<image>' || /^<image name=.+>$/s.test(block.text))) return false;
    return !(block.text === '</image>' && isInputImage(blocks[i - 1]));
  }) : blocks;
  // 매니저가 턴 앞에 붙인 operator 지침 블록은 사용자 말이 아니다 — 떼어서 따로 돌려준다(system 이벤트로 남긴다).
  const { text, operatorInstructions } = splitManagerPromptPrefix(textOfBlocks(visible));
  if (!images.length && isSyntheticPrompt(text) && !operatorInstructions) return null;
  return { text, images, title: text.trim() || `${images.length} image(s)`, operatorInstructions };
}

type Prompt = NonNullable<ReturnType<typeof codexUserPrompt>>;

/** 같은 이미지인지 가리는 표본 — 길이와 고르게 뽑은 조각들. 턴 전체의 이미지를 해시하지 않는다. */
function imageFingerprint(base64: string): string {
  const step = Math.max(1, Math.floor(base64.length / 16));
  let sample = '';
  for (let at = 0; at < base64.length && sample.length < 512; at += step) sample += base64.slice(at, at + 32);
  return `${base64.length}:${sample}`;
}

class CodexTranscriptParser implements TranscriptParser {
  cwd = '';
  createdAt: string | null;
  turn: TranscriptTurn;
  #firstPrompt = '';
  // One Codex send can leave three records. Keep the original position of the
  // call, replacing it only when delivery is confirmed. Failed calls stay tools.
  // Release the event once delivered. Only its ID is needed for later echoes.
  readonly #notices = new Map<string, { event: TranscriptEventRef; inside: boolean } | null>();
  readonly #seenToolImages = new Set<string>();
  readonly #viewCalls = new Set<string>();
  #nestedViews: string[] = [];
  /** 짝(UI 메아리)이 올 수 있어 다음 줄까지 미뤄 둔 프롬프트. 이벤트의 자리는 프롬프트 줄이다. */
  #pendingPrompt: { prompt: Prompt; source: string; offset: number; ts?: string } | null = null;
  // codex 는 API 호출마다 token_count 를 남긴다 — 턴의 마지막 것이 그 턴의 값이라
  // 턴 종료 때 한 번만 낸다(호출마다 내면 전사가 숫자로 뒤덮인다).
  #pendingUsage: SessionUsage | null = null;
  #pendingUsageAt: string | undefined;
  /** 읽기 시작한 자리보다 앞에 아직 안 낸 token_count 가 있을 수 있다. */
  #usageOpen: boolean;

  constructor(private readonly out: TranscriptOutput, opts: { fromStart: boolean; createdAt: string | null }) {
    this.turn = { id: opts.fromStart ? '' : null };
    this.#usageOpen = !opts.fromStart;
    this.createdAt = opts.createdAt;
  }

  get title(): string {
    return cleanTitle(this.#firstPrompt);
  }

  settled(): boolean {
    if (this.#pendingPrompt && this.out.includes({ offset: this.#pendingPrompt.offset, tail: false, k: 0 })) return false;
    for (const notice of this.#notices.values()) if (notice?.inside) return false;
    return true;
  }

  #deliverNotice(place: TranscriptPlace, id: string, text: unknown, ts: string | undefined): boolean {
    const existing = this.#notices.get(id);
    if (existing === null) return true;
    if (!id || typeof text !== 'string' || !text.trim()) return false;
    const payload = { text, message_id: id, delivery: 'async' };
    if (existing) {
      existing.event.type = 'text';
      existing.event.payload = boundHistoryPayload(payload);
    } else {
      this.out.push(place, this.turn, 'text', payload, ts);
    }
    this.#notices.set(id, null);
    return true;
  }

  async #image(place: TranscriptPlace, value: unknown, from: 'user' | 'agent', ts: string | undefined, toolCallId?: string): Promise<boolean> {
    const image = codexImageData(value, from, this.out.wantsImage(place));
    if (!image) return false;
    // A generated image can occur in the tool result and the legacy generation-complete event.
    const key = toolCallId ? `${toolCallId}:${imageFingerprint(image.base64)}` : '';
    if (key && this.#seenToolImages.has(key)) return true;
    const accepted = await this.out.image(place, this.turn, image.base64, from, (stored) => ({
      image_ref: stored.ref, mime_type: image.mime, size: stored.size, from,
      ...(toolCallId ? { tool_call_id: toolCallId } : {}),
    }), ts);
    if (accepted && key) this.#seenToolImages.add(key);
    return accepted;
  }

  async #flushPrompt(echo?: Prompt): Promise<void> {
    if (!this.#pendingPrompt) return;
    const { prompt, ts, offset } = this.#pendingPrompt;
    this.#pendingPrompt = null;
    const place: TranscriptPlace = { offset, tail: false, k: 0 };
    this.turn = { id: `turn-b${offset}`, start: offset };
    this.#notices.clear();
    this.#seenToolImages.clear();
    this.#viewCalls.clear();
    this.#nestedViews = [];
    const text = prompt.text.trim() ? prompt.text : echo?.text ?? '';
    const operatorInstructions = prompt.operatorInstructions ?? echo?.operatorInstructions ?? null;
    if (operatorInstructions) this.out.push(place, this.turn, 'system', operatorInstructionsEventPayload(operatorInstructions), ts);
    if (!this.#firstPrompt) this.#firstPrompt = text || prompt.title;
    if (text) this.out.push(place, this.turn, 'user_prompt', { text }, ts);
    const images = prompt.images.length ? prompt.images : echo?.images ?? [];
    for (const [index, image] of images.entries()) {
      const restored = await this.#image(place, image.image_url, 'user', ts);
      // A canonical file_id can have an inline counterpart in the UI echo.
      if (!restored && echo && echo.images.length === prompt.images.length) {
        const fallback = echo.images[index].image_url;
        if (fallback !== image.image_url) await this.#image(place, fallback, 'user', ts);
      }
    }
  }

  #flushUsage(place: TranscriptPlace): void {
    this.out.usage(place, this.turn, this.#pendingUsage, this.#pendingUsageAt, this.#usageOpen);
    this.#pendingUsage = null;
    this.#pendingUsageAt = undefined;
    this.#usageOpen = false;
  }

  async record(rec: Record<string, any>, offset: number): Promise<void> {
    const place: TranscriptPlace = { offset, tail: false, k: 0 };
    const payload = isRecord(rec.payload) ? rec.payload : {};
    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
    if (rec.type === 'session_meta') {
      this.cwd = typeof payload.cwd === 'string' ? payload.cwd : this.cwd;
      this.createdAt = typeof payload.timestamp === 'string' ? payload.timestamp : this.createdAt;
      return;
    }
    const prompt = rec.type === 'response_item' || (Array.isArray(payload.images) && payload.images.length)
      ? codexUserPrompt(rec.type, payload) : null;
    if (prompt) {
      // Older rollouts also contain a UI echo. Pair it with the model input in either order.
      const pending = this.#pendingPrompt;
      if (pending && pending.source !== rec.type) {
        const echo = rec.type === 'event_msg' ? prompt : pending.prompt;
        if (rec.type === 'response_item') this.#pendingPrompt = { prompt, source: rec.type, offset: pending.offset, ts };
        await this.#flushPrompt(echo);
      } else {
        await this.#flushPrompt();
        this.#pendingPrompt = { prompt, source: rec.type, offset, ts };
      }
      return;
    }
    if (rec.type === 'response_item' || ['task_started', 'task_complete', 'turn_aborted', 'image_generation_end'].includes(payload.type)) {
      await this.#flushPrompt();
    }
    if (rec.type === 'response_item') {
      await this.#item(rec, payload, place, ts);
      return;
    }
    if (rec.type === 'event_msg' || rec.type === 'token_usage_record') await this.#event(rec, payload, place, ts);
  }

  async #item(rec: Record<string, any>, payload: Record<string, any>, place: TranscriptPlace, ts: string | undefined): Promise<void> {
    switch (payload.type) {
      case 'message': {
        if (payload.role !== 'assistant') break;
        if (this.#notices.has(payload.id)) {
          this.#deliverNotice(place, payload.id, textOfBlocks(payload.content), ts);
          break;
        }
        const blocks = Array.isArray(payload.content) ? payload.content : [payload.content];
        let textBlocks: unknown[] = [];
        const flushText = () => {
          const text = textOfBlocks(textBlocks);
          if (text) this.out.push(place, this.turn, 'text', { text }, ts);
          textBlocks = [];
        };
        for (const block of blocks) {
          if (isInputImage(block)) {
            flushText();
            await this.#image(place, block.image_url, 'agent', ts);
          } else textBlocks.push(block);
        }
        flushText();
        break;
      }
      case 'reasoning': {
        const text = textOfBlocks(payload.summary) || textOfBlocks(payload.content);
        if (text) this.out.push(place, this.turn, 'reasoning', { text: truncate(text, TOOL_TEXT_MAX) }, ts);
        break;
      }
      case 'function_call':
      case 'custom_tool_call': {
        const name = typeof payload.name === 'string' ? payload.name : 'tool';
        const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
        const notice = name === 'send_message_to_user_async' && !payload.namespace && !!callId;
        if (notice && this.#notices.has(callId)) break;
        if (name === 'view_image' && typeof payload.call_id === 'string') this.#viewCalls.add(payload.call_id);
        let input: unknown = payload.arguments ?? payload.input;
        if (typeof input === 'string') {
          const raw: string = input;
          try { input = JSON.parse(raw); } catch { input = truncate(raw, TOOL_TEXT_MAX); }
        }
        const inside = this.out.includes(place);
        const event = this.out.push(place, this.turn, 'tool_call', {
          tool_call_id: callId,
          title: name,
          kind: codexToolKind(name),
          input,
          // codex 는 호출 행에 자기 status 를 남긴다(completed/failed). 결과 행이 없는 호출도
          // 있으므로(중단된 턴 등) 이걸 무시하면 기록이 영원히 "running" 으로 보인다.
          ...(typeof payload.status === 'string' && payload.status ? { status: payload.status } : {}),
        }, ts);
        if (notice) this.#notices.set(callId, { event, inside });
        break;
      }
      case 'local_shell_call': {
        const action = isRecord(payload.action) ? payload.action : {};
        const command = Array.isArray(action.command) ? action.command.join(' ') : '';
        this.out.push(place, this.turn, 'tool_call', {
          tool_call_id: typeof payload.call_id === 'string' ? payload.call_id : (typeof payload.id === 'string' ? payload.id : ''),
          title: command || 'shell',
          kind: 'execute',
          input: action,
        }, ts);
        break;
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        const toolCallId = typeof payload.call_id === 'string' ? payload.call_id : '';
        const output = payload.output;
        const notice = this.#notices.get(toolCallId);
        if (notice === null) break;
        const delivered = rec.metadata?.delivered_assistant_message;
        if (delivered && this.#deliverNotice(place, toolCallId, delivered, ts)) break;
        if (notice && notice.event.payload.status !== 'failed' && parseJsonObject(output)?.accepted === true) {
          const input = notice.event.payload.input;
          if (isRecord(input) && this.#deliverNotice(place, toolCallId, input.message, ts)) break;
        }
        this.out.push(place, this.turn, 'tool_update', {
          tool_call_id: toolCallId,
          status: 'completed',
          output: Array.isArray(output) ? output.filter(block => !isInputImage(block)) : output,
        }, ts);
        if (Array.isArray(output)) {
          const images = output.filter(isInputImage);
          const id = imageToolId(payload, this.#nestedViews, images.length);
          for (const image of images) await this.#image(place, image.image_url, 'agent', ts, id);
        }
        if (payload.type === 'custom_tool_call_output') this.#nestedViews = [];
        break;
      }
      case 'image_generation_call':
        await this.#image(place, payload.result, 'agent', ts, payload.id);
        break;
      default:
        break;
    }
  }

  async #event(rec: Record<string, any>, payload: Record<string, any>, place: TranscriptPlace, ts: string | undefined): Promise<void> {
    const item = payload.item;
    if (rec.type === 'event_msg' && payload.type === 'item_completed' && item?.type === 'AgentMessage'
        && item.delivery === 'async' && !item.questions?.length && typeof item.id === 'string') {
      await this.#flushPrompt();
      const parts = Array.isArray(item.content)
        ? item.content.filter((part: any) => part?.type === 'Text' && typeof part.text === 'string') : [];
      this.#deliverNotice(place, item.id, textOfBlocks(parts), ts);
    }
    const usage = codexUsageFromRecord(rec);
    if (usage) {
      this.#pendingUsage = usage;
      this.#pendingUsageAt = ts;
      this.#usageOpen = false;
    }
    // In code mode the response item is the outer exec. Only ImageView
    // records the nested tool, and it has its own native ID.
    const view = codexImageView(rec);
    if (view && !this.#viewCalls.has(view.toolCallId)) {
      await this.#flushPrompt();
      this.#viewCalls.add(view.toolCallId);
      this.#nestedViews.push(view.toolCallId);
      this.out.push(place, this.turn, 'tool_call', {
        tool_call_id: view.toolCallId, title: 'View Image ' + view.path, kind: 'read',
        input: { path: view.path }, status: 'completed', image_source: 'rollout',
      }, ts);
    }
    if (payload.type === 'image_generation_end') {
      await this.#image(place, payload.result, 'agent', ts, payload.call_id);
    } else if (payload.type === 'task_complete') {
      this.#flushUsage(place);
      this.out.push(place, this.turn, 'turn', { phase: 'finished', stop_reason: 'end_turn' }, ts);
    } else if (payload.type === 'turn_aborted') {
      this.#flushUsage(place);
      this.out.push(place, this.turn, 'turn', { phase: 'finished', stop_reason: 'cancelled' }, ts);
    }
  }

  async end(offset: number): Promise<void> {
    await this.#flushPrompt();
    this.#flushUsage({ offset, tail: true, k: 0 });
  }
}

/** 마지막 token_count 를 찾아 거슬러 가는 거리 — 호출마다 남는 줄이라 대개 바로 앞에 있다. */
const USAGE_LOOKBACK_BYTES = 64 * 1024 * 1024;

/** 턴의 이름은 찾지 않는다(턴 하나가 1GB 인 세션이 있다 — 끊긴 자리로 이름을 지어도 묶음은 같다). 사용량만 찾는다. */
async function turnBefore(file: TranscriptFile, offset: number, need: { usage: boolean }, _memo: unknown, giveUp: () => boolean): Promise<TurnBefore | null> {
  const none: TurnBefore = { id: null, usage: null, usageAt: undefined };
  if (!need.usage) return none;
  for await (const lines of file.backward(offset)) {
    for (const line of lines) {
      if (irrelevant(line.head())) continue;
      if (!['token_count', 'token_usage_record', 'task_complete', 'turn_aborted'].some((type) => line.mayInclude(`"${type}"`))) continue;
      const rec = await line.parse();
      if (!rec) continue;
      const usage = codexUsageFromRecord(rec);
      if (usage) return { ...none, usage, usageAt: typeof rec.timestamp === 'string' ? rec.timestamp : undefined };
      // 앞 턴이 여기서 끝났다 — 그 뒤로는 사용량을 남기지 않았다.
      if (rec.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(rec.payload?.type)) return none;
    }
    if (giveUp() || offset - (lines.at(-1)?.offset ?? 0) > USAGE_LOOKBACK_BYTES) return null;
  }
  return none;
}

/** 압축이 남기는 교체 기록 — 전사에는 나오지 않는데 한 줄이 61MB 이기도 하다(실측). */
function irrelevant(head: string): boolean {
  return /^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"(?:compacted|world_state)"/.test(head);
}

/** 한도 스냅샷을 찾아 거슬러 가는 거리. */
const LIMITS_MIN_BYTES = 1024 * 1024;
const LIMITS_MAX_BYTES = 32 * 1024 * 1024;

export const codexTranscript: TranscriptSource = {
  createParser: (out, opts) => new CodexTranscriptParser(out, opts),
  irrelevant,
  // 도구 결과는 그 앞의 이미지 보기 목록과 미뤄 둔 프롬프트를 모두 닫는다.
  settles: (head) => head.includes('"type":"custom_tool_call_output"') || head.includes('"type":"function_call_output"'),
  turnBefore,
  /** Keep the latest quota outside the conversation window, even after history trimming. */
  async trailing(file, sessionId): Promise<HistoryEvent[]> {
    const latest = new Map<string, SessionUsageLimits>();
    for await (const lines of file.backward(file.size)) {
      for (const line of lines) {
        if (irrelevant(line.head()) || !line.mayInclude('"rate_limits"')) continue;
        const limits = codexUsageLimits(await line.parse());
        if (limits && !latest.has(limits.limit_id)) latest.set(limits.limit_id, limits);
      }
      const read = file.size - (lines.at(-1)?.offset ?? 0);
      if (read >= LIMITS_MAX_BYTES || (latest.size && read >= LIMITS_MIN_BYTES)) break;
    }
    return [...latest.values()].slice(0, 8).reverse().map((limits) => ({
      // A snapshot appended for display must not occupy a future conversation event's id.
      id: `${sessionId}:limits:${limits.limit_id}:${limits.observed_at}`, seq: 0, turn_id: '',
      type: 'usage_limits', payload: { ...limits }, created_at: limits.observed_at,
    }));
  },
};
