// GPT-Live 전화를 KAT Cloud 번호로 거는 길 — 걸기 전 확인, KAT 접속의 서명 확인, 음성 중계, 결과 기록과 끊기.
// KAT 의 REST 는 fetch 를, OpenAI 는 로컬 WebSocket 서버를 대신 세운다. 실제 전화 · 요금은 없다.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DataSource } from 'typeorm';
import { WebSocket, WebSocketServer } from 'ws';
import { Account } from '../dist/entities/Account.js';
import { SystemSetting } from '../dist/entities/SystemSetting.js';
import { VoicePhoneCall } from '../dist/entities/VoicePhoneCall.js';
import { encrypt } from '../dist/services/encryption.service.js';
import { serializeSqljsTransactions } from '../dist/db.js';
import { invalidateVoiceConfig } from '../dist/modules/voice/voice-config.js';
import { bridgePhoneStream } from '../dist/modules/voice/voice-phone-bridge.js';
import { readKatNumbers } from '../dist/modules/voice/voice-phone-kat-stream.js';
import { phoneOptions } from '../dist/modules/voice/voice-phone-providers.js';
import { VoicePhoneService } from '../dist/modules/voice/voice-phone.service.js';
import { applyPhoneStream } from '../dist/modules/voice/voice-phone-upgrade.js';

const SECRET = 'whsec_' + 'a1'.repeat(32);
const KAT_CALL = '3f0c6c9e-6a1e-4b8e-9d0a-2b1f7c6e1a10';
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const kat = (result) => json({ code: '0', message: 'Success', result });
const katError = (status, code, details) => json({ status, code, message: 'no', details }, status);
const frame = (text) => Buffer.from(text).toString('base64');

async function until(check, what, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) {
    const value = await check();
    if (value) return value;
  }
  assert.fail('timed out waiting for ' + what);
}

/** 받은 JSON 메시지를 모으는 소켓. */
function record(socket) {
  const inbox = [];
  socket.on('message', (data) => inbox.push(JSON.parse(data.toString())));
  socket.on('error', () => undefined);
  return Object.assign(socket, { inbox, say: (message) => socket.send(JSON.stringify(message)) });
}

/** 가짜 GPT-Live: 접속마다 세션 소켓 하나. */
async function fakeLive(t, { start = true, close = true } = {}) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const sessions = [];
  server.on('connection', (raw, request) => {
    const session = Object.assign(record(raw), { authorization: request.headers.authorization });
    session.on('message', (data) => {
      const { type } = JSON.parse(data.toString());
      if (type === 'session.start' && start) session.say({ type: 'session.started', session: { id: 'live_1' } });
      if (type === 'session.close' && close) session.say({ type: 'session.closed', reason: 'client_request' });
    });
    sessions.push(session);
  });
  t.after(() => {
    for (const client of server.clients) client.terminate();
    server.close();
  });
  const connect = (url, key) => {
    assert.equal(url, 'wss://api.openai.com/v1/live/sessions');
    return new WebSocket('ws://127.0.0.1:' + server.address().port, { headers: { authorization: 'Bearer ' + key } });
  };
  return { sessions, connect };
}

