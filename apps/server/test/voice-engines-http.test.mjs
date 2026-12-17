// 목소리 고르기 HTTP 배선 — docs/voice-operator.md "목소리 고르기".
//
// 실제 앱을 띄워 본다(공급자 모양과 캐시 규칙은 voice-voices.test.mjs):
//   1. /api/voice/engines 는 admin 전용이다(목록 · 미리듣기는 저장된 키로 서버 안에서만 부르고 비용이 든다).
//   2. 엔진 카드: 활성 엔진 · 준비 상태 · 사유 · 저장한 선택이 실린다.
//   3. 셀프호스팅 서버의 목록을 받아 정규화하고, 미리듣기는 실제 합성 경로로 읽어 두 번째부터 캐시한다.
//   4. Admin Settings 로 저장한 엔진별 목소리가 /api/voice/speech 에 곧바로 쓰이고, 목록에서 사라졌으면 기본값으로
//      읽은 뒤 엔진 카드에 표시된다.
//
// 네트워크 없이: 셀프호스팅 엔진의 base_url 을 이 테스트가 띄운 가짜 서버로 둔다.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createUser } from './helpers/fixtures.mjs';

process.env.PORT = process.env.TEST_SERVER_PORT || '0';

async function call(url, init) {
  const res = await fetch(url, init);
  const buf = Buffer.from(await res.arrayBuffer());
  let body = null;
  try { body = JSON.parse(buf.toString('utf8')); } catch { body = null; }
  return { status: res.status, body, buf, headers: res.headers };
}

async function startFakeVoiceServer() {
  const seen = [];
  const state = { voices: [
    { id: 'sohee', name: 'Sohee — 한국어 여성(기본)', language: 'ko', gender: 'female', request: { voice: 'sohee' } },
    { id: 'sohee-calm', name: 'Sohee — 차분하게', language: 'ko', gender: 'female', request: { voice: 'sohee', instructions: 'secret' } },
    { id: 'ryan', name: 'Ryan — 영어 남성', language: 'en', gender: 'male', request: { voice: 'ryan' } },
  ] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      seen.push({ url: req.url, body: body ? JSON.parse(body) : null });
      if (req.url === '/v1/audio/voices') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ default: 'sohee', voices: state.voices }));
      } else if (req.url === '/v1/audio/speech') {
        const voice = JSON.parse(body).voice;
        if (voice !== 'default' && !state.voices.some((v) => v.id === voice)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: `unknown voice ${voice}` }));
          return;
        }
        res.writeHead(200, { 'content-type': 'audio/mpeg' });
        res.end(Buffer.from(`ID3-${voice}`));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, state, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((r) => server.close(r)) };
}

