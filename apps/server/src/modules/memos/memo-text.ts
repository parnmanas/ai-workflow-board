/**
 * What the text of a memo means (docs/memos.md): Markdown in which a `- [ ]` line is a check row and a
 * `![name](memo-file:<id>)` line is an attached file. The app reads the same text in components/memo/memoText.ts.
 */
const CHECK_ROW = /^(\s*[-*] \[)([ xX])(\](?:\s|$))(.*)$/;
const FILE_ROW = /^\s*!\[[^\]]*\]\(memo-file:([0-9a-f-]{36})\)\s*$/i;

/** A card shows this much of a memo. */
const EXCERPT_ROWS = 16;
const EXCERPT_CHARS = 1000;
/** This much of a check row's words is compared; a card may have cut them. */
export const CHECK_TEXT_CHARS = 200;

export function memoFileIds(body: string): string[] {
  const ids = body.split('\n').map(line => FILE_ROW.exec(line)?.[1].toLowerCase());
  return [...new Set(ids.filter((id): id is string => !!id))];
}

export function fileRow(name: string, id: string): string {
  return `![${name.replace(/[[\]\r\n]/g, ' ').trim()}](memo-file:${id})`;
}

/** The text with a new last line. */
export function appendRow(body: string, row: string): string {
  return body.trim() ? `${body.replace(/\s+$/, '')}\n${row}` : row;
}

/** The first lines of the text, whole lines only, so that a check row keeps its line number. */
export function excerptOf(body: string): { excerpt: string; more: boolean } {
  const lines = body.split('\n');
  let end = 0;
  for (let rows = 0, chars = 0; end < lines.length; end++) {
    if (FILE_ROW.test(lines[end])) continue; // The card shows it as a picture.
    if (lines[end].trim() && (++rows > EXCERPT_ROWS || (chars += lines[end].length) > EXCERPT_CHARS)) break;
  }
  if (!end) return { excerpt: lines[0].slice(0, EXCERPT_CHARS), more: true };
  return { excerpt: lines.slice(0, end).join('\n'), more: lines.slice(end).some(line => line.trim() && !FILE_ROW.test(line)) };
}

export function checkCount(body: string): { done: number; total: number } {
  const marks = body.split('\n').map(line => CHECK_ROW.exec(line)?.[2]).filter(Boolean);
  return { done: marks.filter(mark => mark !== ' ').length, total: marks.length };
}

/**
 * Checks or clears the row with these words. It is looked for elsewhere when it is no longer on `line`, because the text may
 * have changed since the card was drawn. Null: there is no such row any more.
 */
export function setCheck(body: string, line: number, text: string, checked: boolean): string | null {
  const lines = body.split('\n');
  const matches = (index: number) => CHECK_ROW.exec(lines[index] ?? '')?.[4].slice(0, CHECK_TEXT_CHARS) === text;
  const at = matches(line) ? line : lines.findIndex((_, index) => matches(index));
  if (at < 0) return null;
  lines[at] = lines[at].replace(CHECK_ROW, `$1${checked ? 'x' : ' '}$3$4`);
  return lines.join('\n');
}