async function fixture(t, { settings = {}, live } = {}) {
  process.env.ENCRYPTION_KEY ??= 'phone-test-key';
  const publicUrl = process.env.AWB_PUBLIC_URL;
  process.env.AWB_PUBLIC_URL = 'https://awb.example';
  const dir = await mkdtemp(join(tmpdir(), 'awb-phone-stream-'));
  const db = new DataSource({ type: 'sqljs', entities: [Account, SystemSetting, VoicePhoneCall], synchronize: true, location: join(dir, 'db.sqlite') });
  serializeSqljsTransactions(db);
  await db.initialize();
  const account = await db.getRepository(Account).save({ name: 'owner', owner_user_id: 'owner' });
  const values = {
    'voice.phone.enabled': 'true',
    'voice.phone.kat.api_key': encrypt('dummy-kat-key'),
    'voice.live.openai.api_key': encrypt('dummy-openai-key'),
    'voice.phone.openai.voice': 'marin',
    ...settings,
  };
  await db.getRepository(SystemSetting).save(Object.entries(values).map(([key, value]) => ({ key, value })));
  invalidateVoiceConfig();
  const phone = new VoicePhoneService(db);
  phone.liveConnect = live?.connect;
  const server = http.createServer((request, response) => response.end('plain ' + request.url));
  applyPhoneStream({ get: () => phone, getHttpServer: () => server });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  // KAT REST: 통화 상태는 테스트가 바꾼다.
  const world = {
    call: { status: 'queued', reason: null },
    dials: [],
    terminations: 0,
    dial: () => kat({ callId: KAT_CALL, status: 'queued' }),
    model: () => json({ id: 'gpt-live-1.1' }),
    secret: () => kat({ secret: SECRET }),
    groups: [{ id: 789, title: '내 번호', phoneNumber: '07012345678', channelId: 100, status: 'ACTIVE' }],
  };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (url === 'https://api.openai.com/v1/models/gpt-live-1.1') return world.model();
    assert.equal(options.headers['x-api-key'], 'dummy-kat-key');
    const path = url.replace('https://api.katcloud.kr', '');
    if (path === '/group') return world.group?.() ?? kat(world.groups);
    if (path === '/group/789/webhook/secret') return kat({ secret: null });
    if (path === '/webhook/secret') return world.secret();
    if (path === '/group/789/channel') return world.channels?.() ?? kat([]);
    if (path === '/group/789/media-stream/calls') {
      world.dials.push({ body: JSON.parse(options.body), key: options.headers['Idempotency-Key'] });
      return world.dial();
    }
    if (path === `/group/789/media-stream/calls/${KAT_CALL}/termination`) {
      world.terminations++;
      return kat({ status: 'in-progress' });
    }
    assert.equal(path, `/group/789/media-stream/calls/${KAT_CALL}`);
    return kat(world.call);
  };
  t.after(async () => {
    await phone.onModuleDestroy();
    globalThis.fetch = original;
    if (publicUrl === undefined) delete process.env.AWB_PUBLIC_URL;
    else process.env.AWB_PUBLIC_URL = publicUrl;
    invalidateVoiceConfig();
    server.closeAllConnections();
    server.close();
    await db.destroy();
    await rm(dir, { recursive: true, force: true });
  });

  const origin = 'ws://127.0.0.1:' + server.address().port;
  const signed = ({ callId = KAT_CALL, streamId = 'MZ' + '5c'.repeat(16), at = Math.floor(Date.now() / 1000), secret = SECRET } = {}) => ({
    'X-Kat-Call-Id': callId,
    'X-Kat-Stream-Id': streamId,
    'X-Webhook-Timestamp': String(at),
    'X-Webhook-Signature': 'v1=' + createHmac('sha256', secret).update(`${at}.${callId}.${streamId}`).digest('hex'),
  });
  return {
    phone, db, world, server, origin, signed, account: account.id,
    dial: (extra = {}) => phone.create(account.id, 'owner', {
      request_id: randomUUID(), provider: 'openai', destination: '010-9876-5432', objective: '예약이 되는지 물어보기', conditions: '7시 이후', ...extra,
    }),
    row: (id) => db.getRepository(VoicePhoneCall).findOneByOrFail({ id }),
    /** 상대가 받은 뒤 KAT 이 접속하는 일. 거절되면 HTTP 상태를 돌려준다. */
    answer: (path, headers = signed()) => new Promise((resolve, reject) => {
      const line = record(new WebSocket(origin + path, { headers }));
      line.on('open', () => resolve(line));
      line.on('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode); });
      line.on('close', () => reject(new Error('closed before open')));
    }),
  };
}

