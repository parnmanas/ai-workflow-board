// 설치 후 부팅 검증 실패 시 이전 버전으로 복귀·핀 (ticket 23753dc7 — 정책 C·G).
//
// 이 파일이 증명해야 하는 것:
//   - 부팅 실패를 주입하면 실제로 복귀 분기를 타고 이전 버전이 핀된다
//   - 부팅 실패에는 재시도가 없다(= 같은 나쁜 버전을 다시 설치하지 않는다)
//   - 설치 실패 재시도는 상한(추가 2회, 백오프 5분→15분) 안에서만 일어난다
//   - 시도 카운터와 핀 사유가 **프로세스 재시작을 넘어** 보존된다
//   - 핀은 자동으로 풀리지 않고, 사람이 파일을 지우면 다시 시도할 수 있다
//
// 의도적으로 나눈 축: "상한 판정"(순수 함수)과 "재시작 보존"(실제 자식
// 프로세스)은 서로 다른 테스트에 둔다. 하나로 뭉치면 상태가 전혀 보존되지
// 않아도 상한 로직만으로 통과해버려, 실제로는 매번 0부터 세는 무한 재시도를
// 잡지 못한다.
//
// 헬퍼 소스에 대한 `node --check` 구문 검사로 갈음하지 않는다 — 아래 테스트는
// 프로덕션 함수 runBootVerification() 을 직접 호출해 복귀 분기를 태운다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync } from 'node:fs';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  _npmGlobalUpdaterSourceForTests,
  _resetArmedBootForTests,
  _resetSelfUpdateInFlightForTests,
  _runPlannedRestartHookForTests,
  hasPendingSelfUpdate,
  markArmedBootInterrupted,
  markBootVerified,
  probeInstalledEntrypoint,
  resolveVerifiedRollbackSpec,
  runBootVerificationTimeout,
  runSelfUpdate,
  isPinnedBadVersion,
  runBootVerification,
  UpdateChecker,
  UPDATE_CHANNEL_OFF,
} from '../dist/lib/self-update.js';
import {
  BOOT_VERIFY_TIMEOUT_MS,
  MAX_INTERRUPTED_BOOTS,
  REARM_MIN_WINDOW_MS,
  bootVerifyWindowMs,
  machineRebootedSince,
  withInterruptedBoot,
  UPDATE_WINDOW_ENV,
  isWithinMaintenanceWindow,
  parseMaintenanceWindow,
  withBootAttempt,
  withinMaintenanceWindowNow,
  INSTALL_RETRY_BACKOFFS_MS,
  MAX_INSTALL_ATTEMPTS,
  bootStatePath,
  evaluateBootProbe,
  evaluateBootVerification,
  evaluateInstallRetryGate,
  newInstallRecord,
  readBootVerificationRecord,
  readUpdatePin,
  updatePinPath,
  withAwaitingBoot,
  withInstallFailure,
  writeBootVerificationRecord,
} from '../dist/lib/self-update-rollback.js';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
const SELF_UPDATE_DIST = pathToFileURL(join(HERE, '..', 'dist', 'lib', 'self-update.js')).href;
const ROLLBACK_DIST = pathToFileURL(join(HERE, '..', 'dist', 'lib', 'self-update-rollback.js')).href;

/** 이 테스트가 돌고 있는 빌드의 실제 버전 — 복귀 시나리오의 "나쁜 버전" 역할. */
const RUNNING_VERSION = JSON.parse(
  readFileSync(join(HERE, '..', 'dist', 'package.json'), 'utf8'),
).version;
const OLDER_VERSION = '0.0.1-previous';

/**
 * `runSelfUpdate` 가 **설치 단계까지 진행되는** 테스트는 win32 에서 건너뛴다.
 *
 * Windows 분기는 설치를 분리 헬퍼에 위임하므로 `ports.install` 이 호출되지 않고
 * (단언이 어긋난다), 더 나쁘게는 실제 헬퍼가 떠서 테스트 프로세스에 SIGTERM 이
 * 예약된다. 같은 판정의 Windows 쪽은 헬퍼 테스트가 플랫폼 무관하게 덮는다.
 *
 * **게이트에서 되돌아오는 테스트(설치까지 안 감)는 이 skip 이 필요 없다** —
 * 예: provenance 거부, 창 밖, 복귀 대상 미확보. 그쪽은 양축에서 그대로 돈다.
 */
const SKIP_ON_WIN32 = process.platform === 'win32' &&
    'POSIX 인-프로세스 설치 경로 전용 — Windows 는 설치를 분리 헬퍼에 위임하므로 여기서 돌리면 실제 헬퍼가 뜨고 테스트 프로세스가 SIGTERM 된다. 같은 판정의 Windows 쪽은 아래 헬퍼 테스트가 덮는다';

function freshStateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'awb-boot-rollback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * 별도의 node 프로세스에서 dist 모듈을 불러 코드를 돌리고 JSON 을 받아온다.
 * `AWB_AGENT_MANAGER_HOME` 만 주입하므로 자식은 **프로덕션 기본 경로**(매니저 홈)를
 * 그대로 쓴다 — 테스트 전용 dir 인자로 우회하지 않는다는 뜻이다.
 */
