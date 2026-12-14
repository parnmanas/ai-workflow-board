/**
 * Report read-aloud and the "리포터" conversation — the pure rules (docs/reports.md "읽어주기 · 리포터 대화").
 *
 *   - which units are read (the server turns each unit's Markdown into speech chunks with the shared `toSpeakable`;
 *     a unit with nothing to hear — a table, a code block — is skipped and never marked);
 *   - the reader's states and what each control or event does (`readerReducer`);
 *   - what a heard utterance means: the "리포터" call while reading, a command or a question while talking,
 *     an operator's name, or nothing (`routeUtterance`).
 *
 * No audio, network or DOM here — the screen (`useReportReadAloud`) does those and asks these functions what to do.
 */

import {
  compactKey, compactWithPositions, editDistance, isFillerUtterance, matchWake, PREFIX_KEYS, toJamo,
  type WakeCandidate, type WakeMatch,
} from '../voice/wake.logic';

// ─── What is read ────────────────────────────────────────────────────────────

export interface ReadingItem {
  /** The unit's number — its block on screen carries `data-read-unit` with it. */
  unit: number;
  /** Speech chunks, each one synthesis request. */
  chunks: string[];
  /** The unit as heard (chunks joined) — sent with a question as "where I stopped". */
  text: string;
}

/** Pair units with their speech chunks (same order); units with nothing to hear drop out. */
export function readingItems(units: ReadonlyArray<{ index: number }>, chunks: ReadonlyArray<readonly string[]>): ReadingItem[] {
  const items: ReadingItem[] = [];
  units.forEach((unit, i) => {
    const parts = (chunks[i] ?? []).map((c) => c.trim()).filter(Boolean);
    if (parts.length) items.push({ unit: unit.index, chunks: parts, text: parts.join(' ') });
  });
  return items;
}

/** Units in request-sized batches (the server takes a bounded amount of text per request). */
export function batchUnits<T extends { markdown: string }>(units: readonly T[], maxChars = 150_000, maxUnits = 1_500): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let size = 0;
  for (const unit of units) {
    if (current.length && (size + unit.markdown.length > maxChars || current.length >= maxUnits)) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(unit);
    size += unit.markdown.length;
  }
  if (current.length) batches.push(current);
  return batches;
}

// ─── Reader state ────────────────────────────────────────────────────────────

/**
 *   idle          — not reading (the start, after Stop, after the last paragraph).
 *   loading       — preparing the speech text.
 *   playing       — reading item `position`; "리포터" is heard when calling is on.
 *   paused        — stopped at `position`; Play goes on from that paragraph.
 *   conversation  — reading suspended at `position` while the person talks with the Reporter.
 */
export type ReaderStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'conversation';

export interface ReaderState {
  status: ReaderStatus;
  /** Index into the reading items (not the unit number). */
  position: number;
  total: number;
  /** Set when the last paragraph has been read (the screen says "Finished"). */
  finished: boolean;
  error: string | null;
}

export const INITIAL_READER: ReaderState = { status: 'idle', position: 0, total: 0, finished: false, error: null };

export type ReaderEvent =
  | { type: 'load' }
  | { type: 'loaded'; total: number }
  | { type: 'failed'; error: string }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'stop' }
  | { type: 'next' }
  | { type: 'prev' }
  | { type: 'seek'; position: number }
  /** The current item has been read to its end. */
  | { type: 'item-ended' }
  /** "리포터" (or the Ask button): suspend the reading and talk. */
  | { type: 'call' }
  /** "계속 읽어": back to the reading where it stopped. */
  | { type: 'resume' }
  /** The conversation went quiet: keep the place, stop listening. */
  | { type: 'conversation-idle' }
  /** Another voice took the speaker (an operator conversation, a voice notice), or the page went to the background. */
  | { type: 'interrupted' };

