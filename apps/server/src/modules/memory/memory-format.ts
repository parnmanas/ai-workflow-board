/**
 * AWB 메모리 — 순수 함수(docs/memory.md). 항목 ↔ 호스트의 auto memory 파일, `MEMORY.md` 의 관리 구역,
 * 한 폴더에 어떤 항목이 해당하는지. I/O 가 없다 — 동기화(memory-sync.service.ts), REST, MCP 가 같이 쓴다.
 *
 * 파일 형식은 Claude Code 의 auto memory 와 같다: frontmatter(`name` · `description` · `metadata.type`) + 본문.
 * AWB 가 쓴 파일에는 `metadata` 아래 세 줄이 더 있다:
 *   scope       — shared | project | host | local. CLI 가 새로 쓰는 파일에도 같은 키로 범위를 알린다
 *                 (프로젝트가 아닌 폴더에서는 `project: <이름>` 으로 어느 프로젝트의 것인지도).
 *   awb_entry   — 항목 id. 이 줄이 있으면 AWB 가 쓴 사본이다.
 *   awb_digest  — AWB 가 그 사본을 쓸 때의 내용 해시. 지금 내용의 해시와 다르면 호스트에서 고친 것이다.
 * Claude Code 는 CLI 가 파일을 고칠 때 frontmatter 를 다시 쓰지만(따옴표를 떼고 `modified` 등을 더한다) 모르는
 * 키는 남긴다. 그래서 내용 해시는 파일 바이트가 아니라 **뜻이 있는 필드**(이름 · 설명 · 종류 · 본문)로 계산한다.
 * 범위는 해시에 넣지 않는다 — 범위만 옮긴 항목을 "내용이 바뀌었다" 고 보면 호스트에서 고친 것과 구분할 수 없다.
 */

import { createHash } from 'node:crypto';

export const MEMORY_ENTRY_SCOPES = ['shared', 'project', 'host', 'local'] as const;
export type MemoryEntryScope = (typeof MEMORY_ENTRY_SCOPES)[number];

/** 파일 이름으로 쓰이는 항목 이름. 공백은 색인 링크를 깨뜨리므로 받지 않는다. */
export const MEMORY_NAME_RE = /^[A-Za-z0-9가-힣][A-Za-z0-9가-힣._-]{0,99}$/;
/** Claude auto memory 색인 파일 — 항목 이름으로 쓸 수 없다. */
export const MEMORY_INDEX_FILE = 'MEMORY.md';
export const MEMORY_DESCRIPTION_MAX = 300;
export const MEMORY_BODY_MAX_BYTES = 64 * 1024;
/** 색인 한 줄에 실을 말의 상한. */
export const MEMORY_HOOK_MAX = 500;
/**
 * Claude 가 세션 시작 때 읽는 색인의 한도 — 앞 200줄 또는 25KB 중 먼저 닿는 쪽(code.claude.com/docs/en/memory).
 * 넘은 뒤는 읽지 않고, CLI 가 색인을 고쳤을 때 넘어 있으면 CLI 에게 줄이라는 오류를 준다.
 */
export const MEMORY_INDEX_LINE_LIMIT = 200;
export const MEMORY_INDEX_BYTE_LIMIT = 25_000;
/** 여기부터 화면이 "한도에 가깝다" 고 알린다. */
export const MEMORY_INDEX_WARN_LINES = 170;
export const MEMORY_INDEX_WARN_BYTES = 23_000;
/** AWB 구역을 쓸 때 색인 전체를 이 크기 안에 맞춘다 — 넘으면 긴 줄부터 줄인다. */
const INDEX_BYTE_TARGET = 21_000;
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;

export interface MemoryFields {
  name: string;
  description: string;
  type: string;
  scope: MemoryEntryScope;
  body: string;
}

export function isMemoryScope(value: unknown): value is MemoryEntryScope {
  return typeof value === 'string' && (MEMORY_ENTRY_SCOPES as readonly string[]).includes(value);
}

export function isMemoryName(value: unknown): value is string {
  return typeof value === 'string' && MEMORY_NAME_RE.test(value) && value.toLowerCase() !== 'memory';
}

