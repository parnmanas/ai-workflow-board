import { codexUsageLimits } from './usage-limits.js';
import type { SessionUsageLimits } from '../../session-usage-limits.js';
import { operatorInstructionsEventPayload } from '../../operator-instructions.js';
// Codex 세션 기록 스캐너 — `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`.

import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import {
  BoundedHistory,
  boundHistoryPayload,
  cleanTitle,
  CONTEXT_SCAN_INFO_BYTES,
  CONTEXT_SCAN_LIST_BYTES,
  HEAD_BYTES,
  type HistoryEvent,
  isRecord,
  isSyntheticPrompt,
  splitManagerPromptPrefix,
  latestContextTokens,
  latestRecordFields,
  parseJsonObject,
  parseLines,
  readChunk,
  readJsonlRecords,
  recordString,
  SESSION_ID_RE,
  statJsonlFiles,
  TAIL_BYTES,
  textOfBlocks,
  TOOL_TEXT_MAX,
  truncate,
  walkJsonl,
} from '../../agent-session-history.js';
import { normalizeSessionUsage, sumTokens, usageEventPayload, type SessionUsage } from '../../session-usage.js';
import { codexImageData, codexImageView, isInputImage, imageToolId } from './tool-images.js';
import type { CliSessionRecordSettings, CliSessionStoreContext, CliSessionStoreDriver, CliSessionSummary } from '../cli-module.js';
import { watchCodexRollout } from './rollout-watcher.js';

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
function codexUsageFromRecord(rec: Record<string, any>): SessionUsage | null {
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

/**
 * rollout 의 줄 하나가 말해 주는 "지금 컨텍스트 크기" — 파일 끝에서부터 거꾸로 물어 처음 답하는 줄이 세션의 값이다
 * (`latestContextTokens`). `undefined` = 이 줄은 아니다, `null` = 여기서 멈추되 크기는 모른다.
 *
 * 압축 레코드(`compacted`)를 token_count 보다 먼저 만나면 그 앞의 값은 압축 **전** 크기라 모른다고 답한다. 이 레코드는
 * 교체된 기록 전체를 담아 수 MB 라서 JSON 으로 풀지 않고 머리만 본다.
 */
export function codexContextTokensOfLine(line: string): number | null | undefined {
  if (/"type"\s*:\s*"compacted"/.test(line.slice(0, 256))) return null;
  if (!line.includes('token_count') && !line.includes('token_usage_record')) return undefined;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return undefined; // 쓰는 중인 마지막 줄
  }
  return isRecord(rec) ? codexUsageFromRecord(rec)?.context_tokens : undefined;
}

export function codexToolKind(name: string): string {
  if (/shell|exec|command|bash/i.test(name)) return 'execute';
  if (/read|view|cat|list|ls/i.test(name)) return 'read';
  if (/search|grep|find/i.test(name)) return 'search';
  if (/edit|write|patch|apply/i.test(name)) return 'edit';
  if (/fetch|web|http/i.test(name)) return 'fetch';
  return 'other';
}

