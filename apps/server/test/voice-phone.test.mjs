import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DataSource } from 'typeorm';
import { Account } from '../dist/entities/Account.js';
import { SystemSetting } from '../dist/entities/SystemSetting.js';
import { VoicePhoneCall } from '../dist/entities/VoicePhoneCall.js';
import { encrypt } from '../dist/services/encryption.service.js';
import { serializeSqljsTransactions } from '../dist/db.js';
import { invalidateVoiceConfig } from '../dist/modules/voice/voice-config.js';
import { VoicePhoneService } from '../dist/modules/voice/voice-phone.service.js';
import { monitorOpenAiCall } from '../dist/modules/voice/voice-phone-monitor.js';
import {
  dialNumber,
  phoneOptions,
  placePhoneCall,
  readPhoneAgentVoices,
  readPhoneProgress,
} from '../dist/modules/voice/voice-phone-providers.js';

const providerRef = '3014bd55-ece8-459f-95d4-15c95e5de557';
const katHistory = 'ao' + providerRef.replaceAll('-', '');
const katSecret = 'dummy-phone-result-secret-for-tests-42';
const request = () => ({
  request_id: randomUUID(),
  provider: 'gemini',
  destination: '02-1234-5678',
  objective: 'Check availability for four.',
  conditions: 'After 7.',
});
const success = (data) => new Response(JSON.stringify(data));
const kat = (result) => success({ code: '0', result });

async function fixture(t, { limit = 10 } = {}) {
  process.env.ENCRYPTION_KEY ??= 'phone-test-key';
  const dir = await mkdtemp(join(tmpdir(), 'awb-phone-test-'));
  const db = new DataSource({
    type: 'sqljs',
    entities: [Account, SystemSetting, VoicePhoneCall],
    synchronize: true,
    location: join(dir, 'db.sqlite'),
  });
  serializeSqljsTransactions(db);
  await db.initialize();
  const account = await db.getRepository(Account).save({ name: 'owner', owner_user_id: 'owner' });
  const phone = new VoicePhoneService(db);
  const original = globalThis.fetch;
  t.after(async () => {
    phone.onModuleDestroy();
    globalThis.fetch = original;
    invalidateVoiceConfig();
    await db.destroy();
    await rm(dir, { recursive: true, force: true });
  });
  const values = {
    'voice.phone.enabled': 'true',
    'voice.phone.monthly_call_limit': String(limit),
    'voice.phone.kat.api_key': encrypt('dummy-provider-key'),
    'voice.phone.kat.result_secret': encrypt(katSecret),
    'voice.phone.kat.group_id': '7',
    'voice.phone.kat.channel_id': '3',
    'voice.phone.kat.agent_id': '4',
  };
  await db.getRepository(SystemSetting).save(Object.entries(values).map(([key, value]) => ({ key, value })));
  invalidateVoiceConfig();
  return { phone, db, account: account.id };
}

test('KAT dispatch claims account budget and idempotency before dialing, then records confirmed outcome only from the authenticated call', async (t) => {
  const { phone, account } = await fixture(t, { limit: 1 });
  let posts = 0;
  globalThis.fetch = async (url, opts) => {
    assert.equal(opts.headers['x-api-key'], 'dummy-provider-key');
    if (url.endsWith('/agent/4'))
      return kat({ liveModel: 'gemini-3.8-live', direction: 'OUTBOUND', status: 'ACTIVE' });
    if (opts.method === 'GET') return kat({ status: 'COMPLETED', endReason: 'REMOTE_HANGUP' });
    assert.match(url, /\/group\/7\/ai-outbound\/calls$/);
    assert.equal(JSON.parse(opts.body).destination, '+82212345678');
    posts++;
    return kat({ requestId: providerRef });
  };
  const input = request();
  await assert.rejects(phone.create(account, 'stranger', input), /phone_account_not_owned/);
  const [a, b] = await Promise.all([
    phone.create(account, 'owner', input),
    phone.create(account, 'owner', input),
  ]);
  assert.equal(posts, 1);
  assert.equal(a.id, b.id);
  assert.equal(a.provider_ref, undefined);
  await assert.rejects(
    phone.create(account, 'owner', { ...input, conditions: 'Different.' }),
    /phone_request_id_reused/,
  );
  await assert.rejects(phone.create(account, 'owner', request()), /phone_monthly_call_limit_reached/);
  const ended = await phone.get(account, 'owner', a.id);
  assert.equal(ended.status, 'ended');
  assert.equal(ended.outcome, 'unconfirmed');
  await assert.rejects(phone.get(account, 'stranger', a.id), /phone_account_not_owned/);

  const record = (secret, ref, receipt, result) =>
    phone.katResult('Bearer ' + secret, '4', ref, receipt.repeat(40), result);
  const answer = {
    outcome: 'confirmed',
    summary: 'Confirmed for four at seven.',
    counterparty_confirmed: true,
  };
  await assert.rejects(
    record(katSecret, katHistory, 'a', { ...answer, counterparty_confirmed: 'true' }),
    /invalid_phone_result/,
  );
  await assert.rejects(record('wrong', katHistory, 'a', answer), /Unauthorized/);
  await assert.rejects(record(katSecret, 'ao' + '1'.repeat(32), 'a', answer), /phone_call_not_found/);
  await record(katSecret, katHistory, 'a', answer);
  await record(katSecret, katHistory, 'b', { outcome: 'declined', summary: 'Customer withdrew.' });
  await record(katSecret, katHistory, 'a', answer); // replay of older write
  assert.equal((await phone.get(account, 'owner', a.id)).outcome, 'declined');
});