/** 한 줄로 — 줄바꿈과 연속 공백을 한 칸으로. */
export function normalizeDescription(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, MEMORY_DESCRIPTION_MAX);
}

export function normalizeHook(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, MEMORY_HOOK_MAX);
}

export function normalizeType(value: unknown): string {
  const type = String(value ?? '').trim().toLowerCase();
  return /^[a-z][a-z_-]{0,31}$/.test(type) ? type : '';
}

/** 줄 끝을 LF 로, 앞뒤 빈 줄을 뗀다 — 호스트(Windows 포함)를 오가도 같은 해시가 되게. */
export function normalizeBody(value: unknown): string {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/^\n+/, '').replace(/\s+$/, '');
}

export function normalizeFields(fields: { name: string; description: unknown; type: unknown; scope: MemoryEntryScope; body: unknown }): MemoryFields {
  return {
    name: fields.name,
    description: normalizeDescription(fields.description),
    type: normalizeType(fields.type),
    scope: fields.scope,
    body: normalizeBody(fields.body),
  };
}

/** 본문 해시(16자) — 본문 없이도 내용 해시를 다시 계산할 수 있게 따로 둔다(동기화가 본 파일을 기억할 때). */
export function bodyDigest(body: string): string {
  return createHash('sha256').update(normalizeBody(body)).digest('hex').slice(0, 16);
}

/** 내용 해시(16자) — 이름 · 설명 · 종류 · 본문. 항목과 호스트 파일을 견주는 값이다. */
export function digestOf(f: { name: string; description: string; type: string; body_digest: string }): string {
  return createHash('sha256').update(JSON.stringify([f.name, normalizeDescription(f.description), normalizeType(f.type), f.body_digest])).digest('hex').slice(0, 16);
}

export function fieldsDigest(fields: { name: string; description: unknown; type: unknown; body: unknown }): string {
  return digestOf({ name: fields.name, description: String(fields.description ?? ''), type: String(fields.type ?? ''), body_digest: bodyDigest(String(fields.body ?? '')) });
}

/** 매니저 `memoryHash` 와 같은 값 — 파일 내용 sha256 앞 16자. 쓰기의 `base_hash` 다. */
export function contentHash(content: string): string {
  return createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex').slice(0, 16);
}

// ─── 파일 ↔ 항목 ─────────────────────────────────────────────────────────

const PLAIN_SCALAR = /^[A-Za-z가-힣][A-Za-z0-9가-힣 _.,()/+-]*$/;
const YAML_WORDS = /^(?:true|false|null|yes|no|on|off|y|n|~)$/i;

/** YAML 한 줄 값. 조금이라도 애매하면 큰따옴표(JSON 문자열은 YAML 큰따옴표 문자열이다). */
function yamlScalar(value: string): string {
  if (value && PLAIN_SCALAR.test(value) && !/\s$/.test(value) && !YAML_WORDS.test(value)) return value;
  return JSON.stringify(value);
}

/**
 * 항목을 호스트에 쓸 파일 내용으로. 같은 항목은 언제나 같은 바이트가 된다. `node_type` 과 `modified` 는 Claude Code 가
 * 자기 메모리 파일에 적는 키다 — 다른 호스트에서 온 글도 언제 쓰인 것인지 보인다.
 */
export function renderMemoryFile(entry: MemoryFields & { id: string; content_at?: Date | string | null }): string {
  const f = normalizeFields(entry);
  const at = entry.content_at ? new Date(entry.content_at) : null;
  const lines = ['---', `name: ${yamlScalar(f.name)}`, `description: ${yamlScalar(f.description)}`, 'metadata:', '  node_type: memory'];
  if (f.type) lines.push(`  type: ${f.type}`);
  if (at && Number.isFinite(at.getTime())) lines.push(`  modified: ${at.toISOString()}`);
  lines.push(`  scope: ${f.scope}`, `  awb_entry: ${entry.id}`, `  awb_digest: ${fieldsDigest(f)}`, '---', '', f.body, '');
  return lines.join('\n');
}

