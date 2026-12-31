/**
 * 에이전트가 답에 적은 **로컬 경로 파일**(`![alt](E:/…/shot.png)`, `[보고서](./report.html)`)을
 * 이 장비에서 읽는다.
 *
 * Codex 데스크톱 앱은 응답 마크다운의 이미지 경로를 그 장비의 파일로 읽어 그린다 — 앱이
 * 곧 에이전트가 도는 장비라 가능한 일이다. AWB 화면은 다른 장비에 있으므로, 경로를 들고
 * 매니저에게 바이트를 받아 와야 한다(`local_image` RPC). 바이트는 저장하지 않는다.
 *
 * 읽는 것은 **그 자리에서 미리보기하는 파일뿐**이다 — 이미지(png/jpg/…)와 텍스트 미리보기
 * 파일(html/md). 어느 쪽이든 확장자 화이트리스트를 먼저 통과해야 하고, 이미지는 매직 바이트까지
 * 본다(이름만 `.png` 인 텍스트는 거절). 이 경로는 "에이전트가 보여 주려고 적은 것" 을 위한 것이지
 * 임의 파일 읽기 통로가 아니다.
 * SVG 는 받지 않는다: Blob URL 은 앱 origin 을 물려받으므로, 새 탭에서 연 SVG 의 스크립트가
 * AWB origin 으로 돈다. HTML 은 샌드박스 iframe 으로만 그린다(클라이언트)는 전제로 받는다.
 *
 * 영상(mp4/mov/webm/…)과 3D 모델(step/stl/3mf/glb/obj)은 같은 경로 규칙으로 찾되 **조각 단위로** 읽는다
 * (`local_video` · `local_model` RPC, `readLocalVideoChunk` · `readLocalModelChunk`). 파일 하나가 RPC 응답
 * 하나의 상한을 쉽게 넘기 때문이다.
 */
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, relative, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Only user attachments get the larger budget. Local previews and tool results stay bounded. */
export const PROMPT_IMAGES_TOTAL_BYTES = 100 * 1024 * 1024;
export const STORED_IMAGE_CHUNK_BYTES = 8 * 1024 * 1024;
export const LOCAL_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif']);

/**
 * 이미지처럼 그 자리에서 미리보기하는 텍스트 파일 — 확장자 → 서빙 mime.
 * md 는 클라이언트가 React 로 렌더링하고, html 은 `sandbox=""` iframe 으로만 그린다.
 */
const TEXT_PREVIEW_MIME: Readonly<Record<string, string>> = {
  html: 'text/html',
  htm: 'text/html',
  md: 'text/markdown',
  markdown: 'text/markdown',
};

/**
 * 영상 한 편의 상한 — 서버의 첨부 업로드 상한과 같다. 바이트는 조각으로 오가므로 이 크기를
 * 한 번에 들고 있는 곳은 없다(화면이 조각을 모아 재생한다).
 */
export const LOCAL_VIDEO_MAX_BYTES = 200 * 1024 * 1024;
/**
 * 영상 · 3D 모델 조각 하나의 상한 — 이미지 한 장의 상한과 같게 둔다. base64 로 10.7MiB 라 세션 RPC 응답
 * 상한(서버 16MB) 안에 든다는 것이 이미 이미지로 검증된 크기다.
 */
export const LOCAL_VIDEO_CHUNK_BYTES = LOCAL_IMAGE_MAX_BYTES;

/** 영상으로 읽는 확장자. avi 처럼 브라우저가 재생하지 못하는 컨테이너는 받지 않는다. */
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv']);

/** 3D 모델 하나의 상한. 화면이 파일을 통째로 받아 풀므로 영상보다 낮게 둔다. */
export const LOCAL_MODEL_MAX_BYTES = 100 * 1024 * 1024;

/** 3D 모델로 읽는 확장자 — 화면이 파일 하나만으로 그릴 수 있는 형식이다(gltf 는 다른 파일을 함께 읽어야 한다). */
const MODEL_EXTENSIONS = new Set(['step', 'stp', 'stl', '3mf', 'glb', 'obj']);

export type LocalImageErrorCode = 'invalid_path' | 'not_found' | 'not_image' | 'not_video' | 'not_model' | 'too_large' | 'bad_range';

