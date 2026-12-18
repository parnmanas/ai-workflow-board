import type { CliAsyncQuestion } from '../cli-module.js';

/** Codex records request_user_input_async as an AgentMessage with a stable call ID. */
export function codexAsyncQuestion(record: any): CliAsyncQuestion | null {
  const item = record?.payload?.item;
  if (record?.type !== 'event_msg' || record.payload?.type !== 'item_completed'
    || item?.type !== 'AgentMessage' || item.delivery !== 'async'
    || typeof item.id !== 'string' || !item.id || !Array.isArray(item.questions) || !item.questions.length) return null;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const titles: string[] = [];
  for (const [i, question] of item.questions.slice(0, 3).entries()) {
    if (typeof question?.title !== 'string' || !question.title.trim()) continue;
    const name = `q_${i + 1}`;
    const title = question.title.trim().slice(0, 2000);
    const options = Array.isArray(question.options)
      ? [...new Set(question.options.filter((v: unknown) => typeof v === 'string' && v).map((v: string) => v.slice(0, 500)))].slice(0, 12)
      : [];
    properties[name] = options.length ? {
      type: 'string', title,
      oneOf: [...options.map((value) => ({ const: value, title: value })), { const: '__other__', title: 'Other / 직접 입력' }],
    } : { type: 'string', title };
    if (options.length) properties[`${name}_note`] = { type: 'string', title: 'Additional answer / 직접 입력' };
    titles.push(title);
    required.push(name);
  }
  const echoText = Array.isArray(item.content)
    ? item.content.filter((part: any) => part?.type === 'Text' && typeof part.text === 'string').map((part: any) => part.text).join('\n')
    : '';
  return required.length ? {
    id: item.id.slice(0, 180), toolCallId: item.id.slice(0, 180), echoText: echoText.length <= 16_000 ? echoText : '',
    message: titles.join('\n'), schema: { type: 'object', properties, required },
  } : null;
}