export interface ParsedMemoryFile {
  /** frontmatter 가 있었나. */
  frontmatter: boolean;
  name: string;
  description: string;
  type: string;
  /** `metadata.scope` 원문(소문자). 없거나 모르는 값이면 ''. */
  scope: string;
  /** `metadata.project` — CLI 가 적은 프로젝트 이름 또는 id. */
  project: string;
  /** `metadata.modified` — Claude Code 가 파일을 고칠 때 적는 시각. 파일의 mtime 보다 이것을 믿는다. */
  modified: string;
  /** AWB 가 쓴 사본이면 그 항목 id 와 쓸 때의 해시. */
  entryId: string;
  baseDigest: string;
  body: string;
}

const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function unquoteScalar(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      const parsed = JSON.parse(v);
      if (typeof parsed === 'string') return parsed;
    } catch { /* YAML 전용 이스케이프 — 따옴표만 뗀다 */ }
    return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/**
 * frontmatter 의 최상위 키와 한 단계 중첩(`metadata:`)을 읽는다. YAML 파서를 쓰지 않는다 — 호스트의 CLI 가 쓴
 * 임의의 글을 받는 자리라서 alias · tag 를 실행할 이유가 없다. 여러 줄 값(`>-`, `|`, 들여 쓴 이어지는 줄)은
 * 한 줄로 잇는다.
 */
function frontmatterFields(raw: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  let parent = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = /^(\s*)([A-Za-z0-9_-]+)\s*:(.*)$/.exec(line);
    if (!m) continue;
    const indent = m[1].length;
    if (indent === 0) parent = '';
    else if (!parent) continue;
    const key = indent === 0 ? m[2] : `${parent}.${m[2]}`;
    let value = m[3].trim();
    // 이어지는 줄 — 이 키보다 더 들여 쓴 줄.
    const more: string[] = [];
    const block = /^[>|][+-]?$/.test(value);
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      const nextIndent = /^(\s*)/.exec(next)![1].length;
      if (!next.trim()) {
        if (!block) break;
        i += 1;
        continue;
      }
      if (nextIndent <= indent) break;
      // 중첩 맵의 자식(`key: value`)은 이어지는 줄이 아니다.
      if (!block && value === '' && /^\s*[A-Za-z0-9_-]+\s*:/.test(next)) break;
      more.push(next.trim());
      i += 1;
    }
    if (block) value = more.join(' ');
    else if (more.length) value = [value, ...more].join(' ').trim();
    if (indent === 0 && value === '' && !more.length) {
      parent = m[2];
      continue;
    }
    fields[key] = unquoteScalar(value);
  }
  return fields;
}

/** 호스트의 메모리 파일을 필드로. frontmatter 가 없으면 전체가 본문이다. */
export function parseMemoryFile(content: string, fileName: string): ParsedMemoryFile {
  const m = FRONTMATTER_RE.exec(content);
  const fields = m ? frontmatterFields(m[1]) : {};
  const scope = String(fields['metadata.scope'] ?? fields.scope ?? '').trim().toLowerCase();
  return {
    frontmatter: !!m,
    name: fileName.replace(/\.md$/i, ''),
    description: normalizeDescription(fields.description ?? ''),
    type: normalizeType(fields['metadata.type'] ?? fields.type ?? ''),
    scope: isMemoryScope(scope) ? scope : '',
    project: String(fields['metadata.project'] ?? '').trim().slice(0, 200),
    modified: Number.isFinite(Date.parse(fields['metadata.modified'] ?? '')) ? new Date(fields['metadata.modified']).toISOString() : '',
    entryId: String(fields['metadata.awb_entry'] ?? '').trim(),
    baseDigest: String(fields['metadata.awb_digest'] ?? '').trim(),
    body: normalizeBody(m ? content.slice(m[0].length) : content.replace(/^\uFEFF/, '')),
  };
}

/** 본문 첫 줄 — 설명이 없는 파일의 한 줄 설명으로 쓴다. */
export function firstBodyLine(body: string): string {
  const line = body.split('\n').filter((l) => !isOriginNote(l)).map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim()).find(Boolean) || '';
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

// ─── MEMORY.md 의 관리 구역 ───────────────────────────────────────────────

