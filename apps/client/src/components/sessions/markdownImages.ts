import { markdownCodeRanges, markdownMathRanges } from '../../utils/markdownMath';
import { modelFormatOf } from '../model3d/modelFormat';

/**
 * 에이전트 답 속의 미리보기 참조(`![alt](target)` 이미지, `[보고서](./report.html)` 같은
 * html/md 파일 링크, `![데모](./out/demo.mp4)` 같은 영상, `![연필꽂이](.awb/3d/pen-tray.step)` 같은
 * 3D 모델)를 떼어 낸다.
 *
 * Codex 데스크톱 앱은 에이전트가 `![변경된 UI](E:/…/forge.png)` 처럼 **로컬 경로**를 적으면 그
 * 파일을 그려 준다 — 앱이 곧 에이전트 장비라서 가능한 일이다. AWB 화면은 다른 장비에 있으므로
 * 경로는 Runtime Host 매니저에게 바이트를 받아 그린다(`local_image` RPC). 이 모듈은 그 앞단,
 * "답의 어디가 미리보기인가" 만 판정한다(표현·로딩은 SessionTranscript).
 *
 * CLI 분기 없음 — codex·claude·opencode 모두 assistant 텍스트는 이 갈래를 그대로 탄다. 그래서
 * html/md 확장은 특정 CLI 손질 없이 전 CLI 에 적용된다. Claude 가 tool 결과로 이미지를 낼 때는
 * 기록 스캐너의 `storeImage` 통로(매니저)를 타고, 답 텍스트에 경로를 적을 때는 여기를 탄다.
 *
 * 공통 마크다운 렌더러(`renderMarkdown`)는 이미지 문법을 모른다 — 채팅방까지 바꾸지 않으려고
 * 세션 전사에서만 먼저 쪼갠다.
 */

export interface ImageTarget {
  source: 'local' | 'remote';
  target: string;
}

export type MarkdownImageSegment =
  | { kind: 'text'; text: string }
  /** source: `local` 은 Runtime Host 의 파일 경로, `remote` 는 http(s) URL. */
  | ({ kind: 'image'; alt: string; original?: ImageTarget } & ImageTarget)
  /**
   * 로컬 html/md 미리보기. `![결과](./report.html)` 와 `[결과](./report.html)` 둘 다 받는다 —
   * 에이전트는 파일 링크에 `!` 를 붙일 때도 있고 안 붙일 때도 있다. 원격 http(s) 는 여기서
   * 떼지 않는다(브라우저 직접 fetch 의 CORS·프레이밍 문제가 있어 세션 전사 범위를 넘는다).
   */
  | { kind: 'file'; alt: string; target: string; source: 'local'; fileKind: 'html' | 'markdown' }
  /**
   * 영상(`![데모](./out/demo.mp4)`) — 누르면 재생하는 카드. 로컬 경로는 `!` 유무와 무관하게 뗀다
   * (브라우저가 열 수 없는 링크라서). 원격 http(s) 영상은 이미지 문법일 때만 떼고, 링크
   * (`[#1 · 0:35](https://…/a.mp4)`, 맨 URL)는 글에 남겨 전사가 재생 링크로 바꾼다(`isRemoteVideoUrl`) —
   * 목록 속 링크를 카드로 바꾸면 목록이 끊긴다.
   */
  | { kind: 'video'; alt: string; target: string; source: 'local' | 'remote' }
  /** 장비에 있는 3D 모델(STEP·STL·3MF·GLB·OBJ) — 영상처럼 `!` 유무와 무관하게 뗀다. */
  | { kind: 'model'; alt: string; target: string; source: 'local' };

/**
 * `![alt](` 뒤의 대상을 읽는다. 끝 위치(닫는 `)` 다음)와 대상을 돌려주고, 못 읽으면 null.
 *
 * CommonMark 는 공백 든 경로를 `<…>` 로 감싸라고 하지만 에이전트는 Windows 경로를 공백째 그냥
 * 적는다(Codex 앱도 이 경우를 못 그리는 버그가 있었다). 그래서 `<…>` 가 아니면 괄호 균형을 맞춰
 * 닫는 `)` 까지를 통째로 대상으로 보고, 끝의 `"title"` 만 떼어 낸다. 줄은 넘지 않는다.
 */
function readTarget(text: string, start: number): { end: number; target: string } | null {
  if (text[start] === '<') {
    const close = text.indexOf('>', start + 1);
    if (close < 0) return null;
    const target = text.slice(start + 1, close);
    if (target.includes('\n')) return null;
    let i = close + 1;
    const rest = /^\s*(?:"[^"\n]*"\s*)?\)/.exec(text.slice(i));
    if (!rest) return null;
    i += rest[0].length;
    return { end: i, target };
  }
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') return null;
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) {
        const raw = text.slice(start, i).replace(/\s+"[^"]*"\s*$/, '').trim();
        return raw ? { end: i + 1, target: raw } : null;
      }
      depth--;
    }
  }
  return null;
}