const startMessage = {
  event: 'start', sequenceNumber: '1', streamSid: 'MZ1',
  start: { callId: KAT_CALL, mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 }, direction: 'outbound' },
};
const functionCall = (name, call_id, args = {}) => ({
  type: 'response.event',
  event: { type: 'response.output_item.done', item: { type: 'function_call', name, call_id, arguments: JSON.stringify(args) } },
});
const agreed = { outcome: 'confirmed', summary: '7시 4명 예약 확정', counterparty_confirmed: true };
const of = (socket, type) => socket.inbox.filter((message) => (message.type ?? message.event) === type);

/** 걸고, 상대가 받고, 양쪽 소켓이 이어진 통화. */
async function connected(t, live) {
  const f = await fixture(t, { live });
  const call = await f.dial();
  const line = await f.answer(new URL(f.world.dials[0].body.streamUrl).pathname);
  assert.equal(typeof line, 'object');
  const ended = once(line, 'close');
  line.say({ event: 'connected', protocol: 'Call', version: '1.0.0' });
  line.say(startMessage);
  line.say({ event: 'media', media: { payload: frame('여보세요') } });
  const session = await until(() => live.sessions[0], 'the voice session');
  await until(async () => (await f.row(call.id)).status === 'connected', 'connected');
  // AWB passes the line on only when it knows that the voice session has started; until then a call that ends has failed.
  await until(() => of(session, 'session.input_audio.append').length, 'the voice session to listen');
  return { ...f, call, line, session, ended };
}

test('a call from the KAT number carries both voices, stores the agreement and hangs up after the farewell is heard', async (t) => {
  const live = await fakeLive(t);
  const f = await fixture(t, { live });
  const call = await f.dial();
  assert.equal(call.status, 'dialing');
  assert.equal(call.transport, undefined, 'the route is internal');
  assert.deepEqual(f.world.dials, [{
    key: call.id,
    body: { from: '07012345678', to: '01098765432', streamUrl: 'wss://awb.example/api/voice/phone/stream/' + call.id, timeLimit: 1800, codec: 'PCMU' },
  }]);

  const path = '/api/voice/phone/stream/' + call.id;
  const line = await f.answer(path);
  const ended = once(line, 'close');
  assert.equal(await f.answer(path), 403, 'one voice relay per call');
  line.say({ event: 'connected', protocol: 'Call', version: '1.0.0' });
  const session = await until(() => live.sessions[0], 'the voice session');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(session.inbox.length, 0, 'no greeting before the recipient can hear it');
  line.say(startMessage);
  line.say({ event: 'media', media: { payload: frame('여보세요') } });

  const heard = await until(() => of(session, 'session.input_audio.append')[0], 'the first words');
  assert.equal(heard.audio, frame('여보세요'), 'words spoken while the session opens are not lost');
  assert.equal(session.authorization, 'Bearer dummy-openai-key');
  const { session: config } = of(session, 'session.start')[0];
  assert.deepEqual(config.audio, { output: { voice: 'marin' }, format: { type: 'audio/pcmu', rate: 8000 } });
  assert.match(config.instructions, /예약이 되는지 물어보기/);
  assert.deepEqual(config.delegation.responses.tools.map((tool) => tool.name), ['record_outcome', 'finish_call']);

  session.say({ type: 'session.output_audio.delta', delta: frame('안녕하세요') });
  await until(() => of(line, 'media').length, 'the assistant voice');
  assert.deepEqual(of(line, 'media')[0], { event: 'media', media: { payload: frame('안녕하세요') } });
  await until(async () => (await f.row(call.id)).status === 'connected', 'connected');

  session.say(functionCall('record_outcome', 'tool_0', { ...agreed, counterparty_confirmed: false }));
  session.say(functionCall('record_outcome', 'tool_1', agreed));
  session.say(functionCall('record_outcome', 'tool_1', agreed));
  await until(async () => (await f.row(call.id)).outcome === 'confirmed', 'the outcome');
  await until(() => of(session, 'response.create').length === 2, 'the model to continue');
  assert.deepEqual(of(session, 'response.item.create').map((m) => JSON.parse(m.item.output)), [{ recorded: false }, { recorded: true }]);

  session.say(functionCall('finish_call', 'tool_2'));
  session.say({ type: 'session.output_audio.delta', delta: frame('감사합니다') });
  const mark = await until(() => of(line, 'mark')[0], 'the playback mark');
  assert.equal(line.inbox.at(-1), mark, 'the mark follows the whole farewell');
  assert.equal(of(line, 'media').at(-1).media.payload, frame('감사합니다'));
  assert.equal(line.readyState, WebSocket.OPEN, 'the farewell is still playing');
  line.say(mark);
  assert.equal((await ended)[0], 1000);
  await until(async () => (await f.row(call.id)).status === 'ended', 'the end');
  assert.equal(of(session, 'session.close').length, 1);
  const done = await f.phone.get(f.account, 'owner', call.id);
  assert.deepEqual([done.status, done.outcome, done.summary, done.error], ['ended', 'confirmed', agreed.summary, '']);
  assert.equal(await f.answer(path), 403, 'a finished call accepts no audio');
});

