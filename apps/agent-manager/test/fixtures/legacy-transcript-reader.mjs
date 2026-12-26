// 2026-12-26 까지 쓰던 기록 풀이(파일을 처음부터 끝까지 읽는다)의 컴파일된 사본 — **비교 기준으로만** 둔다. 새 읽기
// (`src/lib/transcript-pages.ts`)가 같은 이벤트를 내는지 `transcript-pages.test.mjs` 가 견준다. 풀이 규칙을 일부러 바꿀
// 때는 이 사본도 같이 고친다.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';

import {
  boundHistoryPayload, cleanTitle, isRecord, isSyntheticPrompt, parseJsonObject, splitManagerPromptPrefix, textOfBlocks, TOOL_TEXT_MAX, truncate,
} from '../../dist/lib/agent-session-history.js';
import { claudeToolKind, claudeUsageFromMessage } from '../../dist/lib/clis/claude/transcript.js';
import { codexImageData, codexImageView, imageToolId, isInputImage } from '../../dist/lib/clis/codex/tool-images.js';
import { codexToolKind, codexUsageFromRecord, codexUserPrompt } from '../../dist/lib/clis/codex/transcript.js';
import { codexUsageLimits } from '../../dist/lib/clis/codex/usage-limits.js';
import { operatorInstructionsEventPayload } from '../../dist/lib/operator-instructions.js';
import { addSessionUsage, usageEventPayload } from '../../dist/lib/session-usage.js';

async function* readJsonlRecords(path) {
    const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed)
            continue;
        try {
            const parsed = JSON.parse(trimmed);
            if (isRecord(parsed))
                yield parsed;
        }
        catch {
        }
    }
}

class BoundedHistory {
    limit;
    #items = [];
    #start = 0;
    #total = 0;
    constructor(limit) {
        this.limit = limit;
    }
    push(item) {
        this.#total += 1;
        if (this.limit <= 0)
            return;
        this.#items.push(item);
        if (this.#items.length > this.limit) {
            this.#start += 1;
            if (this.#start >= this.limit) {
                this.#items = this.#items.slice(this.#start);
                this.#start = 0;
            }
        }
    }
    items() {
        return this.#start > 0 ? this.#items.slice(this.#start) : this.#items;
    }
    get total() {
        return this.#total;
    }
    get offset() {
        return this.#total - (this.#items.length - this.#start);
    }
}

