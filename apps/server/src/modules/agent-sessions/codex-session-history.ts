import type { AgentSessionEventRecord as Event } from '../../common/types/agent-sessions';

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return; }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function isAcceptedOutput(event: Event | undefined): boolean {
  return event?.type === 'tool_update' && event.payload.status === 'completed'
    && typeof event.payload.tool_call_id === 'string' && !!event.payload.tool_call_id
    && object(event.payload.output)?.accepted === true;
}

// Until 1.6.390 a Codex notification came back as two tool rows. Restore it
// before the web and MCP histories diverge. Never infer delivery from the
// call alone (the call itself can be completed even on a rejected send).
export function restoreCodexNotices(events: Event[]): Event[] {
  const calls = new Map<string, Event>();
  const replies = new Map<Event, Event>();
  const consumed = new Set<Event>();
  for (const event of events) {
    const id = event.payload.tool_call_id;
    if (typeof id !== 'string' || !id) continue;
    if (event.type === 'tool_call' && event.payload.title === 'send_message_to_user_async'
        && event.payload.status !== 'failed') {
      calls.set(id, event);
    } else if (event.type === 'tool_update') {
      const call = calls.get(id);
      if (!call || call.turn_id !== event.turn_id || !isAcceptedOutput(event)) continue;
      const text = object(call.payload.input)?.message;
      if (typeof text !== 'string' || !text.trim()) continue;
      replies.set(call, { ...call, type: 'text', payload: { text, message_id: id, delivery: 'async' } });
      consumed.add(event);
    }
  }
  if (!replies.size) return events;
  return events.filter(event => !consumed.has(event)).map(event => replies.get(event) ?? event);
}
