// Disposable API 36 emulator, debug APK and a two-second MP3 fixture. No production login.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { testSpeechMp3 } from '../../../../server/test/helpers/voice-mp3.mjs';
import { createServer } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';

const serial = process.env.AWB_ANDROID_TEST_SERIAL;
assert.match(serial || '', /^emulator-\d+$/, 'Use a disposable emulator. This resets the test app.');
const mp3 = await testSpeechMp3();
const exec = promisify(execFile);
const adb = async (...args) => (await exec(process.env.ANDROID_HOME + '/platform-tools/adb', ['-s', serial, ...args])).stdout.trim();
const shell = (...args) => adb('shell', ...args);
assert.equal(await shell('getprop', 'ro.kernel.qemu'), '1');
const app = 'com.parnmanas.awb';
const noKeyguard = await shell('locksettings get-disabled') === 'true';
const uid = (await shell('cmd package list packages -U ' + app)).match(/uid:(\d+)/)[1];
const streams = new Set();
let connections = 0;
let refreshed = 0;
let unauthorized = true;
const requests = [];
const server = createServer(async (req, res) => {
  for await (const _ of req) { /* consume fixture body */ }
  const path = req.url;
  const json = data => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };
  if (path === '/api/auth/devices/session') {
    refreshed++;
    return json({ token: 'renewed' });
  }
  if (!path.startsWith('/api/')) {
    res.setHeader('Content-Type', 'text/html');
    return res.end('<!doctype html><title>Voice test</title>Voice test');
  }
  if (!['Bearer session', 'Bearer renewed'].includes(req.headers.authorization)) return res.writeHead(401).end();
  if (path === '/api/auth/me') return json({ id: 'u', name: 'Voice test' });
  if (path === '/api/events/stream') {
    streams.add(res);
    connections++;
    res.on('close', () => streams.delete(res));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    return res.write(': ready\n\n');
  }
  if (path === '/api/voice/config') return json({ tts: { ready: true, streaming: false }, stt: { ready: true }, wake: { ready: true } });
  if (path === '/api/voice/operators') return json({ operators: [{ id: 'op', name: 'Operator' }] });
  if (path.startsWith('/api/voice/announcements/')) {
    const id = path.split('/')[4];
    if (unauthorized) { unauthorized = false; return res.writeHead(401).end(); }
    if (req.headers.authorization !== 'Bearer renewed') return res.writeHead(403).end();
    requests.push(id);
    if (id === 'failed') return res.writeHead(502).end();
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
    return res.end(mp3);
  }
  json({});
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
// The emulator's host loopback alias follows the selected virtual network. adb reverse would bypass it.
const host = '10.0.2.2';
const route = async () => shell('ip route get ' + host).catch(() => '');
const notice = (id, kind = 'operator_reply') => {
  for (const s of streams) s.write('event: voice_announcement\ndata: ' + JSON.stringify({ id, kind, text: 'Test.' }) + '\n\n');
};
const until = async (check, name, timeout = 12000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await pause(120);
  }
  throw new Error(name + ' failed, connections=' + connections + ', requests=' + JSON.stringify(requests));
};
async function unlock() {
  await shell('input keyevent KEYCODE_WAKEUP');
  await until(async () => {
    await shell('wm dismiss-keyguard');
    return /showing=false/.test(await shell('dumpsys window policy'));
  }, 'unlocked');
}
const playing = async () => (await shell('dumpsys audio')).split('\n').some(line =>
  line.includes('u/pid:' + uid + '/') && line.includes('state:started') && line.includes('USAGE_ASSISTANT'));
