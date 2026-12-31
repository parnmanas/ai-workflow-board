import { ui } from './helpers/i18n.mjs';
// 음성 지원 스위치(맨 위 헤더의 👂) → 서버 — docs/voice-operator.md "음성 지원 · 잠들기".
// 스위치는 단말마다 따로라 화면이 이 단말의 고정 id 와 함께 켜짐/꺼짐을 서버에 알린다. 서버는 사용자의 단말이
// 모두 꺼져 있으면 세션 완료를 operator 에게 보고하지 않는다(서버 test/voice-support-switch.test.mjs).
//
// 이름 부르기는 자체 호스팅 STT 에서만 된다. 예전에는 그것이 안 되면 스위치 전체가 잠겨, 클라우드 엔진을 쓰는
// 설치에서는 눌러도 아무 일이 없었다(이유는 툴팁에만 있었다). 이제 언제나 눌리고, 켤 수 없으면 이유를 말한다.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setupDom, mount, click, React, act } from './helpers/jsdom.mjs';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import { api } from '../src/api.ts';
import WakeToggle, { describeWake, voiceAbility } from '../src/voice/WakeToggle.tsx';
import { loadVoiceOperators } from '../src/voice/operator.ts';
import { resetVoiceConfig } from '../src/voice/useVoice.ts';
import { wakeStore } from '../src/voice/wakeState.ts';
import { voiceDeviceId } from '../src/voice/presence.ts';

const h = React.createElement;
const JARVIS = { id: 'op-1', name: 'Jarvis', aliases: [], manager_id: 'host-1', cli: 'claude', session_id: 's-1', cwd: '/tmp', title: 'Operator' };
const engine = (provider, ready, error = null) => ({ provider, ready, error });
const SELF_HOSTED = { stt: engine('local', true), tts: engine('local', true), wake: { ready: true, error: null } };
const CLOUD = { stt: engine('openai', true), tts: engine('openai', true), wake: { ready: false, error: 'Calling by name needs the self-hosted engine.' } };
const NOTHING = { stt: engine('none', false), tts: engine('none', false), wake: { ready: false, error: null } };
const OFF = { enabled: false, mode: 'off', operatorId: null, listener: 'idle', micClaims: 0, followUp: null };
const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); });

function browser(t) {
  const dom = setupDom();
  const previous = { localStorage: globalThis.localStorage, Audio: globalThis.Audio, fetch: globalThis.fetch };
  Object.assign(globalThis, {
    localStorage: window.localStorage,
    Audio: class { play() { return Promise.resolve(); } pause() {} removeAttribute() {} addEventListener() {} },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' }),
  });
  t.after(() => { dom.cleanup(); Object.assign(globalThis, previous); });
}

/** 실제 스위치를 화면 틀 없이 띄운다. `config` 는 서버의 음성 설정(함수면 물을 때마다 부른다). */
async function openSwitch(t, { config, operators = [JARVIS], permissions = ['agent_sessions.use', 'voice.use'] }) {
  browser(t);
  localStorage.setItem('auth_token', 'voice-switch-test');
  t.mock.method(api, 'getMe', async () => ({ id: 'u', status: 'active', resolved_permissions: permissions, accounts: [{ id: 'w', name: 'Main', relations: ['owner'] }] }));
  t.mock.method(api, 'listVoiceOperators', async () => ({ operators }));
  t.mock.method(api, 'getVoiceConfig', async () => (typeof config === 'function' ? config() : config));
  const reports = t.mock.method(api, 'reportVoiceSupport', async () => ({ operator_reports: true }));
  resetVoiceConfig();
  wakeStore.setEnabled(false);
  await loadVoiceOperators(true);
  reports.mock.resetCalls();
  let path = '';
  const Where = () => { path = useLocation().pathname; return null; };
  const view = mount(h(MemoryRouter, null, h(ToastProvider, null, h(AuthProvider, null, h(WakeToggle), h(Where)))));
  t.after(() => { view.unmount(); wakeStore.setEnabled(false); });
  await settle();
  const button = () => view.container.querySelector('[data-wake-listener]');
  return {
    view, button,
    path: () => path,
    press: async () => { click(button()); await settle(); },
    toasts: () => [...view.container.querySelectorAll('.awb-toasts > div')].map((node) => node.textContent),
    reported: () => reports.mock.calls.map((call) => call.arguments[0].enabled),
  };
}

test('flipping the switch tells the server, with a device id that stays the same', async (t) => {
  browser(t);
  const sent = t.mock.method(api, 'reportVoiceSupport', async () => ({ operator_reports: false }));
  wakeStore.setEnabled(false);
  wakeStore.setEnabled(true);
  wakeStore.setEnabled(false);
  assert.deepEqual(sent.mock.calls.map((c) => c.arguments[0].enabled), [false, true, false]);
  const ids = new Set(sent.mock.calls.map((c) => c.arguments[0].device_id));
  assert.equal(ids.size, 1, 'one device, one id');
  assert.equal([...ids][0], voiceDeviceId(), 'the id persists in this browser');
  assert.ok(voiceDeviceId().length >= 8);
});