function codexUserPrompt(recordType: unknown, payload: Record<string, any>) {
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

interface CodexMeta {
  sessionId: string;
  cwd: string;
  title: string;
  createdAt: string | null;
  /** 머리의 `session_meta` 에만 있는 실행 정보 — 꼬리를 읽는 설정 조회가 보탠다. */
  settings: Pick<CliSessionRecordSettings, 'cli_version' | 'git_branch' | 'client'>;
}

export async function codexMeta(path: string, size: number): Promise<CodexMeta | null> {
  const headLen = Math.min(size, HEAD_BYTES);
  const head = parseLines(await readChunk(path, 0, headLen), false, size > headLen);
  let sessionId = '';
  let cwd = '';
  let createdAt: string | null = null;
  let firstPrompt = '';
  let settings: CodexMeta['settings'] = {};
  for (const rec of head) {
    const payload = isRecord(rec.payload) ? rec.payload : {};
    if (rec.type === 'session_meta') {
      // Child rollouts share the sessions directory but are controlled by their
      // parent. Codex v2 refuses to resume them as standalone ACP sessions.
      if (payload.source === 'subagent' || (isRecord(payload.source) && 'subagent' in payload.source)) return null;
      sessionId = typeof payload.id === 'string' ? payload.id : sessionId;
      cwd = typeof payload.cwd === 'string' ? payload.cwd : cwd;
      createdAt = typeof payload.timestamp === 'string' ? payload.timestamp : createdAt;
      settings = {
        cli_version: recordString(payload.cli_version),
        git_branch: isRecord(payload.git) ? recordString(payload.git.branch) : undefined,
        client: recordString(payload.originator),
      };
    } else if (!firstPrompt) {
      firstPrompt = codexUserPrompt(rec.type, payload)?.title ?? '';
    }
  }
  if (!sessionId) {
    const match = basename(path, '.jsonl').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    if (match) sessionId = match[1];
  }
  if (!SESSION_ID_RE.test(sessionId) || !cwd) return null;
  if (!firstPrompt) return null;
  return { sessionId, cwd, title: cleanTitle(firstPrompt), createdAt, settings };
}

/** `turn_context` 는 턴마다 그 턴의 모델·effort·승인 정책을 남긴다 — 마지막 것이 세션이 마지막으로 돈 설정이다. */
function codexSettingsOf(rec: Record<string, any>): Partial<CliSessionRecordSettings> | null {
  const at = recordString(rec.timestamp);
  const payload = isRecord(rec.payload) ? rec.payload : null;
  if (rec.type !== 'turn_context' || !payload) return at ? { last_record_at: at } : null;
  const collaboration = isRecord(payload.collaboration_mode) ? payload.collaboration_mode : {};
  const collaborationSettings = isRecord(collaboration.settings) ? collaboration.settings : {};
  const sandbox = isRecord(payload.sandbox_policy) ? payload.sandbox_policy.type : payload.sandbox_policy;
  return {
    model: recordString(payload.model) ?? recordString(collaborationSettings.model),
    effort: recordString(payload.effort) ?? recordString(collaborationSettings.reasoning_effort),
    mode: recordString(payload.approval_policy),
    sandbox: recordString(sandbox),
    collaboration_mode: recordString(collaboration.mode),
    last_record_at: at,
  };
}

async function findSessionFile(ctx: CliSessionStoreContext, sessionId: string): Promise<string | null> {
  const paths: string[] = [];
  await walkJsonl(join(ctx.home, 'sessions'), 4, paths);
  return paths.find((p) => basename(p, '.jsonl').endsWith(`-${sessionId}`)) ?? null;
}

export const codexSessionStore: CliSessionStoreDriver = {
  findSessionFile,
  watchNativeEvents: (ctx, sessionId, receive, tool) => watchCodexRollout(() => findSessionFile(ctx, sessionId), receive, tool),

  async readLatestUsageLimits(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return [];
    const st = await stat(path);
    const len = Math.min(st.size, 1024 * 1024);
    const records = parseLines(await readChunk(path, st.size - len, len), st.size > len, true);
    const latest = new Map<string, SessionUsageLimits>();
    for (const record of records) {
      const limits = codexUsageLimits(record);
      if (limits) latest.set(limits.limit_id, limits);
    }
    return [...latest.values()].slice(-8);
  },

  /** 파일 꼬리에서 마지막 token_count 를 읽는다(ACP 어댑터가 usage 를 안 줄 때의 메꿈). */
  async readLatestUsage(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return null;
    try {
      const st = await stat(path);
      const len = Math.min(st.size, TAIL_BYTES);
      const records = parseLines(await readChunk(path, st.size - len, len), st.size > len, false);
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const usage = codexUsageFromRecord(records[i] ?? {});
        if (usage) return usage;
      }
      return null;
    } catch {
      return null;
    }
  },

  async listSessions(ctx) {
    const paths: string[] = [];
    await walkJsonl(join(ctx.home, 'sessions'), 4, paths);
    const files = await statJsonlFiles(paths.filter((p) => basename(p).startsWith('rollout-')), stat);
    const out: CliSessionSummary[] = [];
    for (const file of files) {
      if (out.length >= ctx.listLimit) break;
      const meta = await codexMeta(file.path, file.size);
      if (!meta) continue;
      const contextTokens = await latestContextTokens(file, CONTEXT_SCAN_LIST_BYTES, codexContextTokensOfLine);
      out.push({
        cli: 'codex',
        session_id: meta.sessionId,
        cwd: meta.cwd,
        title: meta.title,
        created_at: meta.createdAt,
        updated_at: new Date(file.mtimeMs).toISOString(),
        source: 'cli',
        size_bytes: file.size,
        ...(contextTokens !== undefined ? { context_tokens: contextTokens } : {}),
      });
    }
    return out;
  },

  /** rollout 꼬리에서 가장 최근 API 호출의 입력 크기를 읽는다 — 목록보다 멀리(32MiB) 거슬러 간다. */
  async readContextTokens(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return null;
    try {
      const st = await stat(path);
      return await latestContextTokens({ path, size: st.size, mtimeMs: st.mtimeMs }, CONTEXT_SCAN_INFO_BYTES, codexContextTokensOfLine) ?? null;
    } catch {
      return null;
    }
  },

  async readSessionInfo(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return null;
    const st = await stat(path);
    const meta = await codexMeta(path, st.size);
    if (!meta) return null;
    const recorded = await latestRecordFields<CliSessionRecordSettings>(path, st.size, ['model'], codexSettingsOf);
    const settings: CliSessionRecordSettings = { ...recorded };
    for (const [key, value] of Object.entries(meta.settings) as Array<[keyof CodexMeta['settings'], string | undefined]>) {
      if (value !== undefined) settings[key] = value;
    }
    return {
      summary: {
        cli: 'codex',
        session_id: meta.sessionId,
        cwd: meta.cwd,
        title: meta.title,
        created_at: meta.createdAt,
        updated_at: new Date(st.mtimeMs).toISOString(),
        source: 'cli',
        size_bytes: st.size,
      },
      settings,
    };
  },

  async readHistory(ctx, sessionId) {
    const path = await findSessionFile(ctx, sessionId);
    if (!path) return null;
    const st = await stat(path);
    const events = new BoundedHistory<HistoryEvent>(ctx.historyLimit);
    let firstPrompt = '';
    let cwd = '';
    let createdAt: string | null = null;
    let turnId = '';
    let turnCounter = 0;
    // payload 크기는 담는 시점에 정리한다 — 이유는 claude 스캐너의 같은 자리 주석 참조.
    const push = (type: string, payload: Record<string, unknown>, ts: string | undefined) => {
      const event = { id: '', seq: 0, turn_id: turnId, type, payload: boundHistoryPayload(payload), created_at: ts || createdAt || new Date().toISOString() };
      events.push(event);
      return event;
    };
    // One Codex send can leave three records. Keep the original position of the
    // call, replacing it only when delivery is confirmed. Failed calls stay tools.
    // Release the event once delivered. Only its ID is needed for later echoes.
    const notices = new Map<string, HistoryEvent | null>();
    const deliverNotice = (id: string, text: unknown, ts: string | undefined) => {
      const existing = notices.get(id);
      if (existing === null) return true;
      if (!id || typeof text !== 'string' || !text.trim()) return false;
      const payload = { text, message_id: id, delivery: 'async' };
      if (existing) {
        existing.type = 'text';
        existing.payload = boundHistoryPayload(payload);
      } else {
        push('text', payload, ts);
      }
      notices.set(id, null);
      return true;
    };
    const seenToolImages = new Set<string>();
    const viewCalls = new Set<string>();
    const nestedViews: string[] = [];
    const pushImage = async (value: unknown, from: 'user' | 'agent', ts: string | undefined, toolCallId?: string) => {
      if (!ctx.storeImage) return false;
      const image = codexImageData(value, from);
      if (!image) return false;
      const stored = await ctx.storeImage(sessionId, image.base64, from).catch(() => null);
      if (!stored) return false;
      if (toolCallId) {
        // A generated image can occur in the tool result and the legacy generation-complete event.
        const key = `${toolCallId}:${stored.ref}`;
        if (seenToolImages.has(key)) return true;
        seenToolImages.add(key);
      }
      push('image', {
        image_ref: stored.ref, mime_type: image.mime, size: stored.size, from,
        ...(toolCallId ? { tool_call_id: toolCallId } : {}),
      }, ts);
      return true;
    };
    type Prompt = NonNullable<ReturnType<typeof codexUserPrompt>>;
    let pendingPrompt: { prompt: Prompt; source: string; ts?: string } | null = null;
    const flushPrompt = async (echo?: Prompt) => {
      if (!pendingPrompt) return;
      const { prompt, ts } = pendingPrompt;
      pendingPrompt = null;
      turnId = `turn-${++turnCounter}`;
      notices.clear();
      seenToolImages.clear();
      viewCalls.clear();
      nestedViews.length = 0;
      const text = prompt.text.trim() ? prompt.text : echo?.text ?? '';
      const operatorInstructions = prompt.operatorInstructions ?? echo?.operatorInstructions ?? null;
      if (operatorInstructions) push('system', operatorInstructionsEventPayload(operatorInstructions), ts);
      if (!firstPrompt) firstPrompt = text || prompt.title;
      if (text) push('user_prompt', { text }, ts);
      const images = prompt.images.length ? prompt.images : echo?.images ?? [];
      for (const [index, image] of images.entries()) {
        const restored = await pushImage(image.image_url, 'user', ts);
        // A canonical file_id can have an inline counterpart in the UI echo.
        if (!restored && echo && echo.images.length === prompt.images.length) {
          const fallback = echo.images[index].image_url;
          if (fallback !== image.image_url) await pushImage(fallback, 'user', ts);
        }
      }
    };
    const latestLimits = new Map<string, SessionUsageLimits>();
    let pendingUsage: SessionUsage | null = null;
    let pendingUsageAt: string | undefined;
    const flushUsage = () => {
      if (!pendingUsage) return;
      push('usage', usageEventPayload(pendingUsage), pendingUsageAt);
      pendingUsage = null;
      pendingUsageAt = undefined;
    };
    for await (const rec of readJsonlRecords(path)) {
      const limits = codexUsageLimits(rec);
      if (limits) {
        latestLimits.set(limits.limit_id, limits);
        if (latestLimits.size > 8) latestLimits.delete(latestLimits.keys().next().value!);
      }
      const payload = isRecord(rec.payload) ? rec.payload : {};
      const ts = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
      if (rec.type === 'session_meta') {
        cwd = typeof payload.cwd === 'string' ? payload.cwd : cwd;
        createdAt = typeof payload.timestamp === 'string' ? payload.timestamp : createdAt;
        continue;
      }
      const prompt = rec.type === 'response_item' || (Array.isArray(payload.images) && payload.images.length)
        ? codexUserPrompt(rec.type, payload) : null;
      if (prompt) {
        // Older rollouts also contain a UI echo. Pair it with the model input in either order.
        if (pendingPrompt && pendingPrompt.source !== rec.type) {
          const echo = rec.type === 'event_msg' ? prompt : pendingPrompt.prompt;
          if (rec.type === 'response_item') pendingPrompt = { prompt, source: rec.type, ts };
          await flushPrompt(echo);
        } else {
          await flushPrompt();
          pendingPrompt = { prompt, source: rec.type, ts };
        }
        continue;
      }
      if (rec.type === 'response_item' || ['task_started', 'task_complete', 'turn_aborted', 'image_generation_end'].includes(payload.type)) {
        await flushPrompt();
      }
      if (rec.type === 'response_item') {
        switch (payload.type) {
          case 'message': {
            if (payload.role !== 'assistant') break;
            if (notices.has(payload.id)) {
              deliverNotice(payload.id, textOfBlocks(payload.content), ts);
              break;
            }
            const blocks = Array.isArray(payload.content) ? payload.content : [payload.content];
            let textBlocks: unknown[] = [];
            const flushText = () => {
              const text = textOfBlocks(textBlocks);
              if (text) push('text', { text }, ts);
              textBlocks = [];
            };
            for (const block of blocks) {
              if (isInputImage(block)) {
                flushText();
                await pushImage(block.image_url, 'agent', ts);
              } else textBlocks.push(block);
            }
            flushText();
            break;
          }
          case 'reasoning': {
            const text = textOfBlocks(payload.summary) || textOfBlocks(payload.content);
            if (text) push('reasoning', { text: truncate(text, TOOL_TEXT_MAX) }, ts);
            break;
          }
          case 'function_call':
          case 'custom_tool_call': {
            const name = typeof payload.name === 'string' ? payload.name : 'tool';
            const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
            const notice = name === 'send_message_to_user_async' && !payload.namespace && !!callId;
            if (notice && notices.has(callId)) break;
            if (name === 'view_image' && typeof payload.call_id === 'string') viewCalls.add(payload.call_id);
            let input: unknown = payload.arguments ?? payload.input;
            if (typeof input === 'string') {
              const raw: string = input;
              try { input = JSON.parse(raw); } catch { input = truncate(raw, TOOL_TEXT_MAX); }
            }
            const event = push('tool_call', {
              tool_call_id: callId,
              title: name,
              kind: codexToolKind(name),
              input,
              // codex 는 호출 행에 자기 status 를 남긴다(completed/failed). 결과 행이 없는 호출도
              // 있으므로(중단된 턴 등) 이걸 무시하면 기록이 영원히 "running" 으로 보인다.
              ...(typeof payload.status === 'string' && payload.status ? { status: payload.status } : {}),
            }, ts);
            if (notice) notices.set(callId, event);
            break;
          }
          case 'local_shell_call': {
            const action = isRecord(payload.action) ? payload.action : {};
            const command = Array.isArray(action.command) ? action.command.join(' ') : '';
            push('tool_call', {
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
            const notice = notices.get(toolCallId);
            if (notice === null) break;
            const delivered = rec.metadata?.delivered_assistant_message;
            if (delivered && deliverNotice(toolCallId, delivered, ts)) break;
            if (notice && notice.payload.status !== 'failed' && parseJsonObject(output)?.accepted === true) {
              const input = notice.payload.input;
              if (isRecord(input) && deliverNotice(toolCallId, input.message, ts)) break;
            }
            push('tool_update', {
              tool_call_id: toolCallId,
              status: 'completed',
              output: Array.isArray(output) ? output.filter(block => !isInputImage(block)) : output,
            }, ts);
            if (Array.isArray(output)) {
              const images = output.filter(isInputImage);
              const id = imageToolId(payload, nestedViews, images.length);
              for (const image of images) await pushImage(image.image_url, 'agent', ts, id);
            }
            if (payload.type === 'custom_tool_call_output') nestedViews.length = 0;
            break;
          }
          case 'image_generation_call':
            await pushImage(payload.result, 'agent', ts, payload.id);
            break;
          default:
            break;
        }
        continue;
      }
      if (rec.type === 'event_msg' || rec.type === 'token_usage_record') {
        const item = payload.item;
        if (rec.type === 'event_msg' && payload.type === 'item_completed' && item?.type === 'AgentMessage'
            && item.delivery === 'async' && !item.questions?.length && typeof item.id === 'string') {
          await flushPrompt();
          const parts = Array.isArray(item.content)
            ? item.content.filter((part: any) => part?.type === 'Text' && typeof part.text === 'string') : [];
          deliverNotice(item.id, textOfBlocks(parts), ts);
        }
        // codex 는 API 호출마다 token_count 를 남긴다 — 턴의 마지막 것이 그 턴의 값이라
        // 턴 종료 때 한 번만 낸다(호출마다 내면 전사가 숫자로 뒤덮인다).
        const usage = codexUsageFromRecord(rec);
        if (usage) { pendingUsage = usage; pendingUsageAt = ts; }
        // In code mode the response item is the outer exec. Only ImageView
        // records the nested tool, and it has its own native ID.
        const view = codexImageView(rec);
        if (view && !viewCalls.has(view.toolCallId)) {
          await flushPrompt();
          viewCalls.add(view.toolCallId);
          nestedViews.push(view.toolCallId);
          push('tool_call', {
            tool_call_id: view.toolCallId, title: 'View Image ' + view.path, kind: 'read',
            input: { path: view.path }, status: 'completed', image_source: 'rollout',
          }, ts);
        }
        if (payload.type === 'image_generation_end') {
          await pushImage(payload.result, 'agent', ts, payload.call_id);
        } else if (payload.type === 'task_complete') {
          flushUsage();
          push('turn', { phase: 'finished', stop_reason: 'end_turn' }, ts);
        } else if (payload.type === 'turn_aborted') {
          flushUsage();
          push('turn', { phase: 'finished', stop_reason: 'cancelled' }, ts);
        }
      }
    }
    await flushPrompt();
    flushUsage();
    // Keep the latest quota outside the conversation window, even after history trimming.
    for (const limits of latestLimits.values()) {
      events.push({
        // A snapshot appended for display must not occupy a future conversation event's id.
        id: `${sessionId}:limits:${limits.limit_id}:${limits.observed_at}`, seq: 0, turn_id: '',
        type: 'usage_limits', payload: { ...limits }, created_at: limits.observed_at,
      });
    }
    return {
      events: events.items(),
      total: events.total,
      offset: events.offset,
      title: cleanTitle(firstPrompt),
      cwd,
      createdAt,
      updatedAt: new Date(st.mtimeMs).toISOString(),
      sizeBytes: st.size,
    };
  },
};
