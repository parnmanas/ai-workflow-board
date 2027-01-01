import type { LiveAudioPlayer } from './liveAudio';

export type LiveProvider = 'openai' | 'gemini' | 'elevenlabs';
export interface LiveCallbacks {
  onTranscript?: (role: 'user' | 'assistant', text: string, partial: boolean) => void;
  onDelegate?: (request: string) => Promise<string>;
}
interface Lifecycle {
  connected(): void;
  ended(error?: Error): void;
  active(): boolean;
  player: Pick<LiveAudioPlayer, 'append' | 'interrupt'>;
}
type Send = (event: unknown) => void;

function toolRequest(name: unknown, args: any): string | undefined {
  if (name === 'ask_awb_operator' && typeof args?.request === 'string') return args.request.slice(0, 8000);
  if (name === 'prepare_phone_call' && typeof args?.destination === 'string' && typeof args?.objective === 'string') {
    return JSON.stringify({ type: name, destination: args.destination.slice(0, 40), objective: args.objective.slice(0, 2000),
      conditions: typeof args.conditions === 'string' ? args.conditions.slice(0, 1500) : '' });
  }
  if (name === 'find_contact' && typeof args?.query === 'string') return JSON.stringify({ type: name, query: args.query.slice(0, 200) });
}

export function createLiveProtocol(provider: LiveProvider, callbacks: LiveCallbacks, lifecycle: Lifecycle) {
  const processed = new Set<string>();
  const cancelled = new Set<string>();
  const responses = new Map<string, { id: string; calls: Map<string, string | undefined> }>();
  let cancelledItem = '';
  const toolTurns = new Map<string, { pending: number; finished: boolean }>();
  function delegate(id: string, request: string | undefined, sendResult: (text: string) => void) {
    if (!id || processed.has(id) || cancelled.has(id)) return;
    processed.add(id);
    void Promise.resolve().then(async () => {
      if (!lifecycle.active() || cancelled.has(id)) return;
      let result = 'No AWB operator or phone action is available in this conversation.';
      if (request && callbacks.onDelegate) {
        try { result = await callbacks.onDelegate(request); }
        catch { result = 'AWB could not complete this request.'; }
      }
      if (lifecycle.active() && !cancelled.has(id)) sendResult(result.slice(0, 1200));
    }).catch(() => lifecycle.ended(new Error('Could not return the live voice tool result.')));
  }

  function openAi(event: any, send: Send) {
    switch (event.type) {
      case 'session.started': lifecycle.connected(); break;
      case 'session.closed': lifecycle.ended(); break;
      case 'session.input_transcript.delta':
        if (typeof event.delta === 'string') callbacks.onTranscript?.('user', event.delta, true);
        break;
      case 'session.output_transcript.delta':
        if (typeof event.delta === 'string') callbacks.onTranscript?.('assistant', event.delta, true);
        break;
      case 'response.event': {
        const id = event.delegation_id, nested = event.event;
        if (typeof id !== 'string' || !nested) break;
        const group = responses.get(id);
        if (nested.type === 'response.created' && typeof nested.response?.id === 'string') {
          if (group?.id !== nested.response.id) responses.set(id, { id: nested.response.id, calls: new Map() });
          break;
        }
        if (!group) break;
        if (nested.type === 'response.output_item.done') {
          const item = nested.item;
          if (item?.type !== 'function_call' || typeof item.call_id !== 'string' || !item.call_id ||
            (item.status && item.status !== 'completed') || processed.has(item.call_id)) break;
          let args;
          try { args = JSON.parse(item.arguments); } catch { /* report an unavailable request */ }
          group.calls.set(item.call_id, toolRequest(item.name, args));
        } else if (nested.response?.id === group.id && ['response.completed', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(nested.type)) {
          responses.delete(id);
          if (nested.type !== 'response.completed') break;
          let remaining = group.calls.size;
          for (const [callId, request] of group.calls) {
            delegate(callId, request, output => {
              send({ type: 'response.item.create', event_id: crypto.randomUUID(), item: { type: 'function_call_output', call_id: callId, output } });
              if (--remaining === 0) send({ type: 'response.create', event_id: crypto.randomUUID() });
            });
          }
        }
        break;
      }
    }
  }

  function gemini(event: any, send: Send) {
    if (event.setupComplete) lifecycle.connected();
    const content = event.serverContent;
    if (content?.interrupted) lifecycle.player.interrupt();
    for (const part of content?.modelTurn?.parts ?? []) {
      const audio = part.inlineData;
      if (audio?.data && audio.mimeType?.startsWith('audio/pcm')) {
        const rate = Number(/rate=(\d+)/.exec(audio.mimeType)?.[1] || 24000);
        lifecycle.player.append(audio.data, rate);
      }
    }
    if (content?.inputTranscription?.text) callbacks.onTranscript?.('user', content.inputTranscription.text, true);
    if (content?.outputTranscription?.text) callbacks.onTranscript?.('assistant', content.outputTranscription.text, true);
    for (const id of event.toolCallCancellation?.ids ?? []) cancelled.add(id);
    for (const call of event.toolCall?.functionCalls ?? []) {
      if (typeof call.id !== 'string') continue;
      delegate(call.id, toolRequest(call.name, call.args), result => send({
        toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: { result } }] },
      }));
    }
  }

  function eleven(event: any, send: Send) {
    const resumeAfterTools = (responseId: string) => {
      const turn = toolTurns.get(responseId);
      if (turn?.finished && turn.pending === 0) {
        toolTurns.delete(responseId);
        send({ type: 'response.create' });
      }
    };
    switch (event.type) {
      case 'session.created': lifecycle.connected(); break;
      case 'response.output_audio.delta':
      case 'response.audio.delta':
        if (event.item_id !== cancelledItem && typeof event.delta === 'string') lifecycle.player.append(event.delta, 24000, event.item_id);
        break;
      case 'input_audio_buffer.speech_started': {
        const pending = lifecycle.player.interrupt();
        if (pending) {
          cancelledItem = pending.item;
          send({ type: 'conversation.item.truncate', item_id: pending.item, content_index: 0, audio_end_ms: pending.ms });
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.completed':
        if (typeof event.transcript === 'string') callbacks.onTranscript?.('user', event.transcript, false);
        break;
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        if (typeof event.transcript === 'string') callbacks.onTranscript?.('assistant', event.transcript, false);
        break;
      case 'response.function_call_arguments.done': {
        const id = event.call_id;
        if (typeof id !== 'string' || processed.has(id)) break;
        const responseId = typeof event.response_id === 'string' ? event.response_id : '';
        if (responseId) {
          const turn = toolTurns.get(responseId) ?? { pending: 0, finished: false };
          turn.pending++;
          toolTurns.set(responseId, turn);
        }
        let args;
        try { args = JSON.parse(event.arguments); } catch { /* send failure to the model */ }
        delegate(id, toolRequest(event.name, args), result => {
          send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: id, output: result } });
          const turn = toolTurns.get(responseId);
          if (turn) { turn.pending--; resumeAfterTools(responseId); }
          else if (!responseId) send({ type: 'response.create' });
        });
        break;
      }
      case 'response.done': {
        const id = event.response?.id;
        const turn = toolTurns.get(id);
        if (!turn) break;
        if (event.response.status === 'cancelled' || event.response.status === 'failed') toolTurns.delete(id);
        else { turn.finished = true; resumeAfterTools(id); }
        break;
      }
    }
  }
  return {
    receive(data: string | ArrayBuffer, send: Send) {
      if (!lifecycle.active()) return;
      try {
        const event = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
        if (event.type === 'error' || event.error) {
          lifecycle.ended(new Error('The live voice provider rejected the session or audio.'));
        } else if (provider === 'openai') openAi(event, send);
        else if (provider === 'gemini') gemini(event, send);
        else eleven(event, send);
      } catch { lifecycle.ended(new Error('Invalid live voice event.')); }
    },
  };
}