function runInChildProcess(home, body) {
  const source = `
    const selfUpdate = await import(${JSON.stringify(SELF_UPDATE_DIST)});
    const rollback = await import(${JSON.stringify(ROLLBACK_DIST)});
    const emit = (v) => process.stdout.write('<<RESULT>>' + JSON.stringify(v));
    ${body}
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8',
    env: { ...process.env, AWB_AGENT_MANAGER_HOME: home },
  });
  const marker = stdout.lastIndexOf('<<RESULT>>');
  assert.notEqual(marker, -1, `자식 프로세스가 결과를 내지 않았다: ${stdout}`);
  return JSON.parse(stdout.slice(marker + '<<RESULT>>'.length));
}

// ─── 1. 설치 실패 재시도 상한 (순수 판정) ───────────────────────────────────
// 여기서는 파일을 전혀 건드리지 않는다. 상한 규칙만 깨져도 이 블록이 빨개진다.

test('evaluateInstallRetryGate: 첫 시도는 재시도가 아니라 그대로 진행한다', () => {
  const d = evaluateInstallRetryGate({
    installFailures: 0,
    lastFailureAtMs: null,
    nowMs: 1_000,
    withinWindow: true,
  });
  assert.equal(d.proceed, true);
  assert.equal(d.stop, false);
  // 정상 경로에서는 로그를 늘리지 않는다 — 동작이 변하지 않았다는 표시.
  assert.equal(d.summary, null);
});

test('evaluateInstallRetryGate: 실패 1회 — 백오프 5분이 지나야 재시도한다', () => {
  const failedAt = 100_000;
  const backoff = INSTALL_RETRY_BACKOFFS_MS[0];
  assert.equal(backoff, 5 * 60_000, '정책 G 가 지정한 첫 백오프는 5분이다');

  const tooEarly = evaluateInstallRetryGate({
    installFailures: 1,
    lastFailureAtMs: failedAt,
    nowMs: failedAt + backoff - 1,
    withinWindow: true,
  });
  assert.equal(tooEarly.proceed, false);
  assert.equal(tooEarly.stop, false, '백오프 대기는 "중단"이 아니다');
  assert.equal(tooEarly.waitMs, 1);

  const ready = evaluateInstallRetryGate({
    installFailures: 1,
    lastFailureAtMs: failedAt,
    nowMs: failedAt + backoff,
    withinWindow: true,
  });
  assert.equal(ready.proceed, true);
  assert.equal(ready.stop, false);
});

test('evaluateInstallRetryGate: 실패 2회 — 백오프 15분이 지나야 재시도한다', () => {
  const failedAt = 100_000;
  const backoff = INSTALL_RETRY_BACKOFFS_MS[1];
  assert.equal(backoff, 15 * 60_000, '정책 G 가 지정한 두 번째 백오프는 15분이다');

  assert.equal(
    evaluateInstallRetryGate({
      installFailures: 2,
      lastFailureAtMs: failedAt,
      nowMs: failedAt + backoff - 1,
      withinWindow: true,
    }).proceed,
    false,
  );
  assert.equal(
    evaluateInstallRetryGate({
      installFailures: 2,
      lastFailureAtMs: failedAt,
      nowMs: failedAt + backoff,
      withinWindow: true,
    }).proceed,
    true,
  );
});

test('evaluateInstallRetryGate: 누적 3회 실패 — 시간이 얼마가 지나도 멈춘다', () => {
  assert.equal(MAX_INSTALL_ATTEMPTS, 3, '최초 1회 + 추가 2회');
  const d = evaluateInstallRetryGate({
    installFailures: 3,
    lastFailureAtMs: 0,
    // 백오프를 한참 넘긴 시각을 줘도 상한이 이긴다.
    nowMs: 10 * 24 * 60 * 60_000,
    withinWindow: true,
  });
  assert.equal(d.proceed, false);
  assert.equal(d.stop, true, '상한 소진은 "대기"가 아니라 "중단"이다');
  assert.match(d.summary, /retry limit reached/);
});

test('evaluateInstallRetryGate: 재시도 도중 창을 벗어나면 남은 횟수가 있어도 멈춘다', () => {
  const failedAt = 100_000;
  const d = evaluateInstallRetryGate({
    installFailures: 1,
    lastFailureAtMs: failedAt,
    // 백오프는 끝났고 상한도 남았다 — 오직 창 밖이라는 이유로만 멈춰야 한다.
    nowMs: failedAt + INSTALL_RETRY_BACKOFFS_MS[0],
    withinWindow: false,
  });
  assert.equal(d.proceed, false);
  assert.equal(d.stop, true);
  assert.match(d.summary, /outside the maintenance window/);
});

// ─── 2. 부팅 판정 seam — 성공·실패 양 분기 ─────────────────────────────────

test('evaluateBootProbe: 하트비트 1회 성공이면 상한 전이라도 검증 통과다', () => {
  assert.equal(evaluateBootProbe({ heartbeatOk: true, elapsedMs: 0, timeoutMs: 1000 }), 'verified');
  assert.equal(
    evaluateBootProbe({ heartbeatOk: true, elapsedMs: 99_999, timeoutMs: 1000 }),
    'verified',
  );
});

test('evaluateBootProbe: 하트비트가 없으면 상한 전에는 대기, 상한에서 실패다', () => {
  assert.equal(evaluateBootProbe({ heartbeatOk: false, elapsedMs: 999, timeoutMs: 1000 }), 'waiting');
  assert.equal(evaluateBootProbe({ heartbeatOk: false, elapsedMs: 1000, timeoutMs: 1000 }), 'failed');
});

test('evaluateBootVerification: 첫 부팅은 무장, 두 번째 부팅은 복귀다 (재시도 0회)', () => {
  const base = {
    phase: 'awaiting_boot',
    previousVersion: '1.0.0',
    targetVersion: '2.0.0',
    installFailures: 0,
    lastInstallFailureAtMs: null,
    rollbackAttempts: 0,
    reason: '',
    updatedAtMs: 0,
  };

  const first = evaluateBootVerification({
    record: { ...base, bootAttempts: 0 },
    currentVersion: '2.0.0',
  });
  assert.equal(first.kind, 'arm');

  // 첫 부팅이 하트비트에 도달하지 못하고 사라졌다 → 그 자리에서 복귀.
  const second = evaluateBootVerification({
    record: { ...base, bootAttempts: 1 },
    currentVersion: '2.0.0',
  });
  assert.equal(second.kind, 'rollback');
  assert.equal(second.rollbackToVersion, '1.0.0');
});

test('evaluateBootVerification: 이전 빌드가 되살아났으면 설치 실패로 센다', () => {
  const d = evaluateBootVerification({
    record: {
      phase: 'installing',
      previousVersion: '1.0.0',
      targetVersion: '2.0.0',
      bootAttempts: 0,
      installFailures: 0,
      lastInstallFailureAtMs: null,
      rollbackAttempts: 0,
      reason: '',
      updatedAtMs: 0,
    },
    currentVersion: '1.0.0',
  });
  assert.equal(d.kind, 'install_failed');
});

test('evaluateBootVerification: 이미 센 실패는 다음 부팅에서 다시 세지 않는다', () => {
  // phase 가 install_failed 로 넘어간 뒤의 부팅 — 중복 계수는 상한을 앞당겨
  // 멀쩡한 재시도를 잡아먹는다.
  const d = evaluateBootVerification({
    record: {
      phase: 'install_failed',
      previousVersion: '1.0.0',
      targetVersion: '2.0.0',
      bootAttempts: 0,
      installFailures: 1,
      lastInstallFailureAtMs: 1,
      rollbackAttempts: 0,
      reason: 'x',
      updatedAtMs: 0,
    },
    currentVersion: '1.0.0',
  });
  assert.equal(d.kind, 'none');
});

// ─── 3. 복귀 분기를 실제로 태운다 (프로덕션 함수 호출) ──────────────────────

test('runBootVerification: 부팅 실패를 주입하면 이전 버전으로 복귀하고 그 버전이 핀된다', async (t) => {
  const dir = freshStateDir(t);
  // 이 프로세스가 돌고 있는 버전을 "방금 설치한 나쁜 버전"으로 두고, 첫 부팅이
  // 하트비트 없이 끝난 상태(bootAttempts=1)를 만들어 부팅 실패를 주입한다.
  writeBootVerificationRecord(
    {
      phase: 'awaiting_boot',
      previousVersion: OLDER_VERSION,
      targetVersion: RUNNING_VERSION,
      bootAttempts: 1,
      installFailures: 0,
      lastInstallFailureAtMs: null,
      rollbackAttempts: 0,
      reason: '',
      updatedAtMs: Date.now(),
    },
    dir,
  );

  const lines = [];
  const outcome = await runBootVerification({
    stateDir: dir,
    noReExec: true,
    log: (m) => lines.push(m),
  });

  assert.equal(outcome.kind, 'rollback');

  // 완료 기준 1 — 이전 버전이 핀됐다.
  const pin = readUpdatePin(dir);
  assert.ok(pin, '복귀는 반드시 핀을 남긴다');
  assert.equal(pin.version, OLDER_VERSION);
  assert.notEqual(pin.version, RUNNING_VERSION, '나쁜 버전이 핀되면 안 된다');
  // 핀은 실패 버전(badVersion)을 함께 싣는다 — 채널 동결이 아니라 그 버전 스킵용이다.
  assert.equal(pin.badVersion, RUNNING_VERSION);
  // 핀 사유가 사람이 읽을 수 있어야 한다 — 왜 멈췄는지 알아야 풀 수 있다.
  assert.match(pin.reason, /boot verification failed/);
  assert.match(pin.reason, new RegExp(RUNNING_VERSION.replace(/\./g, '\\.')));

  // 완료 기준 8 — 판정·실행이 기존 로그 접두사로 남는다.
  assert.ok(
    lines.some((l) => l.startsWith('Self-update: ') && /boot verification failed/.test(l)),
    `Self-update: 접두사 로그가 없다: ${JSON.stringify(lines)}`,
  );
  assert.ok(lines.some((l) => l.includes('will be skipped automatically') && l.includes(RUNNING_VERSION)));

  // 부팅 실패에는 재시도가 없다: 복귀 시도는 정확히 1회로 기록된다.
  const after = readBootVerificationRecord(dir);
  assert.equal(after.phase, 'rolling_back');
  assert.equal(after.rollbackAttempts, 1);
});

test('runBootVerification: 복귀가 진행되지 못해도 매니저를 죽이지 않고 핀은 남는다', async (t) => {
  const dir = freshStateDir(t);
  writeBootVerificationRecord(
    {
      phase: 'awaiting_boot',
      previousVersion: OLDER_VERSION,
      targetVersion: RUNNING_VERSION,
      bootAttempts: 1,
      installFailures: 0,
      lastInstallFailureAtMs: null,
      rollbackAttempts: 0,
      reason: '',
      updatedAtMs: Date.now(),
    },
    dir,
  );

  // noReExec 는 "설치·재기동까지 가지 못한 복귀"를 대표한다.
  const outcome = await runBootVerification({ stateDir: dir, noReExec: true, log: () => {} });

  // 완료 기준 7 — 재기동을 예약하지 않았으므로 운영자는 매니저 없는 상태로
  // 남지 않는다(이 프로세스가 계속 살아 있다).
  assert.equal(outcome.willReExec, false);
  // 그럼에도 핀은 남아야 한다 — 그래야 다음 tick 이 불량 버전을 다시 집지 않는다.
  assert.equal(readUpdatePin(dir).version, OLDER_VERSION);
});

test('runBootVerification: 검증 대기 중인 업데이트가 없으면 아무 일도 하지 않는다', async (t) => {
  const dir = freshStateDir(t);
  const outcome = await runBootVerification({ stateDir: dir, noReExec: true, log: () => {} });
  assert.equal(outcome.kind, 'none');
  assert.equal(outcome.armed, false);
  assert.equal(readUpdatePin(dir), null, '평소 부팅은 핀을 만들지 않는다');
  assert.equal(existsSync(bootStatePath(dir)), false);
});

test('markBootVerified: 하트비트 1회 성공이 기록을 지우되 핀은 건드리지 않는다', (t) => {
  const dir = freshStateDir(t);
  writeBootVerificationRecord(
    {
      phase: 'awaiting_boot',
      previousVersion: OLDER_VERSION,
      targetVersion: RUNNING_VERSION,
      bootAttempts: 1,
      installFailures: 0,
      lastInstallFailureAtMs: null,
      rollbackAttempts: 0,
      reason: '',
      updatedAtMs: Date.now(),
    },
    dir,
  );
  writeFileSync(
    updatePinPath(dir),
    JSON.stringify({ version: OLDER_VERSION, reason: '이전 복귀', pinnedAtMs: 1 }),
    'utf8',
  );

  assert.equal(markBootVerified({ stateDir: dir, log: () => {} }), true);
  assert.equal(readBootVerificationRecord(dir), null, '검증에 성공하면 기록은 사라진다');
  // 핀 자동 해제 경로를 만들지 않는다 — 성공한 부팅과 이미 걸린 핀은 별개다.
  assert.equal(readUpdatePin(dir).version, OLDER_VERSION);

  // 여러 번 불려도 안전하다(하트비트는 30초마다 돈다).
  assert.equal(markBootVerified({ stateDir: dir, log: () => {} }), false);
});

// ─── 4. 핀이 채널을 동결하지 않는다 — 실패 버전만 스킵한다 ───────────────────
//
// ralf 2026-10-03: 채널 동결은 실패 버전(265)뿐 아니라 다음 정상 버전(266)까지
// 막아 호스트를 옛 버전에 가뒀다. 핀은 이제 "그 버전 자동 재설치 금지" 표식이고,
// 새 버전 오퍼·설치는 핀과 무관하게 흐른다.

test('isPinnedBadVersion: 실패 버전하고만 같으면 true', () => {
  assert.equal(isPinnedBadVersion({ version: '1.6.264', badVersion: '1.6.265', reason: 'r', pinnedAtMs: 1 }, '1.6.265'), true);
  assert.equal(isPinnedBadVersion({ version: '1.6.264', badVersion: '1.6.265', reason: 'r', pinnedAtMs: 1 }, '1.6.266'), false);
  assert.equal(isPinnedBadVersion(null, '1.6.265'), false);
  assert.equal(isPinnedBadVersion({ version: '1.6.264', badVersion: '', reason: 'r', pinnedAtMs: 1 }, '1.6.264'), false);
});

test('readUpdatePin: 구형 핀(사유 꼬리)은 badVersion 을 복원한다', (t) => {
  const dir = freshStateDir(t);
  writeFileSync(
    updatePinPath(dir),
    JSON.stringify({ version: OLDER_VERSION, reason: 'boot verification failed for v9.9.9 (bad build v9.9.9)', pinnedAtMs: 1 }),
    'utf8',
  );
  const pin = readUpdatePin(dir);
  assert.equal(pin.badVersion, '9.9.9');
});

test('UpdateChecker: 핀이 걸린 홈에서도 채널은 그대로, 실패 버전만 스킵한다', async (t) => {
  const dir = freshStateDir(t);
  writeFileSync(
    updatePinPath(dir),
    JSON.stringify({ version: OLDER_VERSION, badVersion: '9.9.9', reason: 'boot verification failed', pinnedAtMs: 1 }),
    'utf8',
  );
  const checker = new UpdateChecker({
    installMode: 'npm-global',
    updateChannel: 'latest',
    currentVersion: OLDER_VERSION,
    stateDir: dir,
    npmView: async () => ({ ok: true, stdout: '9.9.9\n', stderr: '' }),
    log: () => {},
  });
  const status = checker.status();
  assert.equal(status.update_channel, 'latest', '핀을 무시...가 아니라 핀이 채널을 바꾸지 않는다');
  const checked = await checker.checkNow();
  assert.equal(checked.update_available, false, '실패 버전은 오퍼하지 않는다');
  assert.equal(checked.latest_version, '9.9.9', 'latest 자체는 정직하게 둔다');
  assert.equal(checked.update_skipped_version, '9.9.9');
  assert.equal(checked.update_failed_version, '9.9.9');
  assert.match(checked.update_failure_reason, /boot verification failed/);
});

test('UpdateChecker: 새 버전이 올라오면 핀과 무관하게 오퍼된다', async (t) => {
  const dir = freshStateDir(t);
  writeFileSync(
    updatePinPath(dir),
    JSON.stringify({ version: OLDER_VERSION, badVersion: '9.9.9', reason: 'boot verification failed', pinnedAtMs: 1 }),
    'utf8',
  );
  const checker = new UpdateChecker({
    installMode: 'npm-global',
    updateChannel: 'latest',
    currentVersion: OLDER_VERSION,
    stateDir: dir,
    npmView: async () => ({ ok: true, stdout: '9.9.10\n', stderr: '' }),
    log: () => {},
  });
  const checked = await checker.checkNow();
  assert.equal(checked.update_available, true, '다음 버전은 막지 않는다');
  assert.equal(checked.update_skipped_version, null);
  // 실패 이력은 핀이 있는 한 남는다 — 사유를 알아야 사람이 핀을 풀 수 있다.
  assert.equal(checked.update_failed_version, '9.9.9');
});

// ─── 5. 프로세스 재시작을 넘어 보존된다 (실제 자식 프로세스) ────────────────
// 위 상한 테스트와 의도적으로 분리했다: 여기 있는 것은 오직 "재-exec 을 넘겨
// 카운터와 사유가 살아남는가"이고, 상한 규칙이 완벽해도 상태가 휘발되면 이
// 블록만 빨개진다.

test('설치 실패 카운터가 프로세스 재시작을 넘어 보존된다', (t) => {
  const home = freshStateDir(t);

  // 프로세스 #1 — 설치를 개시하고 실패를 한 번 센다.
  const first = runInChildProcess(
    home,
    `
    const rec = rollback.newInstallRecord({
      previousVersion: '1.0.0', targetVersion: '2.0.0', nowMs: 1000, carryFrom: null,
    });
    rollback.writeBootVerificationRecord(rollback.withInstallFailure(rec, 1000, 'npm exit 1'));
    emit(rollback.readBootVerificationRecord());
  `,
  );
  assert.equal(first.installFailures, 1);
  assert.equal(first.phase, 'install_failed');

  // 프로세스 #2 — 완전히 새 프로세스(메모리 상태 없음)가 이어서 한 번 더 센다.
  const second = runInChildProcess(
    home,
    `
    const prior = rollback.readBootVerificationRecord();
    if (!prior) throw new Error('재시작 뒤 기록이 사라졌다');
    rollback.writeBootVerificationRecord(rollback.withInstallFailure(prior, 2000, 'npm exit 1'));
    emit(rollback.readBootVerificationRecord());
  `,
  );
  assert.equal(second.installFailures, 2, '새 프로세스가 1부터 이어 세지 않고 0부터 다시 셌다');

  // 프로세스 #3 — 세 번째 실패에서 상한에 닿아 자동 시도가 멈춘다.
  const third = runInChildProcess(
    home,
    `
    const prior = rollback.readBootVerificationRecord();
    rollback.writeBootVerificationRecord(rollback.withInstallFailure(prior, 3000, 'npm exit 1'));
    const rec = rollback.readBootVerificationRecord();
    const gate = rollback.evaluateInstallRetryGate({
      installFailures: rec.installFailures,
      lastFailureAtMs: rec.lastInstallFailureAtMs,
      nowMs: 9_999_999_999,
      withinWindow: true,
    });
    emit({ rec, gate });
  `,
  );
  assert.equal(third.rec.installFailures, 3);
  assert.equal(third.rec.phase, 'install_blocked');
  assert.equal(third.gate.stop, true, '재시작을 세 번 넘긴 뒤에도 상한이 살아 있어야 한다');
  // 핀 사유와 같은 이유로, 멈춘 사유도 재시작을 넘어 읽을 수 있어야 한다.
  assert.match(third.rec.reason, /automatic attempts stopped/);
});

test('복귀 핀과 그 사유가 프로세스 재시작을 넘어 보존되고 다음 tick 을 막는다', (t) => {
  const home = freshStateDir(t);
  const running = RUNNING_VERSION;

  // 프로세스 #1 — 부팅 실패를 주입해 프로덕션 복귀 경로를 태운다.
  const rolled = runInChildProcess(
    home,
    `
    rollback.writeBootVerificationRecord({
      phase: 'awaiting_boot',
      previousVersion: ${JSON.stringify(OLDER_VERSION)},
      targetVersion: ${JSON.stringify(running)},
      bootAttempts: 1,
      installFailures: 0,
      lastInstallFailureAtMs: null,
      rollbackAttempts: 0,
      reason: '',
      updatedAtMs: Date.now(),
    });
    const outcome = await selfUpdate.runBootVerification({ noReExec: true, log: () => {} });
    emit({ outcome, pin: rollback.readUpdatePin() });
  `,
  );
  assert.equal(rolled.outcome.kind, 'rollback');
  assert.equal(rolled.pin.version, OLDER_VERSION);

  // 프로세스 #2 — 새 프로세스가 핀을 읽는다. 핀은 채널을 동결하지 않고 실패 버전만
  // 가리킨다 — "다음 tick 이 같은 나쁜 버전을 다시 집지 않는다"는 스킵 판정이 맡는다.
  const nextTick = runInChildProcess(
    home,
    `
    const pin = rollback.readUpdatePin();
    const checker = new selfUpdate.UpdateChecker({
      installMode: 'npm-global', updateChannel: 'latest',
      currentVersion: ${JSON.stringify(OLDER_VERSION)}, log: () => {},
    });
    emit({ pin, channel: checker.status().update_channel });
  `,
  );
  assert.equal(nextTick.pin.version, OLDER_VERSION, '핀이 재시작을 넘어 남아야 한다');
  assert.equal(nextTick.pin.badVersion, running, '실패 버전이 핀에 남아야 한다');
  assert.match(nextTick.pin.reason, /boot verification failed/, '핀 사유도 함께 보존된다');
  assert.equal(nextTick.channel, 'latest', '핀과 무관하게 채널은 그대로다');

  // 프로세스 #3 — 운영자가 핀 파일을 지우면(유일한 해제 수단) 사유 표시도 함께 사라진다.
  unlinkSync(join(home, 'self-update-pin.json'));
  const released = runInChildProcess(
    home,
    `
    const checker = new selfUpdate.UpdateChecker({
      installMode: 'npm-global', updateChannel: 'latest',
      currentVersion: ${JSON.stringify(OLDER_VERSION)}, log: () => {},
    });
    emit({ pin: rollback.readUpdatePin(), channel: checker.status().update_channel });
  `,
  );
  assert.equal(released.pin, null);
  assert.equal(released.channel, 'latest', '핀을 지운 뒤에는 원래 채널로 돌아와야 한다');
});

test('부팅 검증에 성공한 프로세스의 기록은 재시작 뒤에도 되살아나지 않는다', (t) => {
  const home = freshStateDir(t);

  // 프로세스 #1 — 새 빌드가 부팅해 하트비트 1회를 성공시킨 상황.
  runInChildProcess(
    home,
    `
    rollback.writeBootVerificationRecord({
      phase: 'awaiting_boot',
      previousVersion: ${JSON.stringify(OLDER_VERSION)},
      targetVersion: ${JSON.stringify(RUNNING_VERSION)},
      bootAttempts: 1,
      installFailures: 0,
      lastInstallFailureAtMs: null,
      rollbackAttempts: 0,
      reason: '',
      updatedAtMs: Date.now(),
    });
    emit({ marked: selfUpdate.markBootVerified({ log: () => {} }) });
  `,
  );

  // 프로세스 #2 — 이후의 평범한 재시작이 복귀를 촉발하면 안 된다. 기록을
  // 지우지 않으면 며칠 뒤 무관한 재시작에서 복귀가 튀어나오는 지뢰가 된다.
  const later = runInChildProcess(
    home,
    `
    const outcome = await selfUpdate.runBootVerification({ noReExec: true, log: () => {} });
    emit({ outcome, pin: rollback.readUpdatePin() });
  `,
  );
  assert.equal(later.outcome.kind, 'none');
  assert.equal(later.pin, null, '검증에 성공한 업데이트가 뒤늦게 핀을 만들면 안 된다');
});

// ─── 6. 정상 경로 불변 ──────────────────────────────────────────────────────

test('상태 파일이 손상돼도 부팅을 막지 않는다', async (t) => {
  const dir = freshStateDir(t);
  writeFileSync(bootStatePath(dir), '{ 이건 JSON 이 아니다', 'utf8');
  const outcome = await runBootVerification({ stateDir: dir, noReExec: true, log: () => {} });
  // 되돌리려던 장치가 매니저를 못 뜨게 만드는 것이 최악이다.
  assert.equal(outcome.kind, 'none');
  assert.equal(outcome.willReExec, false);
});

test('newInstallRecord: 같은 대상 버전이면 카운터를 이어받고 다른 버전이면 새로 센다', () => {
  const prior = withInstallFailure(
    newInstallRecord({ previousVersion: '1.0.0', targetVersion: '2.0.0', nowMs: 1 }),
    1,
    'boom',
  );
  assert.equal(prior.installFailures, 1);

  const sameTarget = newInstallRecord({
    previousVersion: '1.0.0',
    targetVersion: '2.0.0',
    nowMs: 2,
    carryFrom: prior,
  });
  assert.equal(sameTarget.installFailures, 1, '같은 버전의 실패 이력은 이어져야 상한이 성립한다');

  const otherTarget = newInstallRecord({
    previousVersion: '1.0.0',
    targetVersion: '3.0.0',
    nowMs: 2,
    carryFrom: prior,
  });
  assert.equal(otherTarget.installFailures, 0, '다른 버전의 실패를 물려받으면 안 된다');
});

test('BOOT_VERIFY_TIMEOUT_MS 는 하트비트 주기보다 충분히 길다', () => {
  // 하트비트는 30초 주기다 — 상한이 그보다 짧으면 멀쩡한 빌드도 되돌린다.
  assert.ok(BOOT_VERIFY_TIMEOUT_MS >= 5 * 60_000, `상한이 너무 짧다: ${BOOT_VERIFY_TIMEOUT_MS}`);
});

// ─── 7. 백오프를 소진할 주체가 실제로 있는가 ────────────────────────────────
// 상한과 백오프가 있어도 그것을 다시 찾아올 주체가 없으면 "재시도한다"는
// 선언에 그친다. UpdateChecker 의 tick 이 이 신호를 읽고 runSelfUpdate 를
// 다시 부른다.

test('hasPendingSelfUpdate: 설치 실패 기록이 남아 있으면 재시도 대상이다', (t) => {
  const dir = freshStateDir(t);
  assert.equal(hasPendingSelfUpdate({ stateDir: dir }), false, '기록이 없으면 재시도할 것도 없다');

  const rec = newInstallRecord({ previousVersion: '1.0.0', targetVersion: '2.0.0', nowMs: 1 });
  writeBootVerificationRecord(withInstallFailure(rec, 1, 'npm exit 1'), dir);
  assert.equal(hasPendingSelfUpdate({ stateDir: dir }), true);
});

test('hasPendingSelfUpdate: 상한을 소진하면 자동 재시도가 멈춘다', (t) => {
  const dir = freshStateDir(t);
  let rec = newInstallRecord({ previousVersion: '1.0.0', targetVersion: '2.0.0', nowMs: 1 });
  for (let i = 1; i <= MAX_INSTALL_ATTEMPTS; i++) rec = withInstallFailure(rec, i, 'npm exit 1');
  writeBootVerificationRecord(rec, dir);

  assert.equal(rec.phase, 'install_blocked');
  // 여기서 true 를 돌려주면 체커가 영원히 다시 시도한다 — 정책 G 위반.
  assert.equal(hasPendingSelfUpdate({ stateDir: dir }), false);
});

test('hasPendingSelfUpdate: 설치 성공을 기다리는 중에는 재시도 대상이 아니다', (t) => {
  const dir = freshStateDir(t);
  const rec = newInstallRecord({ previousVersion: '1.0.0', targetVersion: '2.0.0', nowMs: 1 });
  writeBootVerificationRecord({ ...rec, phase: 'awaiting_boot' }, dir);
  assert.equal(hasPendingSelfUpdate({ stateDir: dir }), false);
});

// ─── 8. 무장된 기록은 반드시 종결된다 (지뢰 방지) ───────────────────────────

test('설치 실패 기록에서 무장해도 하트비트 성공이 기록을 종결시킨다', (t) => {
  const dir = freshStateDir(t);
  // 설치가 실패로 관측된 뒤 뒤늦게 새 빌드가 떠버린 경우(카운터는 이미 1).
  const failed = withInstallFailure(
    newInstallRecord({ previousVersion: OLDER_VERSION, targetVersion: RUNNING_VERSION, nowMs: 1 }),
    1,
    'npm exit 1',
  );
  assert.equal(failed.phase, 'install_failed');

  const armed = withBootAttempt(failed, 2);
  // phase 가 install_failed 로 남으면 markBootVerified 가 자기 소관으로 보지 않아
  // 기록이 영원히 남고, 며칠 뒤 무관한 재시작에서 복귀가 튀어나온다.
  assert.equal(armed.phase, 'awaiting_boot');
  assert.equal(armed.bootAttempts, 1);
  assert.equal(armed.installFailures, 1, '무장이 설치 실패 카운터를 지워서는 안 된다');

  writeBootVerificationRecord(armed, dir);
  assert.equal(markBootVerified({ stateDir: dir, log: () => {} }), true);
  assert.equal(readBootVerificationRecord(dir), null);
});


// ─── 9. 복귀 재기동은 이벤트 루프를 붙잡아야 한다 ───────────────────────────
// 복귀는 부팅 직후에 실행될 수 있고, 그 시점에는 SSE·세션·하트비트 등 루프를
// 붙잡는 핸들이 하나도 없다. 예약을 unref 타이머로 하면 재기동이 발화하기 전에
// 프로세스가 조용히 끝나고, systemd 는 exit 0 을 재시작 대상으로 보지 않는다 —
// 되돌리기는 성공했는데 운영자는 매니저 없는 상태로 남는다(완료 기준 7).

test('복귀 재기동 예약은 빈 이벤트 루프에서도 실제로 발화한다', () => {
  const source = `
    const selfUpdate = await import(${JSON.stringify(SELF_UPDATE_DIST)});
    // 이 시점의 이벤트 루프는 비어 있다 — 프로덕션의 부팅 직후와 같은 조건.
    selfUpdate._scheduleRollbackRestartForTests(() => {
      process.stdout.write('RESTART_FIRED');
      process.exit(0);
    });
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(
    stdout.trim(),
    'RESTART_FIRED',
    '예약된 재기동이 발화하기 전에 프로세스가 끝났다 — unref 타이머로 예약하면 안 된다',
  );
});