test('provider timeout is ambiguous and a retry cannot redial; model mismatch blocks dispatch', async (t) => {
  const { phone, account } = await fixture(t);
  let posts = 0;
  let model = 'gemini-3.8-live';
  globalThis.fetch = async (url, opts) => {
    if (opts.method === 'GET') return kat({ liveModel: model, direction: 'OUTBOUND', status: 'ACTIVE' });
    posts++;
    throw new Error('upstream reset');
  };
  const input = request();
  const first = await phone.create(account, 'owner', input);
  assert.equal(first.status, 'unknown');
  const retry = await phone.create(account, 'owner', input);
  assert.equal(retry.id, first.id);
  assert.equal(posts, 1);
  await assert.rejects(phone.cancel(account, 'owner', first.id), /provider_call_id_unknown/);
  model = 'another';
  assert.equal((await phone.create(account, 'owner', request())).status, 'failed');
  assert.equal(posts, 1);
});

test('KAT hangup reconciles remote termination and supported Korean numbers', async (t) => {
  const { phone, account } = await fixture(t);
  let canceled = false;
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith('/agent/4'))
      return kat({ liveModel: 'gemini-3.8-live', direction: 'OUTBOUND', status: 'ACTIVE' });
    if (url.endsWith('/termination')) {
      canceled = true;
      return kat({ status: 'IN_PROGRESS' });
    }
    if (opts.method === 'POST') return kat({ requestId: providerRef });
    return kat(
      canceled ? { status: 'COMPLETED', endReason: 'CUSTOMER_TERMINATED' } : { status: 'CONNECTED' },
    );
  };
  const row = await phone.create(account, 'owner', request());
  assert.equal((await phone.cancel(account, 'owner', row.id)).status, 'canceling');
  assert.equal((await phone.get(account, 'owner', row.id)).status, 'canceled');
  assert.throws(() => dialNumber('0507-1234-5678', 'gemini'), /kat_unsupported_number/);
  assert.throws(() => dialNumber('+8215881234', 'gemini'), /kat_unsupported_number/);
  assert.equal(dialNumber('010-1234-5678', 'gemini'), '+821012345678');
});

test('OpenAI uses a native Korean Live SIP session; ElevenLabs uses a pinned Max agent and distinct analysis fields', async (t) => {
  const cfg = {
    phone: {
      openaiSipUrl: 'sips:carrier.example',
      openaiCallerNumber: '+82212345678',
      openaiSipUsername: 'example',
      openaiSipPassword: 'test',
      elevenlabsPhoneNumberId: 'pn_test',
    },
    live: { openaiKey: 'test', elevenlabsKey: 'test', elevenlabsAgentId: 'agent_test' },
  };
  const base = { ...request(), destination: '+82212345678', id: randomUUID() };
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const callVoices = [];
  globalThis.fetch = async (url, opts) => {
    const payload = JSON.parse(opts.body);
    assert.equal(url, 'https://api.openai.com/v1/live/sessions');
    assert.equal(payload.session.model, 'gpt-live-1.1');
    callVoices.push(payload.session.audio.output.voice);
    assert.equal(payload.transport.trunk.auth.type, 'digest');
    assert.equal(payload.transport.destination, base.destination);
    return success({ session: { id: 'live_test' } });
  };
  assert.equal(await placePhoneCall(cfg, { ...base, provider: 'openai' }), 'live_test');
  await placePhoneCall({ ...cfg, live: { ...cfg.live, voices: { openai: 'cedar' } } }, { ...base, provider: 'openai' });
  assert.deepEqual(callVoices, ['noeul', 'cedar']);
  let analysis = { call_successful: 'success' };
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith('/agents/agent_test'))
      return success({ conversation_config: { realtime_model: 'eleven_realtime_v1_max' } });
    if (opts.method === 'GET') return success({ conversation_id: 'conv_test', status: 'done', analysis });
    assert.equal(url, 'https://api.elevenlabs.io/v1/convai/sip-trunk/outbound-call');
    const body = JSON.parse(opts.body);
    assert.deepEqual(body.conversation_initiation_client_data.dynamic_variables, {
      awb_objective: base.objective,
      awb_conditions: base.conditions,
    });
    return success({ success: true, conversation_id: 'conv_test' });
  };
  const row = { ...base, provider: 'elevenlabs', provider_ref: 'conv_test' };
  assert.equal(await placePhoneCall(cfg, row), 'conv_test');
  assert.deepEqual(await readPhoneProgress(cfg, row), { status: 'ended' });
  analysis = {
    data_collection_results: {
      awb_outcome: { value: 'confirmed' },
      awb_summary: { value: 'Said a table was available.' },
    },
  };
  assert.deepEqual(await readPhoneProgress(cfg, row), { status: 'ended' });
  analysis = {
    data_collection_results: {
      awb_outcome: { value: 'alternative' },
      awb_summary: { value: 'Only 8 pm available.' },
    },
  };
  assert.deepEqual(await readPhoneProgress(cfg, row), {
    status: 'ended',
    result: { outcome: 'alternative', summary: 'Only 8 pm available.' },
  });
});

