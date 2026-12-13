import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { testSpeechMp3 } from '../../server/test/helpers/voice-mp3.mjs';
import { cliCatalog } from '../src/cli/catalog.ts';

const account = { id: 'a1', name: 'Personal' };
test.use({ launchOptions: { executablePath: process.env.CHROME_PATH || undefined,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] } });
async function voiceFixture(page, { talk = true, phone = true, admin = false, settingsSaveDelay = 0, lab = false } = {}) {
  const providers = { openai: true, gemini: true, elevenlabs: true };
  const calls = [];
  const submissions = [];
  const updates = [];
  const settings = { 'voice.live.provider': 'openai', 'voice.phone.enabled': 'true', 'voice.elevenlabs.api_key': '••••1234' };
  if (lab) Object.assign(settings, { 'voice.tts.provider': 'openai', 'voice.tts.model': 'tts-1', 'voice.tts.voice': 'nova' });
  await page.addInitScript(lab => {
    localStorage.setItem('auth_token', 'mock-login');
    localStorage.setItem('awb.locale', lab ? 'en' : 'ko');
    window.EventSource = class extends EventTarget { readyState = 1; close() {} };
  }, lab);
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice(4);
    let body = [];
    if (path === '/auth/setup-status') body = { needs_setup: false };
    if (path === '/auth/me') body = { id: 'u1', name: 'Voice user', status: 'active', role: admin ? 'admin' : 'user', accounts: [account],
      resolved_permissions: [...(talk ? ['voice.use'] : []), ...(phone ? ['voice.call'] : []), ...(admin ? ['admin.access','admin.settings'] : [])] };
    if (path === '/accounts') body = [account];
    if (path === '/accounts/a1') body = account;
    if (path.includes('/unread') || path.endsWith('counts') || path.includes('/mentions')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    if (path === '/marketing/inbox') body = { total: 0, campaigns: [] };
    if (path === '/voice/speaker') body = { enrolled: false, enabled: false, embeddings: 0 };
    if (path === '/cli-catalog') body = { clis: cliCatalog() };
    if (path === '/voice/operators') body = { operators: [] };
    if (path === '/voice/live/sessions') {
      expect(req.postDataJSON().provider).toBe('gemini');
      body = { provider: 'gemini', url: 'wss://generativelanguage.googleapis.com/mock', setup: { model: 'models/gemini-3.8-live' } };
    }
    if (path === '/voice/phone/options') body = { enabled: true, default_provider: 'gemini', providers, monthly_call_limit: 100 };
    if (path === '/voice/config') body = { stt: { ready: false, provider: 'none' }, tts: { ready: false, provider: 'none' },
      wake: { ready: false }, live: { provider: settings['voice.live.provider'], providers }, lab: { stt: [], tts: lab ? ['openai', 'openai-realtime', 'local'] : [] } };
    if (path === '/voice/phone/calls' && req.method() === 'GET') body = { calls };
    if (path === '/voice/phone/calls' && req.method() === 'POST') {
      expect(req.headers()['x-account-id']).toBe(account.id);
      const input = req.postDataJSON();
      submissions.push(input);
      if (!calls.length) calls.push({ ...input, id: 'call1', status: 'dialing', outcome: 'unconfirmed', summary: '', created_at: '2026-11-01T12:00:00Z' });
      if (submissions.length === 1) { await route.abort('failed'); return; }
      body = calls[0];
    }
    if (path === '/voice/phone/calls/call1') body = calls[0];
    if (path === '/voice/phone/calls/call1/cancel') { calls[0].status = 'canceled'; body = calls[0]; }
    if (path === '/admin/settings') {
      if (req.method() === 'PATCH') {
        updates.push(req.postDataJSON().settings);
        Object.assign(settings, updates.at(-1));
        // 요청 접수와 저장 완료 사이에 다음 편집이 끼어드는 경쟁을 재현한다.
        if (settingsSaveDelay) await new Promise(resolve => setTimeout(resolve, settingsSaveDelay));
        body = {success:true};
      }
      else body = Object.entries(settings).map(([key,value]) => ({key,value,description:'',is_secret:key.endsWith('api_key')}));
    }
    await route.fulfill({ json: body });
  });
  return { calls, submissions, updates };
}

test('Voice settings save each selected live provider while preserving masked keys', async ({ page }) => {
  const { updates } = await voiceFixture(page, { admin: true, settingsSaveDelay: 150 });
  await page.goto('/admin/voice');
  const model = page.getByLabel('기본 실시간 음성 모델', { exact: true });
  const save = page.getByRole('button', { name: '저장', exact: true }).first();
  for (const provider of ['gemini','elevenlabs','openai']) {
    await model.selectOption(provider);
    await save.click();
    await expect.poll(() => updates.at(-1)).toEqual({ 'voice.live.provider': provider });
    // PATCH 접수만으로는 저장이 끝나지 않는다. 재조회 후 저장 버튼이 돌아올 때까지 기다린다.
    await expect(save).toBeDisabled();
    await expect(model).toHaveValue(provider);
  }
});

