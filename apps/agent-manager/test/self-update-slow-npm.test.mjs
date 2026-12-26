// 바쁜 장비에서의 자체 업데이트: npm 이 늦을 때 · 없을 때 · 버튼을 두 번 눌렀을 때 · 되돌릴 때.
//
// PC.VX 2026-12-27: 버튼을 두 번 눌렀는데 두 번 다 "npm is not reachable" 로 건너뛰어졌다. npm 은 있었고
// 10초보다 늦었을 뿐이다. 매니저가 뜰 때 같은 일이 생기면 업데이트 확인이 재시작 때까지 꺼져 있었다.

import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  UPDATE_CHANNEL_ENV,
  UpdateChecker,
  _resetArmedBootForTests,
  _resetSelfUpdateInFlightForTests,
  _setPendingRestartReasonForTests,
  runBootVerification,
  runSelfUpdate,
} from '../dist/lib/self-update.js';
import {
  newInstallRecord,
  readBootVerificationRecord,
  readUpdatePin,
  withAwaitingBoot,
  withBootAttempt,
  writeBootVerificationRecord,
} from '../dist/lib/self-update-rollback.js';
import { _resetNpmRootForTests } from '../dist/lib/npm-call.js';
import { AgentManagerCommandHandler } from '../dist/lib/agent-manager-commands.js';
import { installFakeNpm, withoutNpm } from './helpers/fake-npm.mjs';

const RUNNING = JSON.parse(
  readFileSync(join(resolve(fileURLToPath(import.meta.url), '..'), '..', 'dist', 'package.json'), 'utf8'),
).version;
const POSIX_ONLY = process.platform === 'win32' && 'Windows 는 설치를 분리 헬퍼에 맡긴다(헬퍼 테스트가 덮는다)';

const SLOW = { root: null, problem: { kind: 'slow', detail: 'npm did not answer within 4 min — try again later' } };
const MISSING = { root: null, problem: { kind: 'missing', detail: 'npm was not found on this host — install Node.js' } };
const FOUND = { root: resolve('/opt/npm/node_modules'), problem: null };

let channelBefore;
beforeEach(() => {
  channelBefore = process.env[UPDATE_CHANNEL_ENV];
  delete process.env[UPDATE_CHANNEL_ENV];
  _resetSelfUpdateInFlightForTests();
  _resetNpmRootForTests();
});
afterEach(() => {
  if (channelBefore === undefined) delete process.env[UPDATE_CHANNEL_ENV];
  else process.env[UPDATE_CHANNEL_ENV] = channelBefore;
  _resetSelfUpdateInFlightForTests();
  _resetArmedBootForTests();
  _setPendingRestartReasonForTests(null);
});

function stateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'awb-slow-npm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakePorts(over = {}) {
  const calls = { install: [], provenance: [], probe: [], restart: 0, npmRoot: 0 };
  const ports = {
    npmRoot: async () => { calls.npmRoot += 1; return FOUND; },
    verifyProvenance: async (channel) => {
      calls.provenance.push(channel);
      return { ok: true, version: channel === 'latest' ? '99.0.0' : channel, reason: 'fake ok' };
    },
    install: async (spec) => { calls.install.push(spec); return { ok: true, detail: '' }; },
    probe: async (input) => { calls.probe.push(input); return { ok: true, reportedVersion: input.expectVersion, detail: 'fake' }; },
    restart: () => { calls.restart += 1; },
    ...over,
  };
  return { ports, calls };
}

// ─── 버튼 ───────────────────────────────────────────────────────────────────

test('npm 이 없으면 아무것도 건드리지 않고 이유와 할 일을 돌려준다', async (t) => {
  const dir = stateDir(t);
  const { ports, calls } = fakePorts({ npmRoot: async () => MISSING });
  const r = await runSelfUpdate({ stateDir: dir, ports, log: () => {} });
  assert.equal(r.changed, false);
  assert.equal(r.code, 'npm_missing');
  assert.match(r.summary, /npm was not found on this host/);
  assert.deepEqual([calls.provenance, calls.install, calls.restart], [[], [], 0]);
});