test('only the audio of a call AWB placed, signed by KAT, is accepted; other requests stay with the web server', async (t) => {
  const live = await fakeLive(t);
  const f = await fixture(t, { live });
  const call = await f.dial();
  const path = '/api/voice/phone/stream/' + call.id;
  const now = Math.floor(Date.now() / 1000);
  assert.equal(await f.answer(path, {}), 403);
  assert.equal(await f.answer(path, f.signed({ secret: 'whsec_other' })), 403);
  assert.equal(await f.answer(path, f.signed({ at: now - 600 })), 403);
  assert.equal(await f.answer(path, f.signed({ callId: randomUUID() })), 403);
  assert.equal(await f.answer(path, { ...f.signed(), 'X-Kat-Stream-Id': 'MZother' }), 403);
  assert.equal(await f.answer('/api/voice/phone/stream/' + randomUUID()), 403);
  assert.equal(await f.answer('/api/voice/phone/stream/not-a-call'), 403);
  assert.equal(live.sessions.length, 0, 'no paid voice session for a refused connection');
  // SIP · 다른 공급자의 통화에는 이 길이 없다.
  await f.db.getRepository(VoicePhoneCall).update(call.id, { transport: '' });
  assert.equal(await f.answer(path), 403);

  if ('shouldUpgradeCallback' in http.createServer()) {
    const reply = await new Promise((resolve, reject) => {
      http.get(f.origin.replace('ws:', 'http:') + '/api/health', { headers: { Connection: 'Upgrade', Upgrade: 'h2c' } }, (response) => {
        response.setEncoding('utf8').on('data', resolve);
      }).on('error', reject);
    });
    assert.equal(reply, 'plain /api/health');
  } else {
    assert.equal(await f.answer('/elsewhere'), 404);
  }
});

test('when the recipient hangs up first, the outcome is recorded from the finished conversation before the session closes', async (t) => {
  const live = await fakeLive(t);
  const { line, session, call, row } = await connected(t, live);
  line.say({ event: 'stop', stop: { callId: KAT_CALL } });
  line.close(1000);
  await until(async () => (await row(call.id)).status === 'analyzing', 'analyzing');
  const ask = await until(() => of(session, 'response.item.create')[0], 'the outcome request');
  assert.equal(ask.item.role, 'user');
  assert.match(ask.item.content[0].text, /record_outcome/);
  await until(() => of(session, 'response.create').length, 'the request to run');
  assert.equal(of(session, 'session.close').length, 0);
  session.say(functionCall('record_outcome', 'tool_1', { outcome: 'declined', summary: '예약이 모두 찼다고 함', counterparty_confirmed: false }));
  await until(async () => (await row(call.id)).status === 'ended', 'the end');
  assert.equal((await row(call.id)).outcome, 'declined');
  assert.equal(of(session, 'session.close').length, 1);
});