// ─── 10. 하트비트를 아예 못 보내는 호스트는 되돌리지 않는다 ─────────────────
// 페어링 전(agent.json 에 agent_id 없음)이면 InstanceHeartbeat 는 POST 자체를
// 하지 않는다. 그 침묵을 부팅 실패로 읽으면 멀쩡한 빌드가 상한마다 downgrade +
// 핀되고, 핀은 사람만 풀 수 있어 호스트가 그 자리에 묶인다.

test('상한 판정: 하트비트를 보낼 수 없는 호스트는 복귀 대신 기록만 버린다', async (t) => {
  const dir = freshStateDir(t);
  writeBootVerificationRecord(
    {
      phase: 'awaiting_boot',
      previousVersion: OLDER_VERSION,
      targetVersion: RUNNING_VERSION,
      bootAttempts: 1,
      installFailures: 0,
      lastInstallFailureAtMs: null,
      rollbackAttempts: 0,
      reason: '',
      updatedAtMs: Date.now(),
    },
    dir,
  );

  const outcome = await runBootVerificationTimeout({
    stateDir: dir,
    noReExec: true,
    heartbeatEnabled: false,
    log: () => {},
  });

  assert.equal(outcome.kind, 'none');
  assert.equal(readUpdatePin(dir), null, '검증할 수 없는 호스트에 핀을 걸면 안 된다');
  // 기록을 남겨두면 나중에 무관한 재시작이 이를 부팅 실패로 읽는다.
  assert.equal(readBootVerificationRecord(dir), null);
});

test('상한 판정: 하트비트가 가능한 호스트에서는 상한이 복귀를 실행한다', async (t) => {
  const dir = freshStateDir(t);
  writeBootVerificationRecord(
    {
      phase: 'awaiting_boot',
      previousVersion: OLDER_VERSION,
      targetVersion: RUNNING_VERSION,
      bootAttempts: 1,
      installFailures: 0,
      lastInstallFailureAtMs: null,
      rollbackAttempts: 0,
      reason: '',
      updatedAtMs: Date.now(),
    },
    dir,
  );

  const outcome = await runBootVerificationTimeout({
    stateDir: dir,
    noReExec: true,
    heartbeatEnabled: true,
    log: () => {},
  });

  assert.equal(outcome.kind, 'rollback');
  assert.equal(readUpdatePin(dir).version, OLDER_VERSION);
});

