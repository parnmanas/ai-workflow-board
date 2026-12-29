/**
 * The text of a memo (docs/memos.md): Markdown in which a `- [ ]` line is a check row and a `![name](memo-file:<id>)` line is
 * an attached file. The server reads the same text in modules/memos/memo-text.ts.
 */
const CHECK_ROW = /^(\s*[-*] \[)([ xX])(\](?:\s|$))(.*)$/;
const FILE_ROW = /^\s*!\[([^\]]*)\]\(memo-file:([0-9a-f-]{36})\)\s*$/i;
/** This much of a check row's words names it to the server (CHECK_TEXT_CHARS there). */
const CHECK_TEXT_CHARS = 200;

export interface TextPart { kind: 'text'; text: string }
/** `before` and `after` are the characters around the mark, kept as they were written. */
export interface CheckPart { kind: 'check'; before: string; mark: string; after: string; text: string }
export interface FilePart { kind: 'file'; id: string; name: string; source: string }
export type MemoPart = TextPart | CheckPart | FilePart;

export const isDone = (row: CheckPart) => row.mark !== ' ';
export const newCheck = (text = ''): CheckPart => ({ kind: 'check', before: '- [', mark: ' ', after: '] ', text });

export function newFile(id: string, name: string): FilePart {
  return { kind: 'file', id, name, source: `![${name.replace(/[[\]\r\n]/g, ' ').trim()}](memo-file:${id})` };
}

function partOf(line: string): MemoPart {
  const check = CHECK_ROW.exec(line);
  if (check) return { kind: 'check', before: check[1], mark: check[2], after: check[3], text: check[4] };
  const file = FILE_ROW.exec(line);
  return file ? { kind: 'file', id: file[2].toLowerCase(), name: file[1], source: line } : { kind: 'text', text: line };
}

/** Lines of plain text next to each other are one part; `writeMemo` gives back exactly the same text. */
export function readMemo(body: string): MemoPart[] {
  const parts: MemoPart[] = [];
  for (const line of body.split('\n')) {
    const part = partOf(line), last = parts[parts.length - 1];
    if (part.kind === 'text' && last?.kind === 'text') last.text += `\n${line}`;
    else parts.push(part);
  }
  return parts;
}

export function writeMemo(parts: readonly MemoPart[]): string {
  return parts.map(part => part.kind === 'text' ? part.text : part.kind === 'file' ? part.source
    : part.before + part.mark + (part.text ? part.after.padEnd(2) : part.after) + part.text).join('\n');
}

/** The text has check rows or files that should be shown as such, or is about to: `- [ ] ` or `[] ` was typed. */
export function needsSplit(text: string): boolean {
  return text.split('\n').some(line => /^\s*(?:[-*] )?\[[ xX]?\] /.test(line) || FILE_ROW.test(line));
}

/** Text typed or pasted by a person, where `[] ` alone also begins a check row. */
export function readTyped(text: string): MemoPart[] {
  return readMemo(text.split('\n').map(line => line.replace(/^(\s*)\[([ xX]?)\] /, (_, indent, mark) => `${indent}- [${mark || ' '}] `)).join('\n'));
}

export interface CardCheck { line: number; done: boolean; text: string }
export type CardRow = { kind: 'text'; text: string } | ({ kind: 'check' } & CardCheck);

/** What a card shows of the excerpt, with the line number that names a check row to the server. Files are drawn separately. */
export function cardRows(excerpt: string): CardRow[] {
  const rows: CardRow[] = [];
  for (const [line, source] of excerpt.split('\n').entries()) {
    const part = partOf(source), last = rows[rows.length - 1];
    if (part.kind === 'check') rows.push({ kind: 'check', line, done: isDone(part), text: part.text });
    else if (part.kind === 'text' && last?.kind === 'text') last.text += `\n${part.text}`;
    else if (part.kind === 'text') rows.push({ kind: 'text', text: part.text });
  }
  return rows.map(row => row.kind === 'text' ? { ...row, text: row.text.replace(/^(?:\s*\n)+|\s+$/g, '') } : row).filter(row => row.kind === 'check' || row.text);
}

export const checkName = (text: string) => text.slice(0, CHECK_TEXT_CHARS);

export function setCheckLine(excerpt: string, line: number, done: boolean): string {
  return excerpt.split('\n').map((source, index) => index === line ? source.replace(CHECK_ROW, `$1${done ? 'x' : ' '}$3$4`) : source).join('\n');
}

/** Nothing in this text looks different when it is drawn as Markdown, so it is shown exactly as it was typed. */
export function isPlain(text: string): boolean {
  return !/[*_`[\]<>|\\$]|~~|&[a-z#]|^\s{0,3}(?:#{1,6}\s|[-+]\s|\d{1,9}[.)]\s|=+\s*$|-{2,}\s*$)|^(?: {4}|\t)|https?:|www\./m.test(text);
}

/** Where in the Markdown a tap on the drawn text landed; `before` is the visible text left of it. */
export function sourceOffset(source: string, before: string): number {
  let at = 0;
  for (const char of before) {
    if (/\s/.test(char)) continue;
    const next = source.indexOf(char, at);
    if (next < 0) break;
    at = next + char.length;
  }
  while (/\s$/.test(before) && at < source.length && /\s/.test(source[at])) at++;
  return at;
}

/** Where a place in the text is after somebody else changed the text. */
export function movedPlace(before: string, after: string, at: number): number {
  let start = 0, end = 0;
  const shorter = Math.min(before.length, after.length);
  while (start < shorter && before[start] === after[start]) start++;
  while (end < shorter - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return at <= start ? at : Math.max(start, at + after.length - before.length);
}

/**
 * Joins two changes of the same text when they touch different lines, e.g. an agent added a line while the person was typing in
 * another one. Null: both changed the same lines.
 */
export function mergeTexts(base: string, mine: string, theirs: string): string | null {
  if (mine === theirs || base === theirs) return mine;
  if (base === mine) return theirs;
  const from = base.split('\n');
  const [a, b] = [mine, theirs].map(text => {
    const to = text.split('\n');
    let start = 0, end = 0;
    while (start < Math.min(from.length, to.length) && from[start] === to[start]) start++;
    while (end < Math.min(from.length, to.length) - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end++;
    return { start, end: from.length - end, lines: to.slice(start, to.length - end) };
  });
  const [first, second] = a.start <= b.start ? [a, b] : [b, a];
  // Two insertions at the same place are both kept, mine first.
  const inserted = a.start === a.end && b.start === b.end && a.start === b.start;
  if (!inserted && (first.end > second.start || first.start === second.start)) return null;
  return [...from.slice(0, first.start), ...first.lines, ...from.slice(first.end, second.start), ...second.lines, ...from.slice(second.end)].join('\n');
}
