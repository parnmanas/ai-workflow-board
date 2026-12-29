// runWithSudo — 권한 상승 명령 하나를 돌리는 유일한 지점.
//
// 진짜 sudo 를 돌릴 수는 없으므로(비밀번호가 필요하고, 실패는 auth 로그를 더럽힌다)
// spawn 을 주입해 이 모듈이 실제로 책임지는 것만 본다:
//
//   1. 비밀번호가 **stdin 으로만** 간다 — argv 에도 env 에도 없다. 이게 무너지면
//      같은 호스트의 아무 프로세스나 /proc/<pid>/cmdline 으로 root 비밀번호를 읽는다.
//   2. `--` 뒤부터가 실행할 명령이다 — 없으면 argv 의 선행 `-x` 가 sudo 자신의
//      옵션으로 먹혀 호출자가 만든 명령과 실제로 도는 명령이 갈라진다.
//   3. `-k` 로 타임스탬프 캐시를 무효화한다 — 캐시가 살아 있으면 틀린 비밀번호로도
//      성공해 버려서 "이 비밀번호가 맞는가" 를 판정할 수 없다.
//   4. 실패 사유를 구분한다. 비밀번호 틀림 / 권한 없음 / sudo 없음 / 명령 실패는
//      운영자가 할 일이 서로 다르다.
//   5. 비밀번호는 sudo 가 **물을 때만** 쓴다 — 묻지 않는 명령의 stdin 으로 새지 않는다.
//
// 아래의 sudo 출력은 전부 실측이다(2026-12-29, 컨테이너의 가짜 계정): Ubuntu 24.04 의
// sudo 1.9.15p5 와 Ubuntu 26.04 의 sudo-rs 0.2.13. 한국어 문구는 sudo 1.9 의 번역 파일에서
// 가져왔다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { runWithSudo, SUDO_OUTPUT_CHARS } = await import('../dist/lib/sudo-runner.js');

/** stdout/stderr 를 흉내내고 stdin 에 쓰인 바이트를 기록하는 가짜 child. */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdinWrites = [];
  child.stdin = {
    on: () => {},
    end: (buf, done) => {
      // 호출자가 fill(0) 하기 전의 내용을 봐야 하므로 즉시 복사한다.
      child.stdinWrites.push(buf ? Buffer.from(buf).toString('utf8') : null);
      done?.();
      setImmediate(() => child.emit('answered'));
    },
  };
  child.kill = () => {};
  return child;
}

/** `-p` 로 받은 표식. sudo 는 이것을 프롬프트로 되돌려 찍는다. */
const markOf = (args) => args[args.indexOf('-p') + 1];
const classic = (mark) => mark;
const rust = (mark) => `[sudo: ${mark}] Password: `;

/** 비밀번호를 한 번 묻고, 답을 받으면 `after` 를 stderr 로 흘린 뒤 끝나는 sudo. */
function sudoStub({ prompt = classic, after = () => '', stdout = '', code = 0 } = {}) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = fakeChild();
    const mark = markOf(args);
    calls.push({ cmd, args, opts, child });
    child.once('answered', () => {
      const said = after(mark);
      if (said) child.stderr.emit('data', said);
      if (stdout) child.stdout.emit('data', stdout);
      child.emit('close', code);
    });
    setImmediate(() => child.stderr.emit('data', prompt(mark)));
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

test('비밀번호는 stdin 으로만 간다 — argv 와 env 에는 흔적도 없다', async () => {
  const spawn = sudoStub();
  await runWithSudo({ cmd: 'npm', args: ['--prefix', '/usr/local', 'install', '-g', 'x@latest'] }, 'hunter2', {
    spawn,
    platform: 'linux',
  });

  const call = spawn.calls[0];
  assert.equal(call.cmd, 'sudo');
  assert.equal(
    call.args.join(' ').includes('hunter2'),
    false,
    'argv 에 비밀번호가 새면 /proc/<pid>/cmdline 으로 아무나 읽는다',
  );
  assert.equal(
    JSON.stringify(call.opts.env ?? {}).includes('hunter2'),
    false,
    'env 에 비밀번호가 새면 자식 프로세스가 그대로 물려받는다',
  );
  assert.deepEqual(call.child.stdinWrites, ['hunter2\n']);
});