const COMPACTION_TITLE = 'Compact conversation';
const COMPACT_SUMMARY_PREAMBLE = /^\s*This session is being continued from a previous conversation[^\n]*\n+Summary:[ \t]*\r?\n/;
const COMPACT_SUMMARY_TRAILERS = [
    '\nIf you need specific details from before compaction',
    '\nContinue the conversation from where it left off',
];
function compactSummaryText(raw) {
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
function compactionFacts(meta) {
    if (!isRecord(meta))
        return null;
    const facts = {};
    if (typeof meta.trigger === 'string')
        facts.trigger = meta.trigger === 'auto' ? 'automatic' : meta.trigger;
    for (const key of ['preTokens', 'postTokens', 'durationMs']) {
        if (typeof meta[key] === 'number')
            facts[key] = meta[key];
    }
    return Object.keys(facts).length ? facts : null;
}

async function claudeRead(ctx, sessionId, path) {
    const st = await stat(path);
    const events = new BoundedHistory(ctx.historyLimit);
    let title = '';
    let firstPrompt = '';
    let cwd = '';
    let createdAt = null;
    let turnId = '';
    const push = (type, payload, createdAtRec) => {
        events.push({ id: '', seq: 0, turn_id: turnId, type, payload: boundHistoryPayload(payload), created_at: createdAtRec || createdAt || new Date().toISOString() });
    };
    let turnUsage = null;
    let turnUsageAt;
    const flushUsage = () => {
        if (!turnUsage)
            return;
        push('usage', usageEventPayload(turnUsage), turnUsageAt);
        turnUsage = null;
        turnUsageAt = undefined;
    };
    const pushImage = async (block, toolCallId, ts, from = 'agent') => {
        if (!isRecord(block) || block.type !== 'image' || !ctx.storeImage)
            return;
        const source = isRecord(block.source) ? block.source : null;
        if (!source || source.type !== 'base64' || typeof source.data !== 'string' || !source.data)
            return;
        const stored = await ctx.storeImage(sessionId, source.data, from).catch(() => null);
        if (!stored)
            return;
        push('image', {
            image_ref: stored.ref,
            mime_type: typeof source.media_type === 'string' ? source.media_type : 'application/octet-stream',
            size: stored.size,
            ...(toolCallId ? { tool_call_id: toolCallId } : {}),
        }, ts);
    };
    let lastRole = '';
    let compaction = null;
    for await (const rec of readJsonlRecords(path)) {
        if (!cwd && typeof rec.cwd === 'string')
            cwd = rec.cwd;
        if (!createdAt && typeof rec.timestamp === 'string')
            createdAt = rec.timestamp;
        if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') {
            title = rec.customTitle;
            continue;
        }
        if (rec.type === 'summary' && typeof rec.summary === 'string' && !title) {
            title = rec.summary;
            continue;
        }
        if (rec.isSidechain)
            continue;
        if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
            compaction = { id: typeof rec.uuid === 'string' ? rec.uuid : '', facts: compactionFacts(rec.compactMetadata) };
            continue;
        }
        const message = isRecord(rec.message) ? rec.message : null;
        if (!message)
            continue;
        const ts = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
        const afterAssistant = lastRole === 'assistant';
        lastRole = typeof rec.type === 'string' ? rec.type : '';
        if (rec.type === 'user' && rec.isCompactSummary === true) {
            const id = compaction?.id || (typeof rec.uuid === 'string' ? rec.uuid : '') || `compact-${events.total}`;
            const summary = compactSummaryText(textOfBlocks(message.content));
            push('tool_call', { tool_call_id: id, title: COMPACTION_TITLE, kind: 'think', ...(compaction?.facts ? { input: compaction.facts } : {}) }, ts);
            push('tool_update', { tool_call_id: id, status: 'completed', ...(summary ? { output: summary } : {}) }, ts);
            compaction = null;
            continue;
        }
        if (rec.type === 'user') {
            const meta = rec.isMeta === true;
            if (meta && afterAssistant) {
                flushUsage();
                turnId = typeof rec.uuid === 'string' ? rec.uuid : `${events.total}`;
            }
            const pushOperatorInstructions = (block) => {
                if (!block || meta)
                    return;
                flushUsage();
                turnId = typeof rec.uuid === 'string' ? rec.uuid : `${events.total}`;
                push('system', operatorInstructionsEventPayload(block), ts);
            };
            const whole = typeof message.content === 'string' ? splitManagerPromptPrefix(message.content) : null;
            const content = whole ? whole.text : message.content;
            if (typeof content === 'string') {
                pushOperatorInstructions(whole?.operatorInstructions ?? null);
                if (meta || isSyntheticPrompt(content))
                    continue;
                flushUsage();
                turnId = typeof rec.uuid === 'string' ? rec.uuid : `${events.total}`;
                if (!firstPrompt)
                    firstPrompt = content;
                push('user_prompt', { text: content }, ts);
                continue;
            }
            if (!Array.isArray(content))
                continue;
            for (const block of content) {
                if (!isRecord(block))
                    continue;
                if (block.type === 'text' && typeof block.text === 'string') {
                    const { text, operatorInstructions } = splitManagerPromptPrefix(block.text);
                    pushOperatorInstructions(operatorInstructions);
                    if (meta || isSyntheticPrompt(text))
                        continue;
                    flushUsage();
                    turnId = typeof rec.uuid === 'string' ? rec.uuid : `${events.total}`;
                    if (!firstPrompt)
                        firstPrompt = text;
                    push('user_prompt', { text }, ts);
                }
                else if (block.type === 'image') {
                    await pushImage(block, '', ts, 'user');
                }
                else if (block.type === 'tool_result') {
                    const toolCallId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
                    push('tool_update', {
                        tool_call_id: toolCallId,
                        status: block.is_error ? 'failed' : 'completed',
                        output: truncate(textOfBlocks(block.content), TOOL_TEXT_MAX),
                    }, ts);
                    if (Array.isArray(block.content)) {
                        for (const inner of block.content)
                            await pushImage(inner, toolCallId, ts);
                    }
                }
            }
            continue;
        }
        if (rec.type === 'assistant') {
            const usage = claudeUsageFromMessage(message);
            if (usage) {
                turnUsage = addSessionUsage(turnUsage, usage);
                turnUsageAt = ts || turnUsageAt;
            }
            const content = Array.isArray(message.content) ? message.content : [];
            for (const block of content) {
                if (!isRecord(block))
                    continue;
                if (block.type === 'text' && typeof block.text === 'string' && block.text) {
                    push('text', { text: block.text }, ts);
                }
                else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
                    push('reasoning', { text: truncate(block.thinking, TOOL_TEXT_MAX) }, ts);
                }
                else if (block.type === 'tool_use') {
                    const name = typeof block.name === 'string' ? block.name : 'tool';
                    push('tool_call', {
                        tool_call_id: typeof block.id === 'string' ? block.id : '',
                        title: name,
                        kind: claudeToolKind(name),
                        input: block.input,
                    }, ts);
                }
            }
        }
    }
    flushUsage();
    return {
        events: events.items(),
        total: events.total,
        offset: events.offset,
        title: cleanTitle(title || firstPrompt),
        cwd,
        createdAt,
        updatedAt: new Date(st.mtimeMs).toISOString(),
        sizeBytes: st.size,
    };
}

