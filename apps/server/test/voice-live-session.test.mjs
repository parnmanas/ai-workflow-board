import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveSession } from '../dist/modules/voice/live-session.js';

const config = { provider: 'openai', openaiKey: 'openai-main-key', geminiKey: 'gemini-main-key', elevenlabsKey: 'eleven-main-key' };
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
      assert.equal(body.bidiGenerateContentSetup.model, 'models/gemini-3.8-live');
      assert.equal(new URL(result.url).searchParams.get('access_token'), data.name);
      assert.deepEqual(result.setup, body.bidiGenerateContentSetup);
    } else {
      assert.equal(body.session.model, 'eleven_realtime_v1_max');
      assert.equal(body.session.audio.input.format.rate, 24000);
      assert.equal(result.token, 'ephemeral');
    }
  });
}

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
