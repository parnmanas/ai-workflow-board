// npm 을 부르는 한 곳(npm-call.ts). 늦은 npm 과 없는 npm 을 구분하고, 기다리는 동안 매니저를 멈추지
// 않는다 — PC.VX 는 npm 이 10초 넘게 걸린다는 이유로 "npm is not reachable" 이라며 업데이트를 건너뛰었다.

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  NPM_ANSWER_LIMITS_MS,
  _resetNpmRootForTests,
  callNpm,
  npmFailureLine,
  npmGlobalRoot,
} from '../dist/lib/npm-call.js';
import { installFakeNpm, withoutNpm } from './helpers/fake-npm.mjs';

beforeEach(() => _resetNpmRootForTests());

const result = (over = {}) => ({
  ok: false, stdout: '', stderr: '', exitCode: 1, signal: null, timedOut: false, spawnErrorCode: null, ...over,
});
const late = () => result({ exitCode: null, signal: 'SIGKILL', timedOut: true });
/** 정해 둔 결과를 차례로 돌려주는 run. */
function scripted(...results) {
  const calls = [];
  const run = async (cmd, args, _cwd, limit) => {
    calls.push({ cmd, args, limit });
    return results[calls.length - 1];
  };
  return { run, calls };
}

test('한 번 늦으면 더 긴 한도로 다시 부르고, 답이 오면 성공이다', async () => {
  const { run, calls } = scripted(late(), result({ ok: true, exitCode: 0, stdout: '/usr/lib/node_modules\n' }));
  const logs = [];
  const r = await callNpm(['root', '-g'], { run, log: (m) => logs.push(m) });
  assert.equal(r.ok, true);
  assert.equal(r.problem, null);
  assert.deepEqual(calls.map((c) => c.limit), [...NPM_ANSWER_LIMITS_MS]);
  assert.match(logs.join('\n'), /has not answered in 1 min — this host looks busy; trying once more, up to 3 min/);
});

test('끝까지 늦으면 "없음" 이 아니라 "늦음" 이고, 다시 시도하라고 말한다', async () => {
  const { run, calls } = scripted(late(), late());
  const r = await callNpm(['view', 'x'], { run });
  assert.equal(calls.length, 2);
  assert.equal(r.problem.kind, 'slow');
  assert.match(r.problem.detail, /did not answer within 4 min .* try again later/);
  assert.doesNotMatch(r.problem.detail, /not found|not reachable/);
});

test('기본 한도는 예전의 10초보다 훨씬 길다', () => {
  assert.ok(NPM_ANSWER_LIMITS_MS[0] >= 60_000);
  assert.ok(NPM_ANSWER_LIMITS_MS.at(-1) > NPM_ANSWER_LIMITS_MS[0]);
});

test('npm 이 정말 없으면 기다리지 않고 바로 "없음" 이라고 한다 (실제 실행)', async (t) => {
  withoutNpm(t);
  const startedAt = Date.now();
  const r = await callNpm(['root', '-g']);
  assert.equal(r.problem.kind, 'missing');
  assert.match(r.problem.detail, /npm was not found on this host — install Node\.js with npm/);
  assert.ok(Date.now() - startedAt < 20_000, '없는 npm 을 한도까지 기다리지 않는다');
});

test('npm 이 오류를 내면 그 원인을 전한다 — 로그 파일 안내 줄이 아니라 (실제 실행)', async (t) => {
  installFakeNpm(t, `
    console.error('npm error code ENOTFOUND');
    console.error('npm error syscall getaddrinfo');
    console.error('npm error network request to https://user:secret@registry.npmjs.org/x failed, reason: getaddrinfo ENOTFOUND');
    console.error('npm error network This is a problem related to network connectivity.');
    console.error('npm error A complete log of this run can be found in: /home/me/.npm/_logs/x.log');
    process.exit(1);
  `);
  const r = await callNpm(['view', 'awb-agent-manager']);
  assert.equal(r.problem.kind, 'failed');
  assert.match(r.problem.detail, /^npm view failed: network request to .* failed, reason: getaddrinfo ENOTFOUND$/);
  assert.doesNotMatch(r.problem.detail, /secret|complete log/);
});

test('npmFailureLine: 코드와 원인을 함께, 단서가 없으면 신호나 종료 코드', () => {
  assert.equal(
    npmFailureLine(result({ stderr: "npm ERR! code EACCES\nnpm ERR! syscall mkdir\nnpm ERR! path /usr/lib\nnpm ERR! errno -13\nnpm ERR! Your cache folder is not writable\n" })),
    'EACCES: Your cache folder is not writable',
  );
  assert.equal(npmFailureLine(result({ stderr: 'npm warn old lockfile\nnpm error code E500\n' })), 'E500');
  assert.equal(npmFailureLine(result({ exitCode: null, signal: 'SIGUSR1' })), 'stopped by SIGUSR1');
  assert.equal(npmFailureLine(result({ exitCode: 7 })), 'exit code 7');
});

test('기다리는 동안 이벤트 루프가 돈다 — 예전에는 매니저 전체가 멈췄다 (실제 실행)', async (t) => {
  installFakeNpm(t, `setTimeout(() => console.log('/opt/node_modules'), 700);`);
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 20);
  t.after(() => clearInterval(timer));
  const r = await npmGlobalRoot();
  assert.equal(r.problem, null);
  assert.ok(ticks >= 5, `기다리는 동안 다른 일이 ${ticks}번 돌았다`);
});

test('한도를 넘긴 npm 은 끊고 남기지 않는다 (실제 실행)', async (t) => {
  const { base } = installFakeNpm(t, `
    const { join, dirname } = require('node:path');
    setTimeout(() => { require('node:fs').writeFileSync(join(__dirname, 'still-running'), ''); }, 2500);
  `);
  const r = await callNpm(['root', '-g'], { limitsMs: [300, 300] });
  assert.equal(r.problem.kind, 'slow');
  if (process.platform !== 'win32') {
    await new Promise((done) => setTimeout(done, 3000));
    assert.equal(existsSync(join(base, 'still-running')), false, '끊은 npm 이 뒤에서 계속 돌면 안 된다');
  }
});

test('동시에 물으면 npm 을 한 번만 띄운다', async () => {
  let release;
  let calls = 0;
  const run = () => {
    calls += 1;
    return new Promise((done) => { release = () => done(result({ ok: true, exitCode: 0, stdout: '/a\n' })); });
  };
  const boot = npmGlobalRoot({ run });
  const button = npmGlobalRoot({ run });
  release();
  assert.deepEqual(await boot, await button);
  assert.equal(calls, 1);
});

test('앞서 받은 답이 있으면 늦을 때만 그것을 쓴다', async () => {
  const ok = scripted(result({ ok: true, exitCode: 0, stdout: '/opt/node_modules\n' }));
  const first = await npmGlobalRoot({ run: ok.run });
  const slow = await npmGlobalRoot({ run: scripted(late(), late()).run });
  assert.equal(slow.root, first.root, '이 프로세스가 이미 아는 폴더로 이어 간다');
  const gone = await npmGlobalRoot({ run: scripted(result({ exitCode: null, spawnErrorCode: 'ENOENT' })).run });
  assert.equal(gone.problem.kind, 'missing', '사라진 npm 을 옛 답으로 가리지 않는다');
});