async function codexRead(ctx, sessionId, path) {
    const st = await stat(path);
    const events = new BoundedHistory(ctx.historyLimit);
    let firstPrompt = '';
    let cwd = '';
    let createdAt = null;
    let turnId = '';
    let turnCounter = 0;
    const push = (type, payload, ts) => {
        const event = { id: '', seq: 0, turn_id: turnId, type, payload: boundHistoryPayload(payload), created_at: ts || createdAt || new Date().toISOString() };
        events.push(event);
        return event;
    };
    const notices = new Map();
    const deliverNotice = (id, text, ts) => {
        const existing = notices.get(id);
        if (existing === null)
            return true;
        if (!id || typeof text !== 'string' || !text.trim())
            return false;
        const payload = { text, message_id: id, delivery: 'async' };
        if (existing) {
            existing.type = 'text';
            existing.payload = boundHistoryPayload(payload);
        }
        else {
            push('text', payload, ts);
        }
        notices.set(id, null);
        return true;
    };
    const seenToolImages = new Set();
    const viewCalls = new Set();
    const nestedViews = [];
    const pushImage = async (value, from, ts, toolCallId) => {
        if (!ctx.storeImage)
            return false;
        const image = codexImageData(value, from);
        if (!image)
            return false;
        const stored = await ctx.storeImage(sessionId, image.base64, from).catch(() => null);
        if (!stored)
            return false;
        if (toolCallId) {
            const key = `${toolCallId}:${stored.ref}`;
            if (seenToolImages.has(key))
                return true;
            seenToolImages.add(key);
        }
        push('image', {
            image_ref: stored.ref, mime_type: image.mime, size: stored.size, from,
            ...(toolCallId ? { tool_call_id: toolCallId } : {}),
        }, ts);
        return true;
    };
    let pendingPrompt = null;
    const flushPrompt = async (echo) => {
        if (!pendingPrompt)
            return;
        const { prompt, ts } = pendingPrompt;
        pendingPrompt = null;
        turnId = `turn-${++turnCounter}`;
        notices.clear();
        seenToolImages.clear();
        viewCalls.clear();
        nestedViews.length = 0;
        const text = prompt.text.trim() ? prompt.text : echo?.text ?? '';
        const operatorInstructions = prompt.operatorInstructions ?? echo?.operatorInstructions ?? null;
        if (operatorInstructions)
            push('system', operatorInstructionsEventPayload(operatorInstructions), ts);
        if (!firstPrompt)
            firstPrompt = text || prompt.title;
        if (text)
            push('user_prompt', { text }, ts);
        const images = prompt.images.length ? prompt.images : echo?.images ?? [];
        for (const [index, image] of images.entries()) {
            const restored = await pushImage(image.image_url, 'user', ts);
            if (!restored && echo && echo.images.length === prompt.images.length) {
                const fallback = echo.images[index].image_url;
                if (fallback !== image.image_url)
                    await pushImage(fallback, 'user', ts);
            }
        }
    };
    const latestLimits = new Map();
    let pendingUsage = null;
    let pendingUsageAt;
    const flushUsage = () => {
        if (!pendingUsage)
            return;
        push('usage', usageEventPayload(pendingUsage), pendingUsageAt);
        pendingUsage = null;
        pendingUsageAt = undefined;
    };
    for await (const rec of readJsonlRecords(path)) {
        const limits = codexUsageLimits(rec);
        if (limits) {
            latestLimits.set(limits.limit_id, limits);
            if (latestLimits.size > 8)
                latestLimits.delete(latestLimits.keys().next().value);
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
            if (pendingPrompt && pendingPrompt.source !== rec.type) {
                const echo = rec.type === 'event_msg' ? prompt : pendingPrompt.prompt;
                if (rec.type === 'response_item')
                    pendingPrompt = { prompt, source: rec.type, ts };
                await flushPrompt(echo);
            }
            else {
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
                    if (payload.role !== 'assistant')
                        break;
                    if (notices.has(payload.id)) {
                        deliverNotice(payload.id, textOfBlocks(payload.content), ts);
                        break;
                    }
                    const blocks = Array.isArray(payload.content) ? payload.content : [payload.content];
                    let textBlocks = [];
                    const flushText = () => {
                        const text = textOfBlocks(textBlocks);
                        if (text)
                            push('text', { text }, ts);
                        textBlocks = [];
                    };
                    for (const block of blocks) {
                        if (isInputImage(block)) {
                            flushText();
                            await pushImage(block.image_url, 'agent', ts);
                        }
                        else
                            textBlocks.push(block);
                    }
                    flushText();
                    break;
                }
                case 'reasoning': {
                    const text = textOfBlocks(payload.summary) || textOfBlocks(payload.content);
                    if (text)
                        push('reasoning', { text: truncate(text, TOOL_TEXT_MAX) }, ts);
                    break;
                }
                case 'function_call':
                case 'custom_tool_call': {
                    const name = typeof payload.name === 'string' ? payload.name : 'tool';
                    const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
                    const notice = name === 'send_message_to_user_async' && !payload.namespace && !!callId;
                    if (notice && notices.has(callId))
                        break;
                    if (name === 'view_image' && typeof payload.call_id === 'string')
                        viewCalls.add(payload.call_id);
                    let input = payload.arguments ?? payload.input;
                    if (typeof input === 'string') {
                        const raw = input;
                        try {
                            input = JSON.parse(raw);
                        }
                        catch {
                            input = truncate(raw, TOOL_TEXT_MAX);
                        }
                    }
                    const event = push('tool_call', {
                        tool_call_id: callId,
                        title: name,
                        kind: codexToolKind(name),
                        input,
                        ...(typeof payload.status === 'string' && payload.status ? { status: payload.status } : {}),
                    }, ts);
                    if (notice)
                        notices.set(callId, event);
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
                    if (notice === null)
                        break;
                    const delivered = rec.metadata?.delivered_assistant_message;
                    if (delivered && deliverNotice(toolCallId, delivered, ts))
                        break;
                    if (notice && notice.payload.status !== 'failed' && parseJsonObject(output)?.accepted === true) {
                        const input = notice.payload.input;
                        if (isRecord(input) && deliverNotice(toolCallId, input.message, ts))
                            break;
                    }
                    push('tool_update', {
                        tool_call_id: toolCallId,
                        status: 'completed',
                        output: Array.isArray(output) ? output.filter(block => !isInputImage(block)) : output,
                    }, ts);
                    if (Array.isArray(output)) {
                        const images = output.filter(isInputImage);
                        const id = imageToolId(payload, nestedViews, images.length);
                        for (const image of images)
                            await pushImage(image.image_url, 'agent', ts, id);
                    }
                    if (payload.type === 'custom_tool_call_output')
                        nestedViews.length = 0;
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
                    ? item.content.filter((part) => part?.type === 'Text' && typeof part.text === 'string') : [];
                deliverNotice(item.id, textOfBlocks(parts), ts);
            }
            const usage = codexUsageFromRecord(rec);
            if (usage) {
                pendingUsage = usage;
                pendingUsageAt = ts;
            }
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
            }
            else if (payload.type === 'task_complete') {
                flushUsage();
                push('turn', { phase: 'finished', stop_reason: 'end_turn' }, ts);
            }
            else if (payload.type === 'turn_aborted') {
                flushUsage();
                push('turn', { phase: 'finished', stop_reason: 'cancelled' }, ts);
            }
        }
    }
    await flushPrompt();
    flushUsage();
    for (const limits of latestLimits.values()) {
        events.push({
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
}

/** 옛 매니저가 낸 이벤트 전부 — id 와 seq 는 앞에서부터 센 번호다. */
export async function legacyHistory(cli, path, sessionId, storeImage) {
  const read = await (cli === 'claude' ? claudeRead : codexRead)({ historyLimit: Infinity, storeImage }, sessionId, path);
  return { ...read, events: read.events.map((e, i) => ({ ...e, seq: i + 1, id: e.id || `${sessionId}:${i + 1}` })) };
}