test('상한 판정: 하트비트가 이미 성공했으면 상한이 지나도 복귀하지 않는다', async (t) => {
  const dir = freshStateDir(t);
  // markBootVerified 가 기록을 지운 상태 = 검증 통과.
  const outcome = await runBootVerificationTimeout({
    stateDir: dir,
    noReExec: true,
    heartbeatEnabled: true,
    log: () => {},
  });
  assert.equal(outcome.kind, 'none');
  assert.equal(readUpdatePin(dir), null);
});

// ═══ 리뷰 반영 ═══════════════════════════════════════════════════════════════
// 리뷰 지적 1: 조기 부팅 실패(구문 오류·누락 모듈·최상위 import 예외)는 매니저
// 런타임 안의 어떤 검증에도 도달하지 못한다. 그래서 판정을 **재기동을 넘기기
// 전으로** 옮겼다 — 아직 이전 빌드를 메모리에 들고 살아 있는 프로세스가 새
// 진입점을 자식으로 띄워 본다.

/** 임시 진입점 스크립트를 만들어 절대 경로를 돌려준다. */
function writeEntrypoint(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'awb-entrypoint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'main.mjs');
  writeFileSync(file, body, 'utf8');
  return file;
}

test('probeInstalledEntrypoint: 정상 진입점은 통과하고 보고 버전을 돌려준다', async (t) => {
  const entry = writeEntrypoint(t, `process.stdout.write('1.2.3\\n');\n`);
  const r = await probeInstalledEntrypoint({ expectVersion: '1.2.3', entrypoint: entry });
  assert.equal(r.ok, true);
  assert.equal(r.reportedVersion, '1.2.3');
});

test('probeInstalledEntrypoint: 최상위 import 예외로 죽는 빌드를 잡는다', async (t) => {
  // 이것이 이 티켓이 막으려는 대표 실패다 — 런타임 안의 검증은 여기 도달 못 한다.
  const entry = writeEntrypoint(t, `throw new Error('boom at module load');\n`);
  const r = await probeInstalledEntrypoint({ expectVersion: '1.2.3', entrypoint: entry });
  assert.equal(r.ok, false);
  assert.equal(r.reportedVersion, null);
  assert.match(r.detail, /boom at module load/);
});

test('probeInstalledEntrypoint: 누락 모듈 import 를 잡는다', async (t) => {
  const entry = writeEntrypoint(t, `import './definitely-not-here.js';\n`);
  const r = await probeInstalledEntrypoint({ expectVersion: '1.2.3', entrypoint: entry });
  assert.equal(r.ok, false);
});

test('probeInstalledEntrypoint: 한 번 늦으면 더 기다려 보고, 끝까지 늦어야 실패다', async (t) => {
  const once = writeEntrypoint(t, `
    import { existsSync, writeFileSync } from 'node:fs';
    const seen = new URL('./seen', import.meta.url);
    if (!existsSync(seen)) { writeFileSync(seen, ''); await new Promise((r) => setTimeout(r, 30_000)); }
    process.stdout.write('1.2.3\\n');
  `);
  const late = await probeInstalledEntrypoint({ expectVersion: '1.2.3', entrypoint: once, limitsMs: [5_000, 30_000] });
  assert.equal(late.ok, true, late.detail);
  const never = writeEntrypoint(t, `await new Promise((r) => setTimeout(r, 30_000));\n`);
  const hung = await probeInstalledEntrypoint({ expectVersion: '1.2.3', entrypoint: never, limitsMs: [200, 200] });
  assert.equal(hung.ok, false);
  assert.match(hung.detail, /did not start within/);
});

test('probeInstalledEntrypoint: 구문 오류를 잡는다', async (t) => {
  const entry = writeEntrypoint(t, `const = ;\n`);
  const r = await probeInstalledEntrypoint({ expectVersion: '1.2.3', entrypoint: entry });
  assert.equal(r.ok, false);
});

test('probeInstalledEntrypoint: 설치는 됐다는데 버전이 다르면 실패로 본다', async (t) => {
  // npm 이 성공을 보고했는데 정작 파일이 안 바뀐 경우(다른 prefix 등).
  const entry = writeEntrypoint(t, `process.stdout.write('0.0.9\\n');\n`);
  const r = await probeInstalledEntrypoint({ expectVersion: '1.2.3', entrypoint: entry });
  assert.equal(r.ok, false);
  assert.equal(r.reportedVersion, '0.0.9');
  assert.match(r.detail, /reports v0\.0\.9 but v1\.2\.3 was installed/);
});

test('probeInstalledEntrypoint: 진입점 파일이 없으면 실패다', async () => {
  const r = await probeInstalledEntrypoint({
    expectVersion: '1.2.3',
    entrypoint: join(tmpdir(), 'awb-nope', 'main.js'),
  });
  assert.equal(r.ok, false);
  assert.match(r.detail, /entrypoint missing/);
});

// ─── 프로덕션 경로: 프로브 실패 시 재기동하지 않고 그 자리에서 되돌린다 ──────

/** runSelfUpdate 를 실제 네트워크 없이 태우기 위한 포트 묶음. */
function fakePorts(overrides = {}) {
  const calls = { install: [], restart: 0, probe: 0, provenance: [] };
  const ports = {
    install: async (spec) => {
      calls.install.push(spec);
      return overrides.installResult ? overrides.installResult(spec) : { ok: true, detail: '' };
    },
    verifyProvenance: async (channel) => {
      calls.provenance.push(channel);
      return overrides.provenance
        ? overrides.provenance(channel)
        : { ok: true, version: channel === 'latest' ? '99.0.0' : channel, reason: 'fake ok' };
    },
    restart: () => {
      calls.restart += 1;
    },
    probe: async () => {
      calls.probe += 1;
      return overrides.probeResult ?? { ok: true, reportedVersion: '99.0.0', detail: 'fake' };
    },
  };
  return { ports, calls };
}

test('runSelfUpdate: 새 빌드가 뜨지 않으면 재기동 없이 그 자리에서 이전 버전으로 되돌린다', { skip: SKIP_ON_WIN32 }, async (t) => {
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());

  const { ports, calls } = fakePorts({
    probeResult: { ok: false, reportedVersion: null, detail: 'boom at module load' },
  });
  const lines = [];
  const r = await runSelfUpdate({ stateDir: dir, ports, log: (m) => lines.push(m) });

  // 설치는 두 번: 새 버전, 그리고 되돌릴 이전 버전.
  assert.equal(calls.install.length, 2, `install 호출: ${JSON.stringify(calls.install)}`);
  assert.equal(calls.install[0], 'awb-agent-manager@99.0.0');
  assert.equal(calls.install[1], `awb-agent-manager@${RUNNING_VERSION}`);
  // 핵심: 불량 빌드로 **재기동하지 않는다**.
  assert.equal(calls.restart, 0, '뜨지 않는 빌드로 재기동하면 안 된다');
  assert.equal(r.willReExec, undefined);
  // 되돌린 버전이 핀된다.
  assert.equal(readUpdatePin(dir).version, RUNNING_VERSION);
  assert.ok(lines.some((l) => /failed to start/.test(l) && l.startsWith('Self-update: ')));
});

test('runSelfUpdate: 새 빌드가 정상이면 되돌리지 않고 재기동한다 (정상 경로 불변)', { skip: SKIP_ON_WIN32 }, async (t) => {
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());

  const { ports, calls } = fakePorts();
  const r = await runSelfUpdate({ stateDir: dir, ports, log: () => {} });

  assert.equal(calls.install.length, 1, '정상 경로에서 복귀 설치가 일어나면 안 된다');
  assert.equal(calls.install[0], 'awb-agent-manager@99.0.0');
  assert.equal(calls.probe, 1);
  assert.equal(r.willReExec, true);
  assert.equal(readUpdatePin(dir), null, '정상 설치는 핀을 만들지 않는다');
  // 하트비트 1회 성공을 기다리는 상태로 넘어간다.
  assert.equal(readBootVerificationRecord(dir).phase, 'awaiting_boot');
  // 재기동은 1.5초 뒤 예약이라 여기서 아직 0인 것이 정상 — 예약 자체는 위
  // "빈 이벤트 루프" 테스트가 따로 단언한다.
  assert.equal(calls.restart, 0);
});

// ─── 복귀 경로를 포트로 동적 검증 (리뷰 지적 3) ─────────────────────────────

function armedRollbackRecord(dir) {
  writeBootVerificationRecord(
    {
      phase: 'awaiting_boot',
      previousVersion: OLDER_VERSION,
      targetVersion: RUNNING_VERSION,
      bootAttempts: 1,
      installFailures: 0,
      lastInstallFailureAtMs: null,
      rollbackAttempts: 0,
      reason: '',
      updatedAtMs: Date.now(),
    },
    dir,
  );
}

test('runBootVerification: 복귀 설치를 1회 수행하고 이전 버전으로 재기동한다', { skip: SKIP_ON_WIN32 }, async (t) => {
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());
  armedRollbackRecord(dir);

  const { ports, calls } = fakePorts({
    provenance: (channel) => ({ ok: true, version: channel, reason: 'fake ok' }),
  });
  const restarted = new Promise((resolve) => {
    ports.restart = () => {
      calls.restart += 1;
      resolve();
    };
  });

  const outcome = await runBootVerification({ stateDir: dir, ports, log: () => {} });
  assert.equal(outcome.kind, 'rollback');
  assert.equal(outcome.willReExec, true);
  // 복귀 설치는 정확히 1회, 이전 버전으로.
  assert.deepEqual(calls.install, [`awb-agent-manager@${OLDER_VERSION}`]);
  // provenance 는 되돌릴 버전에도 적용된다(정책 E).
  assert.deepEqual(calls.provenance, [OLDER_VERSION]);
  await restarted;
  assert.equal(calls.restart, 1, '이전 버전으로 재기동해야 한다');
});

test('runBootVerification: provenance 가 거부하면 설치하지 않지만 핀은 남는다', async (t) => {
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());
  armedRollbackRecord(dir);

  const { ports, calls } = fakePorts({
    provenance: () => ({ ok: false, version: null, reason: 'no attestations (unsigned publish)' }),
  });
  const outcome = await runBootVerification({ stateDir: dir, ports, log: () => {} });

  assert.equal(calls.install.length, 0, '증명 없는 버전을 설치하면 정책 E 가 깨진다');
  assert.equal(calls.restart, 0);
  assert.equal(outcome.willReExec, false);
  // 설치를 못 해도 핀은 남아야 불량 버전이 다시 잡히지 않는다.
  assert.equal(readUpdatePin(dir).version, OLDER_VERSION);
});

test('runBootVerification: 복귀 설치가 실패해도 재기동하지 않고 프로세스는 살아 있다', { skip: SKIP_ON_WIN32 }, async (t) => {
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());
  armedRollbackRecord(dir);

  const { ports, calls } = fakePorts({
    provenance: (channel) => ({ ok: true, version: channel, reason: 'fake ok' }),
    installResult: () => ({ ok: false, detail: 'EACCES: permission denied' }),
  });
  const outcome = await runBootVerification({ stateDir: dir, ports, log: () => {} });

  assert.equal(calls.install.length, 1);
  assert.equal(calls.restart, 0, '되돌리지 못한 채 재기동하면 불량 빌드로 다시 들어간다');
  assert.equal(outcome.willReExec, false);
  assert.equal(readUpdatePin(dir).version, OLDER_VERSION);
  // 이 단언이 실행된다는 사실 자체가 프로세스 생존의 증거다(완료 기준 7).
  assert.equal(typeof process.pid, 'number');
});

// ─── 유지보수 창이 프로덕션 경로에 배선됐는가 (리뷰 지적 2) ─────────────────

test('parseMaintenanceWindow: 형식이 맞을 때만 창을 만든다', () => {
  assert.deepEqual(parseMaintenanceWindow('02:00-04:30'), { startMinute: 120, endMinute: 270 });
  assert.deepEqual(parseMaintenanceWindow('22:00-02:00'), { startMinute: 1320, endMinute: 120 });
  // 미설정·오타·범위 초과·폭 0 은 전부 "창 없음" — 잘못 적은 값 때문에 재시도가
  // 영영 막히는 쪽이 더 나쁘다.
  for (const bad of ['', null, undefined, 'nonsense', '25:00-26:00', '02:70-03:00', '03:00-03:00']) {
    assert.equal(parseMaintenanceWindow(bad), null, `${JSON.stringify(bad)} 는 창이 아니어야 한다`);
  }
});