export function readerReducer(state: ReaderState, event: ReaderEvent): ReaderState {
  const clamp = (n: number) => Math.max(0, Math.min(Math.max(0, state.total - 1), n));
  switch (event.type) {
    case 'load':
      return { ...INITIAL_READER, status: 'loading' };
    case 'loaded':
      if (state.status !== 'loading') return state;
      return event.total > 0
        ? { status: 'playing', position: 0, total: event.total, finished: false, error: null }
        : { ...INITIAL_READER, error: 'nothing-to-read' };
    case 'failed':
      return { ...state, status: state.total > 0 && state.status !== 'loading' ? 'paused' : 'idle', error: event.error };
    case 'play':
      if (state.status === 'paused') return { ...state, status: 'playing', error: null };
      if (state.status === 'idle' && state.total > 0) return { ...state, status: 'playing', position: state.finished ? 0 : state.position, finished: false, error: null };
      return state;
    case 'pause':
      return state.status === 'playing' ? { ...state, status: 'paused' } : state;
    case 'stop':
      return { ...state, status: 'idle', position: 0, finished: false, error: null };
    case 'next':
    case 'prev': {
      if (!['playing', 'paused'].includes(state.status)) return state;
      const position = clamp(state.position + (event.type === 'next' ? 1 : -1));
      return position === state.position ? state : { ...state, position };
    }
    case 'seek':
      if (!['playing', 'paused', 'idle'].includes(state.status) || state.total === 0) return state;
      return { ...state, position: clamp(event.position), finished: false, status: state.status === 'idle' ? 'paused' : state.status };
    case 'item-ended':
      if (state.status !== 'playing') return state;
      return state.position + 1 < state.total
        ? { ...state, position: state.position + 1 }
        : { ...state, status: 'idle', position: 0, finished: true };
    case 'call':
      return state.status === 'playing' || state.status === 'paused' ? { ...state, status: 'conversation', error: null } : state;
    case 'resume':
      return state.status === 'conversation' ? { ...state, status: 'playing' } : state;
    case 'conversation-idle':
      return state.status === 'conversation' ? { ...state, status: 'paused' } : state;
    case 'interrupted':
      return state.status === 'playing' ? { ...state, status: 'paused' } : state;
    default:
      return state;
  }
}

/** Reading is under way (the bar shows its controls; the page keeps the screen on). */
export function readerActive(state: ReaderState): boolean {
  return state.status === 'playing' || state.status === 'paused' || state.status === 'conversation' || state.status === 'loading';
}

// ─── What was heard ──────────────────────────────────────────────────────────

/** The Reporter's name and the spellings speech engines give it. Not in the STT vocabulary — see `matchReporterCall`. */
export const REPORTER_NAMES = ['리포터', '레포터', 'reporter'];
const VOCATIVES = ['야', '아'];

export interface ReporterCall {
  /** What followed the name — the question, when there was one. */
  rest: string;
}

/**
 * Is this utterance a call to the Reporter? The name must open the utterance — alone ("리포터"), with a call
 * prefix ("헤이 리포터"), or as a vocative ("리포터야") — and end at a word boundary ("리포터들은 …" is a story).
 *
 * Unlike an operator's name, the bare name counts: the name is not in the STT vocabulary, so the engine does not
 * recite it on a cough. It is matched exactly as it sounds (no edit tolerance): one sound off is "리포트" (report),
 * a word reports are full of.
 */
export function matchReporterCall(text: string): ReporterCall | null {
  const c = compactWithPositions(text);
  if (!c.chars) return null;
  const boundaryAfter = (i: number) => i + 1 >= c.chars.length || /[\s\p{P}\p{S}]/u.test(c.norm.slice(c.end[i], c.start[i + 1]));
  const starts = [0, ...PREFIX_KEYS.filter((p) => c.chars.startsWith(p) && c.chars.length > p.length).map((p) => p.length)];
  for (const at of starts) {
    for (const name of REPORTER_NAMES) {
      const key = compactKey(name);
      if (at + key.length > c.chars.length) continue;
      if (editDistance(toJamo(c.chars.slice(at, at + key.length)), toJamo(key)) !== 0) continue;
      const last = at + key.length - 1;
      const vocative = last + 1 < c.chars.length && VOCATIVES.includes(c.chars[last + 1]) && boundaryAfter(last + 1);
      if (!boundaryAfter(last) && !vocative) continue;
      const tail = vocative ? last + 1 : last;
      return { rest: c.norm.slice(c.end[tail]).replace(/^[\s,.!?~…:;·\-]+/u, '').trim() };
    }
  }
  return null;
}

export type ReaderCommand = 'resume' | 'stop';

