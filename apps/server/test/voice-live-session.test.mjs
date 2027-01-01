import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveSession, createLiveTranscription } from '../dist/modules/voice/live-session.js';
import { checkLiveProvider } from '../dist/modules/voice/live-check.js';

const config = { provider: 'openai', openaiKey: 'openai-main-key', geminiKey: 'gemini-main-key', elevenlabsKey: 'eleven-main-key' };

test('transcription uses the configured OpenAI key, only grants live STT and keeps the primary key private', async () => {
  const expires_at = Math.floor(Date.now() / 1000) + 60;
  const session = { type: 'transcription', audio: { input: {
    format: { type: 'audio/pcm', rate: 24000 }, transcription: { model: 'gpt-live-transcribe' }, turn_detection: null,
  } } };
  const result = await createLiveTranscription({ ...config, provider: 'gemini' }, 'alice', async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/realtime/client_secrets');
    assert.equal(init.headers.Authorization, 'Bearer ' + config.openaiKey);
    assert.match(init.headers['OpenAI-Safety-Identifier'], /^[a-f0-9]{64}$/);
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), { session, expires_after: { anchor: 'created_at', seconds: 60 } });
    return Response.json({ value: 'temporary', expires_at, session, extra: config.openaiKey });
  });
  assert.deepEqual(result, { provider: 'openai', token: 'temporary', expires_at, model: 'gpt-live-transcribe' });
  for (const value of [{ value: config.openaiKey, session }, { value: 'abc', session: { type: 'realtime' } },
    { value: 'abc', session, expires_at: 1 }, { value: 'abc', session: { type: 'transcription' } }]) {
    await assert.rejects(createLiveTranscription(config, 'alice', async () => Response.json({ expires_at, ...value })),
      e => e.code === 'voice_live_session_invalid' && !e.message.includes(config.openaiKey));
  }
  for (const cfg of [{ ...config, provider: 'none' }, { ...config, openaiKey: '' }]) {
    await assert.rejects(createLiveTranscription(cfg, 'alice', () => assert.fail()), e => e.status === 409);
  }
  await assert.rejects(createLiveTranscription(config, 'alice', async () => { throw new Error(config.openaiKey); }),
    e => e.code === 'voice_live_upstream' && !e.message.includes(config.openaiKey));
});

const cases = [
  { provider: 'openai', endpoint: 'https://api.openai.com/v1/live/sessions', data: { transport: { sdp: 'v=0-answer' } } },
  { provider: 'gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta/auth_tokens', data: { name: 'auth_tokens/one-use' } },
  { provider: 'elevenlabs', endpoint: 'https://api.elevenlabs.io/v1/convai/realtime/client_secrets', data: { value: 'ephemeral' } },
];
for (const { provider, endpoint, data } of cases) {
  test(provider + ' negotiates the advertised model without returning a provider key', async () => {
    let body;
    const result = await createLiveSession(config, provider, 'v=0-offer', async (url, init) => {
      assert.equal(url, endpoint);
      assert.equal(init.method, 'POST');
      body = JSON.parse(init.body);
      return Response.json(data);
    });
    assert.equal(result.provider, provider);
    for (const key of [config.openaiKey, config.geminiKey, config.elevenlabsKey]) assert.ok(!JSON.stringify(result).includes(key));
    if (provider === 'openai') {
      assert.equal(body.session.model, 'gpt-live-1.1');
      assert.equal(body.session.audio.output.voice, 'noeul');
      assert.equal(body.session.delegation.type, 'responses');
      assert.deepEqual(body.session.delegation.responses.tools.map(t => t.name), ['ask_awb_operator', 'prepare_phone_call']);
      assert.equal(body.session.delegation.responses.parallel_tool_calls, false);
      assert.deepEqual(body.transport, { type: 'webrtc', sdp: 'v=0-offer' });
      assert.equal(result.sdp, data.transport.sdp);
    } else if (provider === 'gemini') {
      assert.equal(body.uses, 1);
      assert.equal(body.bidiGenerateContentSetup.generationConfig.speechConfig, undefined);
      assert.equal(body.bidiGenerateContentSetup.model, 'models/gemini-3.8-live');
      assert.equal(new URL(result.url).searchParams.get('access_token'), data.name);
      assert.deepEqual(result.setup, body.bidiGenerateContentSetup);
    } else {
      assert.equal(body.session.model, 'eleven_realtime_v1_max');
      assert.equal(body.session.audio.output.voice, 'brian');
      assert.equal(body.session.audio.input.format.rate, 24000);
      assert.equal(result.token, 'ephemeral');
    }
  });
}

test('each live model uses its saved voice and a conversation override never changes the saved choice', async () => {
  const live = { ...config, voices: { openai: 'marin', gemini: 'Kore', elevenlabs: 'library_id' } };
  for (const { provider, data } of cases) {
    const voices = [];
    const issue = async (_url, init) => {
      const body = JSON.parse(init.body);
      voices.push(provider === 'gemini'
        ? body.bidiGenerateContentSetup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName
        : body.session.audio.output.voice);
      return Response.json(data);
    };
    const override = { openai: 'shida', gemini: 'Zephyr' }[provider];
    await createLiveSession(live, provider, 'v=0-offer', issue, override);
    await createLiveSession(live, provider, 'v=0-offer', issue);
    assert.deepEqual(voices, [override || live.voices[provider], live.voices[provider]]);
  }
});

