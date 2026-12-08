// Browser profiles for personal vault logins (lib/browser-profiles.ts) and the
// commands that use them:
//   - one process holds a profile at a time; a dead holder never strands it
//   - with-logins locks each issued login's profile for its command and gives
//     the command the directory as PERSONAL_VAULT_<ID>_PROFILE_DIR
//   - vault-handoff asks the owner, opens the profile for them, waits for the
//     answer, closes the browser and exits 0 only when the owner finished
//   - the manager command open_browser_profile keeps the profile locked to the
//     browser it opened until that browser exits
//   - browser discovery and flags per platform

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const profiles = await import('../dist/lib/browser-profiles.js');
const { runVaultHandoff } = await import('../dist/lib/with-logins.js');
const home = await mkdtemp(join(tmpdir(), 'awb-browser-profiles-'));
const root = join(home, 'profiles');
const env = { AWB_BROWSER_PROFILES_DIR: root };
const LOGIN = '11111111-2222-4333-8444-555555555555';
const PREFIX = 'PERSONAL_VAULT_' + LOGIN.replaceAll('-', '').toUpperCase();
const TOKEN = 'grant-token-fixture-000000000000000';

let replies = {};
const requests = [];
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
    let reply = replies[`${req.method} ${req.url}`] ?? { status: 404, body: { error: 'Not Found' } };
    if (Array.isArray(reply)) reply = reply.length > 1 ? reply.shift() : reply[0];
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.close();
  await rm(home, { recursive: true, force: true });
});

// A process that stays up like a browser window until it is told to stop.
const fakeBrowser = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
const exited = (child) => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) resolve();
  else child.once('exit', () => resolve());
});

test('a profile has one holder at a time, and a holder that died releases it', async () => {
  const first = await profiles.acquireProfileLock('shared-one', { by: 'first', env });
  assert.equal(first.dir, join(root, 'shared-one'));
  assert.ok(existsSync(first.dir));
  await assert.rejects(profiles.acquireProfileLock('shared-one', { by: 'second', env }), /in use by first \(pid \d+\)/);
  // A waiting taker gets it once the holder lets go.
  const waiting = profiles.acquireProfileLock('shared-one', { by: 'second', env, waitMs: 5_000 });
  setTimeout(() => first.release(), 300);
  const second = await waiting;
  assert.equal(profiles.profileLockHolder('shared-one', env).by, 'second');
  second.release();
  assert.equal(profiles.profileLockHolder('shared-one', env), null);

  // A crashed holder's lock is taken over.
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await exited(gone);
  writeFileSync(join(root, 'shared-one.lock'), JSON.stringify({ pid: gone.pid, by: 'crashed', at: new Date().toISOString() }));
  const third = await profiles.acquireProfileLock('shared-one', { by: 'third', env });
  assert.equal(profiles.profileLockHolder('shared-one', env).by, 'third');
  third.release();

  await assert.rejects(profiles.acquireProfileLock('Not/A/Name', { by: 'x', env }), /invalid profile name/);
  assert.deepEqual(profiles.listProfiles(env).map((profile) => [profile.name, profile.holder]), [['shared-one', null]]);
});

test('a profile still open in a browser is not handed out', { skip: process.platform === 'win32' }, async () => {
  const dir = join(root, 'still-open');
  mkdirSync(dir, { recursive: true });
  symlinkSync(`${hostname()}-${process.pid}`, join(dir, 'SingletonLock'));
  await assert.rejects(profiles.acquireProfileLock('still-open', { by: 'x', env }), /still open in a browser/);
  assert.equal(profiles.profileLockHolder('still-open', env), null);
});

