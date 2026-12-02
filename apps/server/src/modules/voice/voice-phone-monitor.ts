import { randomUUID } from 'node:crypto';
import { WebSocket } from 'undici';
import { readResult } from './voice-phone-providers';
import type { PhoneOutcome, PhoneStatus } from '../../entities/VoicePhoneCall';

export interface LivePhoneEvents {
  status(status: PhoneStatus): Promise<void>;
  result(outcome: PhoneOutcome, summary: string, callId: string): Promise<void>;
  finish(): Promise<void>;
  disconnected(interrupted: boolean): void;
}

/** Only forwarded tool/transport events are consumed. Audio and transcripts are never persisted. */
export function monitorOpenAiCall(
  ref: string,
  apiKey: string,
  events: LivePhoneEvents,
  connect = (url: string, key: string) => new WebSocket(url, { headers: { Authorization: 'Bearer ' + key } }),
): () => void {
  const socket = connect(
    'wss://api.openai.com/v1/live/sessions/' + encodeURIComponent(ref) + '/attach',
    apiKey,
  );
  let closed = false;
  let shuttingDown = false;
  let chain = Promise.resolve();
  const seen = new Set<string>();
  const close = () => {
    shuttingDown = true;
    socket.close();
  };
  const handle = async (event: any) => {
    if (event.session_id && event.session_id !== ref) return;
    if (event.type === 'transport.answered') await events.status('connected');
    if (event.type === 'transport.failed') {
      await events.status('failed');
      closed = true;
    }
    if (event.type === 'session.closed') {
      // session.closed can follow transport.failed; don't erase the failure.
      if (!closed) await events.status('ended');
      closed = true;
      socket.close();
    }
    const item = event.event?.item;
    if (
      event.type !== 'response.event' ||
      event.event?.type !== 'response.output_item.done' ||
      item?.type !== 'function_call' ||
      typeof item.call_id !== 'string' ||
      seen.has(item.call_id)
    )
      return;
    if (item.name === 'finish_call') {
      await events.finish();
      seen.add(item.call_id);
      return;
    }
    if (item.name !== 'record_outcome') return;
    let args: unknown;
    try {
      args = JSON.parse(item.arguments);
    } catch {
      args = null;
    }
    const result = readResult(args);
    if (result) await events.result(result.outcome, result.summary, item.call_id);
    seen.add(item.call_id);
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(
      JSON.stringify({
        type: 'response.item.create',
        event_id: randomUUID(),
        item: {
          type: 'function_call_output',
          call_id: item.call_id,
          output: JSON.stringify({ recorded: !!result }),
        },
      }),
    );
    socket.send(JSON.stringify({ type: 'response.create', event_id: randomUUID() }));
  };
  socket.addEventListener('message', (message) => {
    if (typeof message.data !== 'string') return;
    let event: any;
    try {
      event = JSON.parse(message.data);
    } catch {
      return;
    }
    // Function results must commit before the model continues or the close event is handled.
    chain = chain.then(() => handle(event)).catch(() => socket.close());
  });
  socket.addEventListener('error', () => socket.close());
  socket.addEventListener('close', () => {
    void chain
      .then(async () => {
        if (!closed && !shuttingDown) await events.status('unknown');
      })
      .catch(() => undefined)
      .finally(() => events.disconnected(!closed && !shuttingDown));
  });
  return close;
}
