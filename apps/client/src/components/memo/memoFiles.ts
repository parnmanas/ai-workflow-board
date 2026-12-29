import type { ApiError } from '../../api';
import { toJpeg } from '../camera/jpeg';
import { effectiveMime, readFileAsBase64 } from '../chat/utils/attachments';
import { memoApi, type MemoFile, type MemoFileInfo } from './memoApi';
import { drawPage, openPdf } from './pdf';

export const MEMO_FILE_MAX_BYTES = 200 * 1024 * 1024;
const THUMB_EDGE = 640;
const THUMB_MAX_BYTES = 150 * 1024;
const LOOK_LIMIT_MS = 20_000;
/** Parts on their way at the same time. */
const LANES = 3;
/** A part is sent again after these waits, which together outlast a server restart. */
const RETRY_WAITS = [1, 2, 4, 8, 16, 32].map(seconds => seconds * 1000);

export type FileKind = 'image' | 'video' | 'audio' | 'pdf' | 'other';

export function fileKind(file: { mime: string; name: string }): FileKind {
  const mime = effectiveMime(file.mime, file.name).toLowerCase();
  if (mime === 'application/pdf' || /\.pdf$/i.test(file.name)) return 'pdf';
  return (['image', 'video', 'audio'] as const).find(kind => mime.startsWith(kind + '/')) ?? 'other';
}

const happens = (media: HTMLMediaElement, event: string) => new Promise<void>((resolve, reject) => {
  media.addEventListener(event, () => resolve(), { once: true });
  media.addEventListener('error', () => reject(new Error('media_unreadable')), { once: true });
});

async function look(kind: FileKind, src: string): Promise<{ info: MemoFileInfo; picture?: [CanvasImageSource, number, number]; end?: () => void }> {
  if (kind === 'image') {
    const image = new Image();
    image.src = src;
    await image.decode();
    const { naturalWidth: width, naturalHeight: height } = image;
    return { info: { width, height }, picture: [image, width, height] };
  }
  if (kind === 'pdf') {
    const task = await openPdf(src);
    const pdf = await task.promise;
    const canvas = document.createElement('canvas');
    await drawPage(await pdf.getPage(1), canvas, THUMB_EDGE, 1).promise;
    return { info: { pages: pdf.numPages, width: canvas.width, height: canvas.height }, picture: [canvas, canvas.width, canvas.height], end: () => void task.destroy() };
  }
  const media = document.createElement(kind === 'video' ? 'video' : 'audio');
  media.muted = true;
  media.preload = kind === 'video' ? 'auto' : 'metadata';
  media.src = src;
  const end = () => { media.removeAttribute('src'); media.load(); };
  await happens(media, kind === 'video' ? 'loadeddata' : 'loadedmetadata');
  const duration = Number.isFinite(media.duration) ? Math.max(1, Math.round(media.duration)) : undefined;
  if (!(media instanceof HTMLVideoElement)) return { info: { duration }, end };
  // The very first frame is often black.
  media.currentTime = Math.min(1, (media.duration || 0) / 2 || 0);
  await happens(media, 'seeked');
  const { videoWidth: width, videoHeight: height } = media;
  return { info: { width, height, duration }, picture: [media, width, height], end };
}

/** Size, length and a small picture of a file, as far as this browser can open it. `thumb` is a base64 JPEG, empty without a picture. */
export async function lookAt(kind: FileKind, src: string): Promise<{ info: MemoFileInfo; thumb: string }> {
  if (kind === 'other') return { info: {}, thumb: '' };
  const seen = look(kind, src);
  try {
    const { info, picture } = await Promise.race([seen, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), LOOK_LIMIT_MS))]);
    const jpeg = picture && await toJpeg(...picture, THUMB_MAX_BYTES, THUMB_EDGE).catch(() => null);
    return { info, thumb: jpeg ? await readFileAsBase64(jpeg) : '' };
  } catch {
    return { info: {}, thumb: '' }; // The file is kept as it is; the browser cannot show it.
  } finally {
    void seen.then(({ end }) => end?.(), () => { /* It never opened. */ });
  }
}

async function again<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (const wait of RETRY_WAITS) {
    try { return await work(); } catch (error) {
      const { status } = error as ApiError;
      if (signal.aborted || (status && status < 500 && status !== 408 && status !== 429)) throw error;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
  return work();
}

/** Sends a file in parts, so a video passes proxies that refuse large requests, and a lost connection repeats one part only. */
export async function uploadMemoFile(memo: string, file: File, onProgress: (sent: number) => void, signal: AbortSignal): Promise<MemoFile> {
  const mime = effectiveMime(file.type, file.name) || 'application/octet-stream';
  const src = URL.createObjectURL(file);
  const { info, thumb } = await lookAt(fileKind({ mime, name: file.name }), src).finally(() => URL.revokeObjectURL(src));
  const saved = await again(() => memoApi.beginFile(memo, { name: file.name, mime, size: file.size, ...info }), signal);
  let next = 0, sent = 0;
  const lane = async () => {
    while (next * saved.chunk_size < file.size) {
      const part = next++;
      const bytes = file.slice(part * saved.chunk_size, (part + 1) * saved.chunk_size);
      await again(() => memoApi.putPart(saved.id, part, bytes, signal), signal);
      onProgress((sent += bytes.size) / file.size);
    }
  };
  await Promise.all(Array.from({ length: LANES }, lane));
  if (thumb) await memoApi.setThumb(saved.id, thumb).catch(() => { /* The card draws it from the file. */ });
  return { ...saved, ready: true, has_thumb: !!thumb };
}

/** Files an agent added have no small picture yet: the first screen that shows them makes it, one after the other. */
const pictures = new Map<string, Promise<boolean>>();
let making: Promise<unknown> = Promise.resolve();
export function makeThumb(file: MemoFile): Promise<boolean> {
  let made = pictures.get(file.id);
  if (!made) {
    made = making.then(async () => {
      const { thumb } = await lookAt(fileKind(file), memoApi.fileUrl(file.id));
      if (thumb) await memoApi.setThumb(file.id, thumb);
      return !!thumb;
    }).catch(() => false);
    making = made;
    pictures.set(file.id, made);
  }
  return made;
}

export function download(file: Pick<MemoFile, 'id' | 'name'>): void {
  const link = Object.assign(document.createElement('a'), { href: memoApi.downloadUrl(file.id), download: file.name });
  // In the page, so that the Android app sees the click (mediaActions.ts).
  document.body.append(link);
  link.click();
  link.remove();
}

/** 75 → "1:15". */
export function clock(seconds: number): string {
  const [hours, minutes, rest] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return `${hours ? `${hours}:${String(minutes).padStart(2, '0')}` : minutes}:${String(rest).padStart(2, '0')}`;
}
