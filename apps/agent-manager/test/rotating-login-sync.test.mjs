// 회전하는 CLI 로그인의 되돌려 쓰기(rotating-login-sync.ts).
//
// Codex 구독 로그인은 cli-home 마다 사본이 있고 Codex 가 그 사본을 회전시킨다. 회전한 쌍이 AWB 로
// 돌아가지 않으면, 그 순간 Codex 가 떠 있지 않던 호스트는 이미 쓰인 refresh token 만 들고 죽는다.
// 고정하는 계약: 회전한 홈만 올린다 · base 해시와 함께 올린다 · 받아들여지면 그 사본이 새 base 다 ·
// 거부된 쌍은 바뀔 때까지 다시 올리지 않는다 · 재시작 뒤에도 홈을 기억한다.

import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  chooseRotatingLogin,
  readRotatingLogin,
  startRotatingLoginSync,
  syncRotatingLoginsOnce,
  trackRotatingLoginHome,
} from '../dist/lib/rotating-login-sync.js';

const CONFIG = { url: 'http://awb.test', apiKey: 'manager-key' };
const sha = (text) => createHash('sha256').update(text).digest('hex');
const login = (lastRefresh, { account = 'acct-1', refresh = `rt-${lastRefresh}` } = {}) =>
  JSON.stringify({ tokens: { account_id: account, access_token: 'at', refresh_token: refresh }, last_refresh: lastRefresh });
const ORIGINAL = login('2026-11-25T03:08:45.673460Z');
const ROTATED = login('2026-12-05T03:04:14.376811800Z');

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

/**
 * Windows 에는 POSIX mode 비트가 없다(쓰기 가능한 파일은 전부 0o666 으로 보인다). 거기서 비공개는
 * 파일의 DACL 이다. 이 계정·SYSTEM·Administrators 말고 허용(Allow)을 받은 SID 를 돌려준다 —
 * 빈 배열이면 다른 사용자는 읽을 수 없다.
 */