test('phone-only user reviews then submits and can safely retry a lost reply', async ({ page }) => {
  const { submissions } = await voiceFixture(page, { talk: false });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/voice');
  await expect(page.getByRole('button', { name: '대화 시작' })).toHaveCount(0);
  const submit = page.getByRole('button', { name: '전화 걸기', exact: true });
  await expect(submit).toBeDisabled();
  await expect(page.getByLabel('통화 음성 모델')).toHaveValue('gemini');
  await page.getByLabel('통화 음성 모델').selectOption('elevenlabs');
  await page.getByLabel('상대방 전화번호').fill('02-000-0000');
  await page.getByLabel('전화로 요청할 내용').fill('예약 문의');
  await page.getByLabel('허용할 대안과 조건').fill('7시 반까지');
  await submit.click();
  await expect(page.getByRole('alert').last()).toBeVisible();
  await submit.click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[1]).toEqual(submissions[0]);
  await expect(page.getByText('결과 미확인', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '통화 종료', exact: true }).click();
  await expect(page.getByText('취소됨', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '후속 통화 준비' }).click();
  await expect(page.getByLabel('상대방 전화번호')).toHaveValue('02-000-0000');
  await expect(page.getByLabel('전화로 요청할 내용')).toHaveValue('예약 문의');
  await expect(page.getByLabel('허용할 대안과 조건')).toHaveValue('7시 반까지');
  expect(submissions).toHaveLength(2);
});

test('phone errors explain unsupported numbers, quotas and ambiguous carrier replies in Korean', async ({ page }) => {
  const { calls } = await voiceFixture(page, { talk: false });
  calls.push({ id: 'call1', provider: 'openai', destination: '+8220000000', objective: '예약 확인', conditions: '',
    status: 'unknown', outcome: 'unconfirmed', error: 'provider_connection_unknown', created_at: '2026-11-01T12:00:00Z' });
  let error = 'kat_unsupported_number';
  await page.route('**/api/voice/phone/calls', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 400, json: { error } }) : route.fallback());
  await page.goto('/voice');
  await expect(page.getByText('통화 상태를 확인할 수 없습니다. 다시 걸기 전에 전화 서비스의 통화 기록을 확인하세요.')).toBeVisible();
  await page.getByLabel('상대방 전화번호').fill('0507-1234-1234');
  await page.getByLabel('전화로 요청할 내용').fill('예약 확인');
  const submit = page.getByRole('button', { name: '전화 걸기', exact: true });
  await submit.click();
  await expect(page.getByRole('alert').last()).toContainText('KAT Cloud는 국내 휴대전화(010), 인터넷전화(070), 지역번호');
  error = 'phone_monthly_call_limit_reached';
  await submit.click();
  await expect(page.getByRole('alert').last()).toContainText('이 계정의 월 발신 한도에 도달했습니다.');
});

test.describe('live microphone', () => {
  test('Gemini speech prepares an editable phone request and ending releases the microphone', async ({ page, context }) => {
    await context.grantPermissions(['microphone']);
    const { submissions } = await voiceFixture(page);
    await page.addInitScript(() => {
      const openMic = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async constraints => {
        const stream = await openMic(constraints);
        window.testMic = stream;
        return stream;
      };
    });
    let voiceSocket;
    await page.routeWebSocket('wss://generativelanguage.googleapis.com/mock', socket => {
      voiceSocket = socket;
      socket.onMessage(frame => {
        if (JSON.parse(String(frame)).setup) socket.send(JSON.stringify({ setupComplete: {} }));
      });
    });
    await page.goto('/voice');
    await expect(page.getByLabel('전화로 요청할 내용')).toBeVisible();
    await page.getByLabel('대화 음성 모델', { exact:true }).selectOption('gemini');
    await page.getByRole('button', { name: '대화 시작' }).click();
    await expect(page.getByText('마이크 켜짐')).toBeVisible();
    voiceSocket.send(JSON.stringify({ toolCall: { functionCalls: [{ id: 'r1', name: 'prepare_phone_call',
      args: { destination: '02-000-0000', objective: '예약 문의', conditions: '예약금 없이' } }] } }));
    await expect(page.getByLabel('전화로 요청할 내용')).toHaveValue('예약 문의');
    await expect(page.getByLabel('허용할 대안과 조건')).toHaveValue('예약금 없이');
    expect(submissions).toHaveLength(0);
    await page.getByRole('button', { name: '대화 종료' }).click();
    await expect.poll(() => page.evaluate(() => window.testMic.getTracks()[0].readyState)).toBe('ended');
  });
});