test('voice engines: admin-only lists, cached previews and the saved per-engine voice on every speech path', async (t) => {
  const fake = await startFakeVoiceServer();
  t.after(() => fake.close());
  const { app, port, modules } = await bootApp({ port: parseInt(process.env.PORT, 10) });
  t.after(async () => { await closeTestApp(app); });
  const { getDataSourceToken, AuthService } = modules;
  const base = `http://localhost:${port}/api`;
  const admin = await createUser(app, getDataSourceToken, { name: 'voice-admin', role: 'admin' });
  const plain = await createUser(app, getDataSourceToken, { name: 'voice-plain', role: 'user' });
  const adminAuth = { Authorization: `Bearer ${app.get(AuthService).createSession(admin.id)}` };
  const plainAuth = { Authorization: `Bearer ${app.get(AuthService).createSession(plain.id)}` };
  const json = { 'Content-Type': 'application/json' };
  const save = (settings) => call(`${base}/admin/settings`, { method: 'PATCH', headers: { ...adminAuth, ...json }, body: JSON.stringify({ settings }) });
  const preview = (provider, input) => call(`${base}/voice/engines/${provider}/preview`, { method: 'POST', headers: { ...adminAuth, ...json }, body: JSON.stringify(input) });

  // 1. admin 전용
  assert.equal((await call(`${base}/voice/engines`)).status, 401);
  assert.equal((await call(`${base}/voice/engines`, { headers: plainAuth })).status, 403);
  assert.equal((await call(`${base}/voice/engines/local/voices`, { headers: plainAuth })).status, 403);
  assert.equal((await call(`${base}/voice/engines/local/preview`, { method: 'POST', headers: { ...plainAuth, ...json }, body: '{"language":"ko"}' })).status, 403);

  // 2. 아무것도 설정하지 않았으면 엔진마다 사유
  let engines = await call(`${base}/voice/engines`, { headers: adminAuth });
  assert.equal(engines.status, 200);
  assert.equal(engines.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(engines.body.preview_sentences), ['ko', 'en']);
  const local0 = engines.body.engines.find((e) => e.provider === 'local');
  assert.deepEqual([local0.active, local0.ready], [false, false]);
  assert.match(local0.error, /Self-hosted voice server URL is not set/);
  const unconfigured = await call(`${base}/voice/engines/local/voices`, { headers: adminAuth });
  assert.equal(unconfigured.status, 409);
  assert.match(unconfigured.body.message, /Self-hosted voice server URL is not set/);
  assert.equal((await call(`${base}/voice/engines/nope/voices`, { headers: adminAuth })).status, 409);

  // 3. 목록과 미리듣기
  assert.equal((await save({ 'voice.tts.provider': 'local', 'voice.local.base_url': fake.url })).status, 200);
  const listed = await call(`${base}/voice/engines/local/voices`, { headers: adminAuth });
  assert.equal(listed.status, 200, listed.buf.toString());
  assert.deepEqual(listed.body.voices.map((v) => [v.id, v.languages, v.gender]), [['sohee', ['ko'], 'female'], ['sohee-calm', ['ko'], 'female'], ['ryan', ['en'], 'male']]);
  assert.deepEqual([listed.body.source, listed.body.default_voice, listed.body.complete], ['server', 'sohee', true]);
  assert.ok(!listed.buf.includes('instructions'), 'backend request details stay on the server');
  assert.ok(listed.body.fetched_at);
  await call(`${base}/voice/engines/local/voices`, { headers: adminAuth });
  assert.equal(fake.seen.filter((s) => s.url === '/v1/audio/voices').length, 1, 'served from the cache');
  await call(`${base}/voice/engines/local/voices?refresh=1`, { headers: adminAuth });
  assert.equal(fake.seen.filter((s) => s.url === '/v1/audio/voices').length, 2, 'refresh asks the server again');

  const first = await preview('local', { voice: 'ryan', language: 'en' });
  assert.equal(first.status, 200, first.buf.toString());
  assert.equal(first.headers.get('content-type'), 'audio/mpeg');
  assert.equal(first.headers.get('x-voice-preview-cache'), 'miss');
  assert.equal(first.buf.toString(), 'ID3-ryan');
  const spoken = fake.seen.filter((s) => s.url === '/v1/audio/speech');
  assert.equal(spoken.at(-1).body.voice, 'ryan');
  assert.match(spoken.at(-1).body.input, /^Hi there\./);
  const second = await preview('local', { voice: 'ryan', language: 'en' });
  assert.equal(second.headers.get('x-voice-preview-cache'), 'hit');
  assert.equal(fake.seen.filter((s) => s.url === '/v1/audio/speech').length, spoken.length, 'the cached clip is not synthesized again');
  assert.equal((await preview('local', { voice: 'ryan', language: 'fr' })).status, 400);

  // 4. 엔진별로 저장한 목소리가 낭독 경로에 쓰인다
  assert.equal((await save({ 'voice.tts.local.voice': 'sohee-calm' })).status, 200);
  const settings = await call(`${base}/admin/settings`, { headers: adminAuth });
  assert.ok(settings.body.some((s) => s.key === 'voice.tts.local.voice' && s.value === 'sohee-calm'));
  assert.ok(!settings.body.some((s) => s.key === 'voice.tts.voice'), 'the old shared key is no longer a setting');
  const speech = await call(`${base}/voice/speech`, { method: 'POST', headers: { ...adminAuth, ...json }, body: JSON.stringify({ text: '배포 끝났어요.' }) });
  assert.equal(speech.status, 200);
  assert.equal(speech.buf.toString(), 'ID3-sohee-calm');
  engines = await call(`${base}/voice/engines`, { headers: adminAuth });
  const local1 = engines.body.engines.find((e) => e.provider === 'local');
  assert.deepEqual([local1.active, local1.ready, local1.voice, local1.voice_fallback], [true, true, 'sohee-calm', null]);

  // 서버에서 그 목소리가 빠지면(설정 화면이 목록을 새로 받았다) 기본 목소리로 읽고, 엔진 카드와 /voice/config 가
  // 그 사실을 보인다. 캐시가 없을 때 공급자의 거절로 알아채는 경로는 voice-voices.test.mjs 가 본다.
  fake.state.voices = fake.state.voices.filter((v) => v.id !== 'sohee-calm');
  assert.equal((await call(`${base}/voice/engines/local/voices?refresh=1`, { headers: adminAuth })).status, 200);
  const after = await call(`${base}/voice/speech`, { method: 'POST', headers: { ...adminAuth, ...json }, body: JSON.stringify({ text: '다음 보고예요.' }) });
  assert.equal(after.status, 200, after.buf.toString());
  assert.equal(after.buf.toString(), 'ID3-sohee');
  engines = await call(`${base}/voice/engines`, { headers: adminAuth });
  const local2 = engines.body.engines.find((e) => e.provider === 'local');
  assert.deepEqual([local2.voice, local2.voice_fallback?.selected, local2.voice_fallback?.used], ['sohee-calm', 'sohee-calm', 'sohee']);
  const config = await call(`${base}/voice/config`, { headers: adminAuth });
  assert.deepEqual([config.body.tts.voice, config.body.tts.voice_fallback?.used], ['sohee-calm', 'sohee']);
});