test('the switch explains that off also stops session reports to the operator, and promises name calling only where it works', () => {
  const reports = ui('꺼 두면 세션 완료 소식이 오퍼레이터에게 가지 않습니다(켜 둔 다른 기기가 있으면 갑니다).');
  const called = describeWake(OFF, [JARVIS], voiceAbility(SELF_HOSTED));
  assert.equal(called, `${ui('음성 지원 꺼짐 — 켜면 "헤이 <이름>"을 듣고, 작업 소식과 답을 소리로 전합니다.')} ${reports}`);
  const cloud = describeWake(OFF, [JARVIS], voiceAbility(CLOUD));
  assert.equal(cloud, `${ui('음성 지원 꺼짐 — 켜면 작업 소식과 답을 소리로 전합니다.')} ${reports}`);
  const on = { ...OFF, enabled: true, mode: 'sleeping' };
  assert.equal(describeWake(on, [JARVIS], voiceAbility(CLOUD)), ui('음성 지원 켜짐 — 작업 소식과 답을 소리로 전합니다. 이름 부르기는 자체 음성 인식 엔진에서만 됩니다.'));
  assert.ok(describeWake(on, [JARVIS], voiceAbility(SELF_HOSTED)).includes(JARVIS.name));
});

test('with a cloud engine the switch turns on and off, and each press is answered', async (t) => {
  const page = await openSwitch(t, { config: CLOUD });
  assert.equal(page.button().disabled, false);
  assert.equal(page.button().getAttribute('aria-checked'), 'false');
  await page.press();
  assert.equal(page.button().getAttribute('aria-checked'), 'true');
  assert.equal(page.button().getAttribute('data-wake-listener'), 'idle', 'on, but no microphone waits for a name');
  assert.equal(localStorage.getItem('awb.voice.wake'), '1', 'it stays on for this device');
  assert.deepEqual(page.reported(), [true]);
  assert.deepEqual(page.toasts(), [page.button().title]);
  assert.equal(page.toasts()[0], ui('음성 지원 켜짐 — 작업 소식과 답을 소리로 전합니다. 이름 부르기는 자체 음성 인식 엔진에서만 됩니다.'));
  await page.press();
  assert.equal(page.button().getAttribute('aria-checked'), 'false');
  assert.deepEqual(page.reported(), [true, false]);
  assert.deepEqual(page.toasts().slice(1), [ui('음성 지원을 껐습니다. 세션 완료 소식도 오퍼레이터에게 가지 않습니다(켜 둔 다른 기기가 있으면 갑니다).')]);
});

test('with every engine off it stays off, says why, and takes an admin to the voice settings', async (t) => {
  const page = await openSwitch(t, { config: NOTHING, permissions: ['agent_sessions.use', 'voice.use', 'admin.access'] });
  await page.press();
  assert.equal(page.button().getAttribute('aria-checked'), 'false');
  assert.deepEqual(page.reported(), []);
  const [toast] = page.view.container.querySelectorAll('.awb-toasts > div');
  assert.ok(toast.textContent.includes(ui('음성 입력과 출력이 꺼져 있습니다 — 음성 설정에서 엔진을 고르세요.')), toast.textContent);
  click(toast);
  await settle();
  assert.equal(page.path(), '/admin/voice');
});

test('someone who cannot open the voice settings gets the reason without a dead link', async (t) => {
  const page = await openSwitch(t, { config: { ...NOTHING, stt: engine('openai', false, 'The OpenAI key is missing.') } });
  await page.press();
  const [toast] = page.view.container.querySelectorAll('.awb-toasts > div');
  assert.ok(toast.textContent.includes('The OpenAI key is missing.'), toast.textContent);
  assert.equal(toast.getAttribute('role'), null);
});

test('voice settings that could not be read while the server restarted are read again, without reloading the page', async (t) => {
  let up = false;
  const config = () => { if (!up) throw Object.assign(new Error('Service Unavailable'), { status: 503 }); return CLOUD; };
  await t.test('by the next press', async (t2) => {
    const page = await openSwitch(t2, { config });
    await page.press();
    assert.equal(page.button().getAttribute('aria-checked'), 'false');
    assert.ok(page.toasts()[0].includes(ui('음성 설정을 읽지 못했습니다 — 잠시 뒤 다시 눌러 주세요.')), page.toasts()[0]);
    up = true;
    await page.press();
    assert.equal(page.button().getAttribute('aria-checked'), 'true');
  });
  await t.test('and by itself', async (t2) => {
    up = false;
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const page = await openSwitch(t2, { config });
    assert.equal(page.button().title, ui('음성 설정을 읽지 못했습니다 — 잠시 뒤 다시 눌러 주세요.'));
    up = true;
    act(() => { t2.mock.timers.tick(1000); }); // 첫 실패 뒤 1초에 다시 묻는다(utils/retainedList.ts).
    await settle();
    assert.ok(page.button().title.startsWith(ui('음성 지원 꺼짐 — 켜면 작업 소식과 답을 소리로 전합니다.')), page.button().title);
  });
});

test('without an operator, or without the permission, there is no switch', async (t) => {
  await t.test('no operator', async (t2) => assert.equal(Boolean((await openSwitch(t2, { config: CLOUD, operators: [] })).button()), false));
  await t.test('no permission', async (t2) => assert.equal(Boolean((await openSwitch(t2, { config: CLOUD, permissions: ['agent_sessions.use'] })).button()), false));
});
