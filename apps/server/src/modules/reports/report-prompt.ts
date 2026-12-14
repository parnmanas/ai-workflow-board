/**
 * The opening message of a report run (docs/reports.md "실행").
 *
 * The run's agent gets everything in this one message: the topic, the owner's
 * instructions, the previous report's summary, and how to hand the result back
 * (`submit_report` / `fail_report`). The chat broadcast path does not apply a
 * RuntimeSpec role_prompt, so nothing may live elsewhere.
 */

export interface ReportPromptPrevious {
  id: string;
  title: string;
  summary: string;
  body: string;
  finished_at: Date | null;
}

export interface ReportPromptInput {
  reportId: string;
  topicId: string;
  topicName: string;
  instructions: string;
  trigger: 'schedule' | 'manual';
  /** Wall-clock "now" in the topic's zone, e.g. "2026-12-14 09:00". */
  localNow: string;
  deadline: string;
  timezone: string;
  /** Human cadence, e.g. "every Monday 09:00". */
  cadence: string;
  ownerName: string;
  previous: ReportPromptPrevious | null;
  /** Older editions (newest first), titles only. */
  earlier: Array<{ title: string; finished_at: Date | null }>;
}

/** Excerpt kept short: the summary is the context; the full text is one get_report away. */
const PREVIOUS_EXCERPT_CHARS = 1500;

function day(value: Date | null): string {
  return value ? new Date(value).toISOString().slice(0, 10) : '';
}

export function buildReportPrompt(input: ReportPromptInput): string {
  const lines: string[] = [
    'You are writing a scheduled report for AWB (AI Workflow Board).',
    '',
    `**Report id:** \`${input.reportId}\``,
    `**Topic:** ${input.topicName}`,
    `**Topic id:** \`${input.topicId}\``,
    `**Run:** ${input.trigger === 'manual' ? 'requested now by a reader' : 'scheduled'} · ${input.localNow} (${input.timezone})`,
    `**Submit before:** ${input.deadline} (UTC). Reserve time for writing and delivery. If research takes too long, narrow the scope and note the gaps.`,
    `**Cadence:** ${input.cadence}`,
    `**Owner:** ${input.ownerName}`,
    '',
    '## Instructions from the topic owner',
    '',
    input.instructions.trim() || '(none — write a useful report on the topic)',
    '',
  ];

  if (input.previous) {
    const p = input.previous;
    const context = p.summary.trim()
      || (p.body.length > PREVIOUS_EXCERPT_CHARS ? `${p.body.slice(0, PREVIOUS_EXCERPT_CHARS)}…` : p.body);
    lines.push(
      '## Previous report',
      '',
      `${p.title || '(untitled)'} — ${day(p.finished_at)}`,
      '',
      context.trim(),
      '',
      `Build on it: say what changed since then instead of repeating it. The full text is \`get_report\` with report_id \`${p.id}\`.`,
    );
    if (input.earlier.length) {
      lines.push(`Earlier editions: ${input.earlier.map(e => `${e.title || '(untitled)'} (${day(e.finished_at)})`).join('; ')} — \`list_reports\` with topic_id \`${input.topicId}\`.`);
    }
    lines.push('');
  } else {
    lines.push('This is the first report on this topic.', '');
  }

  lines.push(
    '## How to deliver',
    '',
    '1. Research and write the report in Markdown, following the instructions above. Write in the language of the instructions unless they ask otherwise. Cite sources as links where you used them.',
    `2. Before replying in chat, call the AWB MCP tool \`submit_report\` (\`mcp__awb__submit_report\`) exactly once with \`report_id\` \`${input.reportId}\`, a short \`title\` for this edition, a 2–3 sentence \`summary\`, the full report as \`body_markdown\`, and \`model\` (the model you are running as, if you know it).`,
    `3. If you cannot produce the report, call \`fail_report\` (\`mcp__awb__fail_report\`) with \`report_id\` \`${input.reportId}\` and a short \`reason\` instead.`,
    '',
    'AWB stores the report and notifies its readers. Do not save it to files or tickets, and do not create tickets. If you are asked to reply in this room, a one-line confirmation is enough — the report itself goes only through `submit_report`.',
  );
  return lines.join('\n');
}