const RESUME_RE = /^(?:계속(?:해|해줘|해주세요|하자)?(?:읽어(?:줘|주세요|줄래)?)?|이어서(?:해|해줘|해주세요)?(?:읽어(?:줘|주세요|줄래)?)?|이어읽어(?:줘|주세요|줄래)?|다시읽어(?:줘|주세요|줄래)?|읽어(?:줘|주세요|줄래)?|continue|continuereading|keepreading|keepgoing|goon|resume|readon)(?:요|please)?$/;
const STOP_RE = /^(?:그만|그만해|그만해줘|그만하자|그만읽어|그만읽어줘|멈춰|멈춰줘|중지|중지해|끝|끝내|끝내줘|끝내자|이제됐어|됐어|stop|stopreading|thatsenough|enough)(?:요|please)?$/;

/**
 * "계속 읽어" / "그만" — only when that is all the person said. "계속 읽기 전에 하나만 물어볼게" is a question;
 * those go to the Reporter, which ends its answer with [[resume]] or [[stop]] when it hears the same wish in a sentence.
 */
export function readerCommand(text: string): ReaderCommand | null {
  const key = compactKey(text);
  if (!key || key.length > 24) return null;
  if (RESUME_RE.test(key)) return 'resume';
  if (STOP_RE.test(key)) return 'stop';
  return null;
}

/** Heard while reading: the reader's own voice coming back through the microphone, not the person. */
export function isReadingEcho(heard: string, reading: string): boolean {
  const h = compactKey(heard);
  return h.length >= 8 && compactKey(reading).includes(h);
}

export type UtteranceRoute =
  /** "리포터 …" while reading — suspend and talk; `question` is what followed the name. */
  | { kind: 'call'; question: string }
  /** A command in the conversation (or "리포터, 계속 읽어"). */
  | { kind: 'command'; command: ReaderCommand }
  /** A question in the conversation. */
  | { kind: 'question'; text: string }
  /** An operator's name ("헤이 자비스") — hand over to that operator. */
  | { kind: 'operator'; match: WakeMatch }
  | { kind: 'ignore' };

/**
 * What to do with one transcribed utterance. While reading only a call counts (and an operator's name, so the
 * operator stays reachable while this screen holds the microphone). In the conversation everything said is for the
 * Reporter, except fillers and the commands that end it.
 */
export function routeUtterance(
  text: string,
  context: { status: ReaderStatus; reading: string; operators: readonly WakeCandidate[] },
): UtteranceRoute {
  const heard = (text || '').trim();
  if (!heard || isFillerUtterance(heard)) return { kind: 'ignore' };
  const call = matchReporterCall(heard);
  if (context.status === 'playing') {
    if (call && !isReadingEcho(heard, context.reading)) {
      const command = call.rest ? readerCommand(call.rest) : null;
      if (command === 'resume') return { kind: 'ignore' }; // already reading
      if (command === 'stop') return { kind: 'command', command };
      return { kind: 'call', question: call.rest };
    }
    const operator = context.operators.length ? matchWake(heard, context.operators) : null;
    return operator ? { kind: 'operator', match: operator } : { kind: 'ignore' };
  }
  if (context.status === 'conversation') {
    const operator = !call && context.operators.length ? matchWake(heard, context.operators) : null;
    if (operator) return { kind: 'operator', match: operator };
    const said = call ? call.rest : heard;
    if (!said) return { kind: 'ignore' }; // the name again — already listening
    const command = readerCommand(said);
    return command ? { kind: 'command', command } : { kind: 'question', text: said };
  }
  return { kind: 'ignore' };
}

// ─── The Reporter's answer ───────────────────────────────────────────────────

const RESUME_MARKER_RE = /\[\[\s*resume\s*\]\]/gi;
const STOP_MARKER_RE = /\[\[\s*stop\s*\]\]/gi;

/** The answer without its end marker, and what the marker asks for (server: report-conversation-prompt.ts). */
export function splitAnswerMarker(answer: string): { text: string; then: ReaderCommand | null } {
  const raw = answer || '';
  const then: ReaderCommand | null = STOP_MARKER_RE.test(raw) ? 'stop' : RESUME_MARKER_RE.test(raw) ? 'resume' : null;
  STOP_MARKER_RE.lastIndex = 0;
  RESUME_MARKER_RE.lastIndex = 0;
  return { text: raw.replace(STOP_MARKER_RE, '').replace(RESUME_MARKER_RE, '').trim(), then };
}

/** No word for this long in the conversation (not counting a pending answer or one being read) → back to paused. */
export const CONVERSATION_IDLE_MS = 60_000;
/** An answer that has not come by then is reported as late; the person can ask again or go on reading. */
export const ANSWER_LATE_MS = 120_000;
