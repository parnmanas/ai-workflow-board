// Feed synthetic PCM through the production adapter. No provider, microphone or secret is involved.
import { EventEmitter } from 'node:events';
import { openAiRealtimeTts } from '../../src/modules/voice/providers/openai-realtime.ts';

export async function testSpeechMp3(seconds = 2) {
  const pcm = Buffer.alloc(Math.round(24000 * seconds) * 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(8000 * Math.sin(2 * Math.PI * i * 440 / 24000), i * 2);
  class Socket extends EventEmitter {
    readyState = 1;
    constructor() {
      super();
      queueMicrotask(() => this.message({ type: 'session.created' }));
    }
    message(event) { this.emit('message', Buffer.from(JSON.stringify(event)), false); }
    send(data) {
      if (JSON.parse(data).type !== 'response.create') return;
      this.message({ type: 'response.created', response: { id: 'tone' } });
      this.message({ type: 'response.output_audio.delta', response_id: 'tone', delta: pcm.toString('base64') });
      this.message({ type: 'response.output_audio.done', response_id: 'tone' });
      this.message({ type: 'response.done', response: { id: 'tone', status: 'completed' } });
    }
    close() { this.readyState = 3; }
  }
  const out = await openAiRealtimeTts.synthesize({ text: 'Test.', model: openAiRealtimeTts.defaultModel, voice: 'marin' },
    { config: { keys: { 'openai-realtime': 'fake' } }, realtimeSocket: Socket });
  return out.audio;
}