test('npm 이 끝까지 늦으면 "늦음" 으로 끝나고, 흔적이 없어 다시 누르면 그대로 진행된다', async (t) => {
  const dir = stateDir(t);
  const { ports, calls } = fakePorts({ npmRoot: async () => SLOW });
  const first = await runSelfUpdate({ stateDir: dir, ports, log: () => {} });
  assert.equal(first.code, 'npm_slow');
  assert.equal(readBootVerificationRecord(dir), null, '설치 실패로 세지 않는다');
  assert.equal(readUpdatePin(dir), null, '그 버전을 막지 않는다');
  const again = await runSelfUpdate({ stateDir: dir, ports: { ...ports, npmRoot: async () => FOUND }, noReExec: true, log: () => {} });
  assert.match(again.summary, /would run/);
  assert.equal(calls.install.length, 0);
});

test('두 번 누르면 두 번째는 "이미 진행 중" 이고, 기다리던 첫 번째는 끝까지 간다', { skip: POSIX_ONLY }, async (t) => {
  const dir = stateDir(t);
  let answer;
  const { ports, calls } = fakePorts({ npmRoot: () => new Promise((done) => { answer = () => done(FOUND); }) });
  const first = runSelfUpdate({ stateDir: dir, ports, log: () => {} });
  const second = await runSelfUpdate({ stateDir: dir, ports, log: () => {} });
  assert.equal(second.changed, false);
  assert.equal(second.code, 'in_flight');
  answer();
  const done = await first;
  assert.equal(done.code, 'restarting');
  assert.equal(done.willReExec, true);
  assert.deepEqual(calls.install, ['awb-agent-manager@99.0.0'], '설치는 한 번뿐이다');
  const third = await runSelfUpdate({ stateDir: dir, ports, log: () => {} });
  assert.equal(third.code, 'in_flight', '재시작을 기다리는 동안에도 두 번째 설치를 시작하지 않는다');
});

test('설치 뒤에는 npm 에게 다시 묻지 않고, 설치 전에 안 폴더의 새 빌드를 띄워 본다', { skip: POSIX_ONLY }, async (t) => {
  // 설치 뒤에 `npm root -g` 가 늦으면 멀쩡한 새 빌드를 "뜨지 않는다" 로 보고 되돌린 뒤 핀했다.
  const { ports, calls } = fakePorts();
  const r = await runSelfUpdate({ stateDir: stateDir(t), ports, log: () => {} });
  assert.equal(r.willReExec, true);
  assert.equal(calls.npmRoot, 1);
  assert.deepEqual(calls.probe, [
    { expectVersion: '99.0.0', entrypoint: join(FOUND.root, 'awb-agent-manager', 'dist', 'main.js') },
  ]);
});

test('버전 확인이나 복귀 대상 확인에서 npm 이 늦어도 같은 코드로 알린다', async (t) => {
  const slowVerdict = { ok: false, version: null, reason: 'could not read publish provenance: npm did not answer', npmProblem: 'slow' };
  const target = fakePorts({ verifyProvenance: async () => slowVerdict });
  const refused = await runSelfUpdate({ stateDir: stateDir(t), ports: target.ports, log: () => {} });
  assert.equal(refused.code, 'npm_slow');
  const back = fakePorts({
    verifyProvenance: async (channel) => (channel === 'latest' ? { ok: true, version: '99.0.0', reason: 'ok' } : slowVerdict),
  });
  const noWayBack = await runSelfUpdate({ stateDir: stateDir(t), ports: back.ports, log: () => {} });
  assert.equal(noWayBack.code, 'npm_slow');
  assert.match(noWayBack.summary, /could not be rolled back \(could not read publish provenance: npm did not answer\)/);
  assert.equal(back.calls.install.length, 0);
  const unsigned = fakePorts({ verifyProvenance: async () => ({ ok: false, version: '99.0.0', reason: 'no attestations' }) });
  assert.equal((await runSelfUpdate({ stateDir: stateDir(t), ports: unsigned.ports, log: () => {} })).code, undefined, '서명 거부는 npm 문제가 아니다');
});