const ZONE_BEGIN = '<!-- awb-memory:begin index -->';
const ZONE_END = '<!-- awb-memory:end index -->';
const ZONE_HEADING = '## AWB memory';
const ZONE_NOTE_PREFIX = 'These files are synced by AWB.';
const INDEX_LINK_RE = /\[[^\]]*\]\(([^)\s]+\.md)\)/i;
/** 파일 하나만 가리키는 색인 줄 — `- [제목](name.md) — 한 줄`. 다른 링크나 글이 섞인 줄은 여기 걸리지 않는다. */
const POINTER_LINE_RE = /^\s*[-*]\s+\[[^\]]*\]\(\.?\/?([^)\s/]+)\.md\)\s*(?:[—–:-]+\s*(.*))?$/i;

export interface IndexLine {
  name: string;
  /** 색인에 보일 한 줄(항목의 `hook`, 없으면 설명). */
  text: string;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max < 8) return '';
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

function zoneText(lines: readonly IndexLine[], opts: { project: boolean; total: number; host: string }, cap: number): string {
  const rest = opts.project
    ? 'Without a mark it is filed under this project — leave it so when unsure.'
    : 'Without a mark AWB files it by what it names: one project, a way of working (every project), or this folder. Write `scope: project` and `project: <name>` for a fact about one project.';
  return [
    ZONE_BEGIN,
    `${ZONE_HEADING} — ${opts.total} ${opts.total === 1 ? 'file' : 'files'} here kept in AWB and copied to every computer they apply to`,
    `${ZONE_NOTE_PREFIX} Edit a file or its line below in place and every copy follows; remove one with \`mcp__awb__delete_memory\`, not by deleting the file. A [[name]] with no file here can be read with \`mcp__awb__get_memory\`. `
      + 'New files you write here are taken in too. Say who each is for under `metadata:` — `scope: shared` when it holds in every project (how to work, preferences, tool use), `scope: host` when it is true on this computer only (an install, a setting, a folder), `scope: local` when only for this folder on this computer. '
      + `${rest} Ask whether a session on another computer could use it as written; a path or a computer's name in the text does not make it \`host\`. One scope per file — split a mixed one. `
      + `This computer is ${opts.host ? `**${opts.host}**` : 'named in AWB'}: write that name instead of "this computer" or "here", since the file is read elsewhere. Never put a password, token or key in memory.`,
    ...lines.map((l) => {
      const text = clip(l.text, cap);
      return `- [${l.name}](${l.name}.md)${text ? ` — ${text}` : ''}`;
    }),
    ZONE_END,
  ].join('\n');
}

/**
 * 색인의 AWB 구역. 구분 주석 사이에 안내 두 줄과 항목마다 한 줄 — Claude 는 색인의 앞부분만 읽으므로 구역은 파일
 * 맨 위에 둔다. 안내는 주석이 아니라 본문 줄이다(CLI 가 읽어야 하므로). **새 메모리의 범위는 그것을 쓰는 CLI 가
 * 정한다** — 내용을 아는 언어 모델이 그 자리에 있고, 낱말 규칙으로는 가를 수 없다(docs/memory.md "자동 분류").
 * 이 폴더에 올 항목이 하나도 없으면 부르는 쪽이 구역을 만들지 않는다 — 첫 메모리가 항목이 되는 순간 안내도 함께 생긴다.
 *
 * `otherBytes` 는 구역 밖의 크기다. 전체가 한도를 넘지 않게 긴 줄부터 줄인다 — 원문은 항목과 파일에 그대로 있다.
 */
export function renderIndexZone(lines: readonly IndexLine[], opts: { project: boolean; total: number; host: string; otherBytes?: number }): string {
  const budget = INDEX_BYTE_TARGET - (opts.otherBytes || 0);
  let zone = '';
  for (const cap of [MEMORY_HOOK_MAX, 400, 320, 260, 210, 170, 135, 105, 80, 60, 40, 0]) {
    zone = zoneText(lines, opts, cap);
    if (Buffer.byteLength(zone, 'utf8') <= budget) break;
  }
  return zone;
}