test('hanging up from AWB ends the phone call and the voice session without asking for an outcome', async (t) => {
  const live = await fakeLive(t);
  const f = await connected(t, live);
  await f.phone.cancel(f.account, 'owner', f.call.id);
  assert.equal((await f.ended)[0], 1000);
  await until(async () => (await f.row(f.call.id)).status === 'canceled', 'canceled');
  assert.equal(of(f.session, 'response.item.create').length, 0);
  assert.equal(f.world.terminations, 1);
});

test('a server stop ends the call at once and says so on the call', async (t) => {
  const live = await fakeLive(t);
  const f = await connected(t, live);
  await f.phone.onModuleDestroy();
  await f.ended;
  const row = await f.row(f.call.id);
  assert.deepEqual([row.status, row.error], ['ended', 'phone_bridge_interrupted']);
  assert.equal(await f.answer('/api/voice/phone/stream/' + f.call.id), 403);
});

test('a voice session OpenAI refuses hangs up and explains why; a later rejected command does not', async (t) => {
  const live = await fakeLive(t, { start: false });
  const f = await fixture(t, { live });
  const call = await f.dial();
  const line = await f.answer('/api/voice/phone/stream/' + call.id);
  const ended = once(line, 'close');
  line.say(startMessage);
  const session = await until(() => live.sessions[0], 'the voice session');
  session.say({ type: 'error', error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'no credit' } });
  await ended;
  await until(async () => (await f.row(call.id)).status === 'failed', 'failed');
  assert.equal((await f.row(call.id)).error, 'openai_live_quota');

  const second = await connected(t, await fakeLive(t));
  second.session.say({ type: 'error', error: { type: 'invalid_request_error', code: 'responses_validation_failed' } });
  second.session.say({ type: 'session.output_audio.delta', delta: frame('네') });
  await until(() => of(second.line, 'media').length, 'the call to go on');
  assert.equal((await second.row(second.call.id)).status, 'connected');
});

test('what can be checked is checked before anyone\'s phone rings', async (t) => {
  const f = await fixture(t);
  const failed = async (extra) => {
    const call = await f.dial(extra);
    assert.equal(call.status, 'failed');
    return call.error;
  };
  assert.equal(await failed({ destination: '1588-1234' }).catch((err) => err.message), 'invalid_destination');
  assert.equal(await failed({ destination: '+8215881234' }), 'kat_unsupported_number');
  f.world.model = () => json({}, 401);
  assert.equal(await failed(), 'openai_live_key_rejected');
  f.world.model = () => json({}, 404);
  assert.equal(await failed(), 'openai_live_model_unavailable');
  f.world.model = () => json({ id: 'gpt-live-1.1' });
  f.world.secret = () => katError(403, 'AK001');
  assert.equal(await failed(), 'kat_signing_secret_unavailable');
  f.world.secret = () => kat({ secret: SECRET });
  const [group] = f.world.groups;
  f.world.groups = [];
  assert.equal(await failed(), 'kat_group_not_found');
  f.world.groups = [group, { ...group, id: 790 }];
  assert.equal(await failed(), 'kat_group_required');
  f.world.groups = [{ ...group, phoneNumber: null }];
  assert.equal(await failed(), 'kat_caller_number_required');
  f.world.groups = [group];
  f.world.secret = () => { throw new Error('reset'); };
  assert.equal(await failed(), 'kat_signing_secret_unavailable');
  f.world.secret = () => kat({ secret: SECRET });
  f.world.group = () => json({}, 502);
  assert.equal(await failed(), 'kat_stream_unavailable', 'nothing was dialed, so the call is not left as unknown');
  f.world.group = undefined;
  process.env.AWB_PUBLIC_URL = 'http://awb.local';
  assert.equal(await failed(), 'phone_public_url_required');
  process.env.AWB_PUBLIC_URL = 'https://awb.example';
  assert.equal(f.world.dials.length, 0);

  for (const [status, code, expected, details] of [
    [403, 'KC008', 'kat_plan_required'], [403, 'AO016', 'kat_plan_required'], [403, 'AO002', 'kat_outbound_stopped'],
    [403, 'KC161', 'kat_budget_stopped'], [403, 'AO011', 'kat_number_blocked'], [429, 'AO013', 'kat_lines_busy'],
    [503, 'AO020', 'kat_stream_unavailable'], [404, 'AO021', 'kat_caller_number_invalid'], [401, 'AU012', 'provider_http_401'],
    [400, 'AO005', 'kat_unsupported_number', { reason: 'INTERNATIONAL_DISABLED' }], [400, 'AO005', 'provider_rejected_call'],
    [429, 'G429', 'provider_http_429'],
  ]) {
    f.world.dial = () => katError(status, code, details);
    assert.equal(await failed(), expected, code);
  }
});