test('실제 npm 호출로: 매번 늦게 답하는 npm 으로도 설치까지 끝난다', { skip: POSIX_ONLY }, async (t) => {
  const dir = stateDir(t);
  const { base } = installFakeNpm(t, `
    const fs = require('node:fs'), path = require('node:path');
    const root = path.join(__dirname, 'root');
    fs.appendFileSync(path.join(__dirname, 'calls.txt'), args.join(' ') + '\\n');
    setTimeout(() => {
      if (args[0] === 'root') return console.log(root);
      const at = (s) => s.slice(s.lastIndexOf('@') + 1);
      if (args[0] === 'view') {
        const version = at(args[1]) === 'latest' ? '99.0.0' : at(args[1]);
        return console.log(JSON.stringify({
          version,
          'dist.attestations': { url: 'https://registry.npmjs.org/-/npm/v1/attestations/x', provenance: { predicateType: 'https://slsa.dev/provenance/v1' } },
        }));
      }
      const dist = path.join(root, 'awb-agent-manager', 'dist');
      fs.mkdirSync(dist, { recursive: true });
      fs.writeFileSync(path.join(dist, 'main.js'), 'console.log(' + JSON.stringify(at(args[args.length - 1])) + ')');
    }, 400);
  `);
  const r = await runSelfUpdate({ stateDir: dir, ports: { restart: () => {} }, log: () => {} });
  assert.equal(r.code, 'restarting', r.summary);
  assert.equal(readBootVerificationRecord(dir).phase, 'awaiting_boot');
  assert.ok(existsSync(join(base, 'root', 'awb-agent-manager', 'dist', 'main.js')));
  assert.deepEqual(readFileSync(join(base, 'calls.txt'), 'utf8').trim().split('\n').map((l) => l.split(' ')[0]), ['root', 'view', 'view', 'install']);
});

test('새 빌드가 뜨지 않으면 "되돌림" 과 "되돌리지도 못함" 을 구분해 알린다', { skip: POSIX_ONLY }, async (t) => {
  const probe = async () => ({ ok: false, reportedVersion: null, detail: 'boom at load' });
  const back = fakePorts({ probe });
  const rolled = await runSelfUpdate({ stateDir: stateDir(t), ports: back.ports, log: () => {} });
  assert.equal(rolled.code, 'rolled_back');
  assert.deepEqual(back.calls.install, ['awb-agent-manager@99.0.0', `awb-agent-manager@${RUNNING}`]);
  const stuck = fakePorts({
    probe,
    install: async (spec) => (spec.endsWith('@99.0.0') ? { ok: true, detail: '' } : { ok: false, detail: 'ENOSPC: no space left' }),
  });
  const failed = await runSelfUpdate({ stateDir: stateDir(t), ports: stuck.ports, log: () => {} });
  assert.equal(failed.changed, false);
  assert.equal(failed.code, undefined);
  assert.match(failed.summary, /ENOSPC.*before that, run on the host: npm install -g awb-agent-manager@/);
});

// ─── 복귀 ───────────────────────────────────────────────────────────────────

/** 하트비트 전에 죽은 부팅 — 다음 부팅이 되돌리기로 간다. */
function failedBoot(dir) {
  const record = newInstallRecord({ previousVersion: '0.0.1', targetVersion: RUNNING, nowMs: 1 });
  writeBootVerificationRecord(withBootAttempt(withAwaitingBoot(record, 1), 1, 'boot-A'), dir);
}
const machine = { machineBoot: () => ({ id: 'boot-A', bootedAtMs: 0 }) };

test('되돌릴 때 npm 이 늦게 답해도 이전 버전으로 돌아간다', { skip: POSIX_ONLY }, async (t) => {
  const dir = stateDir(t);
  failedBoot(dir);
  let restarted;
  const back = new Promise((done) => { restarted = done; });
  const { ports, calls } = fakePorts({
    ...machine,
    npmRoot: () => new Promise((done) => setTimeout(() => done(FOUND), 300)),
    restart: () => restarted(),
  });
  const outcome = await runBootVerification({ stateDir: dir, ports, log: () => {} });
  assert.equal(outcome.kind, 'rollback');
  assert.equal(outcome.willReExec, true);
  assert.deepEqual(calls.install, ['awb-agent-manager@0.0.1']);
  await back;
});

test('되돌릴 때 npm 이 없거나 끝까지 늦으면 핀만 남기고 손으로 할 일을 적는다', async (t) => {
  for (const npm of [MISSING, SLOW]) {
    const dir = stateDir(t);
    failedBoot(dir);
    const logs = [];
    const { ports, calls } = fakePorts({ ...machine, npmRoot: async () => npm });
    const outcome = await runBootVerification({ stateDir: dir, ports, log: (m) => logs.push(m) });
    assert.equal(outcome.willReExec, false);
    assert.equal(calls.install.length, 0);
    assert.equal(readUpdatePin(dir).badVersion, RUNNING, '뜨지 않던 버전을 다시 집지 않는다');
    assert.ok(logs.some((l) => l.includes(npm.problem.detail) && l.includes('npm install -g awb-agent-manager@0.0.1')), logs.join('\n'));
  }
});

