// The shared camera dialog (src/components/camera/CameraCapture.tsx), used by the password
// manager's QR scan and the session composer's photo button:
//   - asks for the rear camera first, and offers switching only when there are several
//   - stops every track when it closes, switches, or when permission arrives after it closed
//   - explains why the camera is unavailable (blocked, missing, plain-HTTP page) and offers an image instead
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, click, act, React } from './helpers/jsdom.mjs';
import { CameraCapture, cameraProblemText } from '../src/components/camera/CameraCapture.tsx';

const h = React.createElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

function fakeStream(deviceId, log) {
  const track = { kind: 'video', stopped: false, stop() { this.stopped = true; log.push('stop ' + deviceId); }, getSettings: () => ({ deviceId, facingMode: 'environment' }) };
  return { track, getTracks: () => [track], getVideoTracks: () => [track] };
}

function install(t, { secure = true, getUserMedia, devices = [] } = {}) {
  const dom = setupDom();
  Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true });
  window.HTMLMediaElement.prototype.play = async () => {};
  const calls = [];
  const mediaDevices = getUserMedia === null ? undefined : {
    getUserMedia: constraints => { calls.push(constraints); return getUserMedia(constraints); },
    enumerateDevices: async () => devices.map(deviceId => ({ kind: 'videoinput', deviceId })),
  };
  Object.defineProperty(globalThis.navigator, 'mediaDevices', { value: mediaDevices, configurable: true });
  t.after(() => { delete globalThis.navigator.mediaDevices; dom.cleanup(); });
  return calls;
}

const buttons = () => [...document.body.querySelectorAll('button')].map(button => button.textContent);
const button = label => [...document.body.querySelectorAll('button')].find(node => node.textContent === label);

test('opens the rear camera and stops its track when the dialog closes', async (t) => {
  const log = [];
  const calls = install(t, { getUserMedia: async () => fakeStream('rear', log) });
  const view = mount(h(CameraCapture, { mode: 'photo', title: 'Take a photo', onClose: () => {}, onPhoto: () => {} }));
  await flush();
  assert.deepEqual(calls[0].video.facingMode, { ideal: 'environment' });
  assert.equal(calls[0].audio, false);
  assert.ok(buttons().includes('Take photo'));
  assert.ok(!buttons().includes('Switch camera'), 'one camera: no switch button');
  view.unmount();
  assert.deepEqual(log, ['stop rear']);
});

test('a permission answer that arrives after closing stops the stream at once', async (t) => {
  const log = [];
  let answer;
  install(t, { getUserMedia: () => new Promise(resolve => { answer = resolve; }) });
  const view = mount(h(CameraCapture, { mode: 'scan', title: 'Scan QR code', onClose: () => {}, onScan: () => null }));
  await flush();
  view.unmount();
  answer(fakeStream('late', log));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(log, ['stop late']);
});

test('switching cameras stops the current one and opens the next by device id', async (t) => {
  const log = [];
  const calls = install(t, { devices: ['rear', 'front'], getUserMedia: async constraints => fakeStream(constraints.video.deviceId?.exact ?? 'rear', log) });
  const view = mount(h(CameraCapture, { mode: 'photo', title: 'Take a photo', onClose: () => {}, onPhoto: () => {} }));
  await flush();
  click(button('Switch camera'));
  await flush();
  assert.deepEqual(log, ['stop rear']);
  assert.deepEqual(calls[1].video.deviceId, { exact: 'front' });
  view.unmount();
  assert.deepEqual(log, ['stop rear', 'stop front']);
});

test('explains a blocked or missing camera and offers an image instead', async (t) => {
  for (const [name, problem] of [['NotAllowedError', 'denied'], ['NotFoundError', 'missing'], ['NotReadableError', 'busy']]) {
    install(t, { getUserMedia: async () => { throw Object.assign(new Error('x'), { name }); } });
    const view = mount(h(CameraCapture, { mode: 'scan', title: 'Scan QR code', onClose: () => {}, onScan: () => null }));
    await flush();
    assert.equal(document.body.querySelector('[role="alert"]').textContent, cameraProblemText(problem));
    assert.ok(buttons().includes('Choose QR image'));
    assert.ok(buttons().includes('Try again'));
    view.unmount();
  }
});

test('a plain-HTTP page names its address and never asks for the camera', async (t) => {
  const calls = install(t, { secure: false, getUserMedia: async () => { throw new Error('must not be called'); } });
  const view = mount(h(CameraCapture, { mode: 'photo', title: 'Take a photo', onClose: () => {}, onPhoto: () => {} }));
  await flush();
  assert.equal(calls.length, 0);
  assert.match(document.body.querySelector('[role="alert"]').textContent, /HTTPS.*http:\/\/localhost/);
  assert.ok(buttons().includes('Choose image'));
  assert.ok(!buttons().includes('Try again'));
  assert.ok(!buttons().includes('Take photo'));
  view.unmount();
});

test('a browser without camera support says so', async (t) => {
  install(t, { getUserMedia: null });
  const view = mount(h(CameraCapture, { mode: 'photo', title: 'Take a photo', onClose: () => {}, onPhoto: () => {} }));
  await flush();
  assert.equal(document.body.querySelector('[role="alert"]').textContent, cameraProblemText('unsupported'));
  view.unmount();
});
