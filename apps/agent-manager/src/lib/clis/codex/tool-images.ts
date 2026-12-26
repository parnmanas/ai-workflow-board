import { isRecord } from '../../agent-session-history.js';
import { LOCAL_IMAGE_MAX_BYTES, PROMPT_IMAGES_TOTAL_BYTES, sniffImageMime } from '../../session-local-image.js';
import type { CliNativeToolEvent } from '../cli-module.js';

export function isInputImage(block: unknown): block is { type: 'input_image'; image_url?: string } {
  return isRecord(block) && block.type === 'input_image';
}

/**
 * Messages and tool results use data URLs. Native image-generation results use bare base64.
 * `check: false` skips the byte-by-byte scan: enough to know that an image will be shown, not to store it.
 */
export function codexImageData(value: unknown, from: 'user' | 'agent' = 'agent', check = true): { base64: string; mime: string } | null {
  if (typeof value !== 'string') return null;
  const limit = from === 'user' ? PROMPT_IMAGES_TOTAL_BYTES : LOCAL_IMAGE_MAX_BYTES;
  const header = /^data:(image\/[\w.+-]+);base64,/i.exec(value);
  const base64 = header ? value.slice(header[0].length) : value;
  if (!base64 || base64.length > 4 * Math.ceil(limit / 3)) return null;
  const mime = sniffImageMime(Buffer.from(base64.slice(0, 24), 'base64'));
  if (!mime || (header && header[1].toLowerCase().replace(/^image\/jpg$/, 'image/jpeg') !== mime)) return null;
  const remainder = base64.length % 4;
  if (remainder === 1 || (base64.endsWith('=') && remainder !== 0)) return null;
  if (Buffer.byteLength(base64, 'base64') > limit || (check && !/^[A-Za-z0-9+/]+={0,2}$/.test(base64))) return null;
  return { base64, mime };
}

/** Codex reports what it viewed. The path is display metadata only. */
export function codexImageView(record: any): Extract<CliNativeToolEvent, { type: 'image_view' }> | null {
  const item = record?.payload?.item;
  if (record?.type !== 'event_msg' || record.payload?.type !== 'item_completed' || item?.type !== 'ImageView'
    || typeof item.id !== 'string' || !item.id || item.id.length > 256
    || typeof item.path !== 'string' || !item.path || item.path.length > 4096) return null;
  return { type: 'image_view', toolCallId: item.id, path: item.path };
}

/** An exec can display more or fewer images than it reads. Keep ambiguous results on the outer call. */
export function imageToolId(payload: Record<string, unknown>, views: string[], count: number): string {
  if (payload.type === 'custom_tool_call_output' && views.length === 1 && count === 1) return views[0];
  return typeof payload.call_id === 'string' ? payload.call_id : '';
}
