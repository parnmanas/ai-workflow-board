// Real Chromium + getUserMedia + Silero VAD. STT and session APIs are stubbed:
// this tests microphone readiness and routing, not recognition accuracy.
// VOICE_TEST_WAV=/absolute/path/to/speech-with-silence.wav CHROME_PATH=/usr/bin/google-chrome
// PLAYWRIGHT_TEST_MATCH=voice-notification.e2e.mjs npm run test:e2e -w client
import { test, expect } from '@playwright/test';
import { testSpeechMp3 } from '../../server/test/helpers/voice-mp3.mjs';
import { cliCatalog } from '../src/cli/catalog.ts';

const wav = process.env.VOICE_TEST_WAV;
test.skip(!wav, 'Provide a speech WAV for Chromium fake microphone capture');
test.use({ launchOptions: {
  executablePath: process.env.CHROME_PATH || undefined,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=user-gesture-required'],
} });

const account = { id: 'ws-voice-test', name: 'Voice Test', relations: ['admin'] };
const operator = { id: 'op-test', name: 'Jarvis', aliases: [], manager_id: 'host-test', cli: 'claude', session_id: 'operator-session', cwd: '/tmp', title: 'Operator' };
const operatorPath = `/sessions/${operator.manager_id}/${operator.cli}/${operator.session_id}`;