function windowsStrangers(path) {
  // Get-Acl 은 모듈 자동 로드가 필요하다. PowerShell 7 이 앞세운 PSModulePath 를 물려받은 Windows
  // PowerShell 은 그 모듈을 못 싣는다(CI 러너) — .NET 으로 DACL 을 직접 읽고 PSModulePath 는 넘기지 않는다.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$rules = [IO.FileInfo]::new($env:AWB_ACL_PATH).GetAccessControl().GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])',
    "foreach ($rule in $rules) { if ($rule.AccessControlType -eq 'Allow') { $rule.IdentityReference.Value } }",
  ].join('; ');
  const env = { ...process.env, AWB_ACL_PATH: path };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  const [me, ...allowed] = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env,
    encoding: 'utf8',
  }).trim().split(/\s+/);
  const trusted = new Set([me, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-4']);
  return [...new Set(allowed.filter((sid) => !trusted.has(sid)))];
}

async function freshDir() {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'awb-rotating-login-'));
  cleanups.push(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

/** 주기 실행 없이 등록부만 켠다 — 각 테스트가 syncRotatingLoginsOnce 를 직접 부른다. */
async function startTracking(root) {
  const registryPath = join(root, 'rotating-logins.json');
  const stop = await startRotatingLoginSync(() => null, { registryPath, intervalMs: 3_600_000 });
  cleanups.push(() => stop());
  return registryPath;
}

/** AWB 가 `source` 를 내려 준 직후의 홈. */
async function seededHome(root, name, source = ORIGINAL) {
  const home = join(root, name);
  await fsp.mkdir(home, { recursive: true });
  await fsp.writeFile(join(home, 'auth.json'), source);
  await fsp.writeFile(join(home, 'awb-auth-source.sha256'), sha(source));
  return home;
}

function recordingUpload(respond = () => ({ status: 200 })) {
  const calls = [];
  const upload = async (config, credentialId, baseSha256, authJson) => {
    calls.push({ key: config.apiKey, credentialId, baseSha256, authJson });
    return respond(calls.length);
  };
  return { calls, upload };
}

test('chooseRotatingLogin: the home keeps its copy only when it rotated past AWB for the same account', () => {
  assert.equal(chooseRotatingLogin(ORIGINAL, ORIGINAL), 'local', 'identical');
  assert.equal(chooseRotatingLogin(ROTATED, ORIGINAL), 'local', 'rotated here');
  assert.equal(chooseRotatingLogin(ORIGINAL, ROTATED), 'source', 'rotated on another host, or saved again');
  assert.equal(chooseRotatingLogin(login('2026-12-06T00:00:00Z', { account: 'acct-2' }), ORIGINAL), 'source', 'another account');
  assert.equal(chooseRotatingLogin('{"tokens":', ORIGINAL), 'source', 'torn write');
  assert.equal(chooseRotatingLogin(ROTATED, 'pasted garbage'), 'source', 'AWB copy cannot be compared');
  // Codex 는 나노초 자릿수로 적는다 — 밀리초 아래가 달라도 비교가 깨지지 않는다.
  assert.ok(readRotatingLogin(ROTATED).lastRefreshMs > readRotatingLogin(ORIGINAL).lastRefreshMs);
});

test('a home that rotated uploads its copy with the base hash, and the accepted copy becomes the base', async () => {
  const root = await freshDir();
  await startTracking(root);
  const rotated = await seededHome(root, 'rotated');
  const untouched = await seededHome(root, 'untouched');
  trackRotatingLoginHome('codex', rotated, 'cred-1');
  trackRotatingLoginHome('codex', untouched, 'cred-2');
  await fsp.writeFile(join(rotated, 'auth.json'), `${ROTATED}\n`);

  const { calls, upload } = recordingUpload();
  assert.equal(await syncRotatingLoginsOnce(CONFIG, upload), 1);
  assert.deepEqual(calls, [{ key: 'manager-key', credentialId: 'cred-1', baseSha256: sha(ORIGINAL), authJson: ROTATED }]);
  assert.equal(await fsp.readFile(join(rotated, 'awb-auth-source.sha256'), 'utf8'), sha(ROTATED));

  assert.equal(await syncRotatingLoginsOnce(CONFIG, upload), 0);
  assert.equal(calls.length, 1, 'nothing to upload once AWB holds the same copy');
});

test('a refused copy is not sent again until the home or its base changes; an outage is retried', async () => {
  const root = await freshDir();
  await startTracking(root);
  const home = await seededHome(root, 'home');
  trackRotatingLoginHome('codex', home, 'cred-1');
  await fsp.writeFile(join(home, 'auth.json'), ROTATED);

  const outage = recordingUpload(() => ({ status: 502 }));
  await syncRotatingLoginsOnce(CONFIG, outage.upload);
  await syncRotatingLoginsOnce(CONFIG, outage.upload);
  assert.equal(outage.calls.length, 2, 'a server outage is retried on the next pass');

  // 다른 호스트의 회전이 먼저 AWB 에 들어갔다.
  const refused = recordingUpload(() => ({ status: 409, error: 'base_mismatch' }));
  await syncRotatingLoginsOnce(CONFIG, refused.upload);
  await syncRotatingLoginsOnce(CONFIG, refused.upload);
  assert.equal(refused.calls.length, 1);
  assert.equal(await fsp.readFile(join(home, 'awb-auth-source.sha256'), 'utf8'), sha(ORIGINAL), 'a refusal never moves the base');

  // 다음 준비 때 어댑터가 base 를 AWB 의 새 사본으로 옮긴다 — 내 사본이 여전히 최신이면 다시 올린다.
  const others = login('2026-12-05T03:04:00Z');
  await fsp.writeFile(join(home, 'awb-auth-source.sha256'), sha(others));
  const accepted = recordingUpload();
  assert.equal(await syncRotatingLoginsOnce(CONFIG, accepted.upload), 1);
  assert.equal(accepted.calls[0].baseSha256, sha(others));
});

test('never uploads through a link, a torn file, or a home without a base', async () => {
  const root = await freshDir();
  await startTracking(root);
  const operator = join(root, 'operator');
  await fsp.mkdir(operator);
  await fsp.writeFile(join(operator, 'auth.json'), ROTATED);
  const linked = await seededHome(root, 'linked');
  await fsp.unlink(join(linked, 'auth.json'));
  await fsp.symlink(join(operator, 'auth.json'), join(linked, 'auth.json'));
  const torn = await seededHome(root, 'torn');
  await fsp.writeFile(join(torn, 'auth.json'), '{"tokens":');
  const noBase = await seededHome(root, 'no-base');
  await fsp.unlink(join(noBase, 'awb-auth-source.sha256'));
  await fsp.writeFile(join(noBase, 'auth.json'), ROTATED);
  for (const home of [linked, torn, noBase]) trackRotatingLoginHome('codex', home, 'cred-1');

  const { calls, upload } = recordingUpload();
  assert.equal(await syncRotatingLoginsOnce(CONFIG, upload), 0);
  assert.deepEqual(calls, []);
});

test('homes are remembered across a manager restart and forgotten once removed', async () => {
  const root = await freshDir();
  const registryPath = join(root, 'rotating-logins.json');
  const stop = await startRotatingLoginSync(() => null, { registryPath, intervalMs: 3_600_000 });
  const kept = await seededHome(root, 'kept');
  const removed = await seededHome(root, 'removed');
  trackRotatingLoginHome('codex', kept, 'cred-1');
  trackRotatingLoginHome('codex', removed, 'cred-2');
  // 재시작 직전에 회전했다 — 아직 올리지 못했다.
  await fsp.writeFile(join(kept, 'auth.json'), ROTATED);
  await stop();
  await fsp.rm(removed, { recursive: true });

  const restart = await startRotatingLoginSync(() => null, { registryPath, intervalMs: 3_600_000 });
  cleanups.push(() => restart());
  const { calls, upload } = recordingUpload();
  assert.equal(await syncRotatingLoginsOnce(CONFIG, upload), 1);
  assert.deepEqual(calls.map((c) => c.credentialId), ['cred-1']);
  const saved = JSON.parse(await fsp.readFile(registryPath, 'utf8'));
  assert.deepEqual(saved.homes, [{ cli: 'codex', home: kept, credential_id: 'cred-1' }]);
  if (process.platform === 'win32') {
    // Windows 는 POSIX 권한 비트를 쓰지 않는다 — 파일이 물려받은 실제 ACL 을 본다.
    assert.deepEqual(windowsStrangers(registryPath), [], 'the registry is private');
    // 검사가 빈말이 아니다: Everyone 에게 연 파일은 같은 검사가 잡는다.
    const exposed = join(root, 'exposed.json');
    await fsp.writeFile(exposed, '{}');
    execFileSync('icacls', [exposed, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' });
    assert.ok(windowsStrangers(exposed).includes('S-1-1-0'), 'a grant to Everyone is seen');
  } else {
    assert.equal((await fsp.stat(registryPath)).mode & 0o077, 0, 'the registry is private');
  }
});

test('stopping turns tracking off at once and settles after the writes already queued', async () => {
  const root = await fsp.mkdtemp(join(tmpdir(), 'awb-rotating-login-'));
  const stop = await startRotatingLoginSync(() => null, { registryPath: join(root, 'rotating-logins.json'), intervalMs: 3_600_000 });
  for (let i = 0; i < 5; i++) trackRotatingLoginHome('codex', join(root, `home-${i}`), `cred-${i}`);
  const stopped = stop();
  trackRotatingLoginHome('codex', join(root, 'late'), 'cred-late');
  await stopped;
  assert.deepEqual(await fsp.readdir(root), ['rotating-logins.json'], 'no temporary file is still being written');
  // stop 뒤에 시작된 쓰기가 있다면 이 사이에 끝난다 — Windows 에서는 그게 지우는 도중 ENOTEMPTY 다.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const saved = JSON.parse(await fsp.readFile(join(root, 'rotating-logins.json'), 'utf8'));
  assert.equal(saved.homes.length, 5, 'a home tracked after stop is not written');
  await fsp.rm(root, { recursive: true });
});

test('tracking is off until the manager starts the sync', async () => {
  const root = await freshDir();
  const home = await seededHome(root, 'home');
  await fsp.writeFile(join(home, 'auth.json'), ROTATED);
  trackRotatingLoginHome('codex', home, 'cred-1');
  const { calls, upload } = recordingUpload();
  assert.equal(await syncRotatingLoginsOnce(CONFIG, upload), 0);
  assert.deepEqual(calls, []);
});