test('phone voices: OpenAI SIP uses its own voice, ElevenLabs overrides only when the agent allows it, KAT is read-only', async (t) => {
  const cfg = (phone = {}, live = {}) => ({
    phone: {
      openaiSipUrl: 'sips:carrier.example', openaiCallerNumber: '+82212345678', openaiSipUsername: 'example', openaiSipPassword: 'test',
      elevenlabsPhoneNumberId: 'pn_test', openaiVoice: '', elevenlabsVoice: '',
      katApiKey: 'kat-test', katGroupId: '7', katAgentId: '9', ...phone,
    },
    live: { provider: 'openai', openaiKey: 'test', elevenlabsKey: 'test', elevenlabsAgentId: 'agent_test', voices: { openai: 'cedar' }, ...live },
  });
  const base = { ...request(), destination: '+82212345678', id: randomUUID() };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });

  // OpenAI SIP: 전화 목소리 > 실시간 대화 목소리 > noeul.
  const openaiVoices = [];
  globalThis.fetch = async (url, opts) => {
    openaiVoices.push(JSON.parse(opts.body).session.audio.output.voice);
    return success({ session: { id: 'live_test' } });
  };
  await placePhoneCall(cfg({ openaiVoice: 'marin' }), { ...base, provider: 'openai' });
  await placePhoneCall(cfg(), { ...base, provider: 'openai' });
  await placePhoneCall(cfg({}, { voices: {} }), { ...base, provider: 'openai' });
  assert.deepEqual(openaiVoices, ['marin', 'cedar', 'noeul']);

  // ElevenLabs: 고른 목소리는 통화별 override 로 — 에이전트가 허용할 때만.
  let overrides = { conversation_config_override: { tts: { voice_id: true } } };
  const sent = [];
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith('/agents/agent_test')) {
      return success({ conversation_config: { realtime_model: 'eleven_realtime_v1_max', tts: { voice_id: 'agent_voice' } }, platform_settings: { overrides } });
    }
    if (url.endsWith('/v1/voices/agent_voice')) return success({ voice_id: 'agent_voice', name: 'Mina' });
    if (url === 'https://api.katcloud.kr/group') return kat([{ id: 7, phoneNumber: '07012345678' }]);
    if (url === 'https://api.katcloud.kr/group/7/channel') return kat([{ id: 3, phoneNumber: '07012345678', displayName: null }]);
    if (url.includes('api.katcloud.kr')) {
      assert.equal(url, 'https://api.katcloud.kr/group/7/agent/9');
      return kat({ voice: 'LOW_FEMALE', liveModel: 'gemini-3.8-live' });
    }
    assert.equal(url, 'https://api.elevenlabs.io/v1/convai/sip-trunk/outbound-call');
    sent.push(JSON.parse(opts.body).conversation_initiation_client_data);
    return success({ success: true, conversation_id: 'conv_test' });
  };
  const row = { ...base, provider: 'elevenlabs' };
  await placePhoneCall(cfg({ elevenlabsVoice: 'voice_123' }), row);
  await placePhoneCall(cfg(), row);
  assert.deepEqual(sent.map((data) => data.conversation_config_override ?? null), [{ tts: { voice_id: 'voice_123' } }, null]);
  assert.deepEqual(sent[0].dynamic_variables, { awb_objective: base.objective, awb_conditions: base.conditions });

  // 허용하지 않는 에이전트면 걸기 전에 멈춘다 — 다른 목소리로 몰래 걸지 않는다.
  overrides = {};
  await assert.rejects(placePhoneCall(cfg({ elevenlabsVoice: 'voice_123' }), row), { code: 'elevenlabs_voice_override_not_allowed' });
  assert.equal(sent.length, 2, 'no call was placed');
  await placePhoneCall(cfg(), row);
  assert.equal(sent.length, 3, 'the agent voice still works without an override');

  // 화면용: 에이전트의 목소리(이름)와 허용 여부, KAT 에이전트 목소리. 통화를 걸지 않는다.
  overrides = { conversation_config_override: { tts: { voice_id: true } } };
  assert.deepEqual(await readPhoneAgentVoices(cfg()), {
    elevenlabs: { voice_id: 'agent_voice', voice_name: 'Mina', override_allowed: true },
    kat: { voice: 'LOW_FEMALE' },
    kat_numbers: { main_number: '07012345678', numbers: [{ number: '07012345678', name: '' }], error: '' },
  });
  assert.equal(sent.length, 3);
  globalThis.fetch = async () => new Response('{}', { status: 401 });
  assert.deepEqual(await readPhoneAgentVoices(cfg()), {
    elevenlabs: { voice_id: '', voice_name: '', override_allowed: false, error: 'Could not read the agent (HTTP 401).', error_status: 401 },
    kat: { voice: null, error: 'Could not read the agent (HTTP 401).', error_status: 401 },
    kat_numbers: { main_number: '', numbers: [], error: 'provider_http_401' },
  });
  assert.deepEqual(await readPhoneAgentVoices(cfg({ katApiKey: '' }, { elevenlabsAgentId: '' })), { elevenlabs: null, kat: null, kat_numbers: null });

  // 엔진 설정 대화는 브라우저 전용 — 전화의 기본 공급자가 될 수 없다.
  assert.equal(phoneOptions(cfg({}, { provider: 'engines' })).default_provider, 'none');
  assert.equal(phoneOptions(cfg()).default_provider, 'openai');
});