test('isWithinMaintenanceWindow: 자정을 넘는 창도 다룬다', () => {
  const w = parseMaintenanceWindow('22:00-02:00');
  const at = (h, m) => new Date(2026, 0, 2, h, m, 0, 0);
  assert.equal(isWithinMaintenanceWindow(at(23, 0), w), true);
  assert.equal(isWithinMaintenanceWindow(at(1, 0), w), true);
  assert.equal(isWithinMaintenanceWindow(at(12, 0), w), false);
  // 창이 없으면 항상 안 — 이 기능 도입 전 동작과 같아야 한다.
  assert.equal(isWithinMaintenanceWindow(at(12, 0), null), true);
});

test('withinMaintenanceWindowNow: 환경변수 미설정이면 항상 창 안이다', () => {
  assert.equal(withinMaintenanceWindowNow(new Date(), undefined), true);
  assert.equal(withinMaintenanceWindowNow(new Date(), ''), true);
});

test('runSelfUpdate: 창 밖에서는 설치 실패 재시도가 프로덕션 경로에서 멈춘다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12, 0) });
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());

  // 이미 한 번 실패한 기록 — 다음 호출은 "재시도"다.
  const failed = withInstallFailure(
    newInstallRecord({ previousVersion: RUNNING_VERSION, targetVersion: '99.0.0', nowMs: 1 }),
    1,
    'npm exit 1',
  );
  writeBootVerificationRecord(failed, dir);

  const prev = process.env[UPDATE_WINDOW_ENV];
  process.env[UPDATE_WINDOW_ENV] = '02:00-04:00';
  t.after(() => {
    if (prev === undefined) delete process.env[UPDATE_WINDOW_ENV];
    else process.env[UPDATE_WINDOW_ENV] = prev;
  });

  const { ports, calls } = fakePorts();
  const r = await runSelfUpdate({ stateDir: dir, ports, log: () => {} });

  assert.equal(calls.install.length, 0, '창 밖에서는 설치를 시도하면 안 된다');
  assert.equal(calls.restart, 0);
  assert.match(r.summary, /outside the maintenance window/);
});

test('runSelfUpdate: 창 안에서는 백오프가 지난 재시도가 진행된다 (창 배선의 양성 대조)', { skip: SKIP_ON_WIN32 }, async (t) => {
  // 00:00-23:59 excludes the last minute of the day. Fix the local clock at
  // that former CI failure time and use a window that actually contains it.
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 23, 59, 30) });
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());

  const failed = withInstallFailure(
    newInstallRecord({ previousVersion: RUNNING_VERSION, targetVersion: '99.0.0', nowMs: 1 }),
    1,
    'npm exit 1',
  );
  writeBootVerificationRecord(failed, dir);

  const prev = process.env[UPDATE_WINDOW_ENV];
  process.env[UPDATE_WINDOW_ENV] = '23:00-01:00';
  t.after(() => {
    if (prev === undefined) delete process.env[UPDATE_WINDOW_ENV];
    else process.env[UPDATE_WINDOW_ENV] = prev;
  });

  const { ports, calls } = fakePorts();
  const r = await runSelfUpdate({ stateDir: dir, ports, log: () => {} });

  assert.equal(calls.install.length, 1, '창 안이고 백오프도 지났으면 재시도해야 한다');
  assert.equal(r.changed, true);
});

// ─── 11. Windows 헬퍼의 복귀 분기를 실제로 태운다 ───────────────────────────
// Windows 경로에서는 부모가 설치 전에 종료하므로, 새 진입점이 뜨는지 보고 못
// 뜨면 되돌리는 일을 (교체 대상 패키지 밖에 있는) 헬퍼가 맡는다. 헬퍼는 템플릿
// 리터럴에 담긴 생성 소스라 `node --check` 로만 검증돼 왔는데, 그 구문 검사는
// 아래 분기를 한 줄도 실행하지 않는다. 그래서 가짜 npm 을 PATH 에 얹고 헬퍼를
// 실제로 돌린다.

/**
 * 가짜 npm + 가짜 전역 루트를 만들고 헬퍼를 실제로 실행한다.
 *
 * 진입점은 셸이 아니라 여기서 JS 로 직접 만든다 — 셸 printf 로 JS 를 찍으면
 * 이스케이프가 어긋나 픽스처 자체가 구문 오류가 되고, 그러면 "프로브가 잡았다"가
 * 아니라 "픽스처가 깨졌다"를 보게 된다(실제로 한 번 겪었다).
 * 재기동된 진입점은 `--force` 를 보고 로그를 남기므로, 되돌린 매니저가 실제로
 * 다시 떴는지를 간접 신호가 아니라 그 로그로 단언할 수 있다.
 */
function runHelper(t, { installSpec, expectVersion, previousSpec, badVersion, shared = false, slowFirstStart = false }) {
  const base = mkdtempSync(join(tmpdir(), 'awb-helper-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const binDir = join(base, 'bin');
  const globalRoot = join(base, 'root');
  const distDir = join(globalRoot, 'awb-agent-manager', 'dist');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });
  const installLog = join(base, 'installs.txt');
  const relaunchLog = join(base, 'relaunch.txt');
  const pinPath = join(base, 'self-update-pin.json');
  // 같은 설치본을 쓰는 다른 매니저와 나누는 상태(host-shared.ts) — 핀 · 설치 잠금 · 검증 표시.
  const sharedDir = join(base, 'host', 'installs', 'k');
  const sharedPinPath = shared ? join(sharedDir, 'self-update-pin.json') : '';
  const lockPath = shared ? join(base, 'host', 'locks', 'manager-install.lock') : '';
  const verifyPath = shared ? join(sharedDir, 'boot-verify.json') : '';
  if (shared) {
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(verifyPath, JSON.stringify({ version: expectVersion, phase: 'verifying' }), 'utf8');
  }
  const entrypoint = join(distDir, 'main.js');
  const versionFile = join(distDir, 'VERSION');

  // 정상 진입점: --version 이면 버전을 찍고, --force(재기동)면 로그를 남긴다.
  const goodTemplate = join(base, 'tpl-good.js');
  writeFileSync(
    goodTemplate,
    [
      "const { readFileSync, appendFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      "const version = readFileSync(join(__dirname, 'VERSION'), 'utf8').trim();",
      "if (process.argv.includes('--force')) {",
      "  appendFileSync(process.env.AWB_TEST_RELAUNCH_LOG, version + '\\n');",
      '  process.exit(0);',
      '}',
      // 바쁜 장비: 첫 --version 은 한도를 넘기고 두 번째부터 바로 답한다.
      ...(slowFirstStart
        ? [
            "const { existsSync, writeFileSync } = require('node:fs');",
            "const seen = join(__dirname, 'started-once');",
            "if (!existsSync(seen)) { writeFileSync(seen, ''); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000); }",
          ]
        : []),
      'console.log(version);',
      '',
    ].join('\n'),
    'utf8',
  );
  // 뜨지 않는 진입점: 모듈 로드 시점에 죽는다 — 이 티켓이 막으려는 실패 클래스.
  const badTemplate = join(base, 'tpl-bad.js');
  writeFileSync(badTemplate, "throw new Error('installed build cannot start');\n", 'utf8');

  // 가짜 npm 은 Node 스크립트 하나로 두고 얇은 shim 만 플랫폼별로 만든다.
  // CI 의 agent-manager 잡은 ubuntu + windows-latest 양축에서 이 파일을 돌린다 —
  // `#!/bin/sh` 스크립트는 Windows 에서 실행되지 않고, 헬퍼는 그쪽에서
  // `shell:true` 로 `npm.cmd` 를 찾는다. 로직을 한 곳(Node)에 두면 양축이 같은
  // 코드를 태우고, 다른 것은 두 줄짜리 shim 뿐이다.
  const fakeNpmJs = join(base, 'fake-npm.js');
  writeFileSync(
    fakeNpmJs,
    [
      "const { appendFileSync, writeFileSync, copyFileSync } = require('node:fs');",
      `const GLOBAL_ROOT = ${JSON.stringify(globalRoot)};`,
      `const INSTALL_LOG = ${JSON.stringify(installLog)};`,
      `const VERSION_FILE = ${JSON.stringify(versionFile)};`,
      `const ENTRYPOINT = ${JSON.stringify(entrypoint)};`,
      `const GOOD_TPL = ${JSON.stringify(goodTemplate)};`,
      `const BAD_TPL = ${JSON.stringify(badTemplate)};`,
      `const BAD_VERSION = ${JSON.stringify(String(badVersion))};`,
      "const PREFIX = 'awb-agent-manager@';",
      'const args = process.argv.slice(2);',
      "if (args[0] === 'root') { process.stdout.write(GLOBAL_ROOT + '\\n'); process.exit(0); }",
      "if (args[0] === 'install') {",
      '  const spec = args.find((a) => a.startsWith(PREFIX)) || PREFIX;',
      '  const ver = spec.slice(PREFIX.length);',
      "  appendFileSync(INSTALL_LOG, ver + '\\n');",
      "  writeFileSync(VERSION_FILE, ver + '\\n');",
      '  copyFileSync(ver === BAD_VERSION ? BAD_TPL : GOOD_TPL, ENTRYPOINT);',
      '  process.exit(0);',
      '}',
      'process.exit(1);',
      '',
    ].join('\n'),
    'utf8',
  );
  const shim = `"${process.execPath}" "${fakeNpmJs}"`;
  const npmPath = join(binDir, 'npm');
  writeFileSync(npmPath, `#!/bin/sh\n${shim} "$@"\n`, 'utf8');
  chmodSync(npmPath, 0o755);
  // Windows 에서 헬퍼는 shell:true 로 돌아 PATHEXT 를 통해 npm.cmd 를 찾는다.
  writeFileSync(join(binDir, 'npm.cmd'), `@echo off\r\n${shim} %*\r\n`, 'utf8');

  const helperPath = join(base, 'updater.mjs');
  const source = _npmGlobalUpdaterSourceForTests();
  if (slowFirstStart) assert.ok(source.includes('start(60000)'), '첫 한도를 줄일 자리가 소스에 있어야 한다');
  writeFileSync(helperPath, slowFirstStart ? source.replace('start(60000)', 'start(5000)') : source, 'utf8');

  // managerPid=0 → managerAlive() 이 즉시 false 라 대기 없이 진행한다.
  const r = spawnSync(
    process.execPath,
    [
      helperPath,
      '0',
      installSpec,
      expectVersion,
      previousSpec,
      pinPath,
      sharedPinPath,
      lockPath,
      verifyPath,
      '',
      process.execPath,
      entrypoint,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: [binDir, process.env.PATH].join(delimiter),
        AWB_TEST_RELAUNCH_LOG: relaunchLog,
      },
      timeout: 60_000,
    },
  );

  // 재기동은 detached spawn 이라 await 할 promise 가 없다. 상한은 정상 동기화
  // 수단이 아니라 hang 진단용이며, 나타나는 즉시 빠져나온다.
  const readRelaunch = () =>
    existsSync(relaunchLog) ? readFileSync(relaunchLog, 'utf8').split('\n').filter(Boolean) : [];
  const sleepSlot = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 15_000;
  let relaunched = readRelaunch();
  while (relaunched.length === 0 && Date.now() < deadline) {
    Atomics.wait(sleepSlot, 0, 0, 25);
    relaunched = readRelaunch();
  }

  const installs = existsSync(installLog)
    ? readFileSync(installLog, 'utf8').split('\n').filter(Boolean)
    : [];
  const pin = existsSync(pinPath) ? JSON.parse(readFileSync(pinPath, 'utf8')) : null;
  const sharedPin = sharedPinPath && existsSync(sharedPinPath) ? JSON.parse(readFileSync(sharedPinPath, 'utf8')) : null;
  const finalVersion = existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : '';
  return {
    status: r.status,
    installs,
    pin,
    sharedPin,
    lockLeft: Boolean(lockPath && existsSync(lockPath)),
    verifyLeft: Boolean(verifyPath && existsSync(verifyPath)),
    finalVersion,
    relaunched,
    helperPath,
  };
}