test('a lost reply is asked again without a second call, and a signed connection still identifies the call', async (t) => {
  const live = await fakeLive(t);
  const f = await fixture(t, { live });
  let attempts = 0;
  f.world.dial = () => {
    if (++attempts === 1) throw new Error('reset');
    return kat({ callId: KAT_CALL, status: 'queued' });
  };
  const retried = await f.dial();
  assert.equal(retried.status, 'dialing');
  assert.deepEqual(f.world.dials.map((dial) => dial.key), [retried.id, retried.id]);
  await f.db.getRepository(VoicePhoneCall).delete(retried.id);

  f.world.dial = () => { throw new Error('reset'); };
  const lost = await f.dial();
  assert.deepEqual([lost.status, lost.error], ['unknown', 'provider_connection_unknown']);
  const line = await f.answer('/api/voice/phone/stream/' + lost.id);
  line.say(startMessage);
  await until(async () => (await f.row(lost.id)).status === 'connected', 'connected');
  assert.deepEqual([(await f.row(lost.id)).provider_ref, (await f.row(lost.id)).error], [KAT_CALL, '']);
});

test('the call log reports how an unanswered or interrupted call ended', async (t) => {
  const f = await fixture(t);
  const finish = async (status, reason, before) => {
    const call = await f.dial();
    await before?.(call);
    f.world.call = { status, reason };
    const seen = await f.phone.get(f.account, 'owner', call.id);
    await f.db.getRepository(VoicePhoneCall).delete(call.id);
    return [seen.status, seen.error];
  };
  assert.deepEqual(await finish('ringing', null), ['dialing', '']);
  assert.deepEqual(await finish('no-answer', 'NO_ANSWER'), ['no_answer', '']);
  assert.deepEqual(await finish('busy', 'BUSY'), ['no_answer', '']);
  assert.deepEqual(await finish('failed', 'STREAM_CONNECT_FAILED'), ['failed', 'kat_stream_connect_failed']);
  assert.deepEqual(await finish('failed', 'CARRIER_FAILURE'), ['failed', 'provider_call_failed']);
  assert.deepEqual(await finish('completed', 'STREAM_ENDED'), ['ended', 'phone_bridge_interrupted']);
  assert.deepEqual(await finish('completed', 'REMOTE_HANGUP'), ['ended', '']);
  const cancel = async (call) => {
    assert.equal((await f.phone.cancel(f.account, 'owner', call.id)).status, 'canceling');
    assert.equal(await f.answer('/api/voice/phone/stream/' + call.id), 403);
  };
  assert.deepEqual(await finish('ringing', null, cancel), ['canceling', '']);
  assert.deepEqual(await finish('no-answer', 'CUSTOMER_TERMINATED', cancel), ['canceled', '']);
  assert.equal(f.world.terminations, 2);
});

