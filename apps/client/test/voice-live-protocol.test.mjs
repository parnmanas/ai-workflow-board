import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveProtocol } from '../src/voice/liveProtocol.ts';
import { startLiveConversation } from '../src/voice/liveConversation.ts';
import { api } from '../src/api.ts';

function instrument(provider) {
  const events = [], sent = [], requests = [];
  const { receive } = createLiveProtocol(provider, {
    onTranscript: (...text) => events.push(text),
    onDelegate: async request => { requests.push(request); return 'Accepted for review.'; },
  }, {
    active: () => true,
    connected() { events.push('ready'); },
    ended(error) { events.push(error?.message ?? 'ended'); },
    player: { append: (...audio) => events.push(audio), interrupt: () => { events.push('interrupted'); return { item: 'i', ms: 450 }; } },
  });
  return { events, sent, requests, receive: msg => receive(JSON.stringify(msg), result => sent.push(result)) };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('GPT-Live uses structured Responses calls with corrected details across turns, exactly once', async () => {
  const c = instrument('openai');
  const response = event => c.receive({ type: 'response.event', delegation_id: 'd', event });
  const phone = { destination: '+442079460000', objective: '목요일 두 명 예약', conditions: '오후 일곱 시 이후' };
  const call = { type: 'function_call', call_id: 'a', name: 'prepare_phone_call', arguments: JSON.stringify(phone) };
  c.receive({ type: 'session.started' });
  c.receive({ type: 'session.input_transcript.delta', delta: '호텔에 전화해 줘' });
  c.receive({ type: 'session.output_transcript.delta', delta: '시간은요?' });
  c.receive({ type: 'session.input_transcript.delta', delta: '아까 말한 금요일 말고 목요일 저녁.' });
  response({ type: 'response.created', response: { id: 'r1' } });
  response({ type: 'response.output_item.done', item: call });
  response({ type: 'response.output_item.done', item: call });
  assert.equal(c.requests.length, 0);
  response({ type: 'response.completed', response: { id: 'r1', output: [] } });
  response({ type: 'response.completed', response: { id: 'r1', output: [] } });
  await tick();
  assert.deepEqual(c.requests.map(x => JSON.parse(x)), [{ type: 'prepare_phone_call', ...phone }]);
  assert.deepEqual(c.sent.map(x => x.type), ['response.item.create', 'response.create']);
  assert.deepEqual(c.sent[0].item, { type: 'function_call_output', call_id: 'a', output: 'Accepted for review.' });
  response({ type: 'response.created', response: { id: 'r2' } });
  response({ type: 'response.output_item.done', item: { ...call, call_id: 'cancelled' } });
  response({ type: 'response.failed', response: { id: 'r2' } });
  response({ type: 'response.created', response: { id: 'r3' } });
  response({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'b', name: 'ask_awb_operator', arguments: '{"request":"Check ticket status"}' } });
  response({ type: 'response.completed', response: { id: 'r3' } });
  await tick();
  assert.equal(c.requests.length, 2);
  assert.equal(c.requests[1], 'Check ticket status');
});

test('Gemini plays inline audio, interrupts and returns tool results for reviewed drafts', async () => {
  const c = instrument('gemini');
  c.receive({ setupComplete: {} });
  c.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'AAA=', mimeType: 'audio/pcm;rate=24000' } }] } } });
  c.receive({ serverContent: { interrupted: true } });
  const call = { id: 'r', name: 'prepare_phone_call', args: { destination: '01012345678', objective: '예약' } };
  c.receive({ toolCall: { functionCalls: [call, call] } });
  await tick();
  assert.deepEqual(c.events, ['ready', ['AAA=', 24000], 'interrupted']);
  assert.equal(c.requests.length, 1);
  assert.equal(JSON.parse(c.requests[0]).objective, '예약');
  assert.equal(c.sent[0].toolResponse.functionResponses[0].id, 'r');
});

test('Eleven Realtime handles barge-in and ignores unplayed audio from the interrupted item', async () => {
  const c = instrument('elevenlabs');
  c.receive({ type: 'session.created' });
  const audio = { type: 'response.output_audio.delta', item_id: 'i', delta: 'AAA=' };
  c.receive(audio);
  c.receive({ type: 'input_audio_buffer.speech_started' });
  c.receive(audio);
  c.receive({ type: 'response.function_call_arguments.done', response_id: 'r', call_id: 'f', name: 'ask_awb_operator', arguments: JSON.stringify({ request: 'Is it done?' }) });
  await tick();
  assert.deepEqual(c.events, ['ready', ['AAA=', 24000, 'i'], 'interrupted']);
  assert.equal(c.sent[0].audio_end_ms, 450);
  assert.deepEqual(c.requests, ['Is it done?']);
  assert.equal(c.sent[1].item.call_id, 'f');
  assert.equal(c.sent.length, 2, 'do not create another response while the function-call turn is still active');
  c.receive({ type: 'response.done', response: { id: 'r', status: 'completed' } });
  assert.equal(c.sent[2].type, 'response.create');
});

test('every provider can look somebody up, with a short question', async () => {
  const query = '김도현'.repeat(100), ask = JSON.stringify({ type: 'find_contact', query: query.slice(0, 200) });
  const openai = instrument('openai'), gemini = instrument('gemini'), eleven = instrument('elevenlabs');
  const call = { type: 'function_call', call_id: 'a', name: 'find_contact', arguments: JSON.stringify({ query }) };
  for (const event of [{ type: 'response.created', response: { id: 'r' } }, { type: 'response.output_item.done', item: call }, { type: 'response.completed', response: { id: 'r' } }]) openai.receive({ type: 'response.event', delegation_id: 'd', event });
  gemini.receive({ toolCall: { functionCalls: [{ id: 'a', name: 'find_contact', args: { query } }, { id: 'b', name: 'find_contact', args: {} }] } });
  eleven.receive({ type: 'response.function_call_arguments.done', response_id: 'r', call_id: 'a', name: 'find_contact', arguments: JSON.stringify({ query }) });
  await tick();
  for (const { requests } of [openai, gemini, eleven]) assert.deepEqual(requests, [ask]);
});