export interface IndexParts {
  /** 구역 밖의 줄 — CLI 가 쓴 것. 순서와 글자를 그대로 둔다. */
  outside: string[];
  /** 지금 파일에 있는 AWB 구역(없으면 ''). 새 구역과 같으면 파일을 다시 쓰지 않는다. */
  zone: string;
  /** 원래 파일의 줄 끝 — Windows 에서 쓴 색인은 CRLF 로 되돌려 쓴다. */
  eol: '\n' | '\r\n';
}

/** 색인을 AWB 구역과 그 밖으로 나눈다. */
export function splitIndex(current: string): IndexParts {
  const outside: string[] = [];
  const zone: string[] = [];
  let inside = false;
  for (const line of current.replace(/\r\n?/g, '\n').split('\n')) {
    const t = line.trim();
    if (t === ZONE_BEGIN) { inside = true; zone.push(line); continue; }
    if (t === ZONE_END) { inside = false; zone.push(line); continue; }
    if (inside) {
      // 끝 표시가 지워진 구역 — 우리 줄(머리말 · 안내 · 링크 줄)이 끝나는 곳에서 구역도 끝난다.
      if (t.startsWith(ZONE_HEADING) || t.startsWith(ZONE_NOTE_PREFIX) || t === '' || INDEX_LINK_RE.test(line)) { zone.push(line); continue; }
      inside = false;
    }
    outside.push(line);
  }
  while (outside.length && !outside[0].trim()) outside.shift();
  while (outside.length && !outside[outside.length - 1].trim()) outside.pop();
  return { outside, zone: zone.join('\n'), eol: /\r\n/.test(current) ? '\r\n' : '\n' };
}

/** 줄 묶음에서 파일 하나를 가리키는 줄만 — 이름 → 그 줄의 말. */
export function pointerLines(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = POINTER_LINE_RE.exec(line);
    if (m && !out.has(m[1])) out.set(m[1], normalizeHook(m[2] || ''));
  }
  return out;
}

/**
 * 구역 밖에서 AWB 가 맡은(또는 치운) 파일을 가리키는 줄을 뺀다 — 그 파일의 줄은 구역이 갖는다. 두 곳에 두면 파일을
 * 옮기거나 지울 때 밖의 줄이 끊긴 링크로 남는다. 그 줄들만 있던 제목도 함께 뺀다. 나머지 줄은 그대로다.
 */