function classify(target: string): 'local' | 'remote' | null {
  if (/^https?:\/\//i.test(target)) return 'remote';
  // 다른 스킴(data:, javascript:, …)은 그림으로 다루지 않는다. Windows 드라이브(`E:`)와 file: 은 로컬.
  if (/^[a-z][a-z0-9+.-]+:/i.test(target) && !/^[a-z]:[\\/]/i.test(target) && !/^file:/i.test(target)) return null;
  return 'local';
}

const HTML_EXTS = new Set(['html', 'htm']);
const MD_EXTS = new Set(['md', 'markdown']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif']);
/** 영상으로 재생하는 확장자 — 매니저(`session-local-image.ts`)가 받는 집합과 같다. */
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv']);

/** 쿼리·프래그먼트가 붙어도 확장자로 판정한다. */
function extensionOf(target: string): string {
  const m = /\.([A-Za-z0-9]+)(?:[?#].*)?$/.exec(target.trim());
  return m ? m[1].toLowerCase() : '';
}

function remoteExtension(href: string): string {
  if (!/^https?:\/\//i.test(href)) return '';
  try {
    return extensionOf(new URL(href).pathname);
  } catch {
    return '';
  }
}

/** A linked image file that the gallery can open. Local paths go through the host. */
function linkedImage(target: string): ImageTarget | null {
  const source = classify(target);
  if (!source || /^[/\\]{2}/.test(target)) return null;
  if (source === 'local') {
    if (/^file:/i.test(target)) {
      try {
        if (new URL(target).hostname) return null;
      } catch {
        return null;
      }
    }
    const path = target.split(/[?#]/, 1)[0];
    return IMAGE_EXTS.has(extensionOf(path)) ? { source, target: path } : null;
  }
  return IMAGE_EXTS.has(remoteExtension(target)) ? { source, target } : null;
}

/** 로컬 경로의 미리보기 파일 종류. */
function fileKindOf(target: string): 'html' | 'markdown' | null {
  const ext = extensionOf(target);
  if (HTML_EXTS.has(ext)) return 'html';
  if (MD_EXTS.has(ext)) return 'markdown';
  return null;
}

/**
 * 영상 파일을 가리키는 http(s) URL 인가 — 경로 끝의 확장자로만 본다(`?file=a.mp4` 같은 쿼리는 아니다).
 * 전사가 답 속 링크를 재생 링크로 바꿀지 정할 때 쓴다.
 */
export function isRemoteVideoUrl(href: string): boolean {
  return VIDEO_EXTS.has(remoteExtension(href));
}

/** 코드 예시와 수식 안의 이미지 문법은 미리보기로 읽지 않는다. */
export function splitMarkdownImages(text: string): MarkdownImageSegment[] {
  if (!text || !text.includes('[')) return text ? [{ kind: 'text', text }] : [];
  const code = [...markdownCodeRanges(text), ...markdownMathRanges(text).map(({ start, end }) => [start, end])];
  const inCode = (at: number) => code.some(([s, e]) => at >= s && at < e);
  const out: MarkdownImageSegment[] = [];
  let cursor = 0;
  // Match the opening of [![alt](preview)](original) before an ordinary link can consume it.
  const opener = /(\[!|!?)\[([^\]\n]*)\]\(/g;
  let m: RegExpExecArray | null;
  while ((m = opener.exec(text)) !== null) {
    if (inCode(m.index)) continue;
    const alt = m[2].trim();
    const read = readTarget(text, m.index + m[0].length);
    if (!read) continue;
    const source = classify(read.target);
    if (!source) continue;
    const fileKind = source === 'local' ? fileKindOf(read.target) : null;
    const video = !fileKind && (source === 'local' ? VIDEO_EXTS.has(extensionOf(read.target)) : isRemoteVideoUrl(read.target));
    const model = source === 'local' && modelFormatOf(read.target) !== null;
    let end = read.end;
    let target = read.target;
    let original: ImageTarget | null = null;
    if (m[1] === '[!') {
      if (fileKind || video || model || !text.startsWith('](', end)) continue;
      const link = readTarget(text, end + 2);
      if (!link) continue;
      original = linkedImage(link.target);
      if (!original) continue;
      if (source === 'local') {
        const preview = linkedImage(target);
        if (!preview) continue;
        target = preview.target;
      }
      end = link.end;
    } else if (!m[1] && !fileKind && !model && !(video && source === 'local')) {
      const image = source === 'local' && linkedImage(target);
      if (!image) continue;
      target = image.target;
    }
    // A bold report link becomes a block of its own. Leaving either marker
    // behind would render literal asterisks above and below the preview.
    const bold = fileKind === 'html' && m.index >= cursor + 2 &&
      text.slice(m.index - 2, m.index) === '**' && text.startsWith('**', end);
    const start = bold ? m.index - 2 : m.index;
    if (bold) end += 2;
    if (start > cursor) out.push({ kind: 'text', text: text.slice(cursor, start) });
    if (fileKind) {
      out.push({ kind: 'file', alt, target: read.target, source: 'local', fileKind });
    } else if (video) {
      out.push({ kind: 'video', alt, target: read.target, source });
    } else if (model) {
      out.push({ kind: 'model', alt, target: read.target, source: 'local' });
    } else {
      out.push(original ? { kind: 'image', alt, target, source, original } : { kind: 'image', alt, target, source });
    }
    cursor = end;
    opener.lastIndex = end;
  }
  if (cursor < text.length) out.push({ kind: 'text', text: text.slice(cursor) });
  // 그림은 블록으로 그리므로, 그림에 맞닿은 줄바꿈 하나씩은 빈 줄로 남지 않게 걷어 낸다.
  return out
    .map((seg, i) => {
      if (seg.kind !== 'text') return seg;
      let t = seg.text;
      if (out[i - 1] && out[i - 1].kind !== 'text') t = t.replace(/^[ \t]*\r?\n/, '');
      if (out[i + 1] && out[i + 1].kind !== 'text') t = t.replace(/\r?\n[ \t]*$/, '');
      return { kind: 'text' as const, text: t };
    })
    .filter((seg) => seg.kind !== 'text' || seg.text.length > 0);
}