test('헬퍼: 새 빌드가 뜨지 않으면 이전 버전을 다시 설치하고 핀을 남긴다', (t) => {
  const r = runHelper(t, {
    installSpec: 'awb-agent-manager@2.0.0',
    expectVersion: '2.0.0',
    previousSpec: 'awb-agent-manager@1.0.0',
    badVersion: '2.0.0',
  });

  // 설치는 두 번: 새 버전, 그리고 프로브 실패 후 이전 버전.
  assert.deepEqual(r.installs, ['2.0.0', '1.0.0'], `설치 로그: ${JSON.stringify(r.installs)}`);
  // 디스크에 최종적으로 남은 것은 되돌린 빌드다.
  assert.equal(r.finalVersion, '1.0.0');
  // 그리고 그 되돌린 매니저가 **실제로 다시 떴다** — 재기동된 프로세스가 남긴
  // 로그로 직접 확인한다(헬퍼 자기삭제 같은 간접 신호가 아니다).
  assert.deepEqual(r.relaunched, ['1.0.0'], '이전 버전 매니저가 재기동돼야 한다');
  // 핀이 남아 다음 tick 이 같은 불량 버전을 다시 집지 않는다.
  assert.ok(r.pin, '복귀했으면 핀이 있어야 한다');
  assert.equal(r.pin.version, '1.0.0');
  assert.match(r.pin.reason, /2\.0\.0/, '핀 사유에 어떤 빌드가 문제였는지 남아야 한다');
  // 복귀했다는 사실이 종료 코드로도 드러난다.
  assert.equal(r.status, 1);
});

test('헬퍼: 새 빌드가 처음에 늦게 떠도 되돌리지 않는다 — 늦은 것은 실패가 아니다', (t) => {
  const r = runHelper(t, {
    installSpec: 'awb-agent-manager@2.0.0',
    expectVersion: '2.0.0',
    previousSpec: 'awb-agent-manager@1.0.0',
    badVersion: 'none',
    slowFirstStart: true,
  });
  assert.deepEqual(r.installs, ['2.0.0'], '되돌리는 설치가 없어야 한다');
  assert.equal(r.pin, null);
  assert.deepEqual(r.relaunched, ['2.0.0']);
  assert.equal(r.status, 0);
});

test('헬퍼: 핀은 실패한 버전(badVersion)을 담고 같은 설치본의 공유 상태에도 남는다', (t) => {
  // 예전 헬퍼 핀은 badVersion 없이 `{ version, reason }` 만 써서 readUpdatePin 이 스킵 대상을 찾지 못했다
  // — 헬퍼가 되돌린 버전이 다음 tick 에 다시 오퍼됐다.
  const r = runHelper(t, {
    installSpec: 'awb-agent-manager@2.0.0',
    expectVersion: '2.0.0',
    previousSpec: 'awb-agent-manager@1.0.0',
    badVersion: '2.0.0',
    shared: true,
  });
  assert.deepEqual(r.installs, ['2.0.0', '1.0.0']);
  assert.equal(r.pin.badVersion, '2.0.0');
  assert.match(r.pin.reason, /\(bad build v2\.0\.0\)/);
  assert.deepEqual(r.sharedPin, r.pin, '같은 설치본을 쓰는 다른 매니저도 같은 핀을 본다');
  assert.equal(r.lockLeft, false, '설치가 끝나면 잠금을 푼다');
  assert.equal(r.verifyLeft, false, '되돌렸으면 검증 대기 표시를 지운다 — 기다리던 쪽이 되돌린 디스크로 판단한다');
});

test('헬퍼: 정상 설치는 공유 잠금을 풀고 검증 대기 표시는 남긴다(새 매니저의 하트비트가 검증한다)', (t) => {
  const r = runHelper(t, {
    installSpec: 'awb-agent-manager@2.0.0',
    expectVersion: '2.0.0',
    previousSpec: 'awb-agent-manager@1.0.0',
    badVersion: 'never-matches',
    shared: true,
  });
  assert.deepEqual(r.installs, ['2.0.0']);
  assert.equal(r.sharedPin, null);
  assert.equal(r.lockLeft, false);
  assert.equal(r.verifyLeft, true);
});

test('헬퍼: 새 빌드가 정상이면 되돌리지 않고 핀도 만들지 않는다', (t) => {
  const r = runHelper(t, {
    installSpec: 'awb-agent-manager@2.0.0',
    expectVersion: '2.0.0',
    previousSpec: 'awb-agent-manager@1.0.0',
    badVersion: 'never-matches',
  });

  assert.deepEqual(r.installs, ['2.0.0'], '정상 경로에서 복귀 설치가 일어나면 안 된다');
  assert.equal(r.finalVersion, '2.0.0');
  assert.deepEqual(r.relaunched, ['2.0.0'], '정상 경로는 새 버전으로 재기동한다');
  assert.equal(r.pin, null, '정상 설치는 핀을 만들지 않는다');
  assert.equal(r.status, 0);
});

test('헬퍼: 되돌릴 대상이 없으면(복귀 중·provenance 우회) 프로브를 건너뛴다', (t) => {
  // 이미 복귀 중인 호출은 previousSpec 을 빈 문자열로 넘긴다 — 여기서 또
  // 되돌리려 하면 무한 복귀가 된다. provenance 를 명시적으로 우회한 경로도
  // 대상 버전을 특정할 수 없어 같은 모양이 된다.
  //
  // 주의: "복귀 대상 검증 실패" 는 더 이상 이 상태로 오지 않는다 — 그 경우
  // 부모가 업데이트 자체를 거부하므로 헬퍼가 뜨지 않는다(아래 fail-closed 테스트).
  const r = runHelper(t, {
    installSpec: 'awb-agent-manager@1.0.0',
    expectVersion: '',
    previousSpec: '',
    badVersion: 'never-matches',
  });

  assert.deepEqual(r.installs, ['1.0.0'], '복귀 중에는 추가 복귀 설치가 없어야 한다');
  assert.deepEqual(r.relaunched, ['1.0.0'], '되돌린 매니저는 그대로 재기동된다');
  assert.equal(r.pin, null);
});

test('헬퍼: 복귀 뒤에도 재기동·정리 단계까지 반드시 도달한다', (t) => {
  // 헬퍼는 설치 결과와 무관하게 항상 재기동을 시도한다 — 이 무조건 경로가
  // 완료 기준 7 을 떠받친다. 다만 아래 단언이 증명하는 것은 "매니저가 살아
  // 있다"가 아니라 "헬퍼가 4~5단계(재기동 시도 + 자기 정리)까지 도달했다"
  // 이다. 실제로 되살아났는지는 위 복귀 테스트의 relaunched 로그가 단언한다.
  const r = runHelper(t, {
    installSpec: 'awb-agent-manager@2.0.0',
    expectVersion: '2.0.0',
    previousSpec: 'awb-agent-manager@1.0.0',
    badVersion: '2.0.0',
  });
  // 헬퍼가 끝까지 돌아 자기 자신을 지웠다는 것은 4~5단계(재기동 + 정리)까지
  // 도달했다는 뜻이다. 중간에 던졌다면 파일이 남는다.
  assert.equal(existsSync(r.helperPath), false, '헬퍼가 재기동·정리 단계까지 도달해야 한다');
});


test('runSelfUpdate: provenance 가 거부하면 새 버전을 설치조차 하지 않는다', async (t) => {
  // 위 소스 가드(self-update-provenance-gate.test.mjs)가 배선을 보는 것과 달리,
  // 이쪽은 거부 판정을 실제로 주입해 **설치가 일어나지 않는지**를 본다.
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());

  const { ports, calls } = fakePorts({
    provenance: () => ({ ok: false, version: null, reason: 'no npm attestations (unsigned publish)' }),
  });
  const r = await runSelfUpdate({ stateDir: dir, ports, log: () => {} });

  assert.equal(calls.install.length, 0, '증명 없는 tarball 을 설치하면 정책 E 가 깨진다');
  assert.equal(calls.probe, 0);
  assert.equal(calls.restart, 0);
  assert.equal(r.changed, false);
  assert.match(r.summary, /refused/);
  // 거부는 상태 기록도 남기지 않는다 — 설치를 시도조차 안 했기 때문이다.
  assert.equal(readBootVerificationRecord(dir), null);
});


// ─── 12. Windows 복귀도 provenance 게이트를 통과해야 한다 (리뷰 라운드 2) ────
// 헬퍼는 부모가 죽은 뒤에 돌아 레지스트리 판정을 스스로 할 수 없다. 그래서
// 부모가 **설치를 개시하기 전에** 이전 버전의 provenance 를 검증하고, 통과한
// 정확한 버전만 넘긴다. 검증에 실패하면 빈 spec 이 넘어가고, 호출자는 그것을
// 받으면 업데이트 개시 자체를 거부한다 — 증명 없는 이전 버전을 설치하는 것도
// (정책 E 위반), 되돌릴 수 없는 설치를 강행하는 것도(완료 기준 1·7) 안 된다.

test('resolveVerifiedRollbackSpec: 검증에 통과하면 검증된 정확 버전을 넘긴다', async () => {
  const seen = [];
  const spec = await resolveVerifiedRollbackSpec({
    previousVersion: '1.0.0',
    verifyProvenance: async (channel) => {
      seen.push(channel);
      return { ok: true, version: '1.0.0', reason: 'signed' };
    },
    out: () => {},
  });
  assert.equal(spec, 'awb-agent-manager@1.0.0');
  assert.deepEqual(seen, ['1.0.0'], '되돌릴 버전 자체를 조회해야 한다(활성 채널이 아니라)');
});

test('resolveVerifiedRollbackSpec: 거부되면 빈 spec — 호출자가 업데이트 개시를 거부하는 신호다', async () => {
  const lines = [];
  const spec = await resolveVerifiedRollbackSpec({
    previousVersion: '1.0.0',
    verifyProvenance: async () => ({
      ok: false,
      version: null,
      reason: 'no npm attestations (unsigned publish)',
    }),
    out: (m) => lines.push(m),
    bypassed: false,
  });
  assert.equal(spec, '', '증명 없는 이전 버전을 넘기면 헬퍼가 그대로 설치해버린다');
  assert.ok(
    lines.some((l) => l.startsWith('Self-update: ') && /no verified rollback target for v1\.0\.0/.test(l)),
    `사유가 Self-update: 접두사로 남아야 한다: ${JSON.stringify(lines)}`,
  );
  // 이 함수는 판정만 한다 — 결말("설치한다"/"거부한다")을 여기서 단정하면 호출자의
  // 실제 동작과 어긋난 문장이 운영 로그에 남는다.
  assert.ok(
    !lines.some((l) => /Installing anyway|will need manual recovery/.test(l)),
    `거부 판정에 "그래도 설치한다"는 문구가 남으면 안 된다: ${JSON.stringify(lines)}`,
  );
});

test('resolveVerifiedRollbackSpec: 명시적 opt-in 이 있을 때만 미검증 복귀를 허용한다', async () => {
  const spec = await resolveVerifiedRollbackSpec({
    previousVersion: '1.0.0',
    verifyProvenance: async () => ({ ok: false, version: null, reason: 'unsigned' }),
    out: () => {},
    bypassed: true,
  });
  assert.equal(spec, 'awb-agent-manager@1.0.0');
});

test('헬퍼: provenance 를 통과한 이전 버전은 정상적으로 복귀된다 (위 테스트의 양성 대조)', async (t) => {
  const rollbackSpec = await resolveVerifiedRollbackSpec({
    previousVersion: '1.0.0',
    verifyProvenance: async () => ({ ok: true, version: '1.0.0', reason: 'signed' }),
    out: () => {},
  });
  assert.equal(rollbackSpec, 'awb-agent-manager@1.0.0');

  const r = runHelper(t, {
    installSpec: 'awb-agent-manager@2.0.0',
    expectVersion: '2.0.0',
    previousSpec: rollbackSpec,
    badVersion: '2.0.0',
  });
  assert.deepEqual(r.installs, ['2.0.0', '1.0.0']);
  assert.equal(r.pin.version, '1.0.0');
  assert.deepEqual(r.relaunched, ['1.0.0']);
});


// ─── 13. 되돌릴 수 없는 업데이트는 시작하지 않는다 (리뷰 라운드 3) ──────────
// 앞 라운드에서는 복귀 대상 검증에 실패하면 "복귀만 끄고 설치는 진행"했는데,
// 그러면 헬퍼의 부팅 프로브까지 함께 꺼져 불량 빌드를 검증 없이 재기동한다.
// 안전망을 끄느니 업데이트를 시작하지 않는 쪽이 맞다.

/** 새 대상은 통과시키고 이전 버전만 거부하는 provenance 포트. */
function portsRefusingRollbackTarget() {
  return fakePorts({
    provenance: (channel) =>
      channel === 'latest'
        ? { ok: true, version: '99.0.0', reason: 'signed' }
        : { ok: false, version: null, reason: 'no npm attestations (unsigned publish)' },
  });
}

