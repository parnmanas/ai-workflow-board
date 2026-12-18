import { open, stat } from 'node:fs/promises';
import type { CliAsyncQuestion, CliNativeWatcher, CliNativeToolEvent } from '../cli-module.js';
import { codexAsyncQuestion } from './async-questions.js';
import { codexImageData, codexImageView, imageToolId, isInputImage } from './tool-images.js';

/** Incremental reads keep a large rollout cheap and never replay questions from an older turn. */
export async function watchCodexRollout(
  findFile: () => Promise<string | null>,
  receive: (question: CliAsyncQuestion) => void,
  tool?: (event: CliNativeToolEvent) => void,
): Promise<CliNativeWatcher> {
  let path = await findFile();
  let offset = path ? (await stat(path)).size : 0;
  // Tool outputs routinely exceed the question limit. Buffer only one bounded
  // JSONL record, dropping the entire line on overflow, even across polls.
  const maxLine = 16 * 1024 * 1024;
  const parts: Buffer[] = [];
  let length = 0;
  const views = new Set<string>();
  let closed = false;
  let inFlight: Promise<void> | null = null;
  const seen = new Set<string>();
  const dispatch = (line: Buffer) => {
    const questionLine = line.length <= 64 * 1024 && line.includes('"questions"');
    if (!questionLine && !(tool && (line.includes('"ImageView"') || line.includes('"input_image"')
      || (views.size && (line.includes('"task_started"') || line.includes('"custom_tool_call_output"')))))) return;
    let record;
    try { record = JSON.parse(line.toString('utf8')); } catch { return; }
    if (questionLine) {
      const question = codexAsyncQuestion(record);
      if (question && !seen.has(question.id)) {
        seen.add(question.id);
        if (seen.size > 4096) seen.delete(seen.values().next().value!);
        receive(question);
      }
    }
    if (!tool) return;
    const view = codexImageView(record);
    if (view) {
      if (views.size < 256) views.add(view.toolCallId);
      tool(view);
      return;
    }
    const payload = record?.payload;
    if (record?.type === 'event_msg' && payload?.type === 'task_started') views.clear();
    if (record?.type !== 'response_item' ||
        (payload?.type !== 'function_call_output' && payload?.type !== 'custom_tool_call_output')) return;
    const images = Array.isArray(payload.output) ? payload.output.filter(isInputImage) : [];
    const toolCallId = imageToolId(payload, [...views], images.length);
    if (payload.type === 'custom_tool_call_output') views.clear();
    else views.delete(payload.call_id);
    if (!toolCallId) return;
    for (const block of images) {
      const image = codexImageData(block.image_url);
      if (image) tool({ type: 'tool_image', toolCallId, ...image });
    }
  };
  const read = async () => {
    if (closed) return;
    path ||= await findFile();
    if (!path || closed) return;
    const file = await open(path, 'r');
    try {
      const size = (await file.stat()).size;
      if (size < offset) { offset = 0; parts.length = length = 0; views.clear(); }
      while (!closed && offset < size) {
        const buffer = Buffer.alloc(Math.min(256 * 1024, size - offset));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        if (!bytesRead) break;
        offset += bytesRead;
        const chunk = buffer.subarray(0, bytesRead);
        for (let start = 0; start < bytesRead && !closed;) {
          const newline = chunk.indexOf(10, start);
          const part = chunk.subarray(start, newline < 0 ? bytesRead : newline);
          length += part.length;
          if (length <= maxLine) parts.push(part);
          else parts.length = 0;
          if (newline < 0) break;
          const line = parts.length === 1 ? parts[0] : parts.length ? Buffer.concat(parts, length) : null;
          parts.length = length = 0;
          if (line) dispatch(line);
          start = newline + 1;
        }
      }
    } finally { await file.close(); }
  };
  const poll = (): Promise<void> => {
    // A final poll at turn end must also drain writes made during the previous read.
    if (inFlight) return inFlight.then(poll);
    inFlight = read().catch(() => undefined).finally(() => { inFlight = null; });
    return inFlight;
  };
  const timer = setInterval(() => { if (!inFlight) void poll(); }, 500);
  timer.unref();
  return {
    poll,
    close: () => { closed = true; clearInterval(timer); },
    // codex-acp 2.6 also emits these as elicitation/create, without a call ID.
    // Keep the rollout as the single owner: it has the ID and accepts answers
    // after the asking turn ends. Cancel the adapter's parallel answer flow,
    // regardless of which producer arrives first. Blocking/URL forms stay ACP-owned.
    ownsElicitation: (request) => {
      const codex = request._meta?.codex;
      return !closed && request.mode === 'form' && typeof codex === 'object' && codex !== null
        && 'delivery' in codex && codex.delivery === 'async';
    },
  };
}