test('OpenAI sideband validates actual agreement, acknowledges tool events once and reports an interrupted transport', async () => {
  class MockSocket extends EventTarget {
    readyState = 1;
    sent = [];
    send(payload) {
      this.sent.push(JSON.parse(payload));
    }
    message(event) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }
  const progress = [];
  const outcomes = [];
  let hangups = 0;
  const watch = (socket, ref) =>
    new Promise((resolve) => {
      monitorOpenAiCall(
        ref,
        'dummy',
        {
          status: async (value) => progress.push(value),
          result: async (...args) => outcomes.push(args),
          finish: async () => {
            hangups++;
          },
          disconnected: resolve,
        },
        (url, key) => {
          assert.equal(url, 'wss://api.openai.com/v1/live/sessions/' + ref + '/attach');
          assert.equal(key, 'dummy');
          return socket;
        },
      );
    });
  const socket = new MockSocket();
  const stopped = watch(socket, 'live_1');
  const sendResult = (id, agree) =>
    socket.message({
      type: 'response.event',
      event: {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          name: 'record_outcome',
          call_id: id,
          arguments: JSON.stringify({
            outcome: 'confirmed',
            summary: 'Four at seven.',
            counterparty_confirmed: agree,
          }),
        },
      },
    });
  socket.message({ type: 'transport.answered', session_id: 'wrong' });
  socket.message({ type: 'transport.answered', session_id: 'live_1' });
  sendResult('tool_1', false);
  sendResult('tool_2', true);
  sendResult('tool_2', true);
  const hangup = {
    type: 'response.event',
    event: {
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        name: 'finish_call',
        call_id: 'tool_3',
        arguments: '{}',
      },
    },
  };
  socket.message(hangup);
  socket.message(hangup);
  socket.message({ type: 'session.closed', reason: 'remote_hangup' });
  assert.equal(await stopped, false);
  assert.equal(hangups, 1);
  assert.deepEqual(progress, ['connected', 'ended']);
  assert.deepEqual(outcomes, [['confirmed', 'Four at seven.', 'tool_2']]);
  assert.deepEqual(
    socket.sent
      .filter((x) => x.type === 'response.item.create')
      .map((x) => JSON.parse(x.item.output).recorded),
    [false, true],
  );
  const resumed = new MockSocket();
  const interrupted = watch(resumed, 'live_2');
  resumed.close();
  assert.equal(await interrupted, true);
  assert.equal(progress.at(-1), 'unknown');
});