async function fixture(page, suspendOnPermission = false, initialPath = `/sessions`,
  { autoMic = true, blockCue = false, wakeEnabled = false, cloudStt = false, speech = false } = {}) {
  const prompts = [];
  const transcripts = [];
  const errors = [];
  let recognizeReport = true;
  page.on('pageerror', (error) => errors.push(error.message));
  await page.context().grantPermissions(['microphone']);
  await page.addInitScript(({ accountId, suspendOnPermission, autoMic, blockCue, wakeEnabled }) => {
    localStorage.setItem('auth_token', 'voice-test-token');
    localStorage.setItem('awb.locale', 'en');
    localStorage.setItem('currentAccountId', accountId);
    localStorage.setItem('awb.voice.wake', wakeEnabled ? '1' : '0');
    localStorage.setItem('awb.notifications.prefs', JSON.stringify({ audio: true, voice: true, listenAfterWorkSound: autoMic }));
    if (blockCue) HTMLMediaElement.prototype.play = () => Promise.reject(new Error('cue playback blocked for test'));
    window.__voiceStreams = [];
    window.__voiceContexts = [];
    const NativeAudioContext = window.AudioContext;
    window.AudioContext = class extends NativeAudioContext {
      constructor(...args) { super(...args); window.__voiceContexts.push(this); }
    };
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (...args) => {
      const stream = await getUserMedia(...args);
      if (suspendOnPermission) await window.__voiceContexts.at(-1)?.suspend();
      window.__voiceStreams.push(stream);
      return stream;
    };
    const sources = [];
    window.EventSource = class extends EventTarget {
      readyState = 1;
      constructor() { super(); sources.push(this); setTimeout(() => this.onopen?.(new Event('open')), 0); }
      close() { this.readyState = 2; }
    };
    window.__voiceAnnouncement = (data) => sources.filter((source) => source.readyState === 1)
      .forEach((source) => source.dispatchEvent(new MessageEvent('voice_announcement', { data: JSON.stringify(data) })));
  }, { accountId: account.id, suspendOnPermission, autoMic, blockCue, wakeEnabled });
  const live = { manager_id: operator.manager_id, cli: operator.cli, session_id: operator.session_id, status: 'ready',
    title: 'Operator', cwd: '/tmp', available_modes: [], current_mode: null, config_options: [], available_commands: [],
    updated_at: new Date().toISOString(), driver_user_id: 'user-test' };
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api/, '');
    let body = [];
    if (path === '/voice/transcribe') {
      transcripts.push({ purpose: url.searchParams.get('purpose'), bytes: req.postDataBuffer().length });
      body = recognizeReport ? { text: '보고해', provider: 'local', latency_ms: 1 }
        : { text: '', provider: 'local', ignored: 'speaker_mismatch', latency_ms: 1 };
    } else if (path.endsWith('/prompt')) {
      prompts.push({ path, ...JSON.parse(req.postData()) });
      body = { turn_id: `turn-${prompts.length}`, live: { ...live, status: 'busy' } };
    } else if (path === '/auth/me') body = { id: 'user-test', name: 'Test', role: 'admin', status: 'active', permissions: [],
      resolved_permissions: ['admin.access', 'agent_sessions.use', 'voice.use'], accounts: [account] };
    else if (path === '/auth/setup-status') body = { needs_setup: false };
    else if (path === '/accounts') body = [account];
    else if (path === '/cli-catalog') body = { clis: cliCatalog() };
    else if (path === `/accounts/${account.id}`) body = account;
    else if (path === '/voice/config') body = { stt: { provider: cloudStt ? 'openai' : 'local', ready: true }, tts: { provider: speech ? 'openai-realtime' : 'none', ready: speech, streaming: false }, wake: { ready: !cloudStt } };
    else if (path === '/voice/operators') body = { operators: [operator] };
    else if (path.includes('unread') || path.includes('count') || path.includes('mentions')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    else if (path === '/agent-sessions/hosts') body = [{ manager_id: operator.manager_id, name: 'Test', connected: true, clis: ['claude'], acp_session_clis: ['claude'], cli_settings: {} }];
    else if (path.startsWith(`/agent-sessions/hosts/${operator.manager_id}/claude/sessions/${operator.session_id}`)) body = {
      session: { session_id: operator.session_id, title: 'Operator', cwd: '/tmp', updated_at: live.updated_at, cli: 'claude', manager_id: operator.manager_id }, live, events: [],
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto(initialPath);
  await expect(page.locator('[data-wake-listener]')).toBeVisible();
  if (!wakeEnabled) await expect(page.locator('[data-wake-listener]')).toHaveAttribute('data-wake-listener', 'off');
  await page.mouse.click(650, 350); // Genuine user activation; autoplay restrictions remain enabled.
  const announce = () => page.evaluate(({ operator }) => window.__voiceAnnouncement({ id: `notice-${Date.now()}`,
    user_id: 'user-test', kind: 'operator_report', text: 'A question is ready', operator: { id: operator.id, name: operator.name },
    needs_decision: true, target: { type: 'session', manager_id: operator.manager_id, cli: 'codex', session_id: 'source-session' },
  }), { operator });
  return { prompts, transcripts, errors, announce, rejectSpeaker: () => { recognizeReport = false; }, acceptSpeaker: () => { recognizeReport = true; } };
}

test('a question immediately focuses and enables the operator composer before speech, even with a 20-second cold model load', async ({ page }) => {
  test.setTimeout(75_000);
  const f = await fixture(page, true, undefined, { wakeEnabled: true, cloudStt: true });
  let modelRequested = false;
  await page.route('**/vad/*.onnx', async (route) => {
    if (!modelRequested) {
      modelRequested = true;
      await new Promise((resolve) => setTimeout(resolve, 20_000));
    }
    await route.continue();
  });
  await f.announce();
  await expect(page).toHaveURL(new RegExp(`${operatorPath}$`));
  await expect(page.getByRole('button', { name: 'Stop conversation mode', exact: true })).toBeVisible();
  await expect(page.locator('textarea')).toBeFocused();
  expect(f.prompts).toHaveLength(0);
  expect(f.transcripts).toHaveLength(0);
  await expect.poll(() => modelRequested).toBe(true);
  await page.waitForTimeout(16_000);
  await expect(page.getByRole('button', { name: 'Stop conversation mode', exact: true })).toBeVisible();
  expect(f.prompts).toHaveLength(0);
  expect(f.transcripts).toHaveLength(0);
  await expect.poll(() => f.prompts.length, { timeout: 35_000 }).toBe(1);
  expect(f.transcripts.every((transcript) => transcript.purpose === null)).toBe(true);
  expect(f.transcripts[0].bytes).toBeGreaterThan(1000);
  expect(f.prompts[0].path).toContain('/claude/sessions/operator-session/prompt');
  expect(f.prompts[0].text).toContain('보고해');
  await expect(page).toHaveURL(new RegExp(`${operatorPath}$`));
  await expect(page.locator('[data-conversation-phase]')).toHaveAttribute('data-conversation-phase', 'listening');
  expect(await page.evaluate(() => window.__voiceContexts.some((context) => context.state === 'running'))).toBe(true);
  expect(f.errors).toEqual([]);
});

test('blocked cue playback and cloud STT still open the actual operator microphone and explain speaker rejection', async ({ page }) => {
  test.setTimeout(45_000);
  const f = await fixture(page, true, undefined, { blockCue: true, cloudStt: true, wakeEnabled: true });
  f.rejectSpeaker();
  await f.announce();
  await expect(page).toHaveURL(new RegExp(`${operatorPath}$`));
  await expect(page.getByRole('button', { name: 'Stop conversation mode', exact: true })).toBeVisible();
  await expect(page.locator('textarea')).toBeFocused();
  expect(f.prompts).toHaveLength(0);
  const rejection = page.getByRole('status').filter({ hasText: /Voice did not match your registered voice/ });
  await expect(rejection).toBeVisible({ timeout: 15_000 });
  expect(f.prompts).toHaveLength(0);
  expect(f.transcripts.every((transcript) => transcript.purpose === null)).toBe(true);
  f.acceptSpeaker();
  await expect.poll(() => f.prompts.length, { timeout: 20_000 }).toBe(1);
  expect(f.prompts[0].path).toContain('/claude/sessions/operator-session/prompt');
  expect(f.prompts[0].text).toContain('보고해');
  await page.getByRole('button', { name: 'Stop conversation mode', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__voiceStreams.every((stream) => stream.getTracks().every((track) => track.readyState === 'ended')))).toBe(true);
  expect(f.errors).toEqual([]);
});

test('the operator composer microphone resumes audio, explains speaker rejection and sends 보고해 directly', async ({ page }) => {
  test.setTimeout(45_000);
  const f = await fixture(page, true, operatorPath);
  f.rejectSpeaker();
  await page.getByRole('button', { name: 'Start conversation mode', exact: true }).click();
  await expect(page.locator('[data-conversation-phase]')).toHaveAttribute('data-conversation-phase', 'listening', { timeout: 15_000 });
  const rejection = page.getByRole('status').filter({ hasText: /Voice did not match your registered voice/ });
  await expect(rejection).toBeVisible({ timeout: 15_000 });
  expect(f.prompts).toHaveLength(0);
  expect(f.transcripts.every((transcript) => transcript.purpose === null)).toBe(true, 'the composer uses utterance STT, not name calling from the header switch');
  await expect(page.locator('[data-wake-listener]')).toHaveAttribute('data-wake-listener', 'off');
  f.acceptSpeaker();
  await expect.poll(() => f.prompts.length, { timeout: 15_000 }).toBe(1);
  expect(f.prompts[0].path).toContain('/claude/sessions/operator-session/prompt');
  expect(f.prompts[0].text).toBe('보고해');
  await expect(rejection).toHaveCount(0);
  await page.getByRole('button', { name: 'Stop conversation mode', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Start conversation mode', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__voiceStreams.every((stream) => stream.getTracks().every((track) => track.readyState === 'ended')))).toBe(true);
  expect(f.errors).toEqual([]);
});


test('a notification parks background listening in another tab until the operator microphone closes', async ({ page, context }) => {
  test.setTimeout(45_000);
  const f = await fixture(page, false, undefined, { wakeEnabled: true });
  f.rejectSpeaker();
  await expect(page.locator('[data-wake-listener]')).toHaveAttribute('data-wake-listener', 'listening', { timeout: 15_000 });
  await expect.poll(() => page.evaluate(() => window.__voiceStreams.some((stream) => stream.getTracks().some((track) => track.readyState === 'live')))).toBe(true);
  const operatorTab = await context.newPage();
  const op = await fixture(operatorTab, false, undefined, { wakeEnabled: true });
  op.rejectSpeaker();
  await op.announce();
  await expect(operatorTab).toHaveURL(new RegExp(`${operatorPath}$`));
  await expect(operatorTab.getByRole('button', { name: 'Stop conversation mode', exact: true })).toBeVisible();
  await expect(operatorTab.locator('textarea')).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.__voiceStreams.every((stream) => stream.getTracks().every((track) => track.readyState === 'ended')))).toBe(true);
  await expect(operatorTab.locator('[data-conversation-phase]')).toHaveAttribute('data-conversation-phase', 'listening', { timeout: 15_000 });
  expect(op.prompts).toHaveLength(0);
  await operatorTab.getByRole('button', { name: 'Stop conversation mode', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__voiceStreams.some((stream) => stream.getTracks().some((track) => track.readyState === 'live')))).toBe(true);
  expect(f.errors).toEqual([]);
  expect(op.errors).toEqual([]);
});

test('turning off automatic microphone input leaves a question cue without navigating or recording', async ({ page }) => {
  const f = await fixture(page, false, undefined, { autoMic: false });
  const initialPath = new URL(page.url()).pathname;
  await f.announce();
  await expect(page.getByText('A question is ready', { exact: false })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(initialPath);
  expect(await page.evaluate(() => window.__voiceStreams.length)).toBe(0);
  expect(f.prompts).toHaveLength(0);
  expect(f.errors).toEqual([]);
});

test('spoken replies play once per ID and recover after a dropped request and a provider failure', async ({ page }) => {
  const audio = await testSpeechMp3(0.25);
  const { errors } = await fixture(page, false, undefined, { autoMic: false, cloudStt: true, wakeEnabled: true, speech: true });
  const fetched = [];
  await page.route('**/api/voice/announcements/*/audio', async route => {
    expect(route.request().headers().authorization).toBe('Bearer voice-test-token');
    const id = route.request().url().split('/').at(-2);
    fetched.push(id);
    if (id === 'dropped') return route.abort('internetdisconnected');
    if (id === 'failed') return route.fulfill({ status: 502, json: { error: 'voice_provider_failed' } });
    return route.fulfill({ body: audio, contentType: 'audio/mpeg', headers: { 'Cache-Control': 'no-store' } });
  });
  await page.evaluate(() => {
    window.starts = 0;
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      this.addEventListener('playing', () => { if (this.src.startsWith('blob:')) window.starts++; }, { once: true });
      return play.call(this);
    };
  });
  const announce = id => page.evaluate(id => window.__voiceAnnouncement({ id, kind: 'operator_reply', text: 'Hello.',
    user_id: 'user-test', target: { type: 'session', manager_id: 'host-test', cli: 'claude', session_id: 'other' } }), id);
  await announce('first');
  await announce('first');
  await expect.poll(() => page.evaluate(() => window.starts)).toBe(1);
  await announce('dropped');
  await announce('failed');
  // Exercise the hidden browser tab's claim delay. Native Android visibility is covered on the emulator.
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }));
  await announce('last');
  await announce('last');
  await expect.poll(() => page.evaluate(() => window.starts)).toBe(2);
  expect(fetched).toEqual(['first', 'dropped', 'failed', 'last']);
  expect(errors).toEqual([]);
});