export class LocalImageError extends Error {
  constructor(readonly code: LocalImageErrorCode, message: string) {
    super(message);
  }
}

/** 매직 바이트로 판정한 mime. 이미지가 아니면 null — 확장자만 믿지 않는다. */
export function sniffImageMime(head: Buffer): string | null {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (head.length >= 2 && head.subarray(0, 2).toString('latin1') === 'BM') return 'image/bmp';
  if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp' && /^avi[fs]$/.test(head.subarray(8, 12).toString('latin1'))) return 'image/avif';
  return null;
}

/**
 * 매직 바이트로 판정한 영상 mime. 영상이 아니면 null.
 *
 * mime 은 컨테이너 **계열**로 낸다 — QuickTime(mov)도 `video/mp4`, Matroska(mkv)도 `video/webm`.
 * 같은 상자 구조라 브라우저가 그 이름으로 받아야 재생한다: Firefox 는 `video/quicktime` 이면
 * H.264 mov 도 거절하고, 둘 다 `video/x-matroska` 는 재생 대상으로 보지 않는다.
 * AVIF/HEIF 는 mp4 와 같은 `ftyp` 상자를 쓰지만 그림이라 영상이 아니다.
 */
export function sniffVideoMime(head: Buffer): string | null {
  if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = head.subarray(8, 12).toString('latin1');
    return /^(avi[fs]|hei[cmsx]|hev[cx]|mif1|msf1)$/.test(brand) ? null : 'video/mp4';
  }
  // ftyp 없이 시작하는 옛 QuickTime — 첫 상자가 곧바로 moov/mdat/wide/free.
  if (head.length >= 8 && /^(moov|mdat|wide|free)$/.test(head.subarray(4, 8).toString('latin1'))) return 'video/mp4';
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm';
  if (head.length >= 4 && head.subarray(0, 4).toString('latin1') === 'OggS') return 'video/ogg';
  return null;
}

/**
 * 내용으로 판정한 3D 모델 mime. 확장자가 말하는 형식이 아니면 null.
 *
 * STEP · OBJ 와 글자로 적은 STL 에는 매직 바이트가 없어 첫머리의 글을 본다. 이진 STL 은 80바이트 머리 뒤에 삼각형
 * 수를 적고 하나에 50바이트를 쓰므로 파일 크기로 확인한다(머리가 `solid` 로 시작하는 이진 파일도 있다).
 */
export function sniffModelMime(head: Buffer, extension: string, size: number): string | null {
  const text = head.includes(0) ? '' : head.toString('utf8').replace(/^\uFEFF/, '');
  switch (extension) {
    case 'step':
    case 'stp':
      return /^\s*ISO-10303-21\s*;/.test(text) ? 'model/step' : null;
    case 'stl': {
      const triangles = head.length >= 84 ? head.readUInt32LE(80) : 0;
      if (triangles > 0 && size >= 84 + triangles * 50) return 'model/stl';
      return /^\s*solid\b[\s\S]*\bfacet\s+normal\b/i.test(text) ? 'model/stl' : null;
    }
    case '3mf':
      return head.length >= 4 && head.readUInt32BE(0) === 0x504b0304 ? 'model/3mf' : null;
    case 'glb':
      return head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'glTF' && head.readUInt32LE(4) === 2 ? 'model/gltf-binary' : null;
    case 'obj':
      return /^[ \t]*(?:v|vn|vt|f|o|g|mtllib|usemtl)[ \t]+\S/m.test(text) ? 'model/obj' : null;
    default:
      return null;
  }
}

/**
 * 마크다운에 적힌 경로를 이 장비의 절대 경로로 바꾼다. 에이전트가 쓰는 모양이 제각각이라
 * (Codex 앱도 이 갈래들에서 버그가 났다 — 드라이브 문자, `/E:/`, 공백, `file://`) 하나씩 받는다.
 * 상대 경로는 세션 cwd 기준이고, cwd 를 모르면 거절한다.
 *
 * `platform` 은 경로 문법을 고르는 seam 이다 — 기본값이 `process.platform` 이라 운영 동작은
 * 호스트 네이티브 그대로이고, 테스트가 어느 OS 에서든 Windows 갈래(`/E:/`, 드라이브 문자)를
 * 단정할 수 있다. 단 `~`(아래 `homedir()`)와 `file://`(`fileURLToPath`)은 이 장비의 모양을
 * 내므로 호스트 네이티브로 남는다 — 그 두 입력을 `platform` 오버라이드와 섞지 말 것.
 */