test('Voice Lab decodes the server MP3, measures actual playing, replays earlier clips and keeps the HTTP settings', async ({ page }) => {
  test.setTimeout(60000);
  const { updates } = await voiceFixture(page, { admin: true, lab: true });
  const audio = await testSpeechMp3(0.15);
  const requests = [];
  await page.route('**/api/voice/lab/speech', async route => {
    const request = route.request().postDataJSON();
    requests.push(request);
    if (request.provider === 'local') return route.fulfill({ status: 502, json: { message: 'local unavailable' } });
    return route.fulfill({ body: audio, contentType: 'audio/mpeg',
      headers: { 'X-Voice-Synthesis-Ms': '100', ...(request.provider === 'openai-realtime' ? { 'X-Voice-Estimated-Usd': '0.002' } : {}) } });
  });
  await page.addInitScript(() => {
    window.labStarts = 0;
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      this.addEventListener('playing', () => { if (this.src.startsWith('blob:')) window.labStarts++; }, { once: true });
      return play.call(this);
    };
  });
  await page.goto('/admin/voice');
  const button = name => page.getByRole('button', { name, exact: true });
  await button('Load 100 test sentences').click();
  await button('Compare Qwen, OpenAI Speech and Realtime').click();
  await expect(page.getByText(/300 requests/)).toBeVisible();
  await page.locator('fieldset textarea').fill('2027년 1월 6일입니다.');
  await page.getByLabel('GPU load during test').selectOption('idle');
  await page.getByLabel('Play each clip immediately to measure playback start').check();
  await button('Generate clips').click();
  await expect(button('Reveal')).toBeVisible({ timeout: 15000 });
  expect(requests.map(r => r.provider).sort()).toEqual(['local','openai','openai-realtime']);
  expect(await page.evaluate(() => window.labStarts)).toEqual(2);
  await expect(page.getByText('local unavailable')).toHaveCount(0);
  const available = page.locator('select[aria-label^="Rating for"]:enabled');
  await available.first().selectOption('5');
  await page.locator('select[aria-label^="Fidelity"]').first().selectOption('exact');
  await page.locator('select[aria-label^="Numbers and dates"]').first().selectOption('true');
  await page.getByRole('button', { name: /^▶ [ABC]$/ }).first().click();
  await expect.poll(() => page.evaluate(() => window.labStarts)).toBe(3);
  await button('Reveal').click();
  const download = page.waitForEvent('download');
  await button('Export results').click();
  const report = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  expect(report.load).toBe('idle');
  expect(report.samples.every(s => Number.isFinite(Date.parse(s.requestedAt)))).toBe(true);
  expect(report.samples.filter(s => s.firstPlayingMs > 0)).toHaveLength(2);
  expect(report.summary.filter(s => s.rtf > 0)).toHaveLength(2);
  expect(report.summary[0]).toMatchObject({ averageRating: 5, exact: 1, criticalCorrect: 1 });
  expect(JSON.stringify(report)).not.toMatch(/blob:|local unavailable|mock-login/);
  await page.getByRole('row').filter({ hasText: 'gpt-realtime-2.1-mini' }).getByRole('button').click();
  await expect(page.getByLabel('TTS model', { exact: true })).toHaveValue('gpt-realtime-2.1-mini');
  await page.getByLabel('Text-to-speech provider').selectOption('openai');
  await expect(page.getByLabel('TTS model', { exact: true })).toHaveValue('tts-1');
  expect(updates).toHaveLength(0);
});

test('stopping the Lab aborts the active request and sends no remaining sentences', async ({ page }) => {
  await voiceFixture(page, { admin: true, lab: true });
  await page.addInitScript(() => {
    const realFetch = window.fetch;
    window.labCalls = [];
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/api/voice/lab/speech')) return realFetch(input, init);
      window.labCalls.push('requested');
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => {
        window.labCalls.push('cancelled');
        reject(init.signal.reason);
      }, { once: true }));
    };
  });
  await page.goto('/admin/voice');
  const button = name => page.getByRole('button', { name, exact: true });
  await button('Compare Qwen, OpenAI Speech and Realtime').click();
  await button('Generate clips').click();
  await expect.poll(() => page.evaluate(() => window.labCalls)).toEqual(['requested']);
  await button('Stop').click();
  await expect(button('Generate clips')).toBeEnabled();
  expect(await page.evaluate(() => window.labCalls)).toEqual(['requested', 'cancelled']);
  await expect(button('Reveal')).toHaveCount(0);
});

test('losing Lab permission stops the batch after a single denied request', async ({ page }) => {
  await voiceFixture(page, { admin: true, lab: true });
  let attempts = 0;
  await page.route('**/api/voice/lab/speech', route => {
    attempts++;
    return route.fulfill({ status: 403, json: { error: 'forbidden' } });
  });
  await page.goto('/admin/voice');
  const button = name => page.getByRole('button', { name, exact: true });
  await button('Generate clips').click();
  await button('Reveal').click();
  expect(attempts).toBe(1);
  await expect(page.getByText('0/1', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use this voice' }).first()).toBeDisabled();
});