test('browser discovery and window flags per platform', () => {
  const have = (...paths) => (path) => paths.includes(path);
  const win = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' };
  const x86Chrome = join(win['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe');
  const edge = join(win['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  assert.equal(profiles.findBrowser(win, 'win32', have(edge, x86Chrome)), x86Chrome);
  assert.equal(profiles.findBrowser(win, 'win32', have(edge)), edge);
  assert.equal(profiles.findBrowser(win, 'win32', have()), null);
  assert.equal(profiles.findBrowser({}, 'darwin', have('/Applications/Chromium.app/Contents/MacOS/Chromium')), '/Applications/Chromium.app/Contents/MacOS/Chromium');
  const linux = { PATH: ['/opt/none', '/usr/bin'].join(process.platform === 'win32' ? ';' : ':') };
  assert.equal(profiles.findBrowser(linux, 'linux', have(join('/usr/bin', 'chromium'))), join('/usr/bin', 'chromium'));
  // An explicit choice is used as given, or reported missing; never swapped for another.
  assert.equal(profiles.findBrowser({ ...linux, AWB_BROWSER: '/custom/chrome' }, 'linux', have('/custom/chrome', join('/usr/bin', 'chromium'))), '/custom/chrome');
  assert.equal(profiles.findBrowser({ ...linux, AWB_BROWSER: '/custom/chrome' }, 'linux', have(join('/usr/bin', 'chromium'))), null);

  assert.deepEqual(profiles.browserArgs('/p', 'https://a.test/', 'linux'),
    ['--user-data-dir=/p', '--no-first-run', '--no-default-browser-check', '--password-store=basic', 'https://a.test/']);
  assert.deepEqual(profiles.browserArgs('/p', null, 'darwin'), ['--user-data-dir=/p', '--no-first-run', '--no-default-browser-check', '--use-mock-keychain']);
  assert.deepEqual(profiles.browserArgs('C:\\p', null, 'win32'), ['--user-data-dir=C:\\p', '--no-first-run', '--no-default-browser-check']);
  assert.match(profiles.desktopProblem({}, 'linux'), /no desktop display/);
  assert.equal(profiles.desktopProblem({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), null);
  assert.equal(profiles.browserUrl('http://a.test/'), null);
  assert.equal(profiles.browserUrl('https://user:pw@a.test/'), null);
  assert.equal(profiles.browserUrl('https://a.test/x'), 'https://a.test/x');
});

test('open_browser_profile keeps the profile locked to the window it opened', async () => {
  let opened;
  const result = await profiles.openProfileWindow({ profile: 'window-one', url: 'https://shop.example.test' },
    { env, open: (dir, target) => { opened = { dir, target }; return (opened.child = fakeBrowser()); } });
  assert.deepEqual([opened.dir, opened.target], [join(root, 'window-one'), 'https://shop.example.test/']);
  assert.match(result, /opened browser profile window-one \(pid \d+\)/);
  const holder = profiles.profileLockHolder('window-one', env);
  assert.equal(holder.pid, opened.child.pid);
  await assert.rejects(profiles.openProfileWindow({ profile: 'window-one' }, { env, open: fakeBrowser }), /in use by AWB sign-in window/);
  opened.child.kill();
  await exited(opened.child);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(profiles.profileLockHolder('window-one', env), null);

  await assert.rejects(profiles.openProfileWindow({ profile: 'window-one', url: 'http://shop.example.test' }, { env, open: fakeBrowser }), /https/);
  await assert.rejects(profiles.openProfileWindow({ profile: 'window-one' }, { env, open: () => { throw new Error('no display'); } }), /no display/);
  assert.equal(profiles.profileLockHolder('window-one', env), null);
});

function runBinary(args, extraEnv) {
  return new Promise((resolve) => {
    const childEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home, ...extraEnv };
    if (process.env.SYSTEMROOT) childEnv.SYSTEMROOT = process.env.SYSTEMROOT;
    const child = spawn(process.execPath, [main, ...args], { env: childEnv, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr, pid: child.pid }));
  });
}

test('with-logins locks the issued profile for its command and passes the directory', async () => {
  replies = { 'POST /api/agent-manager/vault/logins': { status: 200, body: {
    env: { [PREFIX + '_ACCOUNT']: 'jane@example.test', [PREFIX + '_PROFILE_DIR']: '/server/must/not/choose' }, token: TOKEN,
    expires_at: new Date(Date.now() + 60_000).toISOString(), logins: [{ id: LOGIN, kind: 'federated', otp: false, profile: 'google-jane' }],
  } } };
  const child = `
const { readFileSync } = require('node:fs');
const dir = process.env[${JSON.stringify(PREFIX + '_PROFILE_DIR')}];
const lock = JSON.parse(readFileSync(dir + '.lock', 'utf8'));
process.stdout.write(JSON.stringify({ dir, account: process.env[${JSON.stringify(PREFIX + '_ACCOUNT')}], lock, parent: process.ppid }));`;
  const result = await runBinary(['with-logins', '--login', LOGIN, '--', process.execPath, '-e', child],
    { AWB_URL: url, AWB_API_KEY: 'awb_test_host_key', AWB_BROWSER_PROFILES_DIR: root });
  assert.equal(result.code, 0, result.stderr);
  const seen = JSON.parse(result.stdout);
  assert.equal(seen.dir, join(root, 'google-jane'));
  assert.equal(seen.account, 'jane@example.test');
  assert.equal(seen.lock.pid, result.pid);
  assert.match(seen.lock.by, /^with-logins /);
  assert.match(result.stderr, /browser profile\(s\) google-jane/);
  assert.equal(profiles.profileLockHolder('google-jane', env), null);

  // Held by someone else past the wait: the command does not run.
  const holder = fakeBrowser();
  writeFileSync(join(root, 'google-jane.lock'), JSON.stringify({ pid: holder.pid, by: 'another run', at: new Date().toISOString() }));
  try {
    const started = Date.now();
    const busy = await runBinary(['with-logins', '--login', LOGIN, '--profile-wait', '0', '--', process.execPath, '-e', 'process.stdout.write("ran")'],
      { AWB_URL: url, AWB_API_KEY: 'awb_test_host_key', AWB_BROWSER_PROFILES_DIR: root });
    assert.equal(busy.code, 1);
    assert.equal(busy.stdout, '');
    assert.match(busy.stderr, /in use by another run/);
    assert.ok(Date.now() - started < 30_000);
  } finally {
    holder.kill();
    await exited(holder);
    // Windows hands a freed pid to the next process quickly (often our own next
    // spawn), so a lock naming a killed process is not left for later tests.
    rmSync(join(root, 'google-jane.lock'), { force: true });
  }
});

test('vault-handoff asks the owner, opens the profile for them and exits 0 only when they finished', async () => {
  const handoffId = '99999999-2222-4333-8444-555555555555';
  const dir = join(root, 'google-jane');
  const base = { AWB_URL: url, AWB_API_KEY: 'awb_test_host_key', AWB_VAULT_GRANT: TOKEN, [PREFIX + '_PROFILE_DIR']: dir };
  const lines = [];
  const options = (extra = {}) => ({ env: base, pollMs: 20, closeWaitMs: 300, closeGraceMs: 2_000, stderr: (line) => lines.push(line), ...extra });
  const statuses = (...list) => list.map((status) => ({ status: 200, body: { id: handoffId, status } }));
  const answer = (...list) => {
    replies = {
      'POST /api/agent-manager/vault/handoffs': { status: 200, body: { id: handoffId, status: 'pending', url: 'https://accounts.google.com/', expires_at: new Date(Date.now() + 600_000).toISOString() } },
      [`GET /api/agent-manager/vault/handoffs/${handoffId}`]: statuses(...list),
      [`POST /api/agent-manager/vault/handoffs/${handoffId}/cancel`]: { status: 200, body: { id: handoffId, status: 'cancelled' } },
    };
  };

  answer('pending', 'pending', 'done');
  requests.length = 0;
  let browser;
  const code = await runVaultHandoff(['--login', LOGIN, '--message', 'Google wants the password again', '--timeout', '5'],
    options({ openBrowser: (profile, target) => { browser = { profile, target, child: fakeBrowser() }; return browser.child; } }));
  assert.equal(code, 0, lines.join('\n'));
  assert.deepEqual(requests[0], { method: 'POST', url: '/api/agent-manager/vault/handoffs',
    body: { token: TOKEN, login: LOGIN, message: 'Google wants the password again', timeout_seconds: 300 } });
  assert.equal(requests.filter((r) => r.method === 'GET').length, 3);
  assert.deepEqual([browser.profile, browser.target], [dir, 'https://accounts.google.com/']);
  // The owner gets to close the window first (so Chrome saves the sign-in); it is
  // stopped after that, before the program goes on with the profile.
  assert.ok(browser.child.exitCode !== null || browser.child.signalCode !== null);
  assert.ok(lines.some((line) => /waiting for the owner to close the browser window/.test(line)));
  assert.match(lines.at(-1), /finished the sign-in/);

  // A window the owner already closed is not waited for.
  answer('pending', 'done');
  const quick = fakeBrowser();
  const started = Date.now();
  setTimeout(() => quick.kill(), 30);
  assert.equal(await runVaultHandoff(['--login', LOGIN], options({ closeWaitMs: 60_000, openBrowser: () => quick })), 0);
  assert.ok(Date.now() - started < 30_000);

  answer('pending', 'cancelled');
  assert.equal(await runVaultHandoff(['--login', LOGIN, '--no-browser'], options({ openBrowser: () => assert.fail('no browser wanted') })), 1);
  answer('expired');
  assert.equal(await runVaultHandoff(['--login', LOGIN], options({ env: { ...base, [PREFIX + '_PROFILE_DIR']: '' } })), 1);
  assert.match(lines.at(-1), /nobody answered/);

  // Refused by the server: the owner was not asked and nothing opened.
  replies = { 'POST /api/agent-manager/vault/handoffs': { status: 403, body: { error: 'vault_handoff_refused', reason: 'grant_expired' } } };
  assert.equal(await runVaultHandoff(['--login', LOGIN], options({ openBrowser: () => assert.fail('nothing to open') })), 1);
  assert.match(lines.at(-1), /vault_handoff_refused: grant_expired/);

  // Only inside with-logins, and with sane arguments.
  assert.equal(await runVaultHandoff(['--login', LOGIN], options({ env: { ...base, AWB_VAULT_GRANT: '' } })), 1);
  assert.equal(await runVaultHandoff(['--login', LOGIN, '--url', 'http://insecure.test'], options()), 2);
  assert.equal(await runVaultHandoff(['--login', LOGIN, '--timeout', '90'], options()), 2);
  assert.equal(await runVaultHandoff([], options()), 2);
});

test('browser-profile prints paths and lists profiles from the command line', async () => {
  const path = await runBinary(['browser-profile', 'path', 'google-jane'], { AWB_BROWSER_PROFILES_DIR: root });
  assert.equal(path.code, 0, path.stderr);
  assert.equal(path.stdout.trim(), join(root, 'google-jane'));
  const list = await runBinary(['browser-profile', 'list'], { AWB_BROWSER_PROFILES_DIR: root });
  assert.match(list.stdout, /^google-jane\tfree\t/m);
  assert.equal((await runBinary(['browser-profile', 'path', 'Bad Name'], { AWB_BROWSER_PROFILES_DIR: root })).code, 1);
  assert.equal((await runBinary(['browser-profile', 'open'], { AWB_BROWSER_PROFILES_DIR: root })).code, 2);
  assert.ok(existsSync(join(root, 'google-jane')));
});