export function resolveLocalImagePath(raw: string, cwd: string, platform: NodeJS.Platform = process.platform): string {
  const P = platform === 'win32' ? win32 : posix;
  let p = String(raw ?? '').trim();
  if (!p || p.length > 4096 || p.includes('\0')) throw new LocalImageError('invalid_path', 'Invalid file path.');
  if (/^file:/i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {
      throw new LocalImageError('invalid_path', 'Invalid file:// URL.');
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) {
    throw new LocalImageError('invalid_path', 'Only local paths can be read from the Runtime Host.');
  }
  // `/E:/foo` — URL 경로 모양으로 적힌 Windows 드라이브 경로.
  if (platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = homedir() + p.slice(1);
  if (P.isAbsolute(p)) return P.resolve(p);
  if (!cwd) throw new LocalImageError('invalid_path', 'Relative file path but the session working directory is unknown.');
  return P.resolve(cwd, p);
}

function extensionOf(path: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  return m ? m[1].toLowerCase() : '';
}

/**
 * 적힌 경로의 파일을 찾는다. 적힌 그대로 없고 `%xx` 가 섞여 있으면 퍼센트 디코딩한 경로로 한 번 더
 * 찾는다 — 공백을 `%20` 으로 적는 에이전트가 많다.
 */
async function findLocalFile(raw: string, cwd: string): Promise<{ path: string; size: number; mtimeMs: number }> {
  const candidates = [resolveLocalImagePath(raw, cwd)];
  if (/%[0-9A-Fa-f]{2}/.test(raw)) {
    try {
      candidates.push(resolveLocalImagePath(decodeURIComponent(raw), cwd));
    } catch {
      // 디코딩이 안 되는 `%` 는 그냥 글자다.
    }
  }
  for (const candidate of candidates) {
    const st = await stat(candidate).catch(() => null);
    if (st?.isFile()) return { path: candidate, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
  }
  throw new LocalImageError('not_found', `No such file on the Runtime Host: ${candidates[0]}`);
}

/**
 * Only the directory containing this HTML report may supply embedded media.
 * The client decodes URL escapes once. Never run the standalone file loader's
 * percent-decoding fallback on a child path after checking its real location.
 */
export async function readReportMedia(report: string, asset: string, cwd: string, offset = 0, length?: number) {
  const denied = () => new LocalImageError('invalid_path', 'Invalid report media path.');
  if (!/\.html?$/i.test(report) || !asset || asset.length > 4096 ||
      /[:\\?#%\x00-\x1f\x7f]/.test(asset) || asset.split('/').some(part => !part || part.startsWith('.') || /[. ]$/.test(part))) {
    throw denied();
  }
  const ext = extensionOf(asset);
  const video = VIDEO_EXTENSIONS.has(ext);
  if (!video && !IMAGE_EXTENSIONS.has(ext)) throw denied();
  const source = await findLocalFile(report, cwd);
  if (source.size > LOCAL_IMAGE_MAX_BYTES || !/\.html?$/i.test(source.path)) throw denied();
  const root = await realpath(dirname(source.path));
  const file = join(root, asset);
  if (relative(join(root, basename(source.path)), await realpath(source.path)) !== '') throw denied();
  const canonical = await realpath(file).catch(() => null);
  if (!canonical) throw new LocalImageError('not_found', 'Report media not found.');
  if (relative(file, canonical) !== '') throw denied();

  // Check the opened file too, so a concurrent directory swap cannot redirect the read.
  const before = await stat(file);
  if (!before.isFile()) throw denied();
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    const current = await stat(file);
    if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino || st.dev !== current.dev || st.ino !== current.ino ||
        relative(file, await realpath(file)) !== '') throw denied();
    if (!st.size || st.size > (video ? LOCAL_VIDEO_MAX_BYTES : LOCAL_IMAGE_MAX_BYTES)) {
      throw new LocalImageError('too_large', 'Invalid report media size.');
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= st.size || (!video && offset)) {
      throw new LocalImageError('bad_range', 'Invalid media range.');
    }
    const head = Buffer.alloc(16);
    const first = await handle.read(head, 0, 16, 0);
    const mime = (video ? sniffVideoMime : sniffImageMime)(head.subarray(0, first.bytesRead));
    if (!mime) throw new LocalImageError(video ? 'not_video' : 'not_image', 'Invalid report media format.');
    const count = video ? Math.min(length ?? LOCAL_VIDEO_CHUNK_BYTES, LOCAL_VIDEO_CHUNK_BYTES, st.size - offset) : st.size;
    if (!Number.isSafeInteger(count) || count < 1) throw denied();
    const bytes = Buffer.alloc(count);
    const read = await handle.read(bytes, 0, count, offset);
    if (read.bytesRead !== count) throw new LocalImageError('bad_range', 'Report media changed during read.');
    return { base64: bytes.toString('base64'), mime_type: mime, offset, size: st.size, mtime_ms: Math.floor(st.mtimeMs) };
  } finally {
    await handle.close();
  }
}

/** 경로의 미리보기 파일(이미지·html·md)을 읽는다. */
export async function readLocalImage(raw: string, cwd: string): Promise<{ path: string; mimeType: string; bytes: Buffer }> {
  const { path, size } = await findLocalFile(raw, cwd);
  const ext = extensionOf(path);
  const textMime = TEXT_PREVIEW_MIME[ext];
  if (textMime) return readLocalTextFile(path, size, textMime);
  if (!IMAGE_EXTENSIONS.has(ext)) {
    throw new LocalImageError('not_image', `Not a viewable file (${[...IMAGE_EXTENSIONS, ...Object.keys(TEXT_PREVIEW_MIME)].join(', ')} only): ${path}`);
  }
  if (size === 0) throw new LocalImageError('not_image', `Empty file: ${path}`);
  if (size > LOCAL_IMAGE_MAX_BYTES) {
    throw new LocalImageError('too_large', `File is ${Math.round(size / 1024)}KB — over the ${Math.round(LOCAL_IMAGE_MAX_BYTES / 1024)}KB cap.`);
  }
  const handle = await open(path, 'r');
  try {
    const bytes = await handle.readFile();
    if (bytes.length > LOCAL_IMAGE_MAX_BYTES) throw new LocalImageError('too_large', `File grew past the cap while reading: ${path}`);
    const mimeType = sniffImageMime(bytes.subarray(0, 16));
    if (!mimeType) throw new LocalImageError('not_image', `File content is not a recognised image: ${path}`);
    return { path, mimeType, bytes };
  } finally {
    await handle.close();
  }
}

export interface LocalFileChunk {
  path: string;
  mimeType: string;
  /** 파일 전체 크기 — 화면은 이 값과 `mtimeMs` 가 조각마다 같은지 보고 섞인 파일을 막는다. */
  size: number;
  mtimeMs: number;
  offset: number;
  bytes: Buffer;
}

/** 조각 단위로 읽는 파일의 종류. */
interface ChunkedKind {
  extensions: ReadonlySet<string>;
  maxBytes: number;
  errorCode: 'not_video' | 'not_model';
  name: string;
  mimeType(head: Buffer, extension: string, size: number): string | null;
}

const VIDEO_FILES: ChunkedKind = {
  extensions: VIDEO_EXTENSIONS, maxBytes: LOCAL_VIDEO_MAX_BYTES, errorCode: 'not_video', name: 'video',
  mimeType: (head) => sniffVideoMime(head),
};

const MODEL_FILES: ChunkedKind = {
  extensions: MODEL_EXTENSIONS, maxBytes: LOCAL_MODEL_MAX_BYTES, errorCode: 'not_model', name: '3D model',
  mimeType: sniffModelMime,
};

/** 내용을 판정하려고 읽는 앞부분 — 매직 바이트가 없는 3D 형식은 첫머리의 글을 본다. */
const SNIFF_BYTES = 4096;

/**
 * 답에 적힌 파일의 `offset` 부터 최대 `length` 바이트(조각 상한 `LOCAL_VIDEO_CHUNK_BYTES`)를 읽는다.
 *
 * 조각마다 확장자와 내용을 다시 본다 — 이 통로가 "미리보기" 를 넘어 임의 파일의 임의 구간을 읽는 길이 되지
 * 않게. 상한은 파일 전체 크기로 잰다(조각을 모으면 그만큼이 화면에 쌓인다).
 */
async function readLocalFileChunk(kind: ChunkedKind, raw: string, cwd: string, offset: number, length: number): Promise<LocalFileChunk> {
  const { path, size, mtimeMs } = await findLocalFile(raw, cwd);
  const extension = extensionOf(path);
  if (!kind.extensions.has(extension)) {
    throw new LocalImageError(kind.errorCode, `Not a ${kind.name} file (${[...kind.extensions].join(', ')} only): ${path}`);
  }
  if (size === 0) throw new LocalImageError(kind.errorCode, `Empty file: ${path}`);
  if (size > kind.maxBytes) {
    throw new LocalImageError('too_large', `The ${kind.name} is ${Math.round(size / (1024 * 1024))}MB — over the ${Math.round(kind.maxBytes / (1024 * 1024))}MB cap.`);
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size) {
    throw new LocalImageError('bad_range', `Range starts at ${offset}, outside the ${size}-byte file.`);
  }
  const want = Math.min(Number.isSafeInteger(length) && length > 0 ? length : LOCAL_VIDEO_CHUNK_BYTES, LOCAL_VIDEO_CHUNK_BYTES, size - offset);
  const handle = await open(path, 'r');
  try {
    const head = Buffer.alloc(Math.min(SNIFF_BYTES, size));
    const { bytesRead: headRead } = await handle.read(head, 0, head.length, 0);
    const mimeType = kind.mimeType(head.subarray(0, headRead), extension, size);
    if (!mimeType) throw new LocalImageError(kind.errorCode, `File content is not a recognised ${kind.name}: ${path}`);
    const bytes = Buffer.alloc(want);
    const { bytesRead } = await handle.read(bytes, 0, want, offset);
    // 읽는 사이 파일이 줄었으면 읽힌 만큼만 — 크기·mtime 이 달라졌으니 화면이 다음 조각에서 알아챈다.
    return { path, mimeType, size, mtimeMs, offset, bytes: bytes.subarray(0, bytesRead) };
  } finally {
    await handle.close();
  }
}

export function readLocalVideoChunk(raw: string, cwd: string, offset = 0, length = LOCAL_VIDEO_CHUNK_BYTES): Promise<LocalFileChunk> {
  return readLocalFileChunk(VIDEO_FILES, raw, cwd, offset, length);
}

export function readLocalModelChunk(raw: string, cwd: string, offset = 0, length = LOCAL_VIDEO_CHUNK_BYTES): Promise<LocalFileChunk> {
  return readLocalFileChunk(MODEL_FILES, raw, cwd, offset, length);
}

/**
 * html/md 미리보기 파일을 읽는다. 이미지와 같은 상한·같은 에러 코드를 쓴다("똑같이 처리").
 * 바이너리를 확장자만 바꿔 적은 경우(NUL 바이트)는 거절한다 — 텍스트 미리보기 통로로
 * 바이너리가 새어 나가면 화면이 깨지고, 큰 바이너리가 base64 로 부풀어 RPC 를 막는다.
 */
async function readLocalTextFile(path: string, size: number, mimeType: string): Promise<{ path: string; mimeType: string; bytes: Buffer }> {
  if (size === 0) throw new LocalImageError('not_image', `Empty file: ${path}`);
  if (size > LOCAL_IMAGE_MAX_BYTES) {
    throw new LocalImageError('too_large', `File is ${Math.round(size / 1024)}KB — over the ${Math.round(LOCAL_IMAGE_MAX_BYTES / 1024)}KB cap.`);
  }
  const handle = await open(path, 'r');
  try {
    const bytes = await handle.readFile();
    if (bytes.length > LOCAL_IMAGE_MAX_BYTES) throw new LocalImageError('too_large', `File grew past the cap while reading: ${path}`);
    if (bytes.subarray(0, 8192).includes(0)) {
      throw new LocalImageError('not_image', `File content is not text: ${path}`);
    }
    return { path, mimeType, bytes };
  } finally {
    await handle.close();
  }
}