test('`--` 뒤부터가 실행할 명령이다 — 선행 대시가 sudo 옵션으로 먹히지 않는다', async () => {
  const spawn = sudoStub();
  await runWithSudo({ cmd: 'npm', args: ['--prefix', '/usr/local', 'install'] }, 'pw', {
    spawn,
    platform: 'linux',
  });

  const { args } = spawn.calls[0];
  const sep = args.indexOf('--');
  assert.ok(sep > 0, '`--` 구분자가 있어야 한다');
  assert.deepEqual(args.slice(sep + 1), ['npm', '--prefix', '/usr/local', 'install']);
  assert.ok(args.slice(0, sep).includes('-S'), '비밀번호를 stdin 에서 읽게 한다');
  assert.ok(args.slice(0, sep).includes('-k'), '타임스탬프 캐시를 무효화한다');
});

test('타임스탬프 캐시를 끄지 않으면 틀린 비밀번호로도 성공한다 — 그래서 -k 는 협상 대상이 아니다', async () => {
  const spawn = sudoStub();
  await runWithSudo({ cmd: 'true', args: [] }, 'pw', { spawn, platform: 'linux' });
  assert.ok(spawn.calls[0].args.includes('-k'));
});

test('성공하면 ok=true 이고 사유가 없다 — 프롬프트는 출력에서 뺀다', async () => {
  for (const [prompt, after] of [[classic, () => 'warning: slow\n'], [rust, () => '\nwarning: slow\n']]) {
    const spawn = sudoStub({ prompt, after, stdout: 'added 1 package\n' });
    const r = await runWithSudo({ cmd: 'npm', args: ['install'] }, 'pw', { spawn, platform: 'linux' });
    assert.deepEqual(r, { ok: true, reason: null, output: 'warning: slow\nadded 1 package' });
  }
});

test('틀린 비밀번호는 sudo 가 다시 묻는 것으로 안다 — sudo 1.9 와 sudo-rs 의 실측 출력', async () => {
  const refusals = [
    [classic, (mark) => `Sorry, try again.\n${mark}\nsudo: no password was provided\nsudo: 1 incorrect password attempt\n`, /^Sorry, try again\./],
    [rust, (mark) => `\nsudo: Authentication failed, try again.\n[sudo: ${mark}] Password: \nsudo: Authentication required but not attempted\n`, /^sudo: Authentication failed, try again\./],
    // 문구를 하나도 모르는 언어여도 같은 판정이다.
    [classic, (mark) => `Désolé, essayez de nouveau.\n${mark}\nsudo : 1 saisie de mot de passe incorrecte\n`, /^Désolé/],
  ];
  for (const [prompt, after, said] of refusals) {
    const spawn = sudoStub({ prompt, after, code: 1 });
    const r = await runWithSudo({ cmd: 'true', args: [] }, 'wrong', { spawn, platform: 'linux' });
    assert.deepEqual({ ok: r.ok, reason: r.reason }, { ok: false, reason: 'bad_password' });
    assert.match(r.output, said);
    assert.ok(!r.output.includes(markOf(spawn.calls[0].args)), '표식은 출력에 남지 않는다');
    assert.deepEqual(spawn.calls[0].child.stdinWrites, ['wrong\n'], '비밀번호는 한 번만 쓴다');
  }
});

test('한 번만 묻게 설정된 sudo 의 거절은 sudo 가 남긴 말로 안다', async () => {
  for (const said of ['sudo: 1 incorrect password attempt\n', 'sudo: 잘못된 암호 입력 시도 1번\n', 'sudo: 인증 실패\n']) {
    const spawn = sudoStub({ after: () => said, code: 1 });
    const r = await runWithSudo({ cmd: 'true', args: [] }, 'wrong', { spawn, platform: 'linux' });
    assert.equal(r.reason, 'bad_password', said);
  }
});

test('sudo 권한이 없는 사용자는 비밀번호 문제와 구분한다 — 할 일이 다르다', async () => {
  const refusals = [
    "Sorry, user limited is not allowed to execute '/usr/bin/true' as root on box.\n",
    'nobodyadmin is not in the sudoers file.\n',
    "sudo: I'm sorry nobodyadmin. I'm afraid I can't do that\n",
    'parn은(는) sudoers 파일에 없습니다.\n',
  ];
  for (const said of refusals) {
    const spawn = sudoStub({ after: () => said, code: 1 });
    const r = await runWithSudo({ cmd: '/bin/foo', args: [] }, 'pw', { spawn, platform: 'linux' });
    assert.equal(r.reason, 'not_permitted', said);
  }
});