function replace(t, object, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(object, name);
  Object.defineProperty(object, name, { configurable: true, writable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(object, name, descriptor);
    else delete object[name];
  });
}

test('ending before microphone permission settles releases the later track without negotiating', async t => {
  let grant, releases = 0, closed = 0;
  replace(t, navigator, 'mediaDevices', { getUserMedia: () => new Promise(resolve => { grant = resolve; }) });
  replace(t, globalThis, 'AudioContext', class {
    async resume() {}
    async close() { closed++; }
  });
  const create = t.mock.method(api, 'createLiveVoiceSession', async () => { throw new Error('unexpected'); });
  const abort = new AbortController();
  const session = startLiveConversation({ provider: 'gemini', signal: abort.signal });
  abort.abort();
  await assert.rejects(session, { name: 'AbortError' });
  grant({ getTracks: () => [{ stop() { releases++; } }] });
  await tick();
  assert.equal(releases, 1);
  assert.equal(closed, 1);
  assert.equal(create.mock.callCount(), 0);
});

for (const provider of ['gemini', 'elevenlabs']) {
  test(provider + ' starts microphone streaming after negotiation and releases resources on hangup', async t => {
    const messages = [];
    let ws, capture, sounding = false, trackStopped = false;
    const node = () => ({ connect(target) { return target; }, disconnect() {} });
    replace(t, navigator, 'mediaDevices', { getUserMedia: async () => ({
      getTracks: () => [{ stop() { trackStopped = true; } }],
    }) });
    replace(t, globalThis, 'AudioContext', class {
      audioWorklet = { async addModule(path) { assert.equal(path, '/voice/pcm-capture.js'); } };
      destination = {};
      async resume() { sounding = true; }
      async close() { sounding = false; }
      createGain() { return { ...node(), gain: { value: 1 } }; }
      createMediaStreamSource() { return node(); }
    });
    replace(t, globalThis, 'AudioWorkletNode', class {
      constructor() { capture = { ...node(), port: { close() {} } }; return capture; }
    });
    replace(t, globalThis, 'WebSocket', class {
      static OPEN = 1;
      readyState = 1;
      send(data) { messages.push(JSON.parse(data)); }
      close() { this.readyState = 3; }
      constructor(url, protocols) {
        if (provider === 'elevenlabs') assert.ok(protocols.includes('openai-insecure-api-key.temporary'));
        ws = this;
      }
    });
    t.mock.method(api, 'createLiveVoiceSession', async () => provider === 'gemini'
      ? { provider, url: 'wss://generativelanguage.googleapis.com/ws', setup: { model: 'models/gemini-3.8-live' } }
      : { provider, url: 'wss://api.elevenlabs.io/v1/convai/realtime', token: 'temporary' });
    const abort = new AbortController();
    const session = startLiveConversation({ provider, signal: abort.signal });
    await tick();
    ws.onopen();
    const before = messages.length;
    capture.port.onmessage({ data: new Uint8Array([0, 1]).buffer });
    assert.equal(messages.length, before);
    ws.onmessage({ data: JSON.stringify(provider === 'gemini' ? { setupComplete: {} } : { type: 'session.created' }) });
    const connection = await session;
    capture.port.onmessage({ data: new Uint8Array([0, 1]).buffer });
    assert.equal(provider === 'gemini' ? messages.at(-1).realtimeInput.audio.data : messages.at(-1).audio, 'AAE=');
    assert.equal(sounding, true);
    connection.stop();
    assert.equal(ws.readyState, 3);
    assert.equal(trackStopped, true);
    assert.equal(sounding, false);
  });
}

test('OpenAI browser attaches the mic to WebRTC, waits for session.started and finalizes the channel', async t => {
  let peer, channel, micStopped = false;
  const track = { stop() { micStopped = true; } };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  replace(t, navigator, 'mediaDevices', { getUserMedia: async () => stream });
  replace(t, globalThis, 'AudioContext', class { async resume() {} async close() {} });
  replace(t, globalThis, 'RTCPeerConnection', class {
    iceGatheringState = 'complete';
    constructor() { peer = this; }
    addTrack(added, from) { assert.equal(added, track); assert.equal(from, stream); }
    createDataChannel(name) { assert.equal(name, 'oai-events'); return channel = { readyState: 'open', send(data) { this.last = JSON.parse(data); } }; }
    async createOffer() { return { type: 'offer', sdp: 'v=0-offer' }; }
    async setLocalDescription(offer) { this.localDescription = offer; }
    async setRemoteDescription(answer) { this.answer = answer; }
    close() { this.closed = true; }
  });
  t.mock.method(api, 'createLiveVoiceSession', async (model, sdp) => {
    assert.equal(model, 'openai'); assert.equal(sdp, 'v=0-offer'); return { provider: model, sdp: 'v=0-answer' };
  });
  const session = startLiveConversation({ provider: 'openai', signal: new AbortController().signal });
  await tick();
  assert.deepEqual(peer.answer, { type: 'answer', sdp: 'v=0-answer' });
  channel.onmessage({ data: JSON.stringify({ type: 'session.started' }) });
  (await session).stop();
  assert.equal(micStopped, true);
  assert.deepEqual(channel.last, { type: 'session.close' });
  channel.onmessage({ data: JSON.stringify({ type: 'session.closed' }) });
  assert.equal(peer.closed, true);
});