export function dropPointers(outside: readonly string[], names: ReadonlySet<string>): { outside: string[]; dropped: number } {
  const kept: string[] = [];
  let dropped = 0;
  const removedAt = new Set<number>();
  outside.forEach((line, i) => {
    const m = POINTER_LINE_RE.exec(line);
    if (m && names.has(m[1])) { removedAt.add(i); dropped += 1; }
  });
  if (!dropped) return { outside: outside.slice(), dropped: 0 };
  // 제목 아래에 남은 것이 하나도 없고, 뺀 줄이 있었던 구간의 제목은 뺀다(파일의 첫 `# ` 제목은 둔다).
  for (let i = 0; i < outside.length; i += 1) {
    if (removedAt.has(i)) continue;
    const heading = /^(#{1,6})\s/.exec(outside[i]);
    if (heading && heading[1].length > 1) {
      let removed = false;
      let content = false;
      for (let j = i + 1; j < outside.length; j += 1) {
        const next = /^(#{1,6})\s/.exec(outside[j]);
        if (next && next[1].length <= heading[1].length) break;
        if (removedAt.has(j)) removed = true;
        else if (outside[j].trim() && !next) { content = true; break; }
      }
      if (removed && !content) continue;
    }
    kept.push(outside[i]);
  }
  // 줄을 뺀 자리에 빈 줄이 겹쳐 남지 않게 한다.
  const out: string[] = [];
  for (const line of kept) {
    if (!line.trim() && (!out.length || !out[out.length - 1].trim())) continue;
    out.push(line);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return { outside: out, dropped };
}

/** 색인의 줄 수(Claude 가 세는 방식 — 끝의 빈 줄은 뺀다). */
export function indexLineCount(content: string): number {
  const text = content.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  return text ? text.split('\n').length : 0;
}

/** 구역(빈 문자열이면 구역 없음)을 맨 위에 두고 색인을 다시 만든다. */
export function composeIndex(parts: Pick<IndexParts, 'outside' | 'eol'>, zone: string): { content: string; total_lines: number; managed_lines: number; bytes: number } {
  const rest = parts.outside.join('\n');
  const text = zone ? (rest ? `${zone}\n\n${rest}\n` : `${zone}\n`) : (rest ? `${rest}\n` : '');
  const content = parts.eol === '\n' ? text : text.replace(/\n/g, parts.eol);
  return {
    content,
    total_lines: text ? text.replace(/\n$/, '').split('\n').length : 0,
    managed_lines: zone ? zone.split('\n').length : 0,
    bytes: Buffer.byteLength(content, 'utf8'),
  };
}

// ─── 링크 ────────────────────────────────────────────────────────────────

/** 이름을 바꾸거나 다른 항목에 합친 뒤 본문의 `[[이름]]` · `](이름.md)` 를 새 이름으로 잇는다. */
export function rewriteLinks(text: string, from: string, to: string): string {
  const name = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(`\\[\\[${name}(\\.md)?(\\||\\]\\])`, 'g'), (_m, ext, tail) => `[[${to}${ext || ''}${tail}`)
    .replace(new RegExp(`\\]\\((\\./)?${name}\\.md\\)`, 'g'), (_m, dot) => `](${dot || ''}${to}.md)`);
}

// ─── 어느 호스트 이야기인가 ───────────────────────────────────────────────

const HERE_RE = /\bthis (?:\w+ ){0,2}(?:machine|pc|computer|host|box|workstation|laptop|server)\b|(?<![가-힣])이 ?(?:컴퓨터|머신|장비|호스트|PC|서버)(?![가-힣]*(?:들|마다))|여기(?:에|서|엔|는|선)/i;
/** 사용자 · 데이터 · 드라이브 아래의 절대 경로. `/api/…` 같은 URL 경로는 세지 않는다. */
const ABSOLUTE_PATH_RE = /(?:^|[\s`"'(=])(?:\/(?:home|mnt|Users|opt|srv|var|etc|usr|data|root|tmp)\/[^\s`"')]+|[A-Za-z]:\\[^\s`"')]+)/m;
const ORIGIN_NOTE_RE = /^> (?:Written|Edited) on (.+?) — paths and "this computer" (?:below|in the lines it added) mean \1\.$/;

function mentions(text: string, host: string): boolean {
  if (!host) return false;
  return new RegExp(`(?<![A-Za-z0-9])${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, 'i').test(text);
}

/**
 * 다른 호스트로도 복사되는 글이 "이 컴퓨터" · "여기" 나 호스트 이름 없는 절대 경로를 쓰면, 어느 호스트의 이야기인지
 * 첫 줄에 적는다. 다른 호스트에서 고치며 그런 줄을 더했으면 끝에 그 호스트를 적는다. 필요 없으면 그대로 돌려준다.
 */
export function withOriginNote(body: string, previous: string | null, host: string): string {
  if (!host) return body;
  const before = new Set((previous || '').split('\n').map((l) => l.trim()));
  const added = body.split('\n').filter((l) => l.trim() && !before.has(l.trim()) && !ORIGIN_NOTE_RE.test(l.trim()));
  if (!added.length) return body;
  const text = added.join('\n');
  const named = mentions(previous === null ? body : text, host);
  if (!(HERE_RE.test(text) || (!named && ABSOLUTE_PATH_RE.test(text)))) return body;
  const notes = body.split('\n').map((l) => ORIGIN_NOTE_RE.exec(l.trim())?.[1]).filter(Boolean) as string[];
  if (notes.some((n) => n.toLowerCase() === host.toLowerCase())) return body;
  if (previous === null) return `> Written on ${host} — paths and "this computer" below mean ${host}.\n\n${body}`;
  return `${body}\n\n> Edited on ${host} — paths and "this computer" in the lines it added mean ${host}.`;
}

/** 본문 첫 줄을 고를 때 건너뛸 줄. */
export function isOriginNote(line: string): boolean {
  return ORIGIN_NOTE_RE.test(line.trim());
}

// ─── 폴더와 범위 ──────────────────────────────────────────────────────────

/** 항목이 복사될 폴더 하나. */
export interface FolderTarget {
  host_id: string;
  folder: string;
  /** 프로젝트 폴더면 그 프로젝트. operator · 등록한 폴더는 null. */
  project_id: string | null;
  label: string;
}

/** 폴더 경로 비교 키 — 끝의 구분자를 떼고, Windows 경로는 대소문자와 구분자를 무시한다. */
export function folderKey(path: string): string {
  const trimmed = String(path || '').trim().replace(/[\\/]+$/, '');
  return /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.includes('\\') ? trimmed.replace(/\\/g, '/').toLowerCase() : trimmed;
}

export interface ScopedEntry {
  id: string;
  scope: MemoryEntryScope;
  project_id: string;
  host_id: string;
  folder: string;
  name: string;
  /** 처음 쓰인 폴더 — 범위가 그 폴더에 닿지 않아도 거기에는 남긴다(MemoryEntry.origin_folder). */
  origin_host_id?: string;
  origin_folder?: string;
}

const SCOPE_RANK: Record<MemoryEntryScope, number> = { shared: 0, project: 1, host: 2, local: 3 };

export function entryAppliesTo(entry: ScopedEntry, target: FolderTarget): boolean {
  if (entry.origin_folder && entry.origin_host_id === target.host_id && folderKey(entry.origin_folder) === folderKey(target.folder)) return true;
  switch (entry.scope) {
    case 'shared': return true;
    case 'project': return !!target.project_id && entry.project_id === target.project_id;
    case 'host': return entry.host_id === target.host_id;
    case 'local':
      if (entry.host_id !== target.host_id) return false;
      return entry.project_id ? entry.project_id === target.project_id : !!entry.folder && folderKey(entry.folder) === folderKey(target.folder);
    default: return false;
  }
}

/** 그 폴더에 해당하는 항목 — 이름이 같으면 좁은 범위(local > host > project > shared)가 이긴다. 이름순. */
export function applicableEntries<T extends ScopedEntry>(entries: readonly T[], target: FolderTarget): T[] {
  const byName = new Map<string, T>();
  for (const entry of entries) {
    if (!entryAppliesTo(entry, target)) continue;
    const prev = byName.get(entry.name);
    if (!prev || SCOPE_RANK[entry.scope] > SCOPE_RANK[prev.scope]) byName.set(entry.name, entry);
  }
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export type MemoryScopeTarget = Pick<ScopedEntry, 'scope' | 'project_id' | 'host_id' | 'folder'>;

/**
 * 범위를 정한 이유 — 화면이 말로 옮긴다(docs/memory.md "자동 분류").
 *   marked         — 쓴 CLI 가 `metadata.scope` 로 알렸다
 *   project_folder — 표시가 없고 프로젝트 폴더에서 썼다
 *   names_project  — 표시가 없고 프로젝트가 아닌 폴더에서 썼지만 한 프로젝트를 이름으로 가리킨다
 *   work_habit     — 표시가 없고 프로젝트가 아닌 폴더에서 쓴 일하는 방식 · 사용자 이야기(type feedback · user)
 *   folder_only    — 표시가 없고 위의 어느 것도 아니다 — 그 폴더에만 둔다
 *   chosen         — 사람이나 MCP 가 정했다
 */
export type MemoryScopeReason = 'marked' | 'project_folder' | 'names_project' | 'work_habit' | 'folder_only' | 'chosen';

export interface MemoryClassification {
  target: MemoryScopeTarget;
  reason: MemoryScopeReason;
  /** 근거가 된 말(가리킨 프로젝트 이름 등). */
  detail: string;
}

export interface ProjectRef {
  id: string;
  name: string;
}

const wordsOf = (value: string) => value.replace(/&/g, 'and').replace(/[^A-Za-z0-9가-힣]+/g, ' ').trim();

/** 프로젝트를 가리키는 말 — 이름 전체와, `TXIV.GameWorld` 처럼 점으로 나뉜 이름의 마디. */
function projectWords(name: string): string[] {
  const words = new Set<string>();
  const add = (value: string) => {
    const w = wordsOf(value);
    // 짧은 보통 낱말(Lab 같은)은 우연히 걸린다. 약어(AWB)는 대문자일 때만 받는다.
    if (w.length >= 5 || /^[A-Z0-9]{3,}$/.test(w)) words.add(w);
  };
  add(name);
  // 주소로 지은 이름은 마디로 나누지 않는다 — 그 도메인 이야기가 모두 걸린다.
  if (!/\.(?:com|net|org|io|dev|app|kr)$/i.test(name)) for (const part of name.split('.')) add(part);
  return Array.from(words);
}

/**
 * 글이 이름으로 가리키는 프로젝트. 여러 프로젝트가 함께 쓰는 마디(`TXIV`)는 어느 쪽인지 알 수 없어 세지 않는다.
 * `exact` 는 이름을 쓴 글자 그대로만 받는다 — `Dashboard` 같은 이름이 보통 낱말로 나온 것과 구분한다.
 */
export function projectsNamed(text: string, projects: readonly ProjectRef[], exact = false): ProjectRef[] {
  const fold = (v: string) => (exact ? v : v.toLowerCase());
  const plain = ` ${fold(wordsOf(text))} `;
  const words = projects.map((project) => ({ project, words: projectWords(project.name).map(fold) }));
  const owners = new Map<string, number>();
  for (const w of words) for (const word of new Set(w.words)) owners.set(word, (owners.get(word) || 0) + 1);
  return words.filter((w) => w.words.some((word) => owners.get(word) === 1 && plain.includes(` ${word} `))).map((w) => w.project);
}

/**
 * CLI 가 그 폴더에 새로 쓴 메모리의 범위. 표시가 있으면 그대로 따른다. 표시가 없으면 프로젝트 폴더에서 쓴 것은 언제나
 * 그 프로젝트다 — 애매해도 그렇다. 경로나 호스트 이름이 나온다는 이유로 호스트로 좁히지 않는다(다른 호스트의 세션이
 * 읽어도 맞는 내용이 대부분이고, 어느 호스트의 이야기인지는 `withOriginNote` 가 적는다).
 */
export function classifyMemory(
  file: { name: string; description: string; type: string; scope: string; project?: string },
  target: FolderTarget,
  projects: readonly ProjectRef[],
): MemoryClassification {
  const local: MemoryScopeTarget = { scope: 'local', project_id: target.project_id || '', host_id: target.host_id, folder: target.project_id ? '' : target.folder };
  const inProject = (id: string): MemoryScopeTarget => ({ scope: 'project', project_id: id, host_id: '', folder: '' });
  const wanted = (file.project || '').toLowerCase();
  const named = wanted ? projects.find((p) => p.id === wanted || p.name.toLowerCase() === wanted) : undefined;
  if (file.scope === 'shared') return { target: { scope: 'shared', project_id: '', host_id: '', folder: '' }, reason: 'marked', detail: '' };
  if (file.scope === 'host') return { target: { scope: 'host', project_id: '', host_id: target.host_id, folder: '' }, reason: 'marked', detail: '' };
  if (file.scope === 'local') return { target: local, reason: 'marked', detail: '' };
  if (named) return { target: inProject(named.id), reason: 'marked', detail: named.name };
  if (target.project_id) return { target: inProject(target.project_id), reason: file.scope === 'project' ? 'marked' : 'project_folder', detail: '' };
  const byName = projectsNamed(file.name, projects);
  const hits = byName.length ? byName : projectsNamed(file.description, projects, true);
  if (hits.length === 1) return { target: inProject(hits[0].id), reason: 'names_project', detail: hits[0].name };
  if (!hits.length && (file.type === 'feedback' || file.type === 'user')) {
    return { target: { scope: 'shared', project_id: '', host_id: '', folder: '' }, reason: 'work_habit', detail: '' };
  }
  return { target: local, reason: 'folder_only', detail: '' };
}