test('인증은 통과하고 명령이 실패한 경우는 command_failed 다', async () => {
  const spawn = sudoStub({ after: () => 'npm ERR! ETIMEDOUT\n', code: 1 });
  const r = await runWithSudo({ cmd: 'npm', args: ['install'] }, 'pw', { spawn, platform: 'linux' });
  assert.equal(r.reason, 'command_failed');
  assert.match(r.output, /ETIMEDOUT/);
});

test('명령이 인증 실패 기록을 출력해도 비밀번호가 틀린 것이 아니다', async () => {
  // 예전에는 종료 코드 0 인 `journalctl` 도 bad_password 로 보고했다.
  const log = 'sshd[1]: pam_unix(sshd:auth): authentication failure\nsudo: parn : 1 incorrect password attempt\n';
  const read = await runWithSudo({ cmd: 'journalctl', args: [] }, 'pw', { spawn: sudoStub({ stdout: log }), platform: 'linux' });
  assert.deepEqual(read, { ok: true, reason: null, output: log.trim() });
  const grep = await runWithSudo({ cmd: 'grep', args: [] }, 'pw', { spawn: sudoStub({ stdout: log, code: 2 }), platform: 'linux' });
  assert.equal(grep.reason, 'command_failed');
});

test('PAM 이 자기 프롬프트로 물어도 비밀번호를 쓴다', async () => {
  const spawn = sudoStub({ prompt: () => 'LDAP Password: ', stdout: 'root\n' });
  const r = await runWithSudo({ cmd: 'whoami', args: [] }, 'pw', { spawn, platform: 'linux' });
  assert.equal(r.ok, true);
  assert.deepEqual(spawn.calls[0].child.stdinWrites, ['pw\n']);
});

test('묻지 않는 명령에는 비밀번호를 쓰지 않고, 시간이 지나면 stdin 만 닫는다', { skip: process.platform === 'win32' }, async (t) => {
  // NOPASSWD 규칙: sudo 가 묻지 않고 명령을 띄운다. 미리 써 두면 `cat` 이 비밀번호를 출력한다.
  const dir = mkdtempSync(path.join(tmpdir(), 'awb-sudo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'sudo');
  writeFileSync(fake, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift; exec "$@"\n', { mode: 0o755 });
  const spawn = (cmd, args, opts) => nodeSpawn(fake, args, opts);
  const cat = await runWithSudo({ cmd: 'cat', args: [] }, 'hunter2', { spawn, platform: 'linux', promptWaitMs: 100 });
  assert.deepEqual(cat, { ok: true, reason: null, output: '' });
  const quick = await runWithSudo({ cmd: 'echo', args: ['비밀번호가 필요 없음'] }, 'hunter2', { spawn, platform: 'linux' });
  assert.deepEqual(quick, { ok: true, reason: null, output: '비밀번호가 필요 없음' });
});

test('아주 긴 출력은 앞과 뒤를 남긴다', async () => {
  const spawn = sudoStub({ stdout: `first\n${'x'.repeat(SUDO_OUTPUT_CHARS * 2)}\nlast`, code: 1 });
  const r = await runWithSudo({ cmd: 'journalctl', args: [] }, 'pw', { spawn, platform: 'linux' });
  assert.ok(r.output.length < SUDO_OUTPUT_CHARS * 2);
  assert.match(r.output, /^first\n/);
  assert.match(r.output, /characters left out …\]\n[^]*\nlast$/);
});

test('sudo 가 없으면(ENOENT) 그 사실을 따로 알린다', async () => {
  const spawn = (cmd, args, opts) => {
    const child = fakeChild();
    setImmediate(() => child.emit('error', Object.assign(new Error('spawn sudo ENOENT'), { code: 'ENOENT' })));
    return child;
  };
  const r = await runWithSudo({ cmd: 'true', args: [] }, 'pw', { spawn, platform: 'linux' });
  assert.equal(r.reason, 'no_sudo');
});

test('Windows 에서는 아예 시도하지 않는다 — sudo 라는 개념이 없다', async () => {
  const spawn = sudoStub();
  const r = await runWithSudo({ cmd: 'npm', args: [] }, 'pw', { spawn, platform: 'win32' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_sudo');
  assert.equal(spawn.calls.length, 0, '프로세스를 띄우지도 않는다');
});

test('상한을 넘기면 죽이고 timeout 으로 알린다', async () => {
  const spawn = (cmd, args, opts) => fakeChild(); // 아무 이벤트도 내지 않는다
  const r = await runWithSudo({ cmd: 'sleep', args: ['999'] }, 'pw', {
    spawn,
    platform: 'linux',
    timeoutMs: 30,
  });
  assert.equal(r.reason, 'timeout');
});