test('runSelfUpdate: 검증된 복귀 대상이 없으면 설치를 시작하지 않는다', async (t) => {
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());

  const { ports, calls } = portsRefusingRollbackTarget();
  const lines = [];
  const r = await runSelfUpdate({ stateDir: dir, ports, log: (m) => lines.push(m) });

  // 헬퍼도 뜨지 않고 새 버전 설치도 없다 — 되돌릴 수 없는 업데이트는 개시 자체를
  // 하지 않는다.
  assert.equal(calls.install.length, 0, '되돌릴 수 없는데 새 버전을 설치하면 안 된다');
  assert.equal(calls.probe, 0);
  assert.equal(calls.restart, 0, '기존 매니저를 종료·재기동하지 않는다');
  assert.equal(r.changed, false);
  assert.equal(r.willReExec, undefined);
  assert.match(r.summary, /no verified rollback target/);
  // 설치를 시작하지 않았으므로 부팅 검증 기록도 남기지 않는다 — 남기면 다음
  // 부팅이 있지도 않은 설치 실패를 센다.
  assert.equal(readBootVerificationRecord(dir), null);
  assert.equal(readUpdatePin(dir), null);
  assert.ok(lines.some((l) => l.startsWith('Self-update: ') && /refused/.test(l)));
  // 완료 기준 8 — 운영 로그가 실제 동작과 일치해야 한다. 거부했는데 "그래도
  // 설치한다"가 함께 남으면 사고 대응에서 정반대로 읽힌다.
  assert.ok(
    !lines.some((l) => /Installing anyway|will need manual recovery/.test(l)),
    `거부 경로에 상반된 문구가 남았다: ${JSON.stringify(lines.filter((l) => /Self-update:/.test(l)))}`,
  );
  assert.ok(
    lines.some((l) => /no verified rollback target for v/.test(l)),
    '왜 거부됐는지(복귀 대상 미확보)가 로그에 남아야 한다',
  );
  // 이 단언이 실행된다는 사실 자체가 기존 프로세스 생존의 증거다(완료 기준 7).
  assert.equal(typeof process.pid, 'number');
});

test('runSelfUpdate: 명시적 opt-in 이 있으면 미검증 복귀 대상이어도 진행한다', { skip: SKIP_ON_WIN32 }, async (t) => {
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());

  const prev = process.env.AWB_SELF_UPDATE_ALLOW_UNVERIFIED;
  process.env.AWB_SELF_UPDATE_ALLOW_UNVERIFIED = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.AWB_SELF_UPDATE_ALLOW_UNVERIFIED;
    else process.env.AWB_SELF_UPDATE_ALLOW_UNVERIFIED = prev;
  });

  const { ports, calls } = portsRefusingRollbackTarget();
  const r = await runSelfUpdate({ stateDir: dir, ports, log: () => {} });

  assert.equal(calls.install.length, 1, 'opt-in 은 예외로 남는다');
  assert.equal(r.changed, true);
});

test('runSelfUpdate: 복귀 대상이 검증되면 평소대로 설치·프로브를 진행한다 (양성 대조)', { skip: SKIP_ON_WIN32 }, async (t) => {
  const dir = freshStateDir(t);
  _resetSelfUpdateInFlightForTests();
  t.after(() => _resetSelfUpdateInFlightForTests());

  // fakePorts 기본값은 어떤 채널이든 통과시킨다 = 복귀 대상도 검증된다.
  const { ports, calls } = fakePorts();
  const r = await runSelfUpdate({ stateDir: dir, ports, log: () => {} });

  assert.equal(calls.install.length, 1);
  assert.equal(calls.probe, 1, '복귀 대상이 확보됐으면 부팅 프로브가 반드시 돈다');
  assert.equal(r.willReExec, true);
  // 복귀 대상 조회가 이전 버전 자체를 향했는지 확인한다.
  assert.ok(
    calls.provenance.includes(RUNNING_VERSION),
    `복귀 대상 provenance 조회가 없다: ${JSON.stringify(calls.provenance)}`,
  );
});

// ═══ 확인 대기 중의 의도된 재시작은 부팅 실패가 아니다 ══════════════════════
// Rolf 2026-12-26 (journalctl --user -u awb-agent-manager):
//   10:20:30  update_manager — v1.6.391 이 v1.6.395 를 설치하고 재시작
//   10:20:45  v1.6.395 부팅, "waiting for one successful heartbeat"
//   10:20:47  첫 하트비트 전에 restart_manager → re-exec via systemd (exit 1)
//   10:20:55  다음 부팅이 "2 boot(s), no successful heartbeat" 로 판정 → v1.6.391 로 되돌리고 v1.6.395 를 핀
// 멀쩡한 빌드가 운영자의 재시작 한 번에 부팅 실패로 몰렸다. 아래 시험은 이 순서를 프로덕션
// 함수와 실제 프로세스 종료(exit code 포함)로 그대로 되밟는다.

/** 시그널로 끝나는 시험은 win32 에서 건너뛴다 — 거기서 self-SIGTERM 은 처리기 없이 프로세스를 끝낸다. */
const SKIP_SIGNALS_ON_WIN32 = process.platform === 'win32' &&
  'self-SIGTERM 은 win32 에서 TerminateProcess 라 처리기가 돌지 않는다 — 같은 판정은 순수 함수 시험이 덮는다';

/**
 * 매니저 한 번의 부팅을 자식 프로세스로 돌린다. runInChildProcess 와 달리 0 이 아닌 종료 코드를
 * 실패로 보지 않는다 — systemd 재기동 경로는 exit 1 로 끝나는 것이 정상이다.
 */
