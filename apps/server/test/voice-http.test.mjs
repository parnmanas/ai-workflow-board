// 음성 게이트웨이 HTTP 배선 — docs/voice-operator.md.
//
// 공급자 요청 모양은 voice-gateway.test.mjs 가 고정한다. 여기서는 실제 앱을 띄워 그 사이의 배선을 본다:
//   1. voice.use 는 기본 admin 전용이고, Voice lab 은 admin 만 부른다.
//   2. Admin Settings 로 저장한 voice.* 가 곧바로 반영된다(설정 캐시가 저장 때 비워진다).
//   3. /transcribe 는 raw 오디오 본문을 그대로 받아(http-body-parsers) 공급자에 multipart 로 넘긴다.
//   4. /speakable → /speech 가 화면의 낭독 흐름 그대로 동작하고, 오디오 바이트가 그대로 돌아온다.
//   5. 공급자가 꺼져 있거나 키가 틀리면 409 + 사유 — 대체 경로로 조용히 넘어가지 않는다.
//   6. 음성 알림: 서버 이벤트(세션 턴 실패)가 받는 사용자의 SSE 에만 `voice_announcement` 로 가고,
//      소리는 그 사용자만 /api/voice/announcements/:id/audio 로 받는다.
//   7. Operators: 이름을 붙여 여러 개 등록한다. admin 만 등록·수정·해제하고, 필수 셋(manager_id · cli ·
//      session_id)과 이름이 없으면 400, 같은 세션·겹치는 이름/별칭은 409.
//   8. 음성 키(secret)만 바꿔도 설정 캐시가 바로 버려진다.
//   9. 웨이크워드(이름 부르기) 청취는 자체 호스팅 STT 에서만 받고, operator 이름은 언제나 용어집에 실린다.
//
// 네트워크 없이: OpenAI 호환 공급자의 base_url 을 이 테스트가 띄운 가짜 서버로 둔다.
// 실행: node --test --test-force-exit test/voice-http.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createUser, createAccount, createAgent } from './helpers/fixtures.mjs';
import { openSseStream } from './helpers/sse-listener.mjs';

process.env.PORT = process.env.TEST_SERVER_PORT || '0';

async function call(url, init) {
  const res = await fetch(url, init);
  const buf = Buffer.from(await res.arrayBuffer());
  let body = null;
  try { body = JSON.parse(buf.toString('utf8')); } catch { body = null; }
  return { status: res.status, body, buf, headers: res.headers };
}

/** OpenAI 호환 오디오 서버 흉내 — 받은 요청을 기록하고 고정 응답을 준다. */
async function startFakeAudioServer() {
  const seen = [];
  let finishStream;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({ url: req.url, headers: req.headers, body });
      if (req.url === '/v1/audio/transcriptions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: ' 롤프 세션 상태 알려줘 ' }));
      } else if (req.url === '/v1/audio/speaker/embedding') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: 'speaker-v1', embedding: Array.from({ length: 192 }, (_, i) => i === 0 ? 1 : 0) }));
      } else if (req.url === '/v1/audio/speaker/filter') {
        res.writeHead(204, { 'x-speaker-ignored': 'speaker_mismatch', 'x-speaker-score': '0.1' });
        res.end();
      } else if (req.url === '/v1/audio/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ id: 'qwen3-asr', name: 'Qwen' }, { id: 'whisper-large-v3-turbo', name: 'Whisper' }], speaker: { ready: true } }));
      } else if (req.url === '/v1/audio/speech') {
        if (JSON.parse(body.toString()).stream) {
          res.writeHead(200, { 'content-type': 'audio/pcm' });
          res.write(Buffer.from([1, 2]));
          finishStream = () => res.end(Buffer.from([3, 4]));
          return;
        }
        res.writeHead(200, { 'content-type': 'audio/mpeg' });
        res.end(Buffer.from('ID3-fake-mp3'));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, finishStream: () => finishStream?.(), url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((r) => server.close(r)) };
}

