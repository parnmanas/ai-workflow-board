/**
 * What the answering agent gets with a question about a report (docs/reports.md "리포터 대화").
 *
 * The person was listening to the report and called "리포터"; their question goes to the agent as a chat message.
 * The first question of a conversation carries the whole context — the report, the topic and its instructions,
 * the previous editions, where the listener stopped, and how to answer. Later questions carry one short line:
 * Claude keeps the room's session, and a CLI that starts fresh per message gets the room history and can read the
 * report again with `get_report`.
 *
 * The context travels inside a marked block in front of the question. The screen shows only what the person said:
 * `stripConversationContext` removes the block.
 */

export const CONTEXT_OPEN = '[AWB report conversation]';
export const CONTEXT_CLOSE = '[/AWB report conversation]';

/** The agent ends its answer with one of these when the listener wants the reading to go on or to end. */
export const RESUME_MARKER = '[[resume]]';
export const STOP_MARKER = '[[stop]]';

/** More than this of the body goes by `get_report` instead (the room message has a ceiling). */
export const CONTEXT_BODY_CHARS = 60_000;
const PREVIOUS_SUMMARY_CHARS = 600;
const READING_TEXT_CHARS = 600;

export interface ConversationReport {
  id: string;
  title: string;
  summary: string;
  body: string;
  finished_at: Date | null;
}

export interface ConversationReading {
  /** 1-based paragraph the listener stopped at, and how many there are. */
  unit: number | null;
  total: number | null;
  /** That paragraph as it was read aloud. */
  text: string;
}

export interface ConversationContextInput {
  topicId: string;
  topicName: string;
  instructions: string;
  ownerName: string;
  report: ConversationReport;
  /** Earlier finished editions of the topic, newest first. */
  previous: Array<Omit<ConversationReport, 'body'>>;
  reading: ConversationReading | null;
}

function day(value: Date | null): string {
  return value ? new Date(value).toISOString().slice(0, 10) : '';
}

function clip(text: string, max: number): string {
  const t = (text || '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function readingLine(reading: ConversationReading | null): string | null {
  if (!reading || (!reading.text && !reading.unit)) return null;
  const where = reading.unit && reading.total ? `paragraph ${reading.unit} of ${reading.total}` : 'a paragraph';
  return reading.text
    ? `The listener stopped the reading at ${where}: "${clip(reading.text, READING_TEXT_CHARS)}"`
    : `The listener stopped the reading at ${where}.`;
}

/** The full context, in front of the first question of a conversation. */
export function buildConversationContext(input: ConversationContextInput): string {
  const r = input.report;
  const body = r.body.length > CONTEXT_BODY_CHARS
    ? `${r.body.slice(0, CONTEXT_BODY_CHARS)}\n\n[… the report continues — read the rest with get_report]`
    : r.body;
  const lines: string[] = [
    CONTEXT_OPEN,
    'The person in this room is listening to an AWB report read aloud. They interrupted it by saying "리포터" (Reporter) and are now talking with you about it by voice. You are the Reporter.',
    '',
    `**Topic:** ${input.topicName} (topic id \`${input.topicId}\`, owner ${input.ownerName || 'unknown'})`,
    `**This report:** ${r.title || '(untitled)'} — ${day(r.finished_at)} (report id \`${r.id}\`)`,
  ];
  const where = readingLine(input.reading);
  if (where) lines.push(`**Where they stopped:** ${where.replace(/^The listener stopped the reading at /, '')}`);
  lines.push('', '## What the topic owner asked the reports to cover', '', input.instructions.trim() || '(no instructions)', '');
  if (input.previous.length) {
    lines.push('## Earlier editions (newest first)', '');
    for (const p of input.previous) {
      lines.push(`- ${p.title || '(untitled)'} — ${day(p.finished_at)} (report id \`${p.id}\`)${p.summary ? `: ${clip(p.summary, PREVIOUS_SUMMARY_CHARS)}` : ''}`);
    }
    lines.push('', 'Their full text is `get_report` with the report id.', '');
  }
  lines.push(
    '## How to answer',
    '',
    '1. Answer by calling the AWB MCP tool `send_chat_room_message` in this room. Only what you send there is read to the person.',
    '2. The answer is heard, not read: start with one to three short spoken sentences that answer the question. Put any detail after a blank line — that part is shown on the screen, not read aloud. No tables or code in the spoken part.',
    '3. Keep apart what the report says, what you checked just now, and what you are guessing. Say which is which — for example "the report says …", "I checked: … (source)", "my guess is …". Never present a guess as a fact. If you look something up, name the source.',
    '4. Do not change anything: no tickets, no report or topic changes, no messages elsewhere. Only answer.',
    `5. When the person asks to go on with the reading ("계속 읽어", "continue"), answer in a few words and end with ${RESUME_MARKER}. When they want to stop listening ("그만", "stop"), answer in a few words and end with ${STOP_MARKER}. Otherwise use neither.`,
    '6. Answer in the language the person speaks.',
    '',
    '## The report',
    '',
    body.trim(),
    CONTEXT_CLOSE,
  );
  return lines.join('\n');
}

/** One line in front of a later question: the report and where they are now. */
export function buildFollowUpContext(input: { reportId: string; reportTitle: string; reading: ConversationReading | null }): string {
  const where = readingLine(input.reading);
  return [
    CONTEXT_OPEN,
    `Still about the report "${input.reportTitle || '(untitled)'}" (report id \`${input.reportId}\`; \`get_report\` reads it again). Answer with \`send_chat_room_message\` as before: spoken sentences first, report / checked / guess kept apart, ${RESUME_MARKER} or ${STOP_MARKER} at the end only when asked to go on or stop.${where ? ` ${where}` : ''}`,
    CONTEXT_CLOSE,
  ].join('\n');
}

export function withContext(context: string, question: string): string {
  return `${context}\n\n${question.trim()}`;
}

/** What the person said, without the context block the server put in front of it. */
export function stripConversationContext(content: string): string {
  const text = content || '';
  if (!text.startsWith(CONTEXT_OPEN)) return text;
  const end = text.indexOf(CONTEXT_CLOSE);
  if (end < 0) return text;
  return text.slice(end + CONTEXT_CLOSE.length).replace(/^\s+/, '');
}