// Keep the audio service's event history in the assertion. A short cue can finish between polls.
const started = async () => {
  const history = await shell('dumpsys audio');
  return [...history.matchAll(/new player piid:(\d+) uid\/pid:(\d+)\//g)]
    .filter(([, id, owner]) => owner === uid && history.includes('player piid:' + id + ' event:started')
      && history.includes('player piid:' + id + ' new AudioAttributes:AudioAttributes: usage=USAGE_ASSISTANT'))
    .map(([, id]) => id);
};
const play = async id => {
  const previous = await started();
  notice(id);
  await until(async () => (await started()).some(key => !previous.includes(key)), id + ' player started', 25000);
  await until(async () => !await playing(), id + ' player ended');
  console.log('PASS', id, 'Android audio playback');
};
try {
  if (noKeyguard) await shell('locksettings set-disabled false');
  await shell('svc wifi enable');
  await shell('cmd wifi connect-network AndroidWifi open');
  await shell('svc data disable');
  await until(async () => (await route()).includes('dev wlan0 '), 'Wi-Fi route', 30000);
  await shell('pm clear ' + app);
  for (const permission of ['RECORD_AUDIO', 'POST_NOTIFICATIONS']) await shell('pm grant ' + app + ' android.permission.' + permission);
  const prefs = { servers: 'demo', active_server: 'demo', 's.demo.url': 'http://' + host + ':' + server.address().port,
    's.demo.name': 'Test', 's.demo.session_token': 'session', 's.demo.device_id': 'd', 's.demo.device_token': 'device', 's.demo.device_user_id': 'u' };
  const xml = '<map>' + Object.entries(prefs).map(([k, v]) => '<string name="' + k + '">' + v + '</string>').join('')
    + '<boolean name="s.demo.voice_enabled" value="true"/><boolean name="s.demo.voice_asked" value="true"/></map>';
  await shell("echo '" + xml + "' | run-as " + app + " sh -c 'mkdir -p shared_prefs && cat > shared_prefs/awb_app.xml'");
  await unlock();
  await shell('am start -W -n ' + app + '/.MainActivity');
  await until(() => streams.size, 'connect', 30000);
  await until(async () => (await shell('dumpsys activity activities')).split('\n').some(line =>
    line.includes('topResumedActivity') && line.includes(app)), 'foreground activity');
  notice('foreground');
  await pause(750);
  assert.equal(unauthorized, true);
  await shell('input keyevent KEYCODE_HOME');
  await until(async () => (await shell('dumpsys activity activities')).split('\n').some(line =>
    line.includes('topResumedActivity') && !line.includes(app)), 'home activity');
  await pause(3500);
  notice('foreground');
  await play('background');
  assert.equal(refreshed, 1);
  notice('background');
  await pause(600);
  assert.deepEqual(requests, ['background']);
  console.log('PASS foreground ownership, 401 refresh, duplicate suppression');
  const before = connections;
  await shell('svc data enable');
  await shell('svc wifi disable');
  await until(async () => /dev (eth0|rmnet\w*) /.test(await route()), 'mobile route', 30000);
  await until(() => connections > before && streams.size, 'SSE reconnect', 75000);
  console.log('PASS virtual Wi-Fi to cellular handover');
  notice('failed');
  await until(() => requests.includes('failed'), '502');
  await pause(250);
  assert.equal(await playing(), false);
  await shell('input keyevent KEYCODE_SLEEP');
  await until(async () => (await shell('dumpsys power')).includes('mWakefulness=Asleep'), 'screen off');
  await until(async () => /showing=true/.test(await shell('dumpsys window policy')), 'keyguard');
  await play('locked');
  assert.deepEqual(requests, ['background', 'failed', 'locked']);
  console.log('PASS SSE reconnect, provider failure, screen off');
  await unlock();
  const previous = await started();
  notice('work', 'session_turn_failed');
  await until(async () => (await started()).some(key => !previous.includes(key)), 'work cue');
  assert.equal(requests.length, 3);
  console.log('PASS work cue without speech request');
} finally {
  await shell('input keyevent KEYCODE_WAKEUP');
  await shell('wm dismiss-keyguard');
  if (noKeyguard) await shell('locksettings set-disabled true');
  await shell('svc data enable');
  await shell('svc wifi enable');
  await shell('am force-stop ' + app);
  server.closeAllConnections();
  server.close();
}