function runManagerBootInChild(home, body, extraEnv = {}) {
  const source = `
    const selfUpdate = await import(${JSON.stringify(SELF_UPDATE_DIST)});
    const rollback = await import(${JSON.stringify(ROLLBACK_DIST)});
    const emit = (v) => process.stdout.write('<<RESULT>>' + JSON.stringify(v) + '<<END>>');
    ${body}
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8',
    env: { ...process.env, AWB_AGENT_MANAGER_HOME: home, ...extraEnv },
    timeout: 30_000,
  });
  const results = [...String(r.stdout).matchAll(/<<RESULT>>([\s\S]*?)<<END>>/g)].map((m) => JSON.parse(m[1]));
  return { status: r.status, signal: r.signal, results, stdout: r.stdout, stderr: r.stderr };
}

/** 1.6.391 이 1.6.395 를 설치하고 재시작 직전에 남기는 기록(runSelfUpdate 의 POSIX 경로와 같다). */
function writeInstalledAwaitingBoot(home) {
  const now = Date.now();
  writeBootVerificationRecord(
    withAwaitingBoot(newInstallRecord({ previousVersion: OLDER_VERSION, targetVersion: RUNNING_VERSION, nowMs: now }), now),
    home,
  );
}

/**
 * 새 빌드의 부팅 하나 — 부팅 확인을 걸고, 첫 하트비트 전에 restart_manager 를 받는다.
 * main.ts 와 같이: SIGTERM 처리기는 재기동 예약이면 exit 1, 이벤트 루프는 살아 있다(SSE·하트비트 대신 interval).
 */
const BOOT_THEN_RESTART_MANAGER = `
  const lines = [];
  const log = (m) => lines.push(m);
  let restart = null;
  const verification = await selfUpdate.runBootVerification({ log });
  process.on('SIGTERM', () => {
    emit({ verification, restart, lines, record: rollback.readBootVerificationRecord() });
    process.exit(selfUpdate.isSystemdReExecPending() ? 1 : 0);
  });
  setInterval(() => {}, 1000);
  restart = await selfUpdate.restartManager({ log });
`;

test('재현(Rolf 2026-12-26): 확인 대기 중 restart_manager 로 내려간 부팅을 다음 부팅이 부팅 실패로 세지 않는다', { skip: SKIP_SIGNALS_ON_WIN32 }, (t) => {
  const home = freshStateDir(t);
  writeInstalledAwaitingBoot(home);

  // 10:20:45 새 빌드 부팅 → 10:20:47 restart_manager → re-exec via systemd (exit 1).
  const boot = runManagerBootInChild(home, BOOT_THEN_RESTART_MANAGER, { AWB_AGENT_MANAGER_SUPERVISOR: 'systemd' });
  assert.equal(boot.results.length, 1, `부팅이 SIGTERM 처리기까지 가지 못했다: ${boot.stderr}`);
  const [first] = boot.results;
  assert.equal(first.verification.kind, 'arm', '새 빌드의 첫 부팅은 확인을 건다');
  assert.equal(first.restart.willReExec, true, 'restart_manager 는 재기동을 예약한다');
  assert.equal(boot.status, 1, 'systemd 재기동 경로는 exit 1 로 끝나야 Restart=on-failure 가 다시 띄운다');

  // 10:20:55 다음 부팅 — 같은 빌드가 다시 뜬다. 여기서 되돌리면 안 된다.
  const next = runInChildProcess(
    home,
    `
    const lines = [];
    const outcome = await selfUpdate.runBootVerification({ noReExec: true, log: (m) => lines.push(m) });
    const pin = rollback.readUpdatePin();
    const record = rollback.readBootVerificationRecord();
    // 그리고 이 부팅의 첫 하트비트가 성공한다.
    const verified = selfUpdate.markBootVerified({ log: (m) => lines.push(m) });
    emit({ outcome, pin, record, verified, after: rollback.readBootVerificationRecord(), lines });
  `,
  );
  assert.notEqual(
    next.outcome.kind,
    'rollback',
    `의도된 재시작 한 번이 부팅 실패로 판정됐다: ${JSON.stringify(next.lines)}`,
  );
  assert.equal(next.outcome.armed, true, '다시 하트비트 1회 성공을 기다려야 한다');
  assert.equal(next.pin, null, '멀쩡한 새 버전을 건너뛸 버전으로 고정하면 안 된다');
  assert.equal(next.record.phase, 'awaiting_boot');
  assert.equal(next.verified, true, '다시 건 확인은 첫 하트비트로 끝난다');
  assert.equal(next.after, null, '확인이 끝나면 기록이 남지 않는다');
});

test('대조: 확인 대기 중 하트비트 없이 죽은 부팅은 지금처럼 다음 부팅에서 되돌린다', (t) => {
  const home = freshStateDir(t);
  writeInstalledAwaitingBoot(home);

  // 새 빌드가 부팅해 확인을 걸고, 하트비트 전에 처리기 없이 죽는다(크래시).
  const boot = runManagerBootInChild(
    home,
    `
    const verification = await selfUpdate.runBootVerification({ log: () => {} });
    emit({ verification });
    process.exit(1);
  `,
  );
  assert.equal(boot.results[0].verification.kind, 'arm');
  assert.equal(boot.status, 1);

  const next = runInChildProcess(
    home,
    `
    const outcome = await selfUpdate.runBootVerification({ noReExec: true, log: () => {} });
    emit({ outcome, pin: rollback.readUpdatePin() });
  `,
  );
  assert.equal(next.outcome.kind, 'rollback', '설명되지 않은 종료는 부팅 실패다');
  assert.equal(next.pin.version, OLDER_VERSION);
  assert.equal(next.pin.badVersion, RUNNING_VERSION);
});

test('systemctl restart/stop: 확인 대기 중 SIGTERM 으로 끝난 부팅도 다음 부팅이 다시 확인한다', { skip: SKIP_SIGNALS_ON_WIN32 }, (t) => {
  const home = freshStateDir(t);
  writeInstalledAwaitingBoot(home);

  // 매니저의 재시작 경로를 지나지 않는 정지 — 서비스 관리자가 보내는 SIGTERM.
  const boot = runManagerBootInChild(
    home,
    `
    const lines = [];
    const log = (m) => lines.push(m);
    const verification = await selfUpdate.runBootVerification({ log });
    if (verification.armed) selfUpdate.watchArmedBootStops(log); // main.ts 와 같은 배선
    process.once('SIGTERM', () => {
      emit({ verification, lines, record: rollback.readBootVerificationRecord() });
      process.exit(selfUpdate.isSystemdReExecPending() ? 1 : 0);
    });
    setInterval(() => {}, 1000);
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 50);
  `,
  );
  assert.equal(boot.results.length, 1, boot.stderr);
  const [first] = boot.results;
  assert.equal(first.verification.kind, 'arm');
  assert.equal(boot.status, 0, '운영자 정지는 exit 0 — 재기동 예약이 아니다');
  assert.equal(first.record.interruptedBoots, 1);
  assert.equal(first.record.lastInterruption, 'SIGTERM');

  const next = runInChildProcess(
    home,
    `
    const outcome = await selfUpdate.runBootVerification({ noReExec: true, log: () => {} });
    emit({ outcome, pin: rollback.readUpdatePin() });
  `,
  );
  assert.equal(next.outcome.kind, 'rearm');
  assert.equal(next.outcome.armed, true);
  assert.equal(next.pin, null);
});

test('장비 재부팅: 기록 없이 끝난 부팅이라도 그 뒤 장비가 다시 부팅됐으면 실패로 세지 않는다 (boot id)', async (t) => {
  const dir = freshStateDir(t);
  t.after(() => _resetArmedBootForTests());
  writeInstalledAwaitingBoot(dir);
  const machine = (id) => ({ machineBoot: () => ({ id, bootedAtMs: Date.now() - 3_600_000 }) });

  const first = await runBootVerification({ stateDir: dir, noReExec: true, log: () => {}, ports: machine('boot-A') });
  assert.equal(first.kind, 'arm');
  assert.equal(readBootVerificationRecord(dir).bootMachineId, 'boot-A');
  // Windows 재부팅 — 처리기 없이 끝나 중단 기록이 없다.
  _resetArmedBootForTests();

  const lines = [];
  const next = await runBootVerification({ stateDir: dir, noReExec: true, log: (m) => lines.push(m), ports: machine('boot-B') });
  assert.equal(next.kind, 'rearm', JSON.stringify(lines));
  assert.equal(readUpdatePin(dir), null);
  const rec = readBootVerificationRecord(dir);
  assert.equal(rec.interruptedBoots, 1);
  assert.equal(rec.lastInterruption, 'machine reboot');
  assert.equal(rec.unverifiedRunMs, 0, '재부팅 전 부팅이 얼마나 돌았는지는 모른다 — 시간 예산에 넣지 않는다');
  assert.ok(lines.some((l) => /machine rebooted/.test(l)), JSON.stringify(lines));
});

test('대조: 같은 장비 부팅 안에서 기록 없이 끝난 부팅은 크래시다 (boot id 같음)', async (t) => {
  const dir = freshStateDir(t);
  t.after(() => _resetArmedBootForTests());
  writeInstalledAwaitingBoot(dir);
  const ports = { machineBoot: () => ({ id: 'boot-A', bootedAtMs: Date.now() - 3_600_000 }) };

  assert.equal((await runBootVerification({ stateDir: dir, noReExec: true, log: () => {}, ports })).kind, 'arm');
  _resetArmedBootForTests();
  assert.equal((await runBootVerification({ stateDir: dir, noReExec: true, log: () => {}, ports })).kind, 'rollback');
  assert.equal(readUpdatePin(dir).badVersion, RUNNING_VERSION);
});

test('machineRebootedSince: boot id 가 없으면 장비 부팅 시각이 그 부팅의 시작보다 뒤인지로 본다', () => {
  const rec = {
    ...newInstallRecord({ previousVersion: '1.0.0', targetVersion: '2.0.0', nowMs: 0 }),
    phase: 'awaiting_boot',
    bootAttempts: 1,
    bootStartedAtMs: 1_000_000,
    bootMachineId: null,
  };
  // Windows: 그 부팅 뒤에 장비가 다시 부팅됐다.
  assert.equal(machineRebootedSince(rec, { id: null, bootedAtMs: 1_000_000 + 60_000 }), true);
  // 같은 장비 부팅 — 장비 부팅이 프로세스 시작보다 앞이다.
  assert.equal(machineRebootedSince(rec, { id: null, bootedAtMs: 1_000_000 - 30_000 }), false);
  // uptime 반올림 정도의 오차로는 재부팅으로 보지 않는다.
  assert.equal(machineRebootedSince(rec, { id: null, bootedAtMs: 1_000_000 + 1_000 }), false);
  // 옛 매니저가 쓴 기록(시작 시각 없음)은 근거가 없다 — 지금처럼 실패 쪽으로.
  assert.equal(machineRebootedSince({ ...rec, bootStartedAtMs: 0 }, { id: null, bootedAtMs: 9e12 }), false);
  // boot id 가 양쪽에 있으면 그것만 본다.
  assert.equal(machineRebootedSince({ ...rec, bootMachineId: 'a' }, { id: 'a', bootedAtMs: 9e12 }), false);
  assert.equal(machineRebootedSince({ ...rec, bootMachineId: 'a' }, { id: 'b', bootedAtMs: 0 }), true);
});

test('재시작이 되풀이되면 상한에서 되돌린다 — 확인을 끝없이 피하지 못한다', async (t) => {
  const dir = freshStateDir(t);
  t.after(() => _resetArmedBootForTests());
  writeInstalledAwaitingBoot(dir);
  const lines = [];
  const opts = { stateDir: dir, noReExec: true, log: (m) => lines.push(m) };

  const kinds = [];
  for (let boot = 1; boot <= MAX_INTERRUPTED_BOOTS + 1; boot++) {
    const outcome = await runBootVerification(opts);
    kinds.push(outcome.kind);
    // 첫 하트비트 전에 restart_manager — reExecManager 가 맨 먼저 부르는 그 훅.
    _runPlannedRestartHookForTests(opts.log);
  }
  assert.deepEqual(kinds, ['arm', ...Array(MAX_INTERRUPTED_BOOTS).fill('rearm')]);
  assert.equal(readBootVerificationRecord(dir).interruptedBoots, MAX_INTERRUPTED_BOOTS + 1);

  const last = await runBootVerification(opts);
  assert.equal(last.kind, 'rollback', JSON.stringify(lines.slice(-3)));
  assert.equal(readUpdatePin(dir).badVersion, RUNNING_VERSION);
  assert.ok(lines.some((l) => /were restarted or stopped before any heartbeat succeeded/.test(l)), JSON.stringify(lines.slice(-3)));
});

test('재시작 뒤 다시 건 확인에서 크래시하면 되돌린다', () => {
  const base = {
    ...newInstallRecord({ previousVersion: '1.0.0', targetVersion: '2.0.0', nowMs: 0 }),
    phase: 'awaiting_boot',
  };
  // 부팅 1 은 재시작으로 끝났고(기록 있음), 부팅 2 는 기록 없이 사라졌다.
  const d = evaluateBootVerification({
    record: { ...base, bootAttempts: 2, interruptedBoots: 1, lastInterruption: 'manager_restart' },
    currentVersion: '2.0.0',
  });
  assert.equal(d.kind, 'rollback');
  assert.match(d.summary, /3 boot\(s\), no successful heartbeat/);
});

test('하트비트 없이 돈 시간은 부팅을 넘어 누적된다 — 재시작이 10분 상한을 늘리지 못한다', async (t) => {
  const base = {
    ...newInstallRecord({ previousVersion: '1.0.0', targetVersion: '2.0.0', nowMs: 0 }),
    phase: 'awaiting_boot',
    bootAttempts: 2,
    interruptedBoots: 2,
    lastInterruption: 'manager_restart',
  };
  const at = (usedMs) => evaluateBootVerification({ record: { ...base, unverifiedRunMs: usedMs }, currentVersion: '2.0.0' });
  assert.equal(at(3 * 60_000).kind, 'rearm');
  assert.equal(at(BOOT_VERIFY_TIMEOUT_MS).kind, 'rollback', '예산을 다 쓴 빌드는 되돌린다');
  assert.match(at(BOOT_VERIFY_TIMEOUT_MS).summary, /without a successful heartbeat/);

  // 다음 부팅의 대기 시간은 남은 예산 — 다만 하트비트를 낼 최소 시간은 준다.
  assert.equal(bootVerifyWindowMs({ ...base, unverifiedRunMs: 0 }), BOOT_VERIFY_TIMEOUT_MS);
  assert.equal(bootVerifyWindowMs({ ...base, unverifiedRunMs: 3 * 60_000 }), BOOT_VERIFY_TIMEOUT_MS - 3 * 60_000);
  assert.equal(bootVerifyWindowMs({ ...base, unverifiedRunMs: BOOT_VERIFY_TIMEOUT_MS - 10_000 }), REARM_MIN_WINDOW_MS);

  // runBootVerification 이 main.ts 에 그 값을 넘긴다.
  const dir = freshStateDir(t);
  t.after(() => _resetArmedBootForTests());
  writeBootVerificationRecord(
    { ...base, previousVersion: OLDER_VERSION, targetVersion: RUNNING_VERSION, unverifiedRunMs: 4 * 60_000 },
    dir,
  );
  const outcome = await runBootVerification({ stateDir: dir, noReExec: true, log: () => {} });
  assert.equal(outcome.kind, 'rearm');
  assert.equal(outcome.priorUnverifiedRunMs, 4 * 60_000);
  assert.equal(outcome.verifyWindowMs, BOOT_VERIFY_TIMEOUT_MS - 4 * 60_000);
});

test('markArmedBootInterrupted: 이 프로세스가 건 그 부팅만 한 번 기록한다', async (t) => {
  const dir = freshStateDir(t);
  t.after(() => _resetArmedBootForTests());

  // 확인을 걸지 않은 프로세스(평소 부팅)는 아무것도 쓰지 않는다.
  _resetArmedBootForTests();
  assert.equal(markArmedBootInterrupted('SIGTERM', () => {}), false);

  // 재시작 경로(훅)와 SIGTERM 처리기를 모두 지나도 한 번만 센다.
  writeInstalledAwaitingBoot(dir);
  await runBootVerification({ stateDir: dir, noReExec: true, log: () => {} });
  assert.equal(markArmedBootInterrupted('manager_restart', () => {}), true);
  assert.equal(markArmedBootInterrupted('SIGTERM', () => {}), false);
  assert.equal(readBootVerificationRecord(dir).interruptedBoots, 1);
  assert.equal(readBootVerificationRecord(dir).lastInterruption, 'manager_restart');

  // 분리 자식 재기동: 새 프로세스가 먼저 떠 다음 부팅을 걸었다 — 내려가는 옛 프로세스가 그 부팅을
  // 중단으로 적으면 새 부팅의 크래시가 가려진다.
  writeInstalledAwaitingBoot(dir);
  await runBootVerification({ stateDir: dir, noReExec: true, log: () => {} });
  const armed = readBootVerificationRecord(dir);
  writeBootVerificationRecord({ ...armed, bootAttempts: armed.bootAttempts + 1 }, dir);
  assert.equal(markArmedBootInterrupted('SIGTERM', () => {}), false);
  assert.equal(readBootVerificationRecord(dir).interruptedBoots, 0);

  // 하트비트가 성공한 뒤의 재시작은 기록할 것이 없다.
  writeInstalledAwaitingBoot(dir);
  await runBootVerification({ stateDir: dir, noReExec: true, log: () => {} });
  assert.equal(markBootVerified({ stateDir: dir, log: () => {} }), true);
  assert.equal(markArmedBootInterrupted('manager_restart', () => {}), false);
  assert.equal(readBootVerificationRecord(dir), null);

  // 확인 중에 새 버전을 설치했다 — 새 기록은 다음 프로세스의 것이다.
  writeInstalledAwaitingBoot(dir);
  await runBootVerification({ stateDir: dir, noReExec: true, log: () => {} });
  writeBootVerificationRecord(
    withAwaitingBoot(newInstallRecord({ previousVersion: RUNNING_VERSION, targetVersion: '99.0.0', nowMs: 1 }), 1),
    dir,
  );
  assert.equal(markArmedBootInterrupted('self_update_restart', () => {}), false);
  assert.equal(readBootVerificationRecord(dir).interruptedBoots, 0);
});

test('새 설치는 앞선 버전의 중단 기록을 물려받지 않는다', () => {
  const interrupted = withInterruptedBoot(
    withBootAttempt(withAwaitingBoot(newInstallRecord({ previousVersion: '1.0.0', targetVersion: '2.0.0', nowMs: 0 }), 0), 1),
    2,
    'manager_restart',
    5_000,
  );
  assert.equal(interrupted.interruptedBoots, 1);
  const again = withAwaitingBoot(interrupted, 3);
  assert.equal(again.interruptedBoots, 0);
  assert.equal(again.unverifiedRunMs, 0);
  assert.equal(again.bootAttempts, 0);
});

test('main.ts: 확인을 건 부팅은 정지 신호를 기록하고, 타이머는 남은 시간만 기다린다', () => {
  // Windows 체크아웃은 줄 끝이 CRLF 다 — 블록 경계를 \n 으로 찾으므로 먼저 맞춘다.
  const src = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const block = /if \(bootVerification\.armed\) \{([\s\S]*?)\n  \}\n/.exec(src);
  assert.ok(block, 'main.ts 의 부팅 확인 블록을 찾지 못했다');
  assert.match(block[1], /watchArmedBootStops\(log\)/, 'systemctl restart/stop 의 SIGTERM 을 기록해야 한다');
  assert.match(block[1], /bootVerification\.verifyWindowMs/, '앞선 중단 부팅이 쓴 시간을 빼고 기다려야 한다');
  assert.match(block[1], /priorUnverifiedRunMs/, '상한 판정은 부팅을 넘어 누적된 시간으로 한다');
});