test('the contact lookup is a tool of its own, offered with one sentence on how to use it', async () => {
  for (const { provider, data } of cases) {
    const offers = [];
    for (const contacts of [undefined, true]) await createLiveSession(config, provider, 'v=0-offer', async (_url, init) => {
      const { session, bidiGenerateContentSetup: setup } = JSON.parse(init.body);
      const [tools, text] = setup ? [setup.tools[0].functionDeclarations, setup.systemInstruction.parts[0].text] : session.delegation ? [session.delegation.responses.tools, session.delegation.responses.instructions] : [session.tools, session.instructions];
      offers.push([tools.map(tool => tool.name), text.includes('find_contact')]);
      return Response.json(data);
    }, undefined, contacts);
    assert.deepEqual(offers, [[['ask_awb_operator', 'prepare_phone_call'], false], [['ask_awb_operator', 'prepare_phone_call', 'find_contact'], true]], provider);
  }
});

test('reject unsupported or cross-provider voices before negotiating a session', async () => {
  let sent = 0;
  for (const [provider, voice] of [['openai', 'nova'], ['openai', 'Kore'], ['openai', { id: 'voice_id' }],
    ['openai', null], ['gemini', 'noeul'], ['elevenlabs', 'other-account']]) {
    await assert.rejects(createLiveSession(config, provider, 'v=0-offer', () => { sent++; }, voice),
      e => e.status === 400 && e.code === 'voice_live_voice');
  }
  assert.equal(sent, 0);
});

test('disabled, missing credentials, unknown model, invalid SDP never contact a provider', async () => {
  let network = 0;
  const unused = () => { network++; throw new Error('unexpected request'); };
  for (const [cfg, provider, sdp] of [
    [{ ...config, provider: 'none' }, 'gemini', null], [config, 'bogus', null],
    [{ ...config, elevenlabsKey: '' }, 'elevenlabs', null], [config, 'openai', ''], [config, 'openai', 'v=0' + 'a'.repeat(65536)],
  ]) await assert.rejects(createLiveSession(cfg, provider, sdp, unused), e => [400, 409].includes(e.status));
  assert.equal(network, 0);
});

test('invalid responses and upstream errors fail without reflecting provider secrets', async () => {
  const bad = () => Response.json({ error: config.openaiKey }, { status: 401 });
  await assert.rejects(createLiveSession(config, 'openai', 'v=0-offer', bad), e => e.status === 502 && !e.message.includes(config.openaiKey));
  await assert.rejects(createLiveSession(config, 'gemini', undefined, () => Response.json({})), e => e.code === 'voice_live_session_invalid');
});

test('connection check sends one free authenticated request per model and explains failures without the key', async () => {
  const seen = [];
  const answer = (status) => async (url, init) => {
    seen.push({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    return new Response('{}', { status });
  };
  assert.deepEqual(await checkLiveProvider(config, 'openai', answer(200)), { ok: true, code: 'connected', message: 'Connected — this key can use gpt-live-1.1.', model: 'gpt-live-1.1', status: 200 });
  assert.deepEqual(seen.at(-1), { url: 'https://api.openai.com/v1/models/gpt-live-1.1', method: 'GET', headers: { Authorization: 'Bearer openai-main-key' }, body: null });
  // ElevenLabs: 실시간 대화가 받는 1분짜리 client secret 하나 — 세션은 열지 않는다.
  await checkLiveProvider(config, 'elevenlabs', answer(200));
  assert.equal(seen.at(-1).url, 'https://api.elevenlabs.io/v1/convai/realtime/client_secrets');
  assert.equal(seen.at(-1).method, 'POST');
  assert.deepEqual(seen.at(-1).body.session, { type: 'realtime', model: 'eleven_realtime_v1_max' });

  // 화면은 code 로 번역한 문장을 보인다 — message 는 모르는 code 일 때의 영어 대체 문장이다.
  const failures = {
    401: ['key_rejected', 'The provider rejected the key (or the key lacks permission for live voice).'],
    404: ['model_unavailable', 'This key cannot use gpt-live-1.1.'],
    429: ['rate_limited', 'The provider is rate limiting or the quota is used up.'],
    500: ['http_error', 'The provider answered HTTP 500.'],
  };
  for (const [status, [code, message]] of Object.entries(failures)) {
    const result = await checkLiveProvider(config, 'openai', answer(Number(status)));
    assert.deepEqual(result, { ok: false, code, message, model: 'gpt-live-1.1', status: Number(status) });
    assert.ok(!JSON.stringify(result).includes('openai-main-key'));
  }
  assert.deepEqual(await checkLiveProvider(config, 'openai', async () => { throw new TypeError('offline'); }),
    { ok: false, code: 'unreachable', message: 'Could not reach the provider.', model: 'gpt-live-1.1' });
  // Gemini 는 잘못된 키를 400 으로 답한다.
  assert.equal((await checkLiveProvider(config, 'gemini', answer(400))).code, 'key_rejected');
  const before = seen.length;
  assert.deepEqual(await checkLiveProvider({ ...config, geminiKey: '' }, 'gemini', answer(200)),
    { ok: false, code: 'no_key', message: 'No API key is saved for this model.', model: 'gemini-3.8-live' });
  assert.equal(seen.length, before, 'no key, no request');
});