test('voice gateway: permissions, settings, transcribe, speakable → speech, and honest failures', async (t) => {
  const fake = await startFakeAudioServer();
  t.after(() => fake.close());
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService, activityEvents } = modules;
  const base = `http://localhost:${port}`;

  const admin = await createUser(app, getDataSourceToken, { name: 'admin', role: 'admin' });
  const plain = await createUser(app, getDataSourceToken, { name: 'plain', role: 'user' });
  const account = await createAccount(app, getDataSourceToken, 'voice-http', { ownerUserId: admin.id });
  const host1 = await createAgent(app, getDataSourceToken, account.id, { name: 'voice-host-1', type: 'manager' });
  const host2 = await createAgent(app, getDataSourceToken, account.id, { name: 'voice-host-2', type: 'manager' });
  const adminToken = app.get(AuthService).createSession(admin.id);
  const plainToken = app.get(AuthService).createSession(plain.id);
  const adminAuth = { Authorization: `Bearer ${adminToken}` };
  const plainAuth = { Authorization: `Bearer ${plainToken}` };
  const json = { 'Content-Type': 'application/json' };

  // 1. 권한
  assert.equal((await call(`${base}/api/voice/config`, { headers: plainAuth })).status, 403, 'voice.use is admin-only by default');
  assert.equal((await call(`${base}/api/voice/lab/speech`, { method: 'POST', headers: { ...plainAuth, ...json }, body: '{}' })).status, 403);

  await t.test('live sessions require voice.use and configured credentials', async () => {
    const transcription = (headers = {}) => call(base + '/api/voice/live/transcription', { method: 'POST', headers });
    assert.equal((await transcription()).status, 401);
    assert.equal((await transcription(plainAuth)).status, 403);
    assert.equal((await transcription(adminAuth)).status, 409);
    const negotiate = (auth = {}) => call(`${base}/api/voice/live/sessions`, {
      method: 'POST', headers: { ...auth, ...json }, body: JSON.stringify({ provider: 'gemini' }),
    });
    assert.equal((await negotiate()).status, 401);
    assert.equal((await negotiate(plainAuth)).status, 403);
    const disabled = await negotiate(adminAuth);
    assert.equal(disabled.status, 409);
    assert.match(disabled.body.error, /disabled/i);
    const select = (provider) => call(`${base}/api/admin/settings`, {
      method: 'PATCH', headers: { ...adminAuth, ...json }, body: JSON.stringify({ settings: { 'voice.live.provider': provider } }),
    });
    assert.equal((await select('gemini')).status, 200);
    assert.equal((await transcription(adminAuth)).status, 409);
    const unconfigured = await negotiate(adminAuth);
    assert.equal(unconfigured.status, 409);
    assert.match(unconfigured.body.error, /key/i);
    assert.equal((await select('none')).status, 200);
  });

  await t.test('saved GPT-Live voice reaches the next WebRTC session and survives a one-time override', async () => {
    const settings = (settings, auth = adminAuth) => call(base + '/api/admin/settings', {
      method: 'PATCH', headers: { ...auth, ...json }, body: JSON.stringify({ settings }),
    });
    const session = voice => call(base + '/api/voice/live/sessions', {
      method: 'POST', headers: { ...adminAuth, ...json }, body: JSON.stringify({ provider: 'openai', sdp: 'v=0-offer', voice }),
    });
    const saved = { 'voice.live.provider': 'openai', 'voice.live.openai.voice': 'cedar',
      'voice.live.openai.api_key': 'test-live-secret', 'voice.live.elevenlabs.voice': 'private_voice_id' };
    assert.equal((await settings(saved, plainAuth)).status, 403);
    assert.equal((await settings(saved)).status, 200);
    assert.equal((await settings({ 'voice.live.provider': 'gemini', 'voice.live.openai.voice': 'Kore' })).status, 400);
    const config = await call(base + '/api/voice/config', { headers: adminAuth });
    assert.equal(config.body.live.provider, 'openai');
    assert.equal(config.body.live.voices.openai.selected, 'cedar');
    assert.doesNotMatch(config.buf.toString(), /test-live-secret|private_voice_id/);
    const seen = [];
    const original = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (String(url).startsWith(base + '/')) return original(url, options);
      if (url === 'https://api.openai.com/v1/realtime/client_secrets') {
        return Response.json({ value: 'temporary', expires_at: Math.floor(Date.now() / 1000) + 60,
          session: JSON.parse(options.body).session });
      }
      assert.equal(url, 'https://api.openai.com/v1/live/sessions');
      seen.push(JSON.parse(options.body).session.audio.output.voice);
      return Response.json({ transport: { sdp: 'v=0-answer' } });
    };
    try {
      const transcription = await call(base + '/api/voice/live/transcription', { method: 'POST', headers: adminAuth });
      assert.equal(transcription.status, 201);
      assert.equal(transcription.headers.get('cache-control'), 'no-store');
      assert.equal(transcription.body.model, 'gpt-live-transcribe');
      assert.equal(transcription.body.token, 'temporary');
      assert.doesNotMatch(transcription.buf.toString(), /test-live-secret/);
      assert.equal((await session('unknown')).status, 400);
      assert.equal((await session()).status, 201);
      assert.equal((await session('marin')).status, 201);
      assert.equal((await session()).status, 201);
      assert.deepEqual(seen, ['cedar', 'marin', 'cedar']);
    } finally {
      globalThis.fetch = original;
      await settings({ 'voice.live.provider': 'none', 'voice.live.openai.api_key': '',
        'voice.live.openai.voice': 'noeul', 'voice.live.elevenlabs.voice': 'brian' });
    }
  });

  await t.test('engine-settings conversations, phone voices, live connection checks and agent voices', async () => {
    const settings = (settings) => call(base + '/api/admin/settings', {
      method: 'PATCH', headers: { ...adminAuth, ...json }, body: JSON.stringify({ settings }),
    });
    // 엔진 설정(STT → operator → TTS) 은 기본 선택지가 될 수 있지만 서버 세션은 없다.
    assert.equal((await settings({ 'voice.live.provider': 'engines' })).status, 200);
    const config = (await call(base + '/api/voice/config', { headers: adminAuth })).body;
    assert.equal(config.live.provider, 'engines');
    assert.equal(config.live.engines.ready, false);
    assert.match(config.live.engines.error, /speech-to-text|Speech input/i);
    const session = await call(base + '/api/voice/live/sessions', {
      method: 'POST', headers: { ...adminAuth, ...json }, body: JSON.stringify({ provider: 'engines' }),
    });
    assert.equal(session.status, 400);
    assert.equal((await settings({ 'voice.live.provider': 'bogus' })).status, 400);

    // 전화 목소리: OpenAI 는 GPT-Live 목소리만, ElevenLabs 는 voice id 모양만.
    assert.equal((await settings({ 'voice.phone.openai.voice': 'Kore' })).status, 400);
    assert.equal((await settings({ 'voice.phone.elevenlabs.voice': 'not a voice id!' })).status, 400);
    assert.equal((await settings({ 'voice.phone.openai.voice': 'marin', 'voice.phone.elevenlabs.voice': 'voice_123' })).status, 200);

    // GPT-Live 통화를 거는 길과 KAT 발신 번호.
    assert.equal((await settings({ 'voice.phone.openai.route': 'twilio' })).status, 400);
    assert.equal((await settings({ 'voice.phone.kat.caller_number': '070' })).status, 400);
    assert.equal((await settings({ 'voice.phone.openai.route': 'kat', 'voice.phone.kat.caller_number': '070-1234-5678' })).status, 200);
    assert.equal((await settings({ 'voice.phone.openai.route': '', 'voice.phone.kat.caller_number': '' })).status, 200);

    // 연결 확인 — admin 만, 저장한 키로 무료 읽기 하나. 키는 응답에 없다.
    const check = (provider, auth = adminAuth) => call(`${base}/api/voice/engines/live/${provider}/check`, { method: 'POST', headers: auth });
    assert.equal((await check('openai', plainAuth)).status, 403);
    assert.equal((await check('bogus')).status, 400);
    const noKey = await check('gemini');
    assert.equal(noKey.status, 200);
    assert.deepEqual([noKey.body.ok, noKey.body.code, noKey.body.message], [false, 'no_key', 'No API key is saved for this model.']);
    assert.equal((await settings({ 'voice.live.gemini.api_key': 'gemini-check-secret' })).status, 200);
    const original = globalThis.fetch;
    const seen = [];
    globalThis.fetch = (url, options) => {
      if (String(url).startsWith(base + '/')) return original(url, options);
      seen.push([url, options.method ?? 'GET', options.headers['x-goog-api-key']]);
      return Promise.resolve(new Response('{}', { status: seen.length === 1 ? 200 : 400 }));
    };
    try {
      const ok = await check('gemini');
      assert.equal(ok.body.ok, true);
      assert.match(ok.body.message, /gemini-3\.8-live/);
      const rejected = await check('gemini');
      assert.deepEqual([rejected.body.ok, rejected.body.status], [false, 400]);
      assert.doesNotMatch(ok.buf.toString() + rejected.buf.toString(), /gemini-check-secret/);
      assert.deepEqual(seen, Array(2).fill(['https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-live', 'GET', 'gemini-check-secret']));
    } finally {
      globalThis.fetch = original;
    }

    // 전화 에이전트 목소리 — 연결 정보가 없으면 읽지 않는다.
    assert.equal((await call(base + '/api/voice/engines/phone/agents', { headers: plainAuth })).status, 403);
    assert.deepEqual((await call(base + '/api/voice/engines/phone/agents', { headers: adminAuth })).body, { elevenlabs: null, kat: null, kat_numbers: null });
    await settings({ 'voice.live.provider': 'none', 'voice.live.gemini.api_key': '', 'voice.phone.openai.voice': '', 'voice.phone.elevenlabs.voice': '' });
  });

  await t.test('phone routes enforce authentication, account ownership and provider readiness', async () => {
    const foreign = await createAccount(app, getDataSourceToken, 'other-owner', { ownerUserId: plain.id });
    const phone = `${base}/api/voice/phone`;
    const owned = { ...adminAuth, 'X-Account-Id': account.id };
    const other = { ...adminAuth, 'X-Account-Id': foreign.id };
    const id = 'ac73d4ca-1cca-4058-8946-7d0a813ce561';
    const dial = (auth) => call(`${phone}/calls`, { method: 'POST', headers: { ...auth, ...json },
      body: JSON.stringify({ request_id: id, destination: '+12025550123', provider: 'openai', objective: 'Test only' }),
    });
    assert.equal((await call(`${phone}/options`)).status, 401);
    assert.equal((await call(`${phone}/options`, { headers: { ...plainAuth, 'X-Account-Id': foreign.id } })).status, 403);
    assert.equal((await call(`${phone}/options`, { headers: other })).status, 403);
    assert.equal((await dial(other)).status, 403);
    assert.equal((await call(`${phone}/calls/${id}`, { headers: other })).status, 403);
    assert.equal((await call(`${phone}/calls/${id}/cancel`, { method: 'POST', headers: other })).status, 403);
    const options = await call(`${phone}/options`, { headers: owned });
    assert.equal(options.status, 200);
    assert.equal(options.headers.get('cache-control'), 'no-store');
    assert.equal(options.body.enabled, false);
    assert.deepEqual(options.body.providers, { openai: false, gemini: false, elevenlabs: false });
    assert.equal((await dial(owned)).status, 503);
    const list = await call(`${phone}/calls`, { headers: owned });
    assert.deepEqual([list.status, list.body.calls], [200, []]);
    assert.equal((await call(`${phone}/results/kat`, { method: 'POST', headers: { ...adminAuth, ...json }, body: '{}' })).status, 401);

    // 통화 음성 WebSocket 은 로그인 없이 닿지만, AWB 가 건 통화에 KAT 이 서명한 접속만 받는다.
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/voice/phone/stream/${id}`, { headers: { 'X-Kat-Call-Id': id } });
    const [, refused] = await once(socket, 'unexpected-response');
    assert.equal(refused.statusCode, 403);
    refused.destroy();
  });

  // 꺼져 있으면 꺼져 있다고 말한다.
  let config = await call(`${base}/api/voice/config`, { headers: adminAuth });
  assert.equal(config.status, 200);
  assert.deepEqual(config.body.stt, { provider: 'none', ready: false, error: null });
  const off = await call(`${base}/api/voice/transcribe`, { method: 'POST', headers: { ...adminAuth, 'Content-Type': 'audio/webm' }, body: Buffer.from('x') });
  assert.equal(off.status, 409);
  assert.equal(off.body.error, 'voice_stt_disabled');

  // 2. Admin Settings 로 저장 → 바로 반영
  const saved = await call(`${base}/api/admin/settings`, {
    method: 'PATCH', headers: { ...adminAuth, ...json },
    body: JSON.stringify({ settings: {
      'voice.stt.provider': 'openai',
      'voice.tts.provider': 'openai',
      'voice.openai.base_url': fake.url,
      'voice.stt.model': 'local-asr',
      'voice.tts.openai.model': 'local-tts',
      'voice.tts.openai.voice': 'kore',
      'voice.stt.languages': 'ko,en',
      'voice.stt.terms': 'AWB, rolf',
    } }),
  });
  assert.equal(saved.status, 200, saved.buf.toString());
  config = await call(`${base}/api/voice/config`, { headers: adminAuth });
  assert.equal(config.body.stt.ready, true, JSON.stringify(config.body));
  assert.deepEqual(config.body.tts, { provider: 'openai', ready: true, error: null, voice: 'kore', streaming: false });
  assert.deepEqual(config.body.lab, { stt: ['openai'], tts: ['openai'] });
  const settingsList = await call(`${base}/api/admin/settings`, { headers: adminAuth });
  assert.ok(settingsList.body.some((s) => s.key === 'voice.soniox.api_key' && s.is_secret), 'voice keys are listed as secrets');

  // 3. raw 오디오 → 공급자 multipart
  const clip = Buffer.from('webm-bytes-\u0000\u0001\u0002');
  const transcribed = await call(`${base}/api/voice/transcribe`, {
    method: 'POST', headers: { ...adminAuth, 'Content-Type': 'audio/webm;codecs=opus' }, body: clip,
  });
  assert.equal(transcribed.status, 200, transcribed.buf.toString());
  assert.equal(transcribed.body.text, '롤프 세션 상태 알려줘');
  assert.equal(transcribed.body.provider, 'openai');
  assert.equal(transcribed.body.model, 'local-asr');
  const upstream = fake.seen.find((s) => s.url === '/v1/audio/transcriptions');
  assert.match(String(upstream.headers['content-type']), /^multipart\/form-data/);
  assert.equal(upstream.headers.authorization, undefined, 'self-hosted: no key, no Authorization header');
  assert.ok(upstream.body.includes(clip), 'the recorded bytes reach the provider untouched');
  assert.ok(upstream.body.includes(Buffer.from('filename="utterance.webm"')));
  assert.ok(upstream.body.includes(Buffer.from('AWB, rolf.')), 'vocabulary rides the prompt for a self-hosted server');

  // 4. 낭독 흐름: 화면용 답 → 조각 → 소리
  const speakable = await call(`${base}/api/voice/speakable`, {
    method: 'POST', headers: { ...adminAuth, ...json },
    body: JSON.stringify({ text: '## 결과\n배포 끝났어요.\n```sh\nnpm run build\n```\n- 커밋 3f2c3761 반영' }),
  });
  assert.equal(speakable.status, 200);
  assert.deepEqual(speakable.body.chunks, ['결과. 배포 끝났어요. 커밋 반영.']);
  // 레포트 읽어주기: 단위 배열 → 단위마다 조각(순서 · 개수 그대로, 표는 빈 칸)
  const units = await call(`${base}/api/voice/speakable`, {
    method: 'POST', headers: { ...adminAuth, ...json },
    body: JSON.stringify({ units: ['# 주간 매출', '| a | b |\n|---|---|\n| 1 | 2 |', '매출이 늘었습니다.'] }),
  });
  assert.equal(units.status, 200);
  assert.deepEqual(units.body.units, [['주간 매출.'], [], ['매출이 늘었습니다.']]);
  for (const bad of [{ units: 'text' }, { units: [1] }]) {
    const refused = await call(`${base}/api/voice/speakable`, { method: 'POST', headers: { ...adminAuth, ...json }, body: JSON.stringify(bad) });
    assert.equal(refused.status, 400, JSON.stringify(bad));
  }
  const tooMany = await call(`${base}/api/voice/speakable`, {
    method: 'POST', headers: { ...adminAuth, ...json }, body: JSON.stringify({ units: Array.from({ length: 2001 }, () => 'a') }),
  });
  assert.equal(tooMany.status, 413);
  const speech = await call(`${base}/api/voice/speech`, {
    method: 'POST', headers: { ...adminAuth, ...json }, body: JSON.stringify({ text: speakable.body.chunks[0] }),
  });
  assert.equal(speech.status, 200);
  assert.equal(speech.headers.get('content-type'), 'audio/mpeg');
  assert.equal(speech.headers.get('cache-control'), 'no-store');
  assert.equal(speech.buf.toString(), 'ID3-fake-mp3');
  const ttsUpstream = JSON.parse(fake.seen.find((s) => s.url === '/v1/audio/speech').body.toString());
  assert.deepEqual(ttsUpstream, { model: 'local-tts', input: '결과. 배포 끝났어요. 커밋 반영.', voice: 'kore', response_format: 'mp3' });

  // lab 은 활성 공급자와 무관하게 고른 공급자를 부른다 — 키가 없으면 그 사유로 거절한다.
  const labNoKey = await call(`${base}/api/voice/lab/speech`, {
    method: 'POST', headers: { ...adminAuth, ...json }, body: JSON.stringify({ provider: 'elevenlabs', text: '안녕' }),
  });
  assert.equal(labNoKey.status, 409);
  assert.match(labNoKey.body.message, /ElevenLabs API key is not set/);

  // 6. 음성 알림 — 세션 턴이 오류로 끝나면 driver 에게만 간다.
  const adminStream = await openSseStream(port, adminToken, {});
  const plainStream = await openSseStream(port, plainToken, {});
  t.after(() => { adminStream.close(); plainStream.close(); });
  activityEvents.emit('agent_session_update', {
    session: { manager_id: host1.id, manager_name: 'rolf', cli: 'claude', session_id: 's1', title: '배포', status: 'error', driver_user_id: admin.id },
    reason: 'turn_failed',
    driver_user_id: admin.id,
    timestamp: new Date().toISOString(),
  });
  const frame = await adminStream.waitFor('voice_announcement', () => true, 5000);
  const announcement = typeof frame.data === 'string' ? JSON.parse(frame.data) : frame.data;
  assert.equal(announcement.kind, 'session_turn_failed');
  assert.equal(announcement.text, "rolf의 Claude Code 세션 '배포'에서 오류가 났어요.");
  assert.deepEqual(announcement.target, { type: 'session', manager_id: host1.id, cli: 'claude', session_id: 's1' });
  const leaked = await plainStream.drainOfType('voice_announcement', 300);
  assert.equal(leaked.length, 0, 'other users never see it');
  const announcementAudio = await call(`${base}/api/voice/announcements/${announcement.id}/audio`, { headers: adminAuth });
  assert.equal(announcementAudio.status, 200);
  assert.equal(announcementAudio.buf.toString(), 'ID3-fake-mp3');
  const notYours = await call(`${base}/api/voice/announcements/${announcement.id}/audio`, { headers: plainAuth });
  assert.equal(notYours.status, 403, 'voice.use is required before ownership is even checked');

  // 7. Operators
  const operatorsUrl = `${base}/api/voice/operators`;
  const register = (body, auth = adminAuth) => call(operatorsUrl, { method: 'POST', headers: { ...auth, ...json }, body: JSON.stringify(body) });
  const patchOperator = (id, body, auth = adminAuth) => call(`${operatorsUrl}/${id}`, { method: 'PATCH', headers: { ...auth, ...json }, body: JSON.stringify(body) });
  assert.deepEqual((await call(operatorsUrl, { headers: adminAuth })).body, { operators: [] });
  assert.equal((await register({ name: 'Jarvis', manager_id: host1.id })).body.error, 'operator_session_required');
  assert.equal((await register({ name: ' ', manager_id: host1.id, cli: 'claude', session_id: 's1' })).body.error, 'operator_name_required');
  const jarvis = await register({
    name: 'Jarvis', aliases: '자비스, 쟈비스, jarvis', manager_id: host1.id, cli: 'claude', session_id: 's1', cwd: '/home/parn/awb-operator', title: 'Operator',
  });
  assert.equal(jarvis.status, 201, jarvis.buf.toString());
  assert.equal(jarvis.body.operator.created_by, admin.id);
  assert.deepEqual(jarvis.body.operator.aliases, ['자비스', '쟈비스'], 'an alias equal to the name is dropped');
  const friday = await register({ name: 'Friday', manager_id: host2.id, cli: 'codex', session_id: 's2' });
  assert.equal(friday.status, 201);
  const sameSession = await register({ name: 'Other', manager_id: host1.id, cli: 'claude', session_id: 's1' });
  assert.deepEqual([sameSession.status, sameSession.body.error], [409, 'operator_session_taken']);
  const sameName = await register({ name: 'JAR VIS', manager_id: host1.id, cli: 'claude', session_id: 's3' });
  assert.deepEqual([sameName.status, sameName.body.error], [409, 'operator_name_taken'], 'case and spaces do not make a new name');
  const aliasClash = await patchOperator(friday.body.operator.id, { aliases: ['자비스'] });
  assert.deepEqual([aliasClash.status, aliasClash.body.error], [409, 'operator_name_taken'], 'an alias may not call another operator');
  const renamed = await patchOperator(friday.body.operator.id, { name: '프라이데이', aliases: ['Friday'] });
  assert.equal(renamed.status, 200, renamed.buf.toString());
  assert.deepEqual([renamed.body.operator.name, renamed.body.operator.aliases, renamed.body.operator.session_id], ['프라이데이', ['Friday'], 's2']);
  assert.equal((await patchOperator('nope', { name: 'x' })).status, 404);
  assert.equal((await register({ name: 'Mine', manager_id: 'h', cli: 'claude', session_id: 'x' }, plainAuth)).status, 403);
  assert.equal((await patchOperator(friday.body.operator.id, { name: 'x' }, plainAuth)).status, 403);
  assert.equal((await call(`${operatorsUrl}/${friday.body.operator.id}`, { method: 'DELETE', headers: plainAuth })).status, 403);
  const listed = await call(operatorsUrl, { headers: adminAuth });
  assert.deepEqual(listed.body.operators.map((op) => op.name), ['Jarvis', '프라이데이']);

  // 8. 키(secret)만 바꿔도 곧바로 반영 — OpenAI 키를 지우면 OpenAI 본가 base_url 에서는 준비 안 됨이 된다.
  await call(`${base}/api/admin/settings`, {
    method: 'PATCH', headers: { ...adminAuth, ...json },
    body: JSON.stringify({ settings: { 'voice.openai.base_url': 'https://api.openai.com/v1' } }),
  });
  assert.equal((await call(`${base}/api/voice/config`, { headers: adminAuth })).body.stt.ready, false, 'hosted OpenAI without a key');
  await call(`${base}/api/admin/settings`, {
    method: 'PATCH', headers: { ...adminAuth, ...json }, body: JSON.stringify({ settings: { 'voice.openai.api_key': 'sk-new' } }),
  });
  config = await call(`${base}/api/voice/config`, { headers: adminAuth });
  assert.equal(config.body.stt.ready, true, 'a secret-only save is visible at once');
  assert.equal(config.body.live.providers.openai, true, 'the official OpenAI credential can also negotiate live sessions');
  assert.equal(config.buf.includes('sk-new'), false, 'public config must never return the shared key');
  await call(`${base}/api/admin/settings`, {
    method: 'PATCH', headers: { ...adminAuth, ...json }, body: JSON.stringify({ settings: { 'voice.openai.base_url': fake.url } }),
  });
  assert.equal((await call(`${base}/api/voice/config`, { headers: adminAuth })).body.live.providers.openai, false,
    'a credential for a custom endpoint cannot be sent to the OpenAI live API');

  // 5. 모르는 공급자 이름은 대체하지 않고 거절한다.
  await call(`${base}/api/admin/settings`, {
    method: 'PATCH', headers: { ...adminAuth, ...json }, body: JSON.stringify({ settings: { 'voice.tts.provider': 'clova' } }),
  });
  const unknown = await call(`${base}/api/voice/speech`, {
    method: 'POST', headers: { ...adminAuth, ...json }, body: JSON.stringify({ text: '안녕' }),
  });
  assert.equal(unknown.status, 409);
  assert.equal(unknown.body.error, 'voice_tts_unknown_provider');

  // 9. 웨이크워드 — 상시 청취는 자체 호스팅 STT 에서만. 클라우드 엔진이면 이유와 함께 거절한다.
  const wakeClip = { method: 'POST', headers: { ...adminAuth, 'Content-Type': 'audio/wav' }, body: Buffer.from('RIFF-wake') };
  const wakeOnCloud = await call(`${base}/api/voice/transcribe?purpose=wake`, wakeClip);
  assert.deepEqual([wakeOnCloud.status, wakeOnCloud.body.error], [409, 'voice_wake_needs_self_hosted']);
  config = await call(`${base}/api/voice/config`, { headers: adminAuth });
  assert.equal(config.body.wake.ready, false);
  assert.match(config.body.wake.error, /self-hosted/);
  await call(`${base}/api/admin/settings`, {
    method: 'PATCH', headers: { ...adminAuth, ...json },
    body: JSON.stringify({ settings: { 'voice.stt.provider': 'local', 'voice.tts.provider': 'local', 'voice.local.base_url': fake.url } }),
  });
  config = await call(`${base}/api/voice/config`, { headers: adminAuth });
  assert.deepEqual(config.body.wake, { ready: true, error: null });
  assert.equal(config.body.tts.streaming, true);
  assert.equal((await call(`${base}/api/voice/speech/stream`, { method: 'POST', headers: { ...plainAuth, ...json }, body: '{"text":"안녕"}' })).status, 403);
  const streamed = await fetch(`${base}/api/voice/speech/stream`, {
    method: 'POST', headers: { ...adminAuth, ...json }, body: '{"text":"안녕하세요."}', signal: AbortSignal.timeout(5000),
  });
  assert.equal(streamed.status, 200);
  assert.equal(streamed.headers.get('x-audio-sample-rate'), '24000');
  assert.equal(streamed.headers.get('x-accel-buffering'), 'no');
  const reader = streamed.body.getReader();
  assert.deepEqual([...((await reader.read()).value)], [1, 2], 'first packet arrives before the upstream completes');
  fake.finishStream();
  assert.deepEqual([...((await reader.read()).value)], [3, 4]);
  assert.equal((await reader.read()).done, true);
  reader.releaseLock();
  fake.seen.length = 0;
  const heard = await call(`${base}/api/voice/transcribe?purpose=wake`, wakeClip);
  assert.equal(heard.status, 200, heard.buf.toString());
  assert.equal(heard.body.provider, 'local');
  const wakeUpstream = fake.seen.find((x) => x.url === '/v1/audio/transcriptions');
  assert.ok(
    wakeUpstream.body.includes(Buffer.from('AWB, rolf, Jarvis, 자비스, 쟈비스, 프라이데이, Friday.')),
    'operator names and aliases ride the vocabulary so the engine spells them as registered',
  );
  const removed = await call(`${operatorsUrl}/${jarvis.body.operator.id}`, { method: 'DELETE', headers: adminAuth });
  assert.deepEqual(removed.body.operators.map((op) => op.name), ['프라이데이']);

  // Profile ownership comes from the authenticated session, never a body/user-id query.
  const profileUrl = `${base}/api/voice/speaker`;
  const modelChoices = await call(`${base}/api/voice/lab/models`, { headers: adminAuth });
  assert.deepEqual(modelChoices.body.models.map((m) => m.id), ['qwen3-asr', 'whisper-large-v3-turbo']);
  assert.equal((await call(`${base}/api/voice/lab/models`, { headers: plainAuth })).status, 403);
  assert.equal((await call(profileUrl, { headers: plainAuth })).status, 403);
  assert.equal((await call(profileUrl, {})).status, 401);
  const secondAdmin = await createUser(app, getDataSourceToken, { name: 'another-admin', role: 'admin' });
  const secondAuth = { Authorization: `Bearer ${app.get(AuthService).createSession(secondAdmin.id)}` };
  const enrolled = await call(`${profileUrl}/enroll`, { method: 'POST', headers: { ...adminAuth, 'Content-Type': 'audio/webm' }, body: Buffer.from('MY-VOICE-RAW') });
  assert.equal(enrolled.status, 200, enrolled.buf.toString());
  assert.equal(enrolled.body.enrolled, true);
  assert.equal(enrolled.body.embeddings, undefined, 'private voice features never leave the server');
  assert.ok(fake.seen.find((r) => r.url === '/v1/audio/speaker/embedding').body.includes(Buffer.from('MY-VOICE-RAW')), 'raw body parser preserves enrollment bytes');
  assert.equal((await call(profileUrl, { headers: secondAuth })).body.enrolled, false);
  assert.equal((await call(`${profileUrl}?user_id=${admin.id}`, { headers: secondAuth })).body.enrolled, false);
  fake.seen.length = 0;
  const mismatched = await call(`${base}/api/voice/transcribe?purpose=wake`, wakeClip);
  assert.equal(mismatched.status, 200);
  assert.equal(mismatched.body.ignored, 'speaker_mismatch');
  assert.equal(mismatched.body.text, '');
  assert.ok(!fake.seen.some((r) => r.url === '/v1/audio/transcriptions'), 'foreign voice is never recognized');
  assert.equal((await call(profileUrl, { method: 'DELETE', headers: secondAuth })).status, 200);
  assert.equal((await call(profileUrl, { headers: adminAuth })).body.enrolled, true, 'another user cannot delete this profile');
  assert.equal((await call(profileUrl, { method: 'DELETE', headers: adminAuth })).body.enrolled, false);
  await t.test('Realtime is opt-in, returns MP3 over REST, and cancels on HTTP disconnect', { timeout: 15000 }, async t => {
    const { VoiceService } = await import('../dist/modules/voice/voice.service.js');
    const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(upstream, 'listening');
    t.after(() => {
      for (const client of upstream.clients) client.terminate();
      upstream.close();
    });
    const service = app.get(VoiceService);
    service.realtimeSocket = class extends WebSocket {
      constructor(url, options) {
        assert.equal(url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
        super('ws://127.0.0.1:' + upstream.address().port, options);
      }
    };
    t.after(() => { service.realtimeSocket = undefined; });
    const started = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    const received = [];
    upstream.on('connection', (socket, request) => {
      const send = data => socket.send(JSON.stringify(data));
      send({ type: 'session.created' });
      socket.on('message', data => {
        const event = JSON.parse(data.toString());
        if (event.type === 'response.cancel') return cancelled.resolve(event.response_id);
        received.push([request.headers.authorization, event.response.audio.output.voice]);
        send({ type: 'response.created', response: { id: 'reading' } });
        send({ type: 'response.output_audio.delta', response_id: 'reading', delta: Buffer.alloc(4800).toString('base64') });
        if (received.length === 3) return started.resolve();
        send({ type: 'response.output_audio.done', response_id: 'reading' });
        send({ type: 'response.done', response: { id: 'reading', status: 'completed', usage: {
          input_token_details: { text_tokens: 100 }, output_token_details: { audio_tokens: 2, text_tokens: 5 },
        } } });
      });
    });
    const headers = { ...adminAuth, ...json };
    const save = settings => call(base + '/api/admin/settings', { method: 'PATCH', headers, body: JSON.stringify({ settings }) });
    const speak = (path, input, signal) => call(base + '/api/voice/' + path, { method: 'POST', headers, signal,
      body: JSON.stringify({ text: 'Test', ...input }) });
    assert.equal((await save({ 'voice.openai_realtime.api_key': 'synthetic-test-key', 'voice.openai_realtime.voice': 'cedar' })).status, 200);
    assert.ok(!(await call(base + '/api/admin/settings', { headers })).buf.includes('synthetic-test-key'));
    const lab = await speak('lab/speech', { provider: 'openai-realtime', voice: 'marin' });
    assert.equal(lab.status, 200);
    assert.ok(Number(lab.headers.get('x-voice-estimated-usd')) > 0);
    assert.ok(lab.headers.has('x-voice-synthesis-ms'));
    assert.equal((await call(base + '/api/voice/config', { headers })).body.tts.provider, 'local');
    assert.equal((await save({ 'voice.tts.provider': 'openai-realtime' })).status, 200);
    const speech = await speak('speech');
    assert.equal(speech.status, 200);
    assert.equal(speech.headers.get('content-type'), 'audio/mpeg');
    assert.equal(speech.headers.get('cache-control'), 'no-store');
    assert.ok(!speech.headers.has('x-voice-estimated-usd'));
    assert.equal(speech.buf.readUInt16BE(0) & 0xfffe, 0xfff2);
    assert.deepEqual(received, [['Bearer synthetic-test-key', 'marin'], ['Bearer synthetic-test-key', 'cedar']]);
    const controller = new AbortController();
    const pending = speak('speech', {}, controller.signal);
    await started.promise;
    controller.abort();
    await assert.rejects(pending, e => e.name === 'AbortError');
    assert.equal(await cancelled.promise, 'reading');
  });
});