test('the relay gives up on a silent line, a session that never starts and an outcome that never comes', async (t) => {
  const relay = async (options, timing, begin = true) => {
    const live = await fakeLive(t, options);
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(server, 'listening');
    t.after(() => { for (const client of server.clients) client.terminate(); server.close(); });
    const accepted = once(server, 'connection');
    const phone = record(new WebSocket('ws://127.0.0.1:' + server.address().port));
    const [line] = await accepted;
    if (phone.readyState !== WebSocket.OPEN) await once(phone, 'open');
    const log = [];
    const done = new Promise((resolve) => {
      const events = {
        connected: async () => { log.push('connected'); phone.say({ event: 'media', media: { payload: frame('a') } }); },
        result: async () => undefined,
        hungUp: async () => { log.push('hungUp'); },
        done: async (end) => resolve([...log, end]),
      };
      bridgePhoneStream({ line, session: { audio: {} }, apiKey: 'k', events, connect: live.connect, timing });
    });
    if (begin) phone.say(startMessage);
    return { phone, live, done };
  };
  const silent = await relay({}, { silence: 150, outcome: 50 });
  assert.deepEqual(await silent.done, ['connected', 'hungUp', { error: '', spoke: true }]);
  const mute = await relay({ start: false }, { start: 150 });
  assert.deepEqual(await mute.done, ['connected', 'hungUp', { error: 'openai_live_unavailable', spoke: false }]);
  const stalled = await relay({}, { line: 100 }, false);
  assert.deepEqual(await stalled.done, ['hungUp', { error: 'kat_stream_connect_failed', spoke: false }]);
  const stuck = await relay({ close: false }, { outcome: 50, close: 50 });
  await until(() => stuck.live.sessions[0] && of(stuck.live.sessions[0], 'session.input_audio.append').length, 'the session');
  stuck.phone.close();
  assert.deepEqual(await stuck.done, ['connected', 'hungUp', { error: '', spoke: true }]);
});

test('settings: KAT needs only its key, a saved SIP trunk keeps its route, and the number list falls back to the main number', async (t) => {
  const f = await fixture(t);
  const cfg = (phone) => ({
    live: { provider: 'openai', openaiKey: 'k' },
    phone: { enabled: true, openaiRoute: '', openaiSipUrl: '', katApiKey: 'dummy-kat-key', katGroupId: '', katAgentId: '', katChannelId: '', katResultSecret: '', katCallerNumber: '', ...phone },
  });
  const ready = (phone) => phoneOptions(cfg(phone)).providers.openai;
  assert.equal(ready({}), true);
  assert.equal(ready({ katApiKey: '' }), false);
  const trunk = { openaiSipUrl: 'sips:carrier.example', openaiCallerNumber: '+82212345678', openaiSipUsername: 'u', openaiSipPassword: 'p' };
  assert.equal(ready({ ...trunk, katApiKey: '' }), true);
  assert.equal(ready({ openaiSipUrl: 'sips:carrier.example' }), false, 'an unfinished trunk is not replaced silently');
  assert.equal(ready({ ...trunk, katApiKey: '', openaiRoute: 'kat' }), false);

  f.world.channels = () => kat([{ id: 100, phoneNumber: '07012345678', displayName: '예약', isPrimary: true }, { id: 101, phoneNumber: '07012345679', displayName: null }]);
  assert.deepEqual(await readKatNumbers(cfg()), {
    main_number: '07012345678', error: '', numbers: [{ number: '07012345678', name: '예약' }, { number: '07012345679', name: '' }],
  });
  f.world.channels = () => katError(403, 'AG002');
  assert.deepEqual(await readKatNumbers(cfg()), { main_number: '07012345678', error: '', numbers: [{ number: '07012345678', name: '' }] });
  f.world.groups = [];
  assert.deepEqual(await readKatNumbers(cfg()), { main_number: '', error: 'kat_group_not_found', numbers: [] });
});
