import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { testSpeechMp3 } from '../../server/test/helpers/voice-mp3.mjs';
import { cliCatalog } from '../src/cli/catalog.ts';

const account = { id: 'a1', name: 'Personal' };
test.use({ launchOptions: { executablePath: process.env.CHROME_PATH || undefined,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] } });
async function voiceFixture(page, { talk = true, phone = true, admin = false, settingsSaveDelay = 0, lab = false,
  locale = lab ? 'en' : 'ko', extraSettings = {}, phoneAgents = { elevenlabs: null, kat: null }, enginesReady = false, operators = [], operatorsDelay = 0 } = {}) {
  const providers = { openai: true, gemini: true, elevenlabs: true };
  const calls = [];
  const submissions = [];
  const updates = [];
  const settings = { 'voice.live.provider': 'openai', 'voice.phone.enabled': 'true', 'voice.elevenlabs.api_key': '••••1234' };
  Object.assign(settings, { 'voice.live.openai.voice': 'noeul', 'voice.live.gemini.voice': '', 'voice.live.elevenlabs.voice': 'brian' });
  Object.assign(settings, { 'voice.phone.openai.voice': '', 'voice.phone.elevenlabs.voice': '' }, extraSettings);
  const checks = [];
  // 서버는 정의된 설정을 빈 값까지 모두 돌려준다 — 엔진마다 목소리 · 모델 칸이 따로 있다.
  if (lab) Object.assign(settings, { 'voice.tts.provider': 'openai', 'voice.tts.openai.model': 'tts-1', 'voice.tts.openai.voice': 'nova',
    'voice.openai_realtime.model': '', 'voice.openai_realtime.voice': '', 'voice.tts.local.model': '', 'voice.tts.local.voice': '' });
  const readyEngines = lab ? ['local', 'openai-realtime', 'openai'] : [];
  const engines = () => ['local', 'openai-realtime', 'openai', 'elevenlabs', 'typecast', 'azure', 'google'].map(provider => {
    const key = provider === 'openai-realtime' ? 'voice.openai_realtime' : `voice.tts.${provider}`;
    const ready = readyEngines.includes(provider);
    return { provider, active: settings['voice.tts.provider'] === provider, ready, error: ready ? null : 'Add an API key',
      voice: settings[`${key}.voice`] || '', model: settings[`${key}.model`] || '', default_voice: provider === 'local' ? 'default' : 'marin',
      default_model: '', has_model: !['azure', 'google'].includes(provider), streaming: false, voice_fallback: null };
  });
  const voiceList = { voices: [{ id: 'marin', name: 'Marin', languages: [] }, { id: 'nova', name: 'Nova', languages: [] }],
    source: 'docs', complete: true, fetched_at: '2026-12-14T00:00:00Z' };
  await page.addInitScript(({ lab, locale }) => {
    localStorage.setItem('auth_token', 'mock-login');
    localStorage.setItem('awb.locale', locale);
    // 실험실은 접혀 있다 — 실험실을 쓰는 시험은 펼친 채로 시작한다.
    if (lab) localStorage.setItem('awb.voice.lab.open', '1');
    window.EventSource = class extends EventTarget { readyState = 1; close() {} };
  }, { lab, locale });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice(4);
    let body = [];
    if (path === '/auth/setup-status') body = { needs_setup: false };
    if (path === '/auth/me') body = { id: 'u1', name: 'Voice user', status: 'active', role: admin ? 'admin' : 'user', accounts: [account],
      resolved_permissions: [...(talk ? ['voice.use'] : []), ...(phone ? ['voice.call'] : []), ...(admin ? ['admin.access','admin.settings'] : []),
        ...(operators.length ? ['agent_sessions.use'] : [])] };
    if (path === '/accounts') body = [account];
    if (path === '/accounts/a1') body = account;
    if (path.includes('/unread') || path.endsWith('counts') || path.includes('/mentions')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    if (path === '/marketing/inbox') body = { total: 0, campaigns: [] };
    if (path === '/voice/speaker') body = { enrolled: false, enabled: false, embeddings: 0 };
    if (path === '/cli-catalog') body = { clis: cliCatalog() };
    if (path === '/voice/operators') {
      // operator 목록이 음성 설정보다 늦게 오는 경우를 재현한다.
      if (operatorsDelay) await new Promise(resolve => setTimeout(resolve, operatorsDelay));
      body = { operators };
    }
    if (path === '/voice/live/sessions') {
      expect(req.postDataJSON().provider).toBe('gemini');
      body = { provider: 'gemini', url: 'wss://generativelanguage.googleapis.com/mock', setup: { model: 'models/gemini-3.8-live' } };
    }
    if (path === '/voice/phone/options') body = { enabled: true, default_provider: 'gemini', providers, monthly_call_limit: 100 };
    if (path === '/voice/config') body = { stt: { ready: false, provider: 'none' }, tts: { ready: false, provider: 'none' },
      wake: { ready: false }, live: { provider: settings['voice.live.provider'], providers,
        engines: enginesReady ? { ready: true, error: null } : { ready: false, error: 'Speech input is off — choose a speech-to-text provider.' }, voices: {
        openai: { selected: settings['voice.live.openai.voice'], options: ['noeul', 'marin', 'cedar', 'shida'] },
        gemini: { selected: settings['voice.live.gemini.voice'], options: ['Kore', 'Zephyr'] },
      } }, lab: { stt: [], tts: lab ? ['openai', 'openai-realtime', 'local'] : [] } };
    if (path === '/voice/engines') body = { engines: engines(), preview_sentences: { ko: '안녕하세요.', en: 'Hello.' } };
    if (/^\/voice\/engines\/[^/]+\/voices$/.test(path)) body = voiceList;
    if (path === '/voice/engines/elevenlabs/voices') body = { ...voiceList, source: 'api',
      voices: [{ id: 'library_id', name: 'Mina', languages: ['ko'] }] };
    if (path === '/voice/engines/phone/agents') body = phoneAgents;
    const check = /^\/voice\/engines\/live\/([^/]+)\/check$/.exec(path);
    if (check && req.method() === 'POST') {
      checks.push(check[1]);
      body = { provider: check[1], ok: true, code: 'connected', model: 'gpt-live-1.1', status: 200, message: 'Connected — this key can use gpt-live-1.1.', checked_at: '2026-12-17T03:04:00Z' };
    }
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
  return { calls, submissions, updates, checks };
}

test('Voice settings save each selected live provider while preserving masked keys', async ({ page }) => {
  const { updates } = await voiceFixture(page, { admin: true, settingsSaveDelay: 150 });
  await page.goto('/admin/voice');
  const model = page.getByLabel('기본 실시간 음성 모델', { exact: true });
  // 저장 막대는 바꾼 값이 있을 때만 나타난다.
  const bar = page.getByRole('region', { name: '저장하지 않은 음성 설정' });
  const save = bar.getByRole('button', { name: '저장', exact: true });
  await expect(bar).toHaveCount(0);
  for (const provider of ['gemini','elevenlabs','openai']) {
    await model.selectOption(provider);
    await expect(bar).toContainText('저장하지 않은 변경 1개');
    await save.click();
    await expect.poll(() => updates.at(-1)).toEqual({ 'voice.live.provider': provider });
    // PATCH 접수만으로는 저장이 끝나지 않는다. 재조회 후 저장 막대가 사라질 때까지 기다린다.
    await expect(bar).toHaveCount(0);
    await expect(model).toHaveValue(provider);
  }
});

test('Live voice settings survive reload and a one-conversation change never edits defaults', async ({ page, context }) => {
  await context.grantPermissions(['microphone']);
  const { updates } = await voiceFixture(page, { admin: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin/voice');
  const selected = page.getByLabel('GPT-Live 목소리', { exact: true });
  const gemini = page.getByLabel('Gemini Live 목소리', { exact: true });
  await expect(selected).toHaveValue('noeul');
  await expect(page.getByLabel('기본 실시간 음성 모델', { exact: true })).not.toContainText('Noeul');
  await selected.selectOption('cedar');
  await gemini.selectOption('Kore');
  await page.getByRole('button', { name: 'Eleven Realtime 목소리: Brian' }).click();
  await page.getByRole('option', { name: /Mina/ }).click();
  const bar = page.getByRole('region', { name: '저장하지 않은 음성 설정' });
  await bar.getByRole('button', { name: '저장', exact: true }).click();
  await expect(bar).toHaveCount(0);
  expect(updates).toEqual([{ 'voice.live.openai.voice': 'cedar', 'voice.live.gemini.voice': 'Kore', 'voice.live.elevenlabs.voice': 'library_id' }]);
  await page.reload();
  await expect(selected).toHaveValue('cedar');
  await expect(gemini).toHaveValue('Kore');
  await expect(page.getByRole('button', { name: 'Eleven Realtime 목소리: Mina' })).toBeVisible();
  await page.addInitScript(() => {
    window.RTCPeerConnection = class {
      iceGatheringState = 'complete';
      addTrack() {}
      close() {}
      createDataChannel() { return this.channel = {}; }
      async createOffer() { return { type: 'offer', sdp: 'v=0-offer' }; }
      async setLocalDescription(offer) { this.localDescription = offer; }
      async setRemoteDescription() { this.channel.onmessage({ data: JSON.stringify({ type: 'session.started' }) }); }
    };
  });
  const sessions = [];
  await page.route('**/api/voice/live/sessions', route => {
    sessions.push(route.request().postDataJSON());
    return route.fulfill({ json: { provider: 'openai', sdp: 'v=0-answer' } });
  });
  await page.goto('/voice');
  const voice = page.getByLabel('이번 대화 목소리', { exact: true });
  const model = page.getByLabel('대화 음성 모델', { exact: true });
  await expect(voice.locator('option:checked')).toContainText('Cedar');
  await voice.selectOption('shida');
  await model.selectOption('gemini');
  await expect(voice.locator('option:checked')).toContainText('Kore');
  await model.selectOption('openai');
  await voice.selectOption('marin');
  const start = page.getByRole('button', { name: '대화 시작', exact: true });
  const stop = page.getByRole('button', { name: '대화 종료', exact: true });
  await start.click();
  await expect(stop).toBeVisible();
  await expect(voice).toBeDisabled();
  // The button is there before the microphone is; stopping earlier would end a conversation that never asked for its session.
  await expect.poll(() => sessions.length).toBe(1);
  await stop.click();
  await expect(voice.locator('option:checked')).toContainText('Cedar');
  await start.click();
  await expect.poll(() => sessions.length).toBe(2);
  await stop.click();
  // `contacts`: this page can look people up for the assistant. Whether it may, the server decides.
  expect(sessions).toEqual([{ provider: 'openai', sdp: 'v=0-offer', voice: 'marin', contacts: true }, { provider: 'openai', sdp: 'v=0-offer', contacts: true }]);
  expect(updates).toHaveLength(1);
});

test('the live assistant looks somebody up in the contacts and goes on when it may not', async ({ page, context }) => {
  await context.grantPermissions(['microphone']);
  await voiceFixture(page);
  const asked = [];
  await page.route('**/api/contacts/assistant', route => {
    asked.push(route.request().postDataJSON());
    return asked.length === 1 ? route.fulfill({ json: { text: '1 found.\n김도현, 가람상사, 과장; mobile 010-0000-1234\nmemo: none' } }) : route.fulfill({ status: 403, json: { message: 'contact_closed' } });
  });
  await page.route('**/api/voice/live/sessions', route => route.fulfill({ json: { provider: 'openai', sdp: 'v=0-answer' } }));
  await page.addInitScript(() => {
    window.sent = [];
    window.RTCPeerConnection = class {
      iceGatheringState = 'complete';
      addTrack() {}
      close() {}
      createDataChannel() { return this.channel = { readyState: 'open', send: data => window.sent.push(JSON.parse(data)) }; }
      async createOffer() { return { type: 'offer', sdp: 'v=0-offer' }; }
      async setLocalDescription(offer) { this.localDescription = offer; }
      async setRemoteDescription() {
        window.say = event => this.channel.onmessage({ data: JSON.stringify(event) });
        window.say({ type: 'session.started' });
      }
    };
  });
  await page.goto('/voice');
  await page.getByRole('button', { name: '대화 시작', exact: true }).click();
  await page.waitForFunction(() => window.say);
  const answerTo = async (id, query) => {
    await page.evaluate(([id, query]) => {
      const nested = [{ type: 'response.created', response: { id } },
        { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${id}`, name: 'find_contact', arguments: JSON.stringify({ query }) } },
        { type: 'response.completed', response: { id } }];
      for (const event of nested) window.say({ type: 'response.event', delegation_id: 'd', event });
    }, [id, query]);
    await expect.poll(() => page.evaluate(() => window.sent.at(-1)?.type)).toBe('response.create');
    return page.evaluate(() => window.sent.splice(0).find(event => event.type === 'response.item.create').item);
  };
  expect(await answerTo('one', '김도현')).toEqual({ type: 'function_call_output', call_id: 'call-one', output: '1 found.\n김도현, 가람상사, 과장; mobile 010-0000-1234\nmemo: none' });
  expect(await answerTo('two', '이수아')).toEqual({ type: 'function_call_output', call_id: 'call-two', output: 'AWB could not complete this request.' });
  expect(asked).toEqual([{ q: '김도현' }, { q: '이수아' }]);
  await expect(page.getByRole('button', { name: '대화 종료', exact: true })).toBeVisible();
});

test('Voice settings choose engine conversations, check live keys and set per-call phone voices', async ({ page }) => {
  const { updates, checks } = await voiceFixture(page, { admin: true, locale: 'en', extraSettings: {
    'voice.live.elevenlabs.agent_id': 'agent_1', 'voice.phone.elevenlabs.phone_number_id': 'pn_1',
    'voice.phone.kat.api_key': '••••4321', 'voice.phone.kat.group_id': 'g1', 'voice.phone.kat.agent_id': 'kat_agent',
    'voice.phone.kat.channel_id': 'ch1', 'voice.phone.kat.result_secret': '••••5678' },
    phoneAgents: { elevenlabs: { voice_id: 'agent_voice', voice_name: 'Ana', override_allowed: false }, kat: { voice: 'LOW_MALE' } } });
  await page.goto('/admin/voice');
  // 엔진 설정 대화 — 브라우저 대화 전용이고 전화에는 쓰이지 않는다고 화면에 적는다.
  await page.getByLabel('Default live model', { exact: true }).selectOption('engines');
  const engines = page.locator('[data-live-model="engines"]');
  await expect(engines.getByText('Default', { exact: true })).toBeVisible();
  await expect(engines.getByText('Not ready', { exact: true })).toBeVisible();
  await expect(engines).toContainText('phone calls never use it');

  // 연결 확인은 저장된 키로 서버가 한다 — 화면은 결과만 받는다.
  const openai = page.locator('[data-live-model="openai"]');
  await openai.getByRole('button', { name: 'Check connection', exact: true }).click();
  await expect(openai.getByRole('status')).toContainText('✓ Connected — this key can use gpt-live-1.1.');
  expect(checks).toEqual(['openai']);

  // OpenAI 전화 — 비워 두면 실시간 대화 목소리를 따른다.
  const sip = page.getByLabel('OpenAI phone voice', { exact: true });
  await expect(sip.locator('option:checked')).toHaveText('Same as live conversation · Noeul (Korean)');
  await sip.selectOption('marin');

  // ElevenLabs — 에이전트 목소리를 보여 주고, 재정의를 막은 에이전트에 통화별 목소리를 고르면 경고한다.
  const eleven = page.locator('[data-phone-provider="elevenlabs"]');
  await expect(eleven).toContainText('Agent voice: Ana (agent_voice)');
  await expect(eleven).toContainText('turn on the Voice ID override');
  await eleven.getByRole('button', { name: 'Phone voice: Agent voice' }).click();
  await page.getByRole('listbox', { name: 'Phone voice' }).getByRole('option', { name: /Mina/ }).click();
  await expect(eleven).toContainText('calls will be refused');

  // KAT — 에이전트 목소리는 읽기만 한다.
  const kat = page.locator('[data-phone-provider="kat"]');
  await expect(kat).toContainText('Agent voice: Low male (LOW_MALE)');
  await expect(kat).toContainText('Change it in the KAT Cloud console.');
  await expect(kat.getByRole('combobox')).toHaveCount(0);

  const bar = page.getByRole('region', { name: 'Unsaved voice settings' });
  await bar.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(bar).toHaveCount(0);
  expect(updates).toEqual([{ 'voice.live.provider': 'engines', 'voice.phone.openai.voice': 'marin', 'voice.phone.elevenlabs.voice': 'library_id' }]);

  // 실험실은 접혀 있다가, 펼친 뒤에는 접어도 내용이 남는다.
  const lab = page.getByRole('region', { name: 'Voice lab' });
  await expect(lab.getByText('Speech-to-text comparison')).toHaveCount(0);
  await lab.getByRole('button', { name: 'Open the lab', exact: true }).click();
  await expect(lab.getByText('Speech-to-text comparison')).toBeVisible();
  await lab.getByRole('button', { name: 'Hide', exact: true }).click();
  await expect(lab.getByText('Speech-to-text comparison')).toBeHidden();
});

test('the voice assistant starts engine conversations with the saved default once an operator is known', async ({ page }) => {
  await voiceFixture(page, { extraSettings: { 'voice.live.provider': 'engines' }, enginesReady: true, operatorsDelay: 600,
    operators: [{ id: 'op1', account_id: 'a1', name: '루나', aliases: [], manager_id: 'm1', cli: 'claude', session_id: 's1', cwd: '/w' }] });
  await page.goto('/voice');
  const model = page.getByLabel('대화 음성 모델', { exact: true });
  await expect(model).toHaveValue('engines');
  await expect(page.getByText('음성 설정의 음성 인식 엔진')).toBeVisible();
  // 엔진 설정은 음성 출력의 목소리를 쓰고, 답은 operator 가 한다 — "대화만 하기" 는 없다.
  await expect(page.getByLabel('이번 대화 목소리', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('AWB 오퍼레이터', { exact: true }).locator('option')).toHaveText(['루나']);
  await expect(page.getByRole('button', { name: '대화 시작', exact: true })).toBeEnabled();
  await model.selectOption('openai');
  await expect(page.getByLabel('이번 대화 목소리', { exact: true })).toBeVisible();
});

test('OpenAI phone calls need only a KAT Cloud key, pick a caller number and can switch to a SIP trunk', async ({ page }) => {
  const kat_numbers = { main_number: '07012345678', error: '', numbers: [{ number: '07012345678', name: '' }, { number: '07012345679', name: '예약' }] };
  const { updates } = await voiceFixture(page, { admin: true, phoneAgents: { elevenlabs: null, kat: null, kat_numbers },
    extraSettings: { 'voice.phone.kat.api_key': '', 'voice.live.openai.api_key': '••••1111' } });
  await page.goto('/admin/voice');
  const box = page.locator('[data-phone-provider="openai"]');
  await expect(box).toContainText('누락: KAT Cloud API 키');
  await expect(box).not.toContainText('SIP');
  await expect(box.getByLabel('발신 번호', { exact: true })).toHaveCount(0);
  await box.getByRole('button', { name: /^연결 설정/ }).click();
  const line = box.getByLabel('전화 회선', { exact: true });
  await expect(line).toHaveValue('kat');
  await box.getByLabel('KAT Cloud API 키', { exact: true }).fill('zpa.1.key');
  await expect(box.getByText('준비됨', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '저장', exact: true }).last().click();
  const number = box.getByLabel('발신 번호', { exact: true });
  await expect(number.locator('option')).toHaveText(['대표 번호 · 070-1234-5678', '070-1234-5678', '070-1234-5679 · 예약']);
  await number.selectOption('07012345679');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => box.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    const edges = await box.evaluate(el => { const outer = el.getBoundingClientRect(); return [...el.querySelectorAll('select, input, button')]
      .every(x => { const r = x.getBoundingClientRect(); return r.left >= outer.left && r.right <= outer.right + 1; }); });
    expect(edges).toBe(true);
    if (process.env.VOICE_SHOTS) await box.screenshot({ path: `${process.env.VOICE_SHOTS}/kat-${width}.png` });
  }
  await line.selectOption('sip');
  await expect(box.getByLabel('SIP 회선 주소', { exact: true })).toBeVisible();
  await expect(box.getByLabel('KAT Cloud API 키', { exact: true })).toHaveCount(0);
  await expect(box).toContainText('누락: SIP 회선 주소, SIP 사용자 이름, SIP 비밀번호, 등록한 발신 번호');
  if (process.env.VOICE_SHOTS) await box.screenshot({ path: `${process.env.VOICE_SHOTS}/sip-390.png` });
  await line.selectOption('kat');
  await page.getByRole('button', { name: '저장', exact: true }).last().click();
  await expect.poll(() => updates.length).toBe(2);
  expect(updates[0]).toEqual({ 'voice.phone.kat.api_key': 'zpa.1.key' });
  expect(updates[1]['voice.phone.kat.caller_number']).toBe('07012345679');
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
  // 채택하면 Realtime 카드가 "사용 중" 이 되고 그 카드의 모델만 바뀐다. HTTP 엔진의 모델은 그대로 남는다.
  await page.getByRole('row').filter({ hasText: 'gpt-realtime-2.1-mini' }).getByRole('button').click();
  const card = provider => page.locator(`[data-engine="${provider}"]`);
  await expect(card('openai-realtime').getByText('In use', { exact: true })).toBeVisible();
  await expect(page.getByLabel('OpenAI Realtime TTS Model', { exact: true })).toHaveValue('gpt-realtime-2.1-mini');
  await card('openai').getByRole('button', { name: 'Use this engine', exact: true }).click();
  await expect(card('openai').getByText('In use', { exact: true })).toBeVisible();
  await expect(page.getByLabel('OpenAI / OpenAI-compatible Model', { exact: true })).toHaveValue('tts-1');
  await expect(page.getByLabel('OpenAI Realtime TTS Model', { exact: true })).toHaveValue('gpt-realtime-2.1-mini');
  expect(updates).toHaveLength(0);
});

test('each engine card picks its own voice, previews it through that engine and saves only its key', async ({ page }) => {
  const { updates } = await voiceFixture(page, { admin: true, lab: true });
  const audio = await testSpeechMp3(0.15);
  const previews = [];
  await page.route('**/api/voice/engines/*/preview', async route => {
    previews.push({ provider: route.request().url().split('/').at(-2), ...route.request().postDataJSON() });
    await route.fulfill({ body: audio, contentType: 'audio/mpeg', headers: { 'X-Voice-Preview-Cache': 'miss' } });
  });
  await page.goto('/admin/voice');
  const card = page.locator('[data-engine="openai"]');
  await expect(card.getByText('In use', { exact: true })).toBeVisible();
  await expect(card.getByText(/2 voices · from the official docs/)).toBeVisible();
  await card.getByRole('button', { name: 'Voice: Nova', exact: true }).click();
  const search = page.getByRole('combobox', { name: 'Search voices' });
  await search.fill('mar');
  const options = page.getByRole('listbox', { name: 'Voice' }).getByRole('option');
  await expect(options).toHaveText([/^Marin/, 'Use “mar” as the voice id']);
  await search.press('Enter');
  await expect(card.getByRole('button', { name: 'Voice: Marin', exact: true })).toBeVisible();

  await card.getByRole('button', { name: 'Preview in 한국어', exact: true }).click();
  await expect.poll(() => previews).toEqual([{ provider: 'openai', voice: 'marin', model: 'tts-1', language: 'ko' }]);
  // 같은 문장은 이 탭이 기억한다 — 다시 눌러도 서버에 묻지 않는다.
  await card.getByRole('button', { name: 'Preview in 한국어', exact: true }).click();
  await card.getByRole('button', { name: 'Preview in English', exact: true }).click();
  await expect.poll(() => previews.map(p => p.language)).toEqual(['ko', 'en']);

  const bar = page.getByRole('region', { name: 'Unsaved voice settings' });
  await expect(bar).toContainText('Unsaved changes: 1');
  await bar.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => updates.at(-1)).toEqual({ 'voice.tts.openai.voice': 'marin' });
  await expect(bar).toHaveCount(0);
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