// ─── 업데이트 확인 ──────────────────────────────────────────────────────────

function checker(over = {}) {
  const logs = [];
  const views = [];
  const c = new UpdateChecker({
    log: (m) => logs.push(m),
    currentVersion: '1.0.0',
    installedVersion: () => '1.0.0',
    hostDir: null,
    npmView: async (spec) => { views.push(spec); return { ok: true, stdout: '1.0.1\n', stderr: '' }; },
    ...over,
  });
  return { c, logs, views };
}

test('뜰 때 npm 이 늦어도 다음 주기에 다시 묻고, 답하면 확인이 켜진다', async (t) => {
  const answers = [SLOW, SLOW, FOUND];
  let asked = 0;
  const { c, logs, views } = checker({ stateDir: stateDir(t), npmRoot: async () => answers[asked++], intervalMs: 20 });
  t.after(() => c.stop());
  assert.equal(asked, 0, '생성자는 npm 을 기다리지 않는다');
  c.start();
  await c.checkNow();
  const waiting = c.status();
  assert.equal(waiting.install_mode, null, '늦은 것은 "npm 없음(unknown)" 이 아니다');
  assert.match(waiting.last_error, /did not answer/);
  assert.equal(views.length, 0);
  while (!views.length) await new Promise((done) => setTimeout(done, 10));
  c.stop();
  await c.checkNow();
  const s = c.status();
  assert.equal(s.install_mode, 'npm-global');
  assert.equal(s.last_error, null);
  assert.equal(s.update_available, true);
  assert.equal(s.latest_version, '1.0.1');
  assert.equal(logs.filter((l) => /did not answer/.test(l)).length, 1, '같은 문제를 주기마다 다시 찍지 않는다');
  assert.ok(logs.some((l) => /npm answers now/.test(l)));
});

test('npm 이 없는 장비는 unknown 으로 알리고, 나중에 설치되면 재시작 없이 확인을 시작한다', async (t) => {
  let npm = MISSING;
  const { c, views } = checker({ stateDir: stateDir(t), npmRoot: async () => npm });
  await c.checkNow();
  assert.equal(c.status().install_mode, 'unknown');
  assert.equal(c.status().last_error, null, '없는 것은 확인 실패가 아니라 수동 업데이트 대상이다');
  assert.equal(views.length, 0);
  npm = FOUND;
  await c.checkNow();
  assert.equal(c.status().install_mode, 'npm-global');
  assert.equal(c.status().latest_version, '1.0.1');
});

test('확인이 주기보다 오래 걸려도 겹쳐서 부르지 않는다', async (t) => {
  let asked = 0;
  let answer;
  const { c } = checker({
    stateDir: stateDir(t),
    npmRoot: () => { asked += 1; return new Promise((done) => { answer = () => done(FOUND); }); },
  });
  const both = [c.checkNow(), c.checkNow()];
  assert.equal(asked, 1);
  answer();
  await Promise.all(both);
  assert.equal(c.status().latest_version, '1.0.1');
});

// ─── ack ────────────────────────────────────────────────────────────────────

test('update_manager 의 실패 ack 에 이유 코드가 실린다', async (t) => {
  const acks = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (b) => { body += b; });
    req.on('end', () => { acks.push(JSON.parse(body)); res.end('{"ok":true}'); });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  withoutNpm(t);
  const handler = new AgentManagerCommandHandler(
    { url: `http://127.0.0.1:${server.address().port}`, apiKey: 'test' },
    { getInstanceId: () => 'inst', registry: {} },
  );
  await handler.handle(JSON.stringify({ command_id: 'c1', instance_id: 'inst', command: 'update_manager' }));
  await handler.handle(JSON.stringify({ command_id: 'c2', instance_id: 'inst', command: 'no_such_command' }));
  assert.equal(acks[0].status, 'error');
  assert.equal(acks[0].code, 'npm_missing');
  assert.match(acks[0].detail, /^update_manager: self-update skipped: npm was not found/);
  assert.equal('code' in acks[1], false, '코드가 없으면 필드도 없다');
});
